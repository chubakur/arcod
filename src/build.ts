import { readFileSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { EnvironmentNode, ModuleNode } from './ast.ts';
import { emitService, maxBodyBytes, pickService, runtimeTopLevelNames } from './emit/service.ts';
import { storageKind } from './capabilities.ts';
import { emitWeb, ssrFirstScreenOp } from './emit/web.ts';
import { goBlobBound, goDockerfile, goIdentityBound, goMain, goMailBound, goMod, goOlapBound, goOperationNames, goOps, goOutboxActive, goPatternCollisions, goQueueBound, goSqlBound, goStreamBound, goUnsupported, goVectorBound } from './emit/go.ts';
import { arcodioStreamSource } from './emit/arcodio-stream.ts';
import { arcodioVectorSource } from './emit/arcodio-vector.ts';
import { arcodioIdentitySource } from './emit/arcodio-identity.ts';
import { PYTHON_KV_MISSING_METHODS, PYTHON_STDLIB_IMPORTS, pythonArcodio, pythonBodyIoMethods, pythonDockerfile, pythonFileAccess, pythonImportSplit, pythonKvIoSurface, pythonMain, pythonUnsupported } from './emit/python.ts';
import { pythonSqlModule } from './emit/python-sql.ts';
import { arcodioQueueSource, arcodioSource } from './emit/arcodio.ts';
import { arcodioBlobSource } from './emit/arcodio-blob.ts';
import { arcodioPgSource } from './emit/arcodio-pg.ts';
import { arcodioMysqlSource } from './emit/arcodio-mysql.ts';
import { arcodioOlapSource } from './emit/arcodio-olap.ts';
import { arcodioMailSource } from './emit/arcodio-mail.ts';
import { composeYaml, localEnvironment, localImage, nginxConf, serviceDockerfile, webDockerfile } from './emit/compose.ts';
import { bundleUsedModules } from './bundle-modules.ts';
import { resolveUsedModules } from './used-modules.ts';
import { COMPOSE_BASE, copyRootComposeOverride, keepComposeOverride } from './compose-files.ts';
import { buildPrompts, promptManifest, promptPath } from './prompts.ts';
import { deployManifest, deployProvider, literalMap } from './deploy.ts';
import { entitiesFromBodies, migrationPlans, storesSql } from './migrate.ts';
import { dialectNamed } from './dialects.ts';
import { kebab } from './plan.ts';
import { clickhouseSchemaSql, olapTableNamesFromBodies, olapTablesFromTypes, olapUseOptions } from './emit/olap.ts';
import { helmChart, k8sManifests, type K8sOptions } from './emit/k8s.ts';
import { implBodyName, implBodyPath, implCollisions, implImportBundle, implSignatureProblems, sandboxViolation, topLevelDeclarationSites, topLevelDeclarations } from './impl.ts';
import { goSignatureProblem } from './syntax.ts';

export { topLevelDeclarations };
import { providerFor } from './providers.ts';
import type { ProviderRegistry } from './registry.ts';
import { createHash } from 'node:crypto';
import { uiAssetsPathProblem, uiAssetsReservedFile } from './ui-assets.ts';

export interface BuildOptions {
  port?: number;
  reference?: boolean;
  // The sql dialect the emitted service speaks: mysql unless the deployment
  // targets postgres.
  dialect?: 'mysql' | 'postgres';
  // The environment whose binds decide the dialect. Without it the local one
  // decides; with it a prod build speaks what prod binds, not what dev does.
  env?: string;
  implDir?: string | null;
  // impl/lib.mjs, when the caller already read it; null means the project has
  // none and the build should not look.
  implLib?: string | null;
  // Same registry check() uses: a plugin provider's runtime adapter travels
  // with the build instead of being imported from the package at runtime.
  registry?: ProviderRegistry;
  // B394: 'off' leaves pre:/post: declarative; default is enforce.
  guards?: 'enforce' | 'off';
}

export interface BuildResult {
  dir: string;
  composeFile: string;
  port: number;
  reference: boolean;
  // The dialect the generated store and migrations actually speak.
  dialect: 'mysql' | 'postgres';
  impl: string[];
  files: string[];
  // Plugin providers whose runtime adapter was copied into this build.
  plugins: string[];
  // Content-addressed image names: compose rebuilds when a tag changes.
  images: string[];
}

// The tag of a generated container follows the content of its build context, so
// a stale image cannot survive `arcod build --impl` followed by a plain
// `docker compose up`: a new body means a new tag and therefore a build.
function imageRevision(files: Array<[string, string | Buffer]>, dir: string): string {
  const hash = createHash('sha256');
  const contexts = [join(dir, 'service') + sep, join(dir, 'web') + sep];
  const inside = files
    .filter(([path]) => contexts.some((prefix) => path.startsWith(prefix)))
    .map(([path, content]) => [relative(dir, path).split(sep).join('/'), content] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [path, content] of inside) hash.update(path).update('\0').update(content).update('\0');
  return hash.digest('hex').slice(0, 12);
}

async function implDirFor(exampleDir: string): Promise<string> {
  const primary = join(exampleDir, 'impl');
  const entries = await readdir(primary, { withFileTypes: true }).catch(() => null);
  return entries ? primary : join(exampleDir, '.arcod', 'impl');
}

// A custom ui points at a directory inside the project. Every regular file is
// copied into the web container byte-for-byte (assets may be images or fonts,
// not only text), and the directory must carry an index.html because nginx
// serves it as the SPA fallback. Symlinks and special files are refused so a
// build cannot read outside the project by following them.
async function uiAssetFiles(exampleDir: string, assets: string, webDir: string): Promise<Array<[string, Buffer]>> {
  const problem = uiAssetsPathProblem(assets);
  if (problem) throw new BuildError('ui assets: ' + problem);
  const source = resolve(exampleDir, assets);
  const rel = relative(exampleDir, source);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new BuildError('ui assets directory must stay inside the project: ' + assets);
  }
  let info;
  try {
    info = await lstat(source);
  } catch {
    throw new BuildError('ui assets directory not found: ' + assets);
  }
  if (info.isSymbolicLink()) throw new BuildError('ui assets directory cannot be a symbolic link: ' + assets);
  if (!info.isDirectory()) throw new BuildError('ui assets path is not a directory: ' + assets);

  const out: Array<[string, Buffer]> = [];
  let hasIndex = false;
  const walk = async (dir: string, relDir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const relPath = relDir ? join(relDir, entry.name) : entry.name;
      const shown = assets.replace(/\/+$/, '') + '/' + relPath.split(sep).join('/');
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new BuildError('ui assets contains a symbolic link: ' + shown);
      if (entry.isDirectory()) {
        await walk(full, relPath);
        continue;
      }
      if (!entry.isFile()) throw new BuildError('ui assets contains a special file: ' + shown);
      if (!relDir && uiAssetsReservedFile(entry.name)) {
        throw new BuildError('ui assets cannot contain ' + entry.name + ' at its root; arcod generates that file');
      }
      if (!relDir && entry.name === 'index.html') hasIndex = true;
      out.push([join(webDir, relPath), await readFile(full)]);
    }
  };
  await walk(source, '');
  if (!hasIndex) throw new BuildError('ui assets directory must contain index.html: ' + assets);
  return out;
}

// A body of an operation, with the file the reader found it in.
export interface ImplFile {
  op: string;
  file: string;
  content: string;
  // The service folder the body was filed under (B147); undefined for a flat
  // impl/<op>.mjs.
  service?: string;
}

// One operation, two bodies. The build keys bodies by operation name (that is
// the name the emitter calls), so two files for the same operation cannot both
// win: the scan reports them instead of picking one by directory order.
export interface ImplDuplicate {
  op: string;
  files: string[];
}

export interface ImplScan {
  bodies: Record<string, string> | undefined;
  duplicates: ImplDuplicate[];
  // Operations whose body sits directly in impl/, not under impl/<service>/.
  // A106 needs the layout, not just the names: a nested body answers to the
  // same operation name as a flat one, and reading only the record made a
  // multi-language module with a perfectly nested impl/ look flat (B134).
  flat: string[];
}

