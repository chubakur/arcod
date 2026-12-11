import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { ModuleNode } from './ast.ts';
import { buildPrompts, estimateTokens, type PromptTask } from './prompts.ts';
import { PYTHON_STDLIB_IMPORTS, pythonFileAccess, pythonImportSplit } from './emit/python.ts';

export interface ImplOptions {
  endpoint: string;
  model: string;
  temperature: number;
  seed: number;
  numCtx: number;
  numPredict: number;
  cache: boolean;
  dryRun: boolean;
  timeoutMs: number;
  allowRemote: boolean;
}

export const DEFAULT_IMPL: ImplOptions = {
  endpoint: 'http://localhost:11434',
  model: 'qwen2.5-coder:7b',
  temperature: 0,
  seed: 42,
  numCtx: 4096,
  numPredict: 700,
  cache: true,
  dryRun: false,
  timeoutMs: 120000,
  allowRemote: false,
};

export function isLocalEndpoint(endpoint: string): boolean {
  try {
    // WHATWG URL keeps the brackets on an IPv6 literal, so `host === '::1'`
    // was never true and a loopback Ollama at [::1] needed --allow-remote.
    const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

export interface ImplResult {
  id: string;
  // The operation the body belongs to: the report is read by people, and a
  // task id like T-0002 says nothing about which body failed.
  op: string;
  file: string;
  ok: boolean;
  cached: boolean;
  tokens: number;
  bytes: number;
  error?: string;
  // A task the runner deliberately did not send: a go body is spliced by the
  // go kit and impl cannot write one, so the operation is reported apart from
  // a failure instead of stopping the whole module (B306).
  skipped?: string;
}

const SYSTEM =
  'You write one JavaScript function for an existing service. ' +
  'Reply with only one js code block containing the file. ' +
  'No imports, no HTTP, no statuses: the caller handles them. ' +
  'The caller also validates input limits before calling you. ' +
  'Return { result } on success or { error: "Name" } for a declared error.';

// A Python body is spliced into main.py as a top-level function: same job, a
// different answer shape (return the value, raise ArcError). The container
// already imports json, os, re, sys and datetime; a body may also import one
// of the stdlib allow-list (B202) and the build moves that line to the header.
const SYSTEM_PYTHON =
  'You write one Python function for an existing service. ' +
  'Reply with only one python code block containing the file. ' +
  'It is one top-level def <op>(input, io) and nothing else: no HTTP, no ' +
  'statuses, no classes at module level. ' +
  'Imports are limited to ' + PYTHON_STDLIB_IMPORTS.join(', ') +
  ': any of them may be imported and the build moves the line to the top of main.py. ' +
  'The caller handles routing, validation and JSON. ' +
  'now() is already defined (the current UTC instant as ISO 8601 with Z): ' +
  'call it for a timestamp instead of importing datetime. ' +
  'Return the result value or raise ArcError("Name") for a declared error.';

export function systemFor(language: ImplLanguage): string {
  return language === 'python' ? SYSTEM_PYTHON : SYSTEM;
}

export type ImplLanguage = 'node' | 'python';

export function languageOfFile(file: string): ImplLanguage {
  return file.endsWith('.py') ? 'python' : 'node';
}

export function extractCode(text: string, language: ImplLanguage = 'node'): string {
  const fence = language === 'python' ? /\`\`\`(?:python|py)?\s*\n([\s\S]*?)\`\`\`/ : /\`\`\`(?:js|javascript|mjs)?\s*\n([\s\S]*?)\`\`\`/;
  const fenced = text.match(fence);
  if (fenced) return fenced[1].trim();
  if (language === 'python' && /\`\`\`(?:js|javascript|mjs)\s*\n/.test(text)) {
    throw new Error('the reply holds a js block, not python');
  }
  const bare = text.trim();
  if (language === 'python' && bare.startsWith('def ') && !bare.includes('\`\`\`')) return bare;
  if (language === 'node' && bare.startsWith('export ') && !bare.includes('\`\`\`')) return bare;
  throw new Error('no code block in the model reply');
}

export function normalizeBody(code: string, op: string): string {
  const trimmed = code.trim();
  const bare = new RegExp('^(async\\s+)?function\\s+' + op + '\\s*\\(');
  if (bare.test(trimmed)) return 'export ' + trimmed;
  return trimmed;
}

export function sandboxViolation(code: string): string | null {
  // B97: a relative module inside impl/ is allowed -- it is bundled into the
  // service next to the bodies. A package specifier is not: nothing outside
  // impl/ is readable from a body.
  if (/^\s*import\b/m.test(code)) {
    const specs = [...code.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1]);
    if (specs.length === 0 || specs.some((spec) => !spec.startsWith('.'))) {
      return 'body must not import a package (only ./ inside impl/)';
    }
  }
  if (/\brequire\s*\(/.test(code)) return 'body must not use require';
  if (/\bimport\s*\(/.test(code)) return 'body must not use dynamic import';
  // `io.fetch` is the declared way to read an entity; only the global `fetch`
  // (bare, or reached through a global receiver) is raw network.
  if (/\b(?:globalThis|window|self)\s*\.\s*fetch\s*\(/.test(code)) return 'body must not use raw network (deny net)';
  if (/(?<![\w.$])fetch\s*\(/.test(code)) return 'body must not use raw network (deny net)';
  if (/\bWebSocket\b/.test(code)) return 'body must not use raw network (deny net)';
  if (/\bXMLHttpRequest\b/.test(code)) return 'body must not use raw network (deny net)';
  if (/\bprocess\.env\b/.test(code)) return 'body must not read the environment';
  if (/\bprocess\.exit\b/.test(code)) return 'body must not control the process';
  if (/\bprocess\.kill\b/.test(code)) return 'body must not control the process';
  if (/\bchild_process\b/.test(code)) return 'body must not spawn processes (deny exec)';
  if (/\bexecSync\b/.test(code)) return 'body must not spawn processes (deny exec)';
  if (/\bspawnSync\b/.test(code)) return 'body must not spawn processes (deny exec)';
  if (/\bfs\b\./.test(code)) return 'body must not touch the filesystem (deny fs)';
  if (/\beval\s*\(/.test(code)) return 'body must not use eval';
  if (/\bnew\s+Function\s*\(/.test(code)) return 'body must not use the Function constructor';
  return null;
}

export interface ImplImportProblem {
  file: string;
  message: string;
  // The import statement that caused it, when there is one: a diagnostic that
  // names line 1 of a body says "somewhere in this file", not where to look.
  line?: number;
}

// Line of the first occurrence of a statement in its source, 1-based.
function statementLine(source: string, statement: string): number {
  const at = source.indexOf(statement);
  if (at < 0) return 1;
  let line = 1;
  for (let index = 0; index < at; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

export interface ImplImportBundle {
  bodies: Record<string, string>;
  lib?: string;
  modules: string[];
  problems: ImplImportProblem[];
}

// B97.1: a body may import a relative module inside impl/ (owner decision
// 2026-11-24, issue #39). The generated service is one module -- bodies are
// concatenated -- so an imported file cannot stay a separate file. It becomes
// an IIFE chunk on top of the bundle that returns its exports, and every
// importer destructures it: each file keeps its own scope, like a real module.
const NAMED_IMPORT = /^[ \t]*import[ \t]*\{([^}]*)\}[ \t]*from[ \t]*(['"])([^'"]+)\2[ \t]*;?[ \t]*$/gm;
const SIDE_EFFECT_IMPORT = /^[ \t]*import[ \t]*(['"])([^'"]+)\1[ \t]*;?[ \t]*$/gm;
const ANY_IMPORT = /^[ \t]*import[ \t]/m;

function normalizeRel(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

// A relative specifier is resolved against the importing file's directory and
// then held inside impl/: escaping the directory is refused before anything is
// read, so a body cannot reach the model, the CLI or the host filesystem.
function resolveImport(fromFile: string, spec: string): { path?: string; problem?: string } {
  if (!spec.startsWith('./') && !spec.startsWith('../')) {
    return { problem: 'body must not import a package (only ./ inside impl/)' };
  }
  const base = fromFile.slice(0, fromFile.lastIndexOf('/'));
  const joined = normalizeRel(base + '/' + spec);
  if (!joined || !joined.startsWith('impl/')) {
    return { problem: 'import ' + JSON.stringify(spec) + ' leaves impl/' };
  }
  if (!joined.endsWith('.mjs')) {
    return { problem: 'import ' + JSON.stringify(spec) + ' must name a .mjs file' };
  }
  return { path: joined };
}

// A136 parses the same text the bundler rewrites, so a body that imports a
// module is not opaque: implImportBundle removes exactly these statements
// before the body is spliced, and a bare `import` is illegal in the script the
// probe parses. Strip what the bundler strips, keep every line where it was
// (the rewrite is line-neutral, so a reported line still names the body), and
// return null for a shape the bundler itself refuses -- A109 already names that
// one, and a parse of the raw text would blame the import instead.
export function stripBodyImports(source: string): string | null {
  if (!ANY_IMPORT.test(source)) return source;
  const statements = [
    ...source.matchAll(NAMED_IMPORT),
    ...source.matchAll(SIDE_EFFECT_IMPORT),
  ].map((match) => match[0]);
  const importLines = source.split('\n').filter((line) => /^[ \t]*import[ \t]/.test(line)).length;
  if (importLines > statements.length) return null;
  let out = source;
  for (const statement of statements) {
    const breaks = (statement.match(/\n/g) ?? []).length;
    out = out.replace(statement, '\n'.repeat(breaks));
  }
  return out;
}

function importedNames(statement: string): Array<{ name: string; local: string }> {
  const names: Array<{ name: string; local: string }> = [];
  for (const item of statement.split(',')) {
    const text = item.trim();
    if (text === '') continue;
    const alias = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(text);
    if (alias) {
      names.push({ name: alias[1], local: alias[2] });
      continue;
    }
    const plain = /^([A-Za-z_$][\w$]*)$/.exec(text);
    if (plain) names.push({ name: plain[1], local: plain[1] });
  }
  return names;
}

// Every export is a pair: the name the importer asks for and the name the
// chunk defines. `export { tokenize as split }` used to be recorded as the
// bare name `split`, so the chunk returned an undefined binding while the
// export statement itself stayed in the IIFE body -- a syntax error at start.
export interface ModuleExport { name: string; local: string }

function moduleExports(code: string): { names: ModuleExport[]; problem?: string } {
  if (/^[ \t]*export[ \t]+default[ \t]/m.test(code)) {
    return { names: [], problem: 'export default is not supported in an impl module' };
  }
  const names = new Map<string, string>();
  for (const match of code.matchAll(/^[ \t]*export[ \t]+(?:async[ \t]+)?(?:function|class|const|let|var)[ \t]+([A-Za-z_$][\w$]*)/gm)) {
    names.set(match[1], match[1]);
  }
  for (const match of code.matchAll(/^[ \t]*export[ \t]*\{([^}]*)\}/gm)) {
    for (const item of match[1].split(',')) {
      const alias = /^\s*([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(item);
      if (alias) names.set(alias[2], alias[1]);
      else {
        const plain = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(item);
        if (plain) names.set(plain[1], plain[1]);
      }
    }
  }
  return { names: [...names].map(([name, local]) => ({ name, local })) };
}

// Bodies and modules are rewritten in one pass: a module's own imports become
// destructuring of a chunk the traversal already emitted, so the bundle order
// is always legal top-to-bottom.
export function implImportBundle(
  impl: Record<string, string>,
  lib: string | undefined,
  read: (relPath: string) => string | null,
): ImplImportBundle {
  const problems: ImplImportProblem[] = [];
  const modules: string[] = [];
  const chunks: string[] = [];
  const done = new Map<string, string>();
  const exportedBy = new Map<string, ModuleExport[]>();
  const stack: string[] = [];

  function load(relPath: string, from: string, line?: number): string | null {
    const cached = done.get(relPath);
    if (cached) return cached;
    if (stack.includes(relPath)) {
      problems.push({ file: from, line, message: 'import cycle: ' + [...stack, relPath].join(' -> ') });
      return null;
    }
    const source = read(relPath);
    if (source === null) {
      problems.push({ file: from, line, message: 'imported module ' + relPath + ' does not exist' });
      return null;
    }
    const exported = moduleExports(source);
    if (exported.problem) {
      problems.push({ file: relPath, message: exported.problem });
      return null;
    }
    exportedBy.set(relPath, exported.names);
    stack.push(relPath);
    const rewritten = rewriteImports(source, relPath, false);
    stack.pop();
    const chunk = '__arcodImplModule' + chunks.length;
    const inner = rewritten
      .replace(/^[ \t]*export[ \t]+(?=(?:async[ \t]+)?(?:function|class|const|let|var)[ \t])/gm, '')
      .replace(/^[ \t]*export[ \t]*\{[^}]*\}[ \t]*;?[ \t]*$/gm, '');
    const returned = exported.names
      .map((item) => (item.name === item.local ? item.name : item.name + ': ' + item.local))
      .join(', ');
    chunks.push(
      '// ' + relPath + '\n' +
      'const ' + chunk + ' = (() => {\n' + inner + '\nreturn { ' + returned + ' };\n})();',
    );
    done.set(relPath, chunk);
    modules.push(relPath);
    return chunk;
  }

  function rewriteImports(source: string, file: string, body: boolean): string {
    let out = source;
    // Two bodies that import the same name are concatenated into one module, so
    // a body's bindings land inside its own function -- the only scope the
    // generated module gives it.
    const bindings: string[] = [];
    const named: Array<{ statement: string; spec: string; names: Array<{ name: string; local: string }> }> = [];
    for (const match of source.matchAll(NAMED_IMPORT)) {
      named.push({ statement: match[0], spec: match[3], names: importedNames(match[1]) });
    }
    const bare: Array<{ statement: string; spec: string }> = [];
    for (const match of source.matchAll(SIDE_EFFECT_IMPORT)) bare.push({ statement: match[0], spec: match[2] });
    const lines = source.split('\n').filter((line) => /^[ \t]*import[ \t]/.test(line)).length;
    if (lines > named.length + bare.length) {
      const unmatched = source.split('\n').findIndex((line) => /^[ \t]*import[ \t]/.test(line) && !named.some((item) => item.statement.startsWith(line)) && !bare.some((item) => item.statement.startsWith(line)));
      problems.push({ file, line: unmatched < 0 ? 1 : unmatched + 1, message: 'only named imports and side-effect imports of ./ files are supported' });
      return out;
    }
    for (const item of bare) {
      const resolved = resolveImport(file, item.spec);
      if (resolved.problem) { problems.push({ file, line: statementLine(source, item.statement), message: resolved.problem }); continue; }
      load(resolved.path!, file, statementLine(source, item.statement));
      out = out.replace(item.statement, '');
    }
    for (const item of named) {
      const resolved = resolveImport(file, item.spec);
      if (resolved.problem) { problems.push({ file, line: statementLine(source, item.statement), message: resolved.problem }); continue; }
      const chunk = load(resolved.path!, file, statementLine(source, item.statement));
      if (!chunk) continue;
      // The target's own export list is what decides a name -- not the
      // importer's, which is what the traversal was holding until B97.1.
      const exports = exportedBy.get(resolved.path!) ?? [];
      for (const name of item.names) {
        if (exports.length > 0 && !exports.some((item) => item.name === name.name)) {
          problems.push({ file, line: statementLine(source, item.statement), message: resolved.path + ' does not export ' + name.name });
        }
      }
      const pattern = item.names.map((name) => (name.name === name.local ? name.name : name.name + ': ' + name.local)).join(', ');
      const line = 'const { ' + pattern + ' } = ' + chunk + ';';
      if (body) {
        bindings.push(line);
        out = out.replace(item.statement, '');
      } else {
        out = out.replace(item.statement, line);
      }
    }
    if (body && bindings.length > 0) {
      const header = /export\s+(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/.exec(out);
      if (header) {
        const at = header.index + header[0].length;
        out = out.slice(0, at) + '\n' + bindings.join('\n') + out.slice(at);
      } else {
        problems.push({ file, message: 'cannot place imports: the body has no exported function' });
      }
    }
    return out;
  }

  const bodies: Record<string, string> = {};
  for (const op of Object.keys(impl)) {
    const source = impl[op];
    if (!ANY_IMPORT.test(source)) {
      bodies[op] = source;
      continue;
    }
    bodies[op] = rewriteImports(source, 'impl/' + op + '.mjs', true);
  }
  // The shared file is spliced into the service as its own top-level code, not
  // as a chunk: an import there would survive into service/index.mjs pointing
  // at a file the build never writes (only index.mjs ships), and the container
  // would die at start. A body imports; the shared file is where the shared
  // code lives, so refuse the statement instead of shipping a dead specifier.
  // Only a relative statement is refused here: a package import is already the
  // sandbox's refusal, and the shared file must not hide one behind this one.
  if (typeof lib === 'string') {
    const libImport = /^[ \t]*import[ \t][^'"]*['"]\.[^'"]*['"]/m.exec(lib);
    if (libImport) {
      problems.push({
        file: 'impl/lib.mjs',
        line: statementLine(lib, libImport[0]),
        message: 'may not import: it is spliced into the service as one module, so the shared code belongs in this file',
      });
    }
  }
  let bundledLib = lib;
  if (chunks.length > 0) {
    bundledLib = chunks.join('\n') + (lib ? '\n' + lib : '');
  }
  return { bodies, lib: bundledLib, modules, problems };
}

export function validateBody(code: string, op: string, language: ImplLanguage = 'node'): string | null {
  if (language === 'python') return validatePythonBody(code, op);
  const deny = sandboxViolation(code);
  if (deny) return deny;
  const expected = new RegExp('export\\s+async\\s+function\\s+' + op + '\\s*\\(');
  if (!expected.test(code)) return 'expected export async function ' + op + '(input, io)';
  if (/res\.|res\.writeHead|sendError\(/.test(code)) return 'body must not write HTTP responses';
  return null;
}

// The Python body is spliced into main.py, so an import is a rebuild of the
// container file, and the network/filesystem/process modules are raw escapes
// from the declared io facade -- both refused before the file is written.
// py_compile runs after it (runTask): imports are a build error, not a syntax
// error, and only the build sees them.
export function validatePythonBody(code: string, op: string): string | null {
  // B202: the same allow-list the build moves to the header; any other module
  // is still refused here, before the file is written.
  const split = pythonImportSplit(code);
  if (split.refused.length > 0) {
    const first = split.refused[0]!;
    return 'body may not import ' + first.module + ' (line ' + first.line + '): ' + (first.detail ?? 'allowed ' + PYTHON_STDLIB_IMPORTS.join(', '));
  }
  const expected = new RegExp('^def\\s+' + op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\(', 'm');
  if (!expected.test(code)) return 'expected def ' + op + '(input, io)';
  if (/\bos\s*\.\s*environ\b/.test(code)) return 'body must not read the environment';
  if (/\bsubprocess\b/.test(code)) return 'body must not spawn processes (deny exec)';
  if (/\bsocket\b/.test(code)) return 'body must not use raw network (deny net)';
  // B284: io is allow-listed for its buffers, so the check names io.open and
  // io.FileIO beside the builtin open().
  const escaped = pythonFileAccess(code);
  if (escaped) return 'body must not touch the filesystem (deny fs)';
  if (/\b__import__\s*\(/.test(code)) return 'body must not import';
  if (/(?<![\w.])eval\s*\(/.test(code)) return 'body must not use eval';
  if (/(?<![\w.])exec\s*\(/.test(code)) return 'body must not use exec';
  return null;
}

function cacheKey(prompt: string, options: ImplOptions): string {
  return createHash('sha256')
    .update(options.model + '\u0000' + options.temperature + '\u0000' + options.seed + '\u0000' + options.numCtx + '\u0000' + prompt)
    .digest('hex');
}

async function generate(prompt: string, options: ImplOptions, language: ImplLanguage = 'node'): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const url = options.endpoint.replace(/\/$/, '') + '/api/generate';
    let response: Response;
    try {
      response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: options.model,
        system: systemFor(language),
        prompt,
        stream: false,
        options: {
          temperature: options.temperature,
          seed: options.seed,
          num_ctx: options.numCtx,
          num_predict: options.numPredict,
        },
      }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error('cannot reach ' + options.endpoint + ' (is ollama running?): ' + reason);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error('ollama ' + response.status + ' ' + text.slice(0, 200));
    }
    const data = (await response.json()) as { response?: string };
    if (!data.response) throw new Error('ollama returned an empty response');
    return data.response;
  } finally {
    clearTimeout(timer);
  }
}

export async function runImpl(mod: ModuleNode, dir: string, partial: Partial<ImplOptions> = {}): Promise<{ results: ImplResult[]; options: ImplOptions }> {
  const options: ImplOptions = { ...DEFAULT_IMPL, ...partial };
  if (!options.allowRemote && !isLocalEndpoint(options.endpoint)) {
    throw new Error(
      'refusing to send prompts to ' + options.endpoint + ': only a local model is used by default. ' +
        'Pass --allow-remote if you really mean it.',
    );
  }
  // A module with several internal services files each body under its service
  // (impl/<service>/<op>.mjs) and the build reads those folders (B109), so the
  // prompts' file paths are written as they are. Two services that declare the
  // same operation name would produce one file per service but one body key:
  // the build refuses the pair by name (A107), so impl does not need to guess.
  // A Go body is spliced by the Go kit, but impl does not write one yet. A
  // module that declares go must not lose the node and python bodies beside
  // it: the go tasks are skipped and named, and the run continues (B306).
  const goServices = new Set(
    mod.services.filter((svc) => !svc.external && svc.language === 'go').map((svc) => svc.name),
  );
  const set = buildPrompts(mod);
  // Bodies live next to the spec so they can be committed and reviewed; the
  // cache keeps the model responses separately.
  const outDir = join(dir, 'impl');
  const cacheDir = join(dir, '.arcod', 'cache');
  await mkdir(outDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const results: ImplResult[] = [];
  for (const task of set.tasks) {
    if (goServices.has(task.service)) {
      // No file: a go body lives in the service's own .go source, and writing
      // an .mjs under a go label is the silent wrong-runtime bug the emitter
      // gate refuses elsewhere.
      results.push({
        id: task.id, op: task.op, file: '', ok: false, skipped: 'go body is hand-written',
        cached: false, tokens: task.tokens, bytes: 0,
      });
      continue;
    }
    results.push(await runTask(task, outDir, cacheDir, options));
  }
  return { results, options };
}

async function runTask(task: PromptTask, outDir: string, cacheDir: string, options: ImplOptions): Promise<ImplResult> {
  const language = languageOfFile(task.file);
  const target = join(dirname(outDir), task.file);
  const key = cacheKey(task.prompt, options);
  const cachePath = join(cacheDir, key + (language === 'python' ? '.py' : '.mjs'));
  const base: ImplResult = {
    id: task.id,
    op: task.op,
    file: target,
    ok: false,
    cached: false,
    tokens: task.tokens,
    bytes: 0,
  };

  let code: string;
  if (options.cache && existsSync(cachePath)) {
    code = await readFile(cachePath, 'utf8');
    base.cached = true;
  } else if (options.dryRun) {
    return { ...base, error: 'dry run: prompt not sent' };
  } else {
    try {
      const reply = await generate(task.prompt, options, language);
      code = normalizeBody(extractCode(reply, language), task.op);
    } catch (error) {
      return { ...base, error: error instanceof Error ? error.message : String(error) };
    }
    if (options.cache) await writeFile(cachePath, code, 'utf8');
  }

  const problem = validateBody(code, task.op, language);
  if (problem) return { ...base, error: problem };

  // Provenance travels with the body: the prompt hash and model name pin what
  // generated this file, so an impl/ body is never an anonymous blob.
  const promptHash = createHash('sha256').update(task.prompt).digest('hex').slice(0, 12);
  const header = (language === 'python' ? '# @arcod generated: op ' : '// @arcod generated: op ')
    + task.op + ' · prompt ' + promptHash + ' · model ' + options.model + '\n';
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, header + code, 'utf8');
  const syntax = language === 'python'
    ? spawnSync('python3', ['-m', 'py_compile', target], { encoding: 'utf8' })
    : spawnSync(process.execPath, ['--check', target], { encoding: 'utf8' });
  if (syntax.error || syntax.status !== 0) {
    return { ...base, bytes: Buffer.byteLength(code), error: (syntax.stderr || (syntax.error && syntax.error.message) || 'syntax error').split('\n').slice(0, 3).join(' ') };
  }

  return { ...base, ok: true, bytes: Buffer.byteLength(code) };
}

export function formatImplReport(results: ImplResult[], options: ImplOptions): string {
  const ok = results.filter((item) => item.ok).length;
  const skipped = results.filter((item) => item.skipped).length;
  const lines = [
    'impl: ' + ok + '/' + results.length + ' bodies' +
      (skipped > 0 ? ', ' + skipped + ' skipped' : '') + ', model ' + options.model,
    'context: num_ctx=' + options.numCtx + ', temperature=' + options.temperature + ', seed=' + options.seed,
  ];
  for (const item of results) {
    const mark = item.skipped ? 'skip' : item.ok ? 'ok  ' : 'fail';
    const cached = item.cached ? ' cached' : '';
    const detail = item.skipped
      ? '  ' + item.skipped
      : item.error ? '  ' + item.error : '  ' + item.bytes + ' bytes, ' + estimateTokens(String(item.bytes)) + '~ tokens out';
    lines.push('  ' + mark + ' ' + item.op + cached + detail);
  }
  return lines.join('\n');
}

// impl/*.mjs bodies are concatenated into one module. A top-level name declared
// in two files is a SyntaxError only when the container starts: check and build
// scan the bodies first. This is a declaration scanner, not a full parser --
// comments and string/template literals are skipped, brackets track depth, and
// only depth-zero const/let/var/function/class names are collected.
export function topLevelDeclarationSites(source: string): Array<{ name: string; line: number }> {
  const sites: Array<{ name: string; line: number }> = [];
  const text = String(source);
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    const next = text[index + 1];
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) {
      index = skipQuoted(text, index, ch);
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      index += 1;
      continue;
    }
    if (depth === 0) {
      const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(index, index + 64));
      if (word) {
        const keyword = word[0];
        if (keyword === 'const' || keyword === 'let' || keyword === 'var' || keyword === 'class' || keyword === 'function') {
          const after = /^\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(text.slice(index + keyword.length));
          if (after) sites.push({ name: after[1], line: text.slice(0, index).split('\n').length });
        }
        index += keyword.length;
        continue;
      }
    }
    index += 1;
  }
  return sites;
}

export function topLevelDeclarations(source: string): string[] {
  return topLevelDeclarationSites(source).map((site) => site.name);
}

function skipQuoted(text: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) return index + 1;
    index += 1;
  }
  return text.length;
}

export interface ImplCollision {
  name: string;
  op: string;
  file: string;
  line: number;
  firstFile: string;
  firstLine: number;
}

// Bodies are concatenated in op order, and a body's own exported function is
// renamed to impl<Op> by the emitter -- so that is the name that actually lands
// in the module. A collision is reported with both files, because a lone name
// does not tell the author where the other copy is.
// A body key is its path from impl/ without the extension: `totals` for a
// flat body and `Api/totals` for one filed under its service (B147). The
// operation a body implements is the last segment; the folder names the
// service, so two services may each own an operation with the same name.
export function implBodyName(key: string): string {
  const at = key.lastIndexOf('/');
  return at < 0 ? key : key.slice(at + 1);
}

export function implBodyPath(key: string, ext = '.mjs'): string {
  return 'impl/' + key + ext;
}

// The key a body for one service/operation answers to: the service folder
// first, then the flat impl/<op> a one-service module has always used.
export function implBodyKeyFor(
  impl: Record<string, string> | undefined,
  service: string | null | undefined,
  op: string,
): string | null {
  if (!impl) return null;
  if (service) {
    const key = service + '/' + op;
    if (Object.hasOwn(impl, key)) return key;
  }
  return Object.hasOwn(impl, op) ? op : null;
}

export function implBodyFor(
  impl: Record<string, string> | undefined,
  service: string | null | undefined,
  op: string,
): string | undefined {
  const key = implBodyKeyFor(impl, service, op);
  return key === null ? undefined : impl![key];
}

export function implCollisions(impl: Record<string, string>): ImplCollision[] {
  const declared = new Map<string, { file: string; line: number }>();
  const out: ImplCollision[] = [];
  for (const key of Object.keys(impl).sort()) {
    const op = implBodyName(key);
    const file = implBodyPath(key);
    const inFile = new Set<string>();
    for (const site of topLevelDeclarationSites(impl[key])) {
      const effective = site.name === op ? 'impl' + op.charAt(0).toUpperCase() + op.slice(1) : site.name;
      if (inFile.has(effective)) continue;
      inFile.add(effective);
      const previous = declared.get(effective);
      if (previous) {
        out.push({ name: site.name, op, file, line: site.line, firstFile: previous.file, firstLine: previous.line });
      } else {
        declared.set(effective, { file, line: site.line });
      }
    }
  }
  return out;
}

export interface ImplSignatureProblem {
  op: string;
  file: string;
  line: number;
  message: string;
  hint: string;
}

// Every body is bundled as `async function impl<Op>(input, io)` and called as
// `implFn(input, io)`. A body that names its single parameter `io` (the shape
// the issue #34 report used) is valid JavaScript and passes build, then fails at
// request time with `io.aggregate is not a function`, because the first
// parameter is the input. The same happens when the export name differs from
// the file name: the rename does not fire and the handler calls an undefined
// function. Both are author errors a check can see, so it names the file.
// The same holds when there is no declaration to rename at all: a body that only
// declares a helper, or that exports the operation as a `const` arrow, builds
// clean and leaves the handler calling an undefined impl<Op>.
interface FunctionHeader {
  name: string;
  params: string[];
  body: string;
  line: number;
  exported: boolean;
  defaultExport: boolean;
}

function functionHeader(source: string): FunctionHeader | null {
  const exportAt = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(source);
  // `export default async function totals` is a named function too, but the
  // emitter's rename and its `^export\s+` strip both aim at the named-export
  // form, so a default export is dropped from the bundle.
  const defaultAt = /export\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(source);
  const plainAt = /(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(source);
  const match = exportAt ?? defaultAt ?? plainAt;
  if (!match) return null;
  const name = match[1];
  const open = source.indexOf('(', match.index + match[0].length - 1);
  let depth = 0;
  let close = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close === -1) return null;
  const raw = source.slice(open + 1, close);
  const params: string[] = [];
  let part = '';
  let level = 0;
  for (const ch of raw) {
    if (ch === '(' || ch === '[' || ch === '{') level += 1;
    if (ch === ')' || ch === ']' || ch === '}') level -= 1;
    if (ch === ',' && level === 0) { params.push(part); part = ''; continue; }
    part += ch;
  }
  params.push(part);
  const names = params
    .map((item) => /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(item)?.[1] ?? '')
    .filter((item) => item.length > 0);
  const line = source.slice(0, match.index).split('\n').length + (match[0].startsWith('\n') ? 1 : 0);
  return {
    name,
    params: names,
    body: source.slice(close + 1),
    line,
    exported: exportAt !== null,
    defaultExport: exportAt === null && defaultAt !== null,
  };
}

// The emitter's rename is textual: it rewrites `export [async] function <op>`,
// the declaration that lands in the bundle, so a top-level `const <op>` is never
// touched. Its line is what the author needs to see.
function valueDeclaredAt(source: string, op: string): number | null {
  const match = new RegExp('(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+' + op + '\\s*=').exec(source);
  if (!match) return null;
  return source.slice(0, match.index).split('\n').length + (match[0].startsWith('\n') ? 1 : 0);
}

export function implSignatureProblems(impl: Record<string, string>): ImplSignatureProblem[] {
  const out: ImplSignatureProblem[] = [];
  for (const key of Object.keys(impl).sort()) {
    const op = implBodyName(key);
    const file = implBodyPath(key);
    const header = functionHeader(impl[key]);
    if (!header) {
      const at = valueDeclaredAt(impl[key], op);
      if (at !== null) {
        out.push({
          op, file, line: at,
          message: file + ' defines ' + op + ' as a value, not a function declaration',
          hint: 'write export async function ' + op + '(input, io) { ... }; the build renames that declaration and calls the result',
        });
      } else {
        out.push({
          op, file, line: 1,
          message: file + ' declares no function ' + op,
          hint: 'write export async function ' + op + '(input, io) { ... }; without that declaration the handler calls an undefined function',
        });
      }
      continue;
    }
    const problem = (message: string, hint: string): void => {
      out.push({ op, file, line: header.line, message, hint });
    };
    if (header.name !== op) {
      problem(
        file + ' exports function "' + header.name + '", but the operation is "' + op + '"',
        'the build bundles the body as ' + op + ' and calls that name; rename the function or the file',
      );
      continue;
    }
    if (header.defaultExport) {
      problem(
        file + ' exports ' + header.name + ' as default, but the build bundles a named export',
        'write export async function ' + op + '(input, io) { ... }; the build strips the export keyword, so a default export is dropped',
      );
      continue;
    }
    if (!header.exported) {
      problem(
        file + ' declares function ' + header.name + ' without export',
        'write export async function ' + op + '(input, io); the build only renames an exported declaration, so an unexported one is never called',
      );
      continue;
    }
    const usesIo = /\bio\s*\.\s*[A-Za-z_$]/.test(header.body);
    const usesInput = /\binput\s*\.\s*[A-Za-z_$]/.test(header.body);
    if (header.params[0] === 'io' && header.params.length === 1) {
      problem(
        file + ' declares ' + op + '(io), but every operation body is called as (input, io)',
        'declare ' + op + '(input, io): the first parameter is the input, the second is io',
      );
      continue;
    }
    if (usesIo && header.params.length < 2) {
      problem(
        file + ' reads io.* but declares no io parameter',
        'declare ' + op + '(input, io) and use the second parameter for io.*',
      );
      continue;
    }
    if (usesIo && header.params[1] !== 'io') {
      problem(
        file + ' reads io.* but its second parameter is "' + header.params[1] + '"',
        'the caller passes io as the second argument; name that parameter io',
      );
      continue;
    }
    if (header.params[0] === 'io' && header.params.length > 1 && usesInput) {
      problem(
        file + ' declares (' + header.params.join(', ') + '), but the caller passes (input, io)',
        'swap the parameters: input first, io second',
      );
    }
  }
  return out;
}