// Body layout (B109): one language in a module keeps the flat `impl/<op>.mjs`;
// a module with several services files each body under its service, so
// `impl/api/totals.mjs` and `impl/worker/totals.mjs` never look like the same
// body. Only a directory named after a declared internal service is a body
// folder: `impl/ops/` stays an ignored directory (W051), not a service.
export async function scanImplFiles(dir: string, serviceNames: string[] = []): Promise<ImplFile[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const files: ImplFile[] = [];
  const read = async (name: string, file: string, service?: string): Promise<void> => {
    if (!name.endsWith('.mjs')) return;
    const op = name.slice(0, -'.mjs'.length);
    if (op === LIB_BODY) return;
    files.push({ op, file, content: await readFile(join(dir, file), 'utf8'), service });
  };
  for (const entry of entries) {
    if (entry.isFile()) await read(entry.name, entry.name);
  }
  const services = new Set(serviceNames);
  for (const entry of entries) {
    if (!entry.isDirectory() || !services.has(entry.name)) continue;
    const inner = await readdir(join(dir, entry.name), { withFileTypes: true }).catch(() => null);
    if (!inner) continue;
    for (const item of inner) {
      if (item.isFile()) await read(item.name, entry.name + '/' + item.name, entry.name);
    }
  }
  return files;
}

// Go bodies live at impl/<op>.go (one service) or impl/<service>/<op>.go
// (B109) and are spliced into the generated ops.go verbatim. A file that
// repeats the package clause would produce a second package inside one file,
// so it is refused with the file name rather than producing a broken build.
async function readGoBodies(
  dir: string,
  serviceNames: string[],
  single: boolean,
): Promise<{ bodies: Record<string, string>; helpers: string[]; files: string[] }> {
  const bodies: Record<string, string> = {};
  // A file with no op<Name> is a helper, not a body: its functions are spliced
  // into ops.go before the bodies, so two bodies can share them (B283).
  const helpers: string[] = [];
  const helperOf = new Map<string, string>();
  const files: string[] = [];
  const read = async (file: string, display: string): Promise<void> => {
    const text = await readFile(join(dir, file), 'utf8');
    if (text.trim().length === 0) throw new BuildError('Go body ' + display + ' is empty');
    if (/^\s*package\s+/m.test(text)) {
      throw new BuildError(
        'Go body ' + display + ' declares a package; arcod splices the function into ops.go, so leave the package clause out',
      );
    }
    if (/^\s*import\s*[("]/m.test(text)) {
      throw new BuildError(
        'Go body ' + display + ' declares its own import; arcod splices the body into ops.go and adds the stdlib imports it spells (json, strconv, time, …)',
      );
    }
    const stale = goSignatureProblem(text);
    if (stale) {
      throw new BuildError(
        'Go body ' + display + ' declares func op' + stale.name + ' with ' + stale.params +
          ' arguments; expected func op' + stale.name +
          '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) — the B305 identity migration adds the third parameter',
      );
    }
    const symbols = goOpSymbols(text);
    if (symbols.length === 0) {
      // Not a body: a helper file. Every top-level func must be unique across
      // the helper files, or the go compiler names a line in a generated file.
      const names = Array.from(text.matchAll(/^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)).map((match) => match[1]!);
      if (names.length === 0) {
        throw new BuildError('Go body ' + display + ' has no func op<Name>(in map[string]any) (any, error) signature and no helper function');
      }
      for (const name of names) {
        const previous = helperOf.get(name);
        if (previous !== undefined) {
          throw new BuildError('Go helper ' + name + ' is declared in both ' + previous + ' and ' + display);
        }
        helperOf.set(name, display);
      }
      helpers.push('// Helpers from ' + display + '.\n' + text.trimEnd());
      files.push(display);
      return;
    }
    // The operation is the symbol the file declares, not its name: a file may
    // carry several bodies (validate.go with opValidate and opArchive), and a
    // file named otherwise than its function used to build a 501 stub silently
    // (B172). One file, one splice — goOps skips a text it already emitted.
    for (const op of symbols) {
      if (bodies[op] !== undefined) throw new BuildError('operation ' + op + ' has two Go bodies: ' + display);
      bodies[op] = text.trimEnd() + '\n';
    }
    files.push(display);
  };
  const visit = async (base: string, prefix: string): Promise<void> => {
    const entries = await readdir(base, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.go')) continue;
      await read(prefix + entry.name, 'impl/' + prefix + entry.name);
    }
  };
  if (single) await visit(dir, '');
  for (const name of serviceNames) await visit(join(dir, name), name + '/');
  return { bodies, helpers, files };
}

// Python bodies are spliced into main.py, one top-level function per file. The
// file name is the operation name, and the function must carry that name: a
// body named otherwise would build into a service that answers 501 forever.
async function readPythonBodies(
  dir: string,
  serviceNames: string[],
  single: boolean,
): Promise<{ bodies: Record<string, string>; files: string[]; imports: string[] }> {
  const bodies: Record<string, string> = {};
  const files: string[] = [];
  const imports: string[] = [];
  const read = async (file: string, display: string): Promise<void> => {
    const source = await readFile(join(dir, file), 'utf8');
    if (source.trim().length === 0) throw new BuildError('Python body ' + display + ' is empty');
    // B202: an import of a stdlib module the header can carry moves to the top
    // of main.py; the body keeps only the function. Anything else is refused
    // by name and line instead of becoming a NameError on the first request.
    const split = pythonImportSplit(source);
    if (split.refused.length > 0) {
      const first = split.refused[0]!;
      throw new BuildError(
        'Python body ' + display + ':' + first.line + ' imports ' + first.module +
        '; ' + (first.detail ?? 'a Python body may import ' + PYTHON_STDLIB_IMPORTS.join(', ') + ' and nothing else'));
    }
    // B284: io carries in-memory buffers only; io.open, io.FileIO and the
    // builtin open() would read or write the container's filesystem.
    const escaped = pythonFileAccess(source);
    if (escaped) {
      throw new BuildError(
        'Python body ' + display + ':' + escaped.line + ' calls ' + escaped.name +
        '; a Python body must not touch the filesystem (deny fs)');
    }
    for (const item of split.imports) if (!imports.includes(item.statement)) imports.push(item.statement);
    const text = split.body;
    const op = file.slice(file.lastIndexOf('/') + 1, -'.py'.length);
    const signature = new RegExp('^def\\s+' + op.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\(', 'm');
    if (!signature.test(text)) {
      throw new BuildError('Python body ' + display + ' has no def ' + op + '(input, io) signature');
    }
    if (bodies[op] !== undefined) throw new BuildError('operation ' + op + ' has two Python bodies: ' + display);
    bodies[op] = text.trimEnd() + '\n';
    files.push(display);
  };
  const visit = async (base: string, prefix: string): Promise<void> => {
    const entries = await readdir(base, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.py')) continue;
      await read(prefix + entry.name, 'impl/' + prefix + entry.name);
    }
  };
  if (single) await visit(dir, '');
  for (const name of serviceNames) await visit(join(dir, name), name + '/');
  return { bodies, files, imports };
}

// Bodies are keyed by the service folder plus the operation (B147), so
// impl/Api/stats.mjs and impl/Progress/stats.mjs answer different services and
// are not a duplicate. A flat impl/stats.mjs beside a nested body of the same
// operation is still ambiguous -- the flat file cannot say which service it
// serves -- and stays the A107 duplicate the build refuses.
function implFileKey(item: ImplFile): string {
  return item.service ? item.service + '/' + item.op : item.op;
}

function duplicatesIn(files: ImplFile[]): ImplDuplicate[] {
  const placed = new Map<string, ImplFile[]>();
  for (const item of files) {
    placed.set(item.op, [...(placed.get(item.op) ?? []), item]);
  }
  return [...placed]
    .filter(([, found]) => found.length > 1 && found.some((item) => !item.service))
    .map(([op, found]) => ({ op, files: found.map((item) => 'impl/' + item.file).sort() }));
}

export async function implScanFor(exampleDir: string, serviceNames: string[] = []): Promise<ImplScan> {
  const files = await scanImplFiles(await implDirFor(exampleDir), serviceNames);
  const bodies: Record<string, string> = {};
  const flat = new Set<string>();
  for (const item of files) {
    if (!item.file.includes('/')) flat.add(item.op);
    const key = implFileKey(item);
    if (!Object.hasOwn(bodies, key)) bodies[key] = item.content;
  }
  return {
    bodies: Object.keys(bodies).length > 0 ? bodies : undefined,
    duplicates: duplicatesIn(files),
    flat: [...flat].sort(),
  };
}

// The A106 half of the layout: which operation names came from impl/<op>.<ext>
// rather than impl/<service>/<op>.<ext>.
export async function implFlatFor(exampleDir: string, serviceNames: string[] = []): Promise<string[]> {
  return (await implScanFor(exampleDir, serviceNames)).flat;
}

// The bodies the build reads are also the evidence `arcod migrate` uses to
// tell an entity from a DTO: both commands must name the same tables.
export async function implBodiesFor(exampleDir: string, serviceNames: string[] = []): Promise<Record<string, string> | undefined> {
  return (await implScanFor(exampleDir, serviceNames)).bodies;
}

// The Python bodies, for the same reason: a python service is served by
// impl/*.py, so a check that only looked at *.mjs warned W018 on a service
// whose bodies were all present (B108.8o.3).
export async function pythonBodiesFor(exampleDir: string, serviceNames: string[] = []): Promise<Record<string, string> | undefined> {
  const dir = await implDirFor(exampleDir);
  // Keyed like the node bodies (B147): <service>/<op> for a body filed under
  // its service, flat <op> for a one-service module. Reading every Python
  // service into one op-keyed map made two services with an operation of the
  // same name a scan-time error -- the documented impl/<service>/<op>.py
  // layout was refused before check could see it.
  const out: Record<string, string> = {};
  if (serviceNames.length <= 1) {
    const { bodies } = await readPythonBodies(dir, serviceNames, true);
    Object.assign(out, bodies);
  }
  for (const name of serviceNames) {
    const { bodies } = await readPythonBodies(dir, [name], false);
    for (const [op, text] of Object.entries(bodies)) out[name + '/' + op] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// The Go bodies the build will splice, as <service>/<op> keys (B147): check
// only receives *.mjs bodies, so without this evidence a Go service whose body
// is impl/Progress/stats.go looked body-less and W050 blamed the author for a
// file that exists.
// `arcod test` and `arcod run` choose impl over the demo handlers when impl/
// has bodies. Bodies may live under impl/<service>/<op>.mjs, or be *.go/*.py,
// so the flat impl/*.mjs listing that used to decide missed the documented
// multi-service layout and every Go/Python module.
export async function hasImplBodies(exampleDir: string, serviceNames: string[] = []): Promise<boolean> {
  if ((await implBodiesFor(exampleDir, serviceNames)) !== undefined) return true;
  if ((await goBodyKeysFor(exampleDir, serviceNames)).size > 0) return true;
  return (await pythonBodiesFor(exampleDir, serviceNames)) !== undefined;
}

// The operation a Go body implements is the func it declares, not its file
// name: 'validate.go' may carry opValidate and opArchive, and 'validateBatch.go'
// carrying opValidate is a body for validate, not a silent 501 (B172). Both the
// build and this evidence read the same symbols.
export function goOpSymbols(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/^func\s+op([A-Z][A-Za-z0-9_]*)\s*\(/gm)) {
    const symbol = match[1];
    names.push(symbol.charAt(0).toLowerCase() + symbol.slice(1));
  }
  return names;
}

// The Go bodies themselves, keyed like the node bodies (<service>/<op>, flat
// <op> for a one-service module). Check needs the text, not only the keys: W048
// reads a body to see whether the io.Call failure is answered with `if err
// != nil` (B228), and with keys alone the warning fired on every correct Go
// body.
export async function goBodiesFor(exampleDir: string, serviceNames: string[] = []): Promise<Record<string, string>> {
  const dir = await implDirFor(exampleDir);
  const bodies: Record<string, string> = {};
  const visit = async (base: string, prefix: string): Promise<void> => {
    const entries = await readdir(base, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.go')) continue;
      const text = await readFile(join(base, entry.name), 'utf8').catch(() => '');
      const symbols = goOpSymbols(text);
      if (symbols.length === 0) {
        bodies[prefix + entry.name.slice(0, -'.go'.length)] = text;
        continue;
      }
      for (const op of symbols) bodies[prefix + op] = text;
    }
  };
  if (serviceNames.length <= 1) await visit(dir, '');
  for (const name of serviceNames) await visit(join(dir, name), name + '/');
  return bodies;
}

// The keys W050 and the missing-body check read; the same walk as goBodiesFor,
// so a body cannot be present for one check and missing for the other.
export async function goBodyKeysFor(exampleDir: string, serviceNames: string[] = []): Promise<Set<string>> {
  return new Set(Object.keys(await goBodiesFor(exampleDir, serviceNames)));
}

// The same operation filed twice is a build error and a check error, so both
// callers see the same evidence: the operation and both files.
export async function implDuplicatesFor(exampleDir: string, serviceNames: string[] = []): Promise<ImplDuplicate[]> {
  return (await implScanFor(exampleDir, serviceNames)).duplicates;
}

// readImpl bundles only *.mjs, so a body saved as impl/totals.js was invisible:
// nothing named it, nothing warned, and the route answered 501 NotImplemented.
// The check can only warn about files the caller lists, so the CLI asks for the
// names the build skipped.
export async function implIgnoredFiles(exampleDir: string, serviceNames: string[] = []): Promise<string[]> {
  const dir = await implDirFor(exampleDir);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith('.mjs')) found.push(entry.name);
  }
  // A body folder is read now (B109), so a wrong extension inside it is just as
  // invisible as a flat one: impl/Store/create.js was bundled by nobody. The
  // file is reported with its folder, the same spelling the check prints.
  const services = new Set(serviceNames);
  for (const entry of entries) {
    if (!entry.isDirectory() || !services.has(entry.name)) continue;
    const inner = await readdir(join(dir, entry.name), { withFileTypes: true }).catch(() => null);
    if (!inner) continue;
    for (const item of inner) {
      if (item.isFile() && !item.name.startsWith('.') && !item.name.endsWith('.mjs')) found.push(entry.name + '/' + item.name);
    }
  }
  return found.sort();
}

// readImpl reads impl/ one level deep, so a body filed under impl/ops/totals.mjs
// (or a helper library in impl/lib/) was dropped without a word -- the same
// silence W051 closes for a wrong extension. An empty directory is harmless, so
// only a directory that actually holds .mjs files is worth naming.
export async function implIgnoredDirs(exampleDir: string, serviceNames: string[] = []): Promise<Array<{ name: string; bodies: number }>> {
  const dir = await implDirFor(exampleDir);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  // A folder named after a service is not ignored: scanImplFiles reads it
  // (B109), so it must not be reported as dead weight.
  const services = new Set(serviceNames);
  const found: Array<{ name: string; bodies: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || services.has(entry.name)) continue;
    const inner = await readdir(join(dir, entry.name), { withFileTypes: true }).catch(() => null);
    if (!inner) continue;
    const bodies = inner.filter((item) => item.isFile() && !item.name.startsWith('.') && item.name.endsWith('.mjs')).length;
    if (bodies > 0) found.push({ name: entry.name, bodies });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

// impl/lib.mjs is not the body of an operation called "lib": it is the shared
// module every body sees, bundled once before the bodies (issue #39). It is
// read separately, so it never looks like an orphan body to W049.
const LIB_BODY = 'lib';

async function readImpl(dir: string, serviceNames: string[] = []): Promise<Record<string, string> | undefined> {
  const files = await scanImplFiles(dir, serviceNames);
  const impl: Record<string, string> = {};
  for (const item of files) {
    const key = implFileKey(item);
    if (!Object.hasOwn(impl, key)) impl[key] = item.content;
  }
  return Object.keys(impl).length > 0 ? impl : undefined;
}

// The lib sits in the impl directory itself, so a caller that names that
// directory (build --impl, tests) reads the same file as one that names the
// project.
async function readImplLibIn(dir: string): Promise<string | undefined> {
  return readFile(join(dir, LIB_BODY + '.mjs'), 'utf8').catch(() => undefined);
}

// Every *.mjs file under impl/, keyed by its path from impl/ -- the evidence
// check needs to resolve a body's relative imports before a build starts
// (B97.2). The build reads them through the same keys.
export async function implModulesFor(exampleDir: string): Promise<Record<string, string>> {
  const dir = await implDirFor(exampleDir);
  const out: Record<string, string> = {};
  async function walk(abs: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childRel = rel === '' ? entry.name : rel + '/' + entry.name;
      const childAbs = join(abs, entry.name);
      if (entry.isDirectory()) await walk(childAbs, childRel);
      else if (entry.name.endsWith('.mjs')) out['impl/' + childRel] = await readFile(childAbs, 'utf8');
    }
  }
  await walk(dir, '');
  return out;
}

export async function implLibFor(exampleDir: string): Promise<string | undefined> {
  return readImplLibIn(await implDirFor(exampleDir));
}


// A usage-level build failure (bad impl bodies, conflicting names in them) is
// the caller's fault: the CLI prints one line and exits 2, no stack trace.
export class BuildError extends Error {}

// A single line a build report can carry: `node --check` prints the file and
// line, then the SyntaxError and a stack. The stack is noise here; the caller
// already knows which build failed.
function bundleSyntaxProblem(path: string): string | null {
  const check = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
  if (check.status === 0) return null;
  const lines = (check.stderr || (check.error && check.error.message) || 'syntax error')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => line.startsWith('SyntaxError:')) ?? lines[0] ?? 'syntax error';
}

// A Python body is spliced into main.py, and the build's own checks only read
// its `def` signature; the interpreter is what decides the rest. py_compile
// would write __pycache__ into the staging tree, so the probe parses the source
// in memory. A host without python3 skips the probe: such a service could not
// run there anyway, and a node-only build must keep working (B255).
function pythonSyntaxProblem(path: string): string | null {
  const probe = 'import ast, sys; ast.parse(open(sys.argv[1], "rb").read(), sys.argv[1])';
  const check = spawnSync('python3', ['-c', probe, path], { encoding: 'utf8' });
  if (check.status === 0) return null;
  if (check.error && (check.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  const lines = (check.stderr || (check.error && check.error.message) || 'syntax error')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => line.startsWith('SyntaxError:')) ?? lines[0] ?? 'syntax error';
}

// A Go body is spliced in verbatim and only its op signature is read by the
// build, so `gofmt -e` parses every emitted .go file for the rest. The `-l`
// list of merely unformatted files is ignored; a host without gofmt skips the
// probe, like the python one (B256).
function goSyntaxProblem(path: string): string | null {
  const check = spawnSync('gofmt', ['-e', '-l', path], { encoding: 'utf8' });
  if (check.status === 0) return null;
  if (check.error && (check.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  const lines = (check.stderr || (check.error && check.error.message) || 'syntax error')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0] ?? 'syntax error';
  // gofmt prefixes its own errors with the path the caller already names.
  return first.startsWith(path + ':') ? first.slice(path.length + 1) : first;
}

// The dialect a build speaks follows the bound database: a spec that binds
// `store -> postgres` cannot run on a MySQL client, and a build that silently
// shipped one died on start with "this build speaks mysql but DATABASE_URL uses
// postgres://". An explicit --dialect still wins when the spec binds nothing;
// when it disagrees with a bind the build refuses and names the bind.
export function resolveDialect(mod: ModuleNode, explicit?: 'mysql' | 'postgres', env?: string): 'mysql' | 'postgres' {
  const sqlBinds = (environment: EnvironmentNode | undefined) => (environment?.binds ?? []).flatMap((bind) => {
    const spec = providerFor(bind.provider);
    if (!spec || spec.capability !== 'sql') return [];
    const dialect: 'mysql' | 'postgres' = spec.name === 'postgres' ? 'postgres' : 'mysql';
    return [{ alias: bind.alias, provider: bind.provider, dialect }];
  });
  // One build produces one store, so the local environment — the one compose
  // and `arcod run` use — decides. A spec that only binds the database in
  // another environment still gets its dialect, as long as those agree.
  let bound: Array<{ alias: string; provider: string; dialect: 'mysql' | 'postgres' }>;
  if (env) {
    const named = mod.environments.find((item) => item.name === env);
    if (!named) {
      const declared = mod.environments.map((item) => item.name);
      throw new BuildError(
        'unknown environment ' + env + (declared.length > 0 ? '; declared: ' + declared.join(', ') : '; the module declares no environments'),
      );
    }
    bound = sqlBinds(named);
  } else {
    bound = sqlBinds(localEnvironment(mod));
  }
  if (bound.length === 0 && !env) {
    for (const env of mod.environments) {
      for (const item of sqlBinds(env)) {
        if (!bound.some((seen) => seen.dialect === item.dialect)) bound.push(item);
      }
    }
  }
  const dialects = [...new Set(bound.map((item) => item.dialect))];
  if (dialects.length > 1) {
    throw new BuildError(
      'sql binds disagree on the dialect: ' + bound.map((item) => 'bind ' + item.alias + ' -> ' + item.provider).join(', ') +
      '; keep one database per service',
    );
  }
  const inferred = dialects[0];
  if (explicit && inferred && explicit !== inferred) {
    const item = bound.find((item) => item.dialect === inferred)!;
    throw new BuildError(
      '--dialect ' + explicit + ' conflicts with bind ' + item.alias + ' -> ' + item.provider + ', which speaks ' + inferred,
    );
  }
  return explicit ?? inferred ?? 'mysql';
}

// A top-level name declared in two bodies is a SyntaxError in the bundled
// module; the scanner lives in impl.ts so check reports the same collision
// before a build is ever started.
function checkImplDeclarations(impl: Record<string, string>, lib?: string): void {
  const collision = implCollisions(lib ? { ...impl, [LIB_BODY]: lib } : impl)[0];
  if (collision) {
    throw new BuildError('duplicate top-level name "' + collision.name + '" in ' + collision.firstFile + ' and ' + collision.file);
  }
  // The body is pasted beside the template's own top-level bindings, so a name
  // the runtime already owns compiles to a module the container refuses
  // (B140). check names the same collision first; the build keeps its own gate
  // because a body can be built without check.
  const runtime = new Set(runtimeTopLevelNames());
  for (const key of Object.keys(impl).sort()) {
    const op = implBodyName(key);
    for (const site of topLevelDeclarationSites(impl[key])) {
      const effective = site.name === op ? 'impl' + op.charAt(0).toUpperCase() + op.slice(1) : site.name;
      if (!runtime.has(effective)) continue;
      throw new BuildError('top-level name "' + site.name + '" in ' + implBodyPath(key) + ':' + site.line + ' is already bound by the generated runtime; rename it');
    }
  }
  // The signature is the contract between the emitter and the body: the
  // handler calls implFn(input, io). A body that exports another name, or that
  // reads io.* from the first parameter, builds clean and answers 500 at
  // request time (issue #34), so the build refuses it with the file and line.
  const signature = implSignatureProblems(impl)[0];
  if (signature) {
    throw new BuildError(signature.message + ' (' + signature.file + ':' + signature.line + '); ' + signature.hint);
  }
}

// A build must never publish a half-written tree, and a failed rebuild must
// not destroy the last good one. Everything is emitted into a sibling staging
// directory and swapped in only after the last file is written.
export async function buildExample(mod: ModuleNode, exampleDir: string, options: BuildOptions = {}): Promise<BuildResult> {
  // `language:` picks the emitter. Generating Node for a service that asked
  // for Go or Python would be exactly the silent wrong-runtime bug the clause
  // is meant to prevent, so an unknown language stops the build here.
  const unsupported = mod.services.find((svc) => !svc.external && svc.language && svc.language !== 'node' && svc.language !== 'go' && svc.language !== 'python');
  if (unsupported) {
    throw new BuildError(
      'service ' + unsupported.name + ' asks for language: ' + unsupported.language +
      ', but this build emits node, go and python; drop the clause or wait for the ' + unsupported.language + ' emitter',
    );
  }
  const dir = join(exampleDir, '.arcod', 'build');
  const staging = dir + '.tmp-' + process.pid;
  await cleanAbandonedTrees(dir);
  await rm(staging, { recursive: true, force: true });
  try {
    const result = await buildInto(mod, exampleDir, staging, options);
    // The override is the user's patch beside the generated compose file, not
    // build output: a rebuild that dropped it would silently move a mock back
    // onto the host (#144).
    await keepComposeOverride(dir, staging);
    await copyRootComposeOverride(exampleDir, staging);
    await publishTree(staging, dir);
    // The staging prefix never escapes: callers see the paths they will use.
    const rebase = (path: string): string =>
      path === staging ? dir : path.startsWith(staging + sep) ? join(dir, path.slice(staging.length + 1)) : path;
    return { ...result, dir, composeFile: join(dir, COMPOSE_BASE), files: result.files.map(rebase) };
  } catch (error) {
    // Nothing half-written survives a failed build; the previous tree (if any)
    // is still in place, so a rebuild that fails is a no-op on disk.
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

// A build killed mid-way leaves its staging (or the previous tree it was
// replacing) behind, and nobody will ever publish it. Sweep siblings whose
// owner process is gone; a live pid is another build of the same project and
// is left alone.
async function cleanAbandonedTrees(target: string): Promise<void> {
  const parent = dirname(target);
  const base = target.slice(parent.length + 1) + '.';
  const entries = await readdir(parent).catch(() => null);
  if (!entries) return;
  for (const name of entries) {
    if (!name.startsWith(base + 'tmp-') && !name.startsWith(base + 'old-')) continue;
    const pid = Number(name.slice(name.lastIndexOf('-') + 1));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (alive(pid)) continue;
    await rm(join(parent, name), { recursive: true, force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The move is injectable so the rollback path can be tested without racing the
// filesystem: a rename that fails after the old tree has been moved away must
// put the old tree back before the error escapes.
export type TreeMove = (from: string, to: string) => Promise<void>;

export async function publishTree(staging: string, target: string, move: TreeMove = rename): Promise<void> {
  const old = target + '.old-' + process.pid;
  await rm(old, { recursive: true, force: true });
  let moved = false;
  try {
    await move(target, old);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await move(staging, target);
  } catch (error) {
    if (moved) await move(old, target).catch(() => {});
    throw error;
  }
  if (moved) await rm(old, { recursive: true, force: true });
}

async function buildInto(mod: ModuleNode, exampleDir: string, dir: string, options: BuildOptions = {}): Promise<BuildResult> {
  const port = options.port ?? 8080;
  const webDir = join(dir, 'web');

  // One build context per internal service. A module with one service keeps
  // the historical "service/" directory; the second and later services get
  // their own context beside it, so no service can be silently dropped.
  const ownServices = mod.services.filter((item) => !item.external);
  const serviceBuilds = ownServices.length === 0
    ? [{ service: null, dirName: 'service' }]
    : ownServices.map((svc, index) => ({ service: svc, dirName: index === 0 ? 'service' : 'service-' + kebab(svc.name) }));
  const serviceDirs = serviceBuilds.map((item) => join(dir, item.dirName));

  await rm(dir, { recursive: true, force: true });
  for (const serviceDir of serviceDirs) await mkdir(serviceDir, { recursive: true });
  if (mod.uis.length > 0) await mkdir(webDir, { recursive: true });

  const hasUi = mod.uis.length > 0;
  const reference = options.reference === true;
  // The store, the migrations and the compose provider all follow one dialect,
  // so they are resolved once, before anything is emitted.
  const dialect = resolveDialect(mod, options.dialect, options.env);
  // Per-service body folders are read for declared internal services only.
  const bodyServices = mod.services.filter((svc) => !svc.external).map((svc) => svc.name);
  const implDir = options.implDir ?? (await implDirFor(exampleDir));
  let impl =
    options.implDir === null ? undefined : await readImpl(implDir, bodyServices);
  // Python and Go bodies are spliced from their own files, not the node map, so
  // the report has to collect them too: a build that used them is an impl
  // build, not a scaffold (the CLI prints the mode from this list).
  const otherBodies = new Set<string>();
  // B217: a python or go body is evidence of what the store touches just as
  // a node body is. The changelog, TABLES and MIGRATIONS must be built from
  // one entity set, or a DTO becomes a table in one of them and the second
  // service dies on a checksum mismatch.
  const declaredRecords = mod.types.filter((decl) => decl.type.kind === 'record').map((decl) => decl.name);
  const serviceEntities = new Map<string, string[] | null>();
  // The tables a Go olap service carries (B275): the Go body is not scanned by
  // the Node call pattern, so the emitted kit and the generated DDL read one
  // list computed here instead of two guesses.
  const emittedOlapTables = new Map<string, string[]>();
  // One operation, two bodies: the emitter keys bodies by operation name, so
  // choosing one by directory order would run a body nobody asked for. The
  // check names the same pair before a build starts (A107).
  if (options.implDir !== null) {
    const duplicates = duplicatesIn(await scanImplFiles(implDir, bodyServices));
    if (duplicates.length > 0) {
      throw new BuildError('operation ' + duplicates[0].op + ' has two bodies: ' + duplicates[0].files.join(' and '));
    }
  }
  // options.implDir names the impl directory itself, not the project.
  let implLib = options.implLib === null
    ? undefined
    : options.implLib ?? (options.implDir === null
      ? undefined
      : await readImplLibIn(options.implDir ?? (await implDirFor(exampleDir))));

  // B97.1: a body may import a relative module inside impl/. The generated
  // service is one module, so every imported file is inlined as a scoped
  // chunk; a missing file, a cycle or an import that leaves impl/ fails here
  // with the file that wrote it.
  if (impl && options.implDir !== null) {
    const root = implDir;
    const bundle = implImportBundle(impl, implLib, (rel) => {
      try {
        return readFileSync(join(root, rel.slice('impl/'.length)), 'utf8');
      } catch {
        return null;
      }
    });
    if (bundle.problems.length > 0) {
      const first = bundle.problems[0];
      throw new BuildError(first.file + ': ' + first.message);
    }
    impl = bundle.bodies;
    implLib = bundle.lib;
  }

  // Bodies are part of the model, not an anonymous blob: every impl/ body is
  // checked against the sandbox (no raw network/fs/exec/process, only io) and
  // hashed into a provenance manifest next to the build output.
  const implManifest: Record<string, { sha256: string; bytes: number; source: string }> = {};
  // The lib is bundled too, so it is held to the same sandbox and shares the
  // top-level namespace the collision scan guards.
  if (implLib) {
    const violation = sandboxViolation(implLib);
    if (violation) throw new Error('impl/lib.mjs violates the sandbox: ' + violation);
    implManifest[LIB_BODY] = {
      sha256: createHash('sha256').update(implLib).digest('hex'),
      bytes: Buffer.byteLength(implLib),
      source: 'impl',
    };
  }
  if (impl) {
    checkImplDeclarations(impl, implLib);
    for (const key of Object.keys(impl).sort()) {
      const violation = sandboxViolation(impl[key]);
      if (violation) throw new Error('impl body ' + implBodyPath(key) + ' violates the sandbox: ' + violation);
      implManifest[key] = {
        sha256: createHash('sha256').update(impl[key]).digest('hex'),
        bytes: Buffer.byteLength(impl[key]),
        source: 'impl',
      };
    }
  }

  const firstUi = mod.uis[0];
  const customAssets = firstUi?.assets ?? null;
  // A custom assets page is copied from the project instead of being emitted
  // from the contract; render: ssr has no page to serve in that mode.
  const webHtml = hasUi && !customAssets ? emitWeb(mod, { maxBytes: maxBodyBytes(mod) }) : null;
  // render: ssr means the service serves the page; build still writes the web
  // container so a deployment can pick either front door.
  const pages = webHtml && firstUi && firstUi.render === 'ssr'
    ? [{ route: firstUi.route, html: webHtml, dataOp: ssrFirstScreenOp(mod) }]
    : [];
  const files: Array<[string, string | Buffer]> = [];
  for (const [index, build] of serviceBuilds.entries()) {
    const serviceDir = serviceDirs[index]!;
    if ((build.service?.language ?? 'node') === 'python') {
      const svc = build.service!;
      const missing = pythonUnsupported(mod, svc);
      if (missing.length > 0) {
        throw new BuildError(
          'service ' + svc.name + ' is language: python, but the Python kit does not carry ' + missing.join(', ') +
          ' yet; keep the service in node or wait for the next Python slice',
        );
      }
      // implDir === null is build --reference / a plain scaffold build: it must
      // not splice a body from impl/, the same rule the node bodies follow.
      const { bodies, imports } = options.implDir === null
        ? { bodies: {} as Record<string, string>, imports: [] as string[] }
        : await readPythonBodies(implDir, [svc.name], ownServices.length === 1);
      for (const op of Object.keys(bodies)) otherBodies.add(op);
      serviceEntities.set(svc.name, entitiesFromBodies(bodies, declaredRecords));
      const hasKv = storageKind(svc) === 'kv';
      // B182: a kv body that names io.load/save/takeIf/seen/scan or an entity
      // method would reach an attribute arcodio.py never defines and answer
      // 500 at request time; check names it (A120) and build refuses here.
      if (hasKv) {
        for (const [name, source] of Object.entries(bodies)) {
          const missing = [...new Set(pythonBodyIoMethods(source).map((call) => call.method)
            .filter((method) => PYTHON_KV_MISSING_METHODS.has(method)))];
          if (missing.length > 0) {
            throw new BuildError(
              'operation ' + name + ' calls io.' + missing.join('/io.') +
              ', which the Python kv kit does not carry; a kv body may call ' + pythonKvIoSurface(),
            );
          }
        }
      }
      // sql (B108.8): the dialect layer is its own module, so the facade of a
      // kv service and the client of a sql service never share a file.
      const hasSql = storageKind(svc) === 'sql';
      // A job consumes a queue without naming the capability: its consumer
      // needs arcodio.py in the image, so the jobs count too (B143).
      const hasQueue = svc.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue'))
        || svc.contract.some((op) => op.kind === 'job');
      const hasRemote = mod.services.some((item) => item.external);
      // B196: blob is carried by arcodio.py too, so a blob-only Python
      // service still gets the facade file.
      const hasBlob = svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'));
      // B203: a kv alias beside the sql store still needs the arcodio facade —
      // it is the io.kv door — so the mixed pair counts as carried here too.
      const hasMixedKv = hasSql
        && svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
      // B353: an olap service carries the ClickHouse adapter in arcodio.py, the
      // same facade the kv and queue sides share.
      const hasOlap = svc.uses.some((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
      // B392: vector is carried by arcodio.py too (pgvector over psycopg).
      const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));
      const carries = hasKv || hasQueue || hasRemote || hasBlob || hasMixedKv || hasOlap || hasVector;
      if (hasOlap) {
        const olapUse = svc.uses.find((use) => use.capability === 'olap' || use.capability.endsWith('.olap'))!;
        const olapTables = olapTablesFromTypes(mod.types, olapUseOptions(olapUse.params)).tables;
        if (olapTables.length > 0) emittedOlapTables.set(svc.name, olapTables.map((table) => table.name));
      }
      files.push(
        [join(serviceDir, 'main.py'), pythonMain(mod, svc, bodies, imports, options.guards !== 'off')],
        [join(serviceDir, 'Dockerfile'), pythonDockerfile(carries, hasSql ? dialect : null, hasVector)],
      );
      if (carries) files.push([join(serviceDir, 'arcodio.py'), pythonArcodio(mod, svc)]);
      if (hasSql) files.push([join(serviceDir, 'arcodsql.py'), pythonSqlModule(mod, svc, dialect, serviceEntities.get(svc.name) ?? null)]);
      continue;
    }
    if ((build.service?.language ?? 'node') === 'go') {
      const svc = build.service!;
      const missing = goUnsupported(mod, svc, dialect);
      if (missing.length > 0) {
        throw new BuildError(
          'service ' + svc.name + ' is language: go, but the Go kit does not carry ' + missing.join(', ') +
          ' yet; keep the service in node or wait for the next Go slice',
        );
      }
      const collisions = goPatternCollisions(mod, svc);
      if (collisions.length > 0) {
        throw new BuildError(
          'Go ServeMux would panic on ' + collisions.join('; ') +
          ' — the capture names differ but the patterns are the same; rename one route',
        );
      }
      // Same gate as Python and node: a scaffold/reference build has no bodies.
      const { bodies, helpers } = options.implDir === null
        ? { bodies: {} as Record<string, string>, helpers: [] as string[] }
        : await readGoBodies(implDir, [svc.name], ownServices.length === 1);
      // An operation with no body has no func op<Name> in any file, and the
      // old build shipped a 501 stub with only W050 as a hint (B172): the
      // route answered NotImplemented in production, and the author, who had
      // written the body under another file name, saw a clean build. In impl
      // mode every declared operation must be implemented; --reference and a
      // plain scaffold build still emit stubs for the author to fill.
      // A service with no body at all is the scaffold the plain build writes:
      // it keeps its named 501 stubs. Once at least one body exists the author
      // is implementing, and every route must be reachable.
      if (options.implDir !== null && Object.keys(bodies).length > 0) {
        const missingBodies = goOperationNames(mod, svc).filter((name) => bodies[name] === undefined);
        if (missingBodies.length > 0) {
          throw new BuildError(
            'service ' + svc.name + ' has no Go body for ' + missingBodies.join(', ') + ' — a Go body is the func op<Name>(...) it declares, and impl/ (' +
              implDir + ') declares none for that operation; add it or remove the route',
          );
        }
      }
      for (const op of Object.keys(bodies)) otherBodies.add(op);
      serviceEntities.set(svc.name, entitiesFromBodies(bodies, declaredRecords));
      // The olap tables of this service: the use clause names the shape, and a
      // Go body is not written in the Node call syntax the body scan reads. The
      // safe answer is every record type, exactly as a Node body the scan
      // cannot read is answered; the DDL loop below reuses the same list.
      const olapUse = svc.uses.find((use) => use.capability.replace(/^arcod\.std\./, '') === 'olap');
      const goOlapTables = goOlapBound(svc) && olapUse
        ? olapTablesFromTypes(mod.types, olapUseOptions(olapUse.params)).tables
        : [];
      if (goOlapTables.length > 0) emittedOlapTables.set(svc.name, goOlapTables.map((table) => table.name));
      // B283: the kit carries the same plan the build writes beside it, so a
      // Go service can apply its own tables. The entity set is this service's,
      // read from its bodies above, so a plan cannot claim a table the service
      // never touches.
      const goMigrations = goSqlBound(svc)
        ? migrationPlans(mod, svc, { dialect: dialectNamed(dialect), entities: serviceEntities.get(svc.name) ?? null })
            .flatMap((entry) => entry.plan.migrations)
            .map((migration) => ({ version: migration.version, name: migration.name, checksum: migration.checksum, up: migration.up }))
        : [];
      files.push(
        [join(serviceDir, 'main.go'), goMain(mod, svc, options.guards !== 'off')],
        [join(serviceDir, 'ops.go'), goOps(mod, svc, bodies, helpers)],
        // The facade is part of every Go service: op signatures name
        // *arcodio.IO even when no store is declared.
        [join(serviceDir, 'arcodio', 'arcodio.go'), arcodioSource()],
        // The identity runtime is emitted only for a service that declares
        // `uses auth: identity` (B305): handlers verify bearer tokens by JWKS
        // and pass the actor to the operation body.
        ...(goIdentityBound(svc)
          ? [[join(serviceDir, 'arcodio', 'identity.go'), arcodioIdentitySource()] as [string, string]]
          : []),
        // A bound queue is a second file in the package: a service without one
        // carries no queue code at all.
        ...(goQueueBound(svc)
          ? [[join(serviceDir, 'arcodio', 'queue.go'), arcodioQueueSource(goOutboxActive(svc))] as [string, string]]
          : []),
        // The object store is a third file, emitted only for a service that
        // declares it: a job reads a blob by key instead of carrying the
        // file inside the queue message (B144).
        ...(goBlobBound(svc)
          ? [[join(serviceDir, 'arcodio', 'blob.go'), arcodioBlobSource()] as [string, string]]
          : []),
        // The sql client is a fourth file, emitted only for a service bound
        // to sql (B144): a body reads and writes the same arcod_kv rows a Node
        // or Python service writes. B392: the mysql build speaks the MySQL
        // wire protocol (mysql.go), the postgres build and pgvector keep pg.go.
        ...(goSqlBound(svc) && dialectNamed(dialect).name === 'mysql' && !goVectorBound(svc)
          ? [[join(serviceDir, 'arcodio', 'mysql.go'), arcodioMysqlSource(
              goMigrations,
              svc.name,
              Object.fromEntries(mod.types
                .filter((decl) => decl.type.kind === 'record')
                .map((decl) => [decl.name, decl.name.toLowerCase()])),
              svc.migrations !== 'manual',
              svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))?.alias ?? '',
            )] as [string, string]]
          : (goSqlBound(svc) || goVectorBound(svc)
          ? [[join(serviceDir, 'arcodio', 'pg.go'), arcodioPgSource(
              goMigrations,
              svc.name,
              // A verb may name the record type: the kit resolves it to the
              // table the migration creates (B282).
              Object.fromEntries(mod.types
                .filter((decl) => decl.type.kind === 'record')
                .map((decl) => [decl.name, decl.name.toLowerCase()])),
              // B390: migrations: manual — the operator applies DDL via a Job.
              svc.migrations !== 'manual',
              svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))?.alias ?? '',
            )] as [string, string]]
          : [])),
        // The vector adapter is emitted only for a service bound to vector
        // (B392): pgvector over the pg.go client, same table as Node/Python.
        ...(goVectorBound(svc)
          ? [[join(serviceDir, 'arcodio', 'vector.go'), arcodioVectorSource()] as [string, string]]
          : []),
        // The websocket server is emitted only for a service bound to stream
        // (B392): /ws handshake, topic hub and io.Publish over the same wire.
        ...(goStreamBound(svc)
          ? [[join(serviceDir, 'arcodio', 'stream.go'), arcodioStreamSource(goIdentityBound(svc))] as [string, string]]
          : []),
        // The analytical client is a fifth file, emitted only for a service
        // bound to olap (B275): the table list is the model's, so a Go append
        // is checked against the same columns the generated DDL creates.
        ...(goOlapBound(svc)
          ? [[join(serviceDir, 'arcodio', 'olap.go'), arcodioOlapSource(goOlapTables)] as [string, string]]
          : []),
        // The mail client is a sixth file, emitted only for a service bound
        // to mail (B275): the same SMTP letter the Node runtime writes.
        ...(goMailBound(svc)
          ? [[join(serviceDir, 'arcodio', 'mail.go'), arcodioMailSource()] as [string, string]]
          : []),
        [join(serviceDir, 'go.mod'), goMod(svc)],
        [join(serviceDir, 'Dockerfile'), goDockerfile()],
      );
      continue;
    }
    const service = emitService(mod, {
      reference,
      impl,
      implLib,
      registry: options.registry,
      dialect,
      guards: options.guards,
      // An ssr page is served by the service the ui names; only the first
      // service carries it today, so the page cannot be emitted twice.
      pages: index === 0 ? pages : [],
      service: build.service?.name,
    });
    files.push(
      [join(serviceDir, 'index.mjs'), service],
      [join(serviceDir, 'Dockerfile'), serviceDockerfile()],
    );
  }

  // B396 slice 5a: every resolved `use module` is bundled into the build
  // tree as generated source, its bodies read from the vendored copy.
  const usedModules = resolveUsedModules(exampleDir, mod.uses);
  // A direct buildExample (without a preceding check) must refuse an unlocked
  // or tampered module instead of quietly emitting a service without it.
  if (usedModules.problems.length > 0) {
    const first = usedModules.problems[0]!;
    throw new BuildError('use module ' + first.name + ': ' + first.message + '; ' + first.hint);
  }
  const bundled = await bundleUsedModules(exampleDir, usedModules, {
    reference,
    dialect,
    guards: options.guards,
    registry: options.registry,
    nodeImpl: options.implDir === null ? undefined : async (root, names) => {
      let bodies = await implBodiesFor(root, names);
      let lib = await implLibFor(root);
      // A module body may import a relative helper like the app's impl/: bundle
      // it into the service module before anything is emitted (B397).
      if (bodies || lib) {
        const implRoot = await implDirFor(root);
        const importBundle = implImportBundle(bodies ?? {}, lib, (rel) => {
          try {
            return readFileSync(join(implRoot, rel.slice('impl/'.length)), 'utf8');
          } catch {
            return null;
          }
        });
        if (importBundle.problems.length > 0) {
          const firstProblem = importBundle.problems[0]!;
          throw new BuildError(firstProblem.file + ': ' + firstProblem.message);
        }
        bodies = Object.keys(importBundle.bodies).length > 0 ? importBundle.bodies : undefined;
        lib = importBundle.lib;
      }
      // A vendored module body and its shared lib run with the same sandbox as
      // the app's own impl/: a module cannot smuggle fs/net/process into the
      // bundle (B396, B397).
      if (bodies) {
        for (const [key, source] of Object.entries(bodies)) {
          const violation = sandboxViolation(source);
          if (violation) throw new BuildError('module body ' + key + ' violates the sandbox: ' + violation);
        }
      }
      if (lib) {
        const violation = sandboxViolation(lib);
        if (violation) throw new BuildError('module impl/lib.mjs violates the sandbox: ' + violation);
      }
      // Same contract gate as an app impl/: a module body must export the
      // operation it implements and must not redeclare a runtime name (B397).
      if (bodies || lib) checkImplDeclarations(bodies ?? {}, lib);
      return { bodies, lib };
    },
    pythonBodies: options.implDir === null ? undefined : async (root, names, single) => {
      const out = [];
      const implRoot = await implDirFor(root);
      for (const name of names) out.push(await readPythonBodies(implRoot, [name], single));
      return out;
    },
    goBodies: options.implDir === null ? undefined : async (root, names, single) => {
      const out = [];
      const implRoot = await implDirFor(root);
      for (const name of names) out.push(await readGoBodies(implRoot, [name], single));
      return out;
    },
  });
  for (const [rel, content] of bundled.files) files.push([join(dir, rel), content]);

  if (hasUi) {
    if (customAssets) {
      if (firstUi?.render === 'ssr') {
        throw new BuildError('ui ' + firstUi.name + ' with assets cannot use render: ssr');
      }
      files.push(...(await uiAssetFiles(exampleDir, customAssets, webDir)));
    } else if (webHtml) {
      // The static copy has no service behind it, so the data slot it cannot
      // fill is null — a marker left in a served file would be invalid script.
      files.push([join(webDir, 'index.html'), webHtml.replaceAll('__ARC_SSR_DATA__', 'null')]);
    }
    files.push(
      [join(webDir, 'nginx.conf'), nginxConf(mod)],
      [join(webDir, 'Dockerfile'), webDockerfile()],
    );
  }

  // render: ssr serves the page from the service, so compose needs no nginx
  // sidecar for the first screen.
  const webContainer = hasUi && firstUi?.render !== 'ssr';
  // The tag is computed from the very files written below, so compose derives
  // `up` behaviour from content, not from a timestamp or a cache.
  const revision = imageRevision(files, dir);
  files.push([join(dir, 'docker-compose.yml'), composeYaml(mod, port, webContainer, options.registry, dialect, revision)]);

  // Deterministic prompts are part of the build output: one per operation,
  // each carrying only its own contract and the capability signatures.
  const prompts = buildPrompts(mod);
  const promptDir = join(dir, 'prompts');
  await mkdir(promptDir, { recursive: true });
  for (const task of prompts.tasks) {
    const path = join(promptDir, promptPath(prompts, task));
    files.push([path, task.prompt]);
  }
  const promptManifestJson = JSON.stringify(promptManifest(prompts), null, 2) + '\n';
  files.push([join(promptDir, 'manifest.json'), promptManifestJson]);
  // The loose prompts.json is what `arcod prompts` writes and what scripts
  // read; a build publishes the same manifest, so the wrapper commands cannot
  // lose the file when they rebuild the tree.
  files.push([join(dir, 'prompts.json'), promptManifestJson]);

  // Migrations travel with the build. The service embeds the same plan and
  // applies it on boot, so the .sql artifact beside it is written from the same
  // call: a rebuild cannot leave a stale copy behind and the two cannot
  // disagree. The entity set is the one the bodies prove, so a DTO stays a DTO.
  // Migrations travel with the build. The service embeds the same plan and
  // applies it on boot, so the .sql artifact beside it is written from the same
  // call: a rebuild cannot leave a stale copy behind and the two cannot
  // disagree. The entity set is the one the bodies prove, so a DTO stays a DTO.
  // A module may declare several services, each with its own store: the first
  // keeps the historical migrations/ directory, a later one gets
  // migrations-<key>/ beside it, the same key its build context uses.
  const entities = entitiesFromBodies(impl, declaredRecords);
  for (const [index, svcNode] of mod.services.filter((svc) => !svc.external).entries()) {
    // B141 (issue #75): only a service whose store is SQL has a changelog. A
    // kv service reads and writes its blob in redis, so the plan written for
    // it was dead files: the image never copied them and the service never got
    // a DATABASE_URL to apply them.
    if (!storesSql(svcNode)) continue;
    const migrationDir = join(dir, index === 0 ? 'migrations' : 'migrations-service-' + kebab(svcNode.name));
    // B100.2c: a service with two sql aliases gets a plan per base under
    // migrations/<alias>/; a single-store service keeps the flat directory.
    // B217: the same entity set the service's own emitter used. A python or
    // go service proves its tables from its own bodies; a node service keeps
    // the module-wide set read from impl/*.mjs.
    const svcEntities = serviceEntities.get(svcNode.name) ?? entities;
    for (const { alias, plan } of migrationPlans(mod, svcNode, { dialect: dialectNamed(dialect), entities: svcEntities })) {
      if (plan.migrations.length === 0) continue;
      const target = alias === null ? migrationDir : join(migrationDir, alias);
      await mkdir(target, { recursive: true });
      files.push([join(target, 'changelog.json'), JSON.stringify(plan.migrations, null, 2)]);
      for (const migration of plan.migrations) {
        files.push([join(target, migration.version + '_' + migration.name + '.up.sql'), migration.up]);
        files.push([join(target, migration.version + '_' + migration.name + '.down.sql'), migration.down]);
      }
    }
  }

  // B95.2: the analytical store has its own shape and its own DDL. Every
  // record type of the module is a candidate table (the adapter's map is the
  // same list), so the schema written here is exactly what olapAppend can
  // reach. A service bound to ClickHouse with no record type gets no file.
  const olapInitSql: string[] = [];
  for (const [index, svcNode] of mod.services.filter((svc) => !svc.external).entries()) {
    const olapUse = svcNode.uses.find((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
    if (!olapUse) continue;
    // A Go service's tables were computed where its kit was emitted: the body
    // scan reads Node calls and a Go file would answer an empty list, which
    // would drop the DDL of a table the service writes.
    const only = emittedOlapTables.get(svcNode.name) ?? olapTableNamesFromBodies(impl, declaredRecords, implLib);
    const { tables } = olapTablesFromTypes(mod.types, olapUseOptions(olapUse.params), only);
    if (tables.length === 0) continue;
    const olapDir = join(dir, (index === 0 ? 'clickhouse' : 'clickhouse-service-' + kebab(svcNode.name)));
    await mkdir(olapDir, { recursive: true });
    const ddl = clickhouseSchemaSql(tables);
    files.push([join(olapDir, 'schema.sql'), ddl]);
    olapInitSql.push(ddl);
  }
  // B137: one container reads one init directory, so every service's DDL is
  // collected into a single file the image can execute on first start. Per-
  // service directories stay for `arcod migrate` and for reading by hand.
  if (olapInitSql.length > 0) {
    files.push([join(dir, 'clickhouse', 'initdb', 'schema.sql'), [...new Set(olapInitSql)].join('\n\n')]);
  }

  // Body provenance: which ops have impl bodies, their hashes, and the emit
  // mode. Together with the sandbox check above this makes a body part of the
  // auditable build, not a hidden file next to the model.
  files.push([
    join(dir, 'impl-manifest.json'),
    JSON.stringify(
      {
        mode: impl ? 'impl' : reference ? 'reference' : 'scaffold',
        bodies: implManifest,
      },
      null,
      2,
    ) + '\n',
  ]);

  for (const [path, content] of files) {
    await mkdir(dirname(path), { recursive: true });
    if (Buffer.isBuffer(content)) await writeFile(path, content, { mode: 0o644 });
    else await writeFile(path, content, { encoding: 'utf8', mode: 0o644 });
  }

  // Cloud environments are packaged as a manifest next to the local compose
  // build. The manifest is declarative: nothing is uploaded or called.
  for (const environment of mod.environments) {
    const deploy = environment.deploy;
    if (!deploy) continue;
    const spec = deployProvider(deploy.provider);
    if (!spec) continue;
    if (spec.artifacts === 'manifest') {
      await writeFile(
        join(dir, 'deploy.' + environment.name + '.json'),
        JSON.stringify(deployManifest(mod, environment), null, 2) + '\n',
        { encoding: 'utf8', mode: 0o644 },
      );
      continue;
    }
    if (spec.artifacts === 'k8s' || spec.artifacts === 'helm') {
      const args = literalMap(deploy.args);
      const k8sOptions: K8sOptions = {
        // The manifests belong to this environment: its binds decide the
        // providers, so prod cannot be rendered as the docker view.
        environment: environment.name,
        image: args.image,
        namespace: args.namespace,
        replicas: args.replicas !== undefined ? Number(args.replicas) : undefined,
        host: args.host,
        ingressClass: args.ingressClass,
        dialect,
      };
      const emitted = spec.artifacts === 'helm' ? helmChart(mod, k8sOptions) : k8sManifests(mod, k8sOptions);
      // One environment keeps the plain directory; several get a suffix so
      // their manifests never overwrite each other.
      const base = join(dir, spec.artifacts + (mod.environments.length > 1 ? '-' + environment.name : ''));
      for (const file of emitted) {
        const path = join(base, file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.content, { encoding: 'utf8', mode: 0o644 });
        files.push([path, file.content]);
      }
    }
  }

  // A plugin provider's adapter is a file inside its package, not a dependency
  // of the generated service: copy it in and record where it landed. The
  // service does not import it yet (B11.3b wires the dispatch).
  const pluginEntries: Array<{ provider: string; package: string; source: string; target: string; export?: string }> = [];
  for (const environment of mod.environments) for (const bind of environment.binds) {
    const spec = options.registry?.get(bind.provider);
    const runtime = spec?.runtime;
    if (!spec || !runtime) continue;
    if (pluginEntries.some((entry) => entry.provider === spec.name)) continue;
    const source = join(runtime.dir, runtime.adapter);
    const target = join(dir, 'plugins', spec.name + '.mjs');
    await mkdir(dirname(target), { recursive: true });
    // A declared adapter that is not in the package would only fail when the
    // container starts, far from the manifest that lied; fail the build.
    try {
      await cp(source, target);
    } catch (error) {
      throw new Error(
        'plugin ' + (options.registry?.origin[spec.name] ?? spec.name) + ' declares runtime.adapter ' + runtime.adapter +
        ' but it cannot be read: ' + (error instanceof Error ? error.message : String(error)),
      );
    }
    pluginEntries.push({
      provider: spec.name,
      package: options.registry?.origin[spec.name] ?? '',
      source: runtime.adapter,
      target: join('plugins', spec.name + '.mjs'),
      export: runtime.export,
    });
  }
  if (pluginEntries.length > 0) {
    await writeFile(join(dir, 'plugins.json'), JSON.stringify({ plugins: pluginEntries }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o644,
    });
  }

  // Files a provider imports (a Keycloak realm, for instance) travel with the
  // build, so the compose file only refers to its own directory.
  for (const bind of mod.environments[0]?.binds ?? []) {
    const file = bind.args.import;
    if (!file || file.kind !== 'literal' || typeof file.value !== 'string') continue;
    const name = file.value.split('/').pop()!;
    await cp(join(exampleDir, file.value), join(dir, name));
  }

  // The build writes JavaScript it never parses. A bundle that is not valid
  // JavaScript was published as a success and only died when the container
  // started (B252): the alias export in B249 produced exactly that. `node
  // --check` reads the staged file, so the bytes checked are the bytes the
  // tree publishes; a failure leaves the previous good tree in place.
  const webPrefix = webDir + sep;
  for (const path of [...files.map(([path]) => path), ...pluginEntries.map((entry) => join(dir, entry.target))]) {
    if (!path.endsWith('.mjs') || path.startsWith(webPrefix)) continue;
    const problem = bundleSyntaxProblem(path);
    if (problem) throw new BuildError(relative(dir, path) + ' is not valid JavaScript: ' + problem);
  }
  for (const [path] of files) {
    if (!path.endsWith('.py') || path.startsWith(webPrefix)) continue;
    const problem = pythonSyntaxProblem(path);
    if (problem) throw new BuildError(relative(dir, path) + ' is not valid Python: ' + problem);
  }
  for (const [path] of files) {
    if (!path.endsWith('.go') || path.startsWith(webPrefix)) continue;
    const problem = goSyntaxProblem(path);
    if (problem) throw new BuildError(relative(dir, path) + ' is not valid Go: ' + problem);
  }

  return {
    dir,
    composeFile: join(dir, COMPOSE_BASE),
    port,
    reference,
    dialect,
    // The report names operations, not body paths: the folder is layout, and
    // the CLI prints this list beside the built routes (B147).
    impl: [...new Set([...(impl ? Object.keys(impl).map(implBodyName) : []), ...otherBodies])].sort(),
    files: files.map(([path]) => path),
    plugins: pluginEntries.map((entry) => entry.provider),
    images: [
      localImage(mod, 'service', revision),
      ...(webContainer ? [localImage(mod, 'web', revision)] : []),
    ],
  };
}
