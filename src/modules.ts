// Module composition (B278): `include "./file.arc"` at the top level.
//
// The compiler parses one text with one token stream, and every diagnostic is
// `file:line:col`. Rather than teach the parser to splice ASTs (every `loc`
// would then need a file), the loader builds one source text plus a line
// table: the entry file keeps its text untouched, each included file is
// appended with its `module ... { ... }` header blanked out (spaces, newlines
// kept), so the line numbers inside that file stay exactly the ones on disk.
// `locate` maps a concatenated line back to its file and local line.

import { readFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { LexError, lex, type Token } from './lexer.ts';
import type { Loc } from './ast.ts';

export interface ModuleFile {
  /** Path as diagnostics print it. */
  file: string;
  /** First line of this file in the concatenated source (1-based). */
  startLine: number;
  /** Lines this file contributes. */
  lineCount: number;
}

export interface IncludeRef {
  /** File that wrote the `include`. */
  from: string;
  /** Path as written in the source. */
  request: string;
  /** Resolved absolute path. */
  to: string;
  line: number;
  col: number;
}

export interface LoadedModule {
  /** Concatenated source to hand to parse(). */
  source: string;
  /** Entry file label. */
  file: string;
  /** Ordered line table: entry first, then includes in text order. */
  files: ModuleFile[];
  includes: IncludeRef[];
}

export class ModuleLoadError extends Error {
  file: string;
  loc: Loc;

  constructor(message: string, file: string, loc: Loc) {
    super(message);
    this.name = 'ModuleLoadError';
    this.file = file;
    this.loc = loc;
  }
}

export interface LoaderOptions {
  /** Test seam: read a file by absolute path. */
  read?: (path: string) => string;
  /** Label for the entry file in diagnostics (defaults to the path as given). */
  label?: string;
}

interface Header {
  name: string;
  version?: string;
  start: number;
  end: number;
  line: number;
  col: number;
}

interface Scanned {
  header: Header;
  includes: Array<{ request: string; start: number; end: number; line: number; col: number }>;
}

const KEYWORD = 6;

function at(text: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, col: offset - lineStart + 1 };
}

function blank(text: string, start: number, end: number): string {
  let out = text.slice(0, start);
  for (let i = start; i < end && i < text.length; i++) out += text[i] === '\n' ? '\n' : ' ';
  return out + text.slice(end);
}

function locAt(text: string, start: number, end: number, width: number): Loc {
  const point = at(text, start);
  return { line: point.line, col: point.col, endLine: point.line, endCol: point.col + width, offset: start, end };
}

function scan(text: string, file: string): Scanned {
  let tokens: Token[];
  try {
    tokens = lex(text);
  } catch (error) {
    if (error instanceof LexError) {
      throw new ModuleLoadError(error.message, file, {
        line: error.line,
        col: error.col,
        endLine: error.line,
        endCol: error.col + 1,
        offset: error.offset,
        end: error.offset + 1,
      });
    }
    throw error;
  }

  const first = tokens.find((t) => t.kind !== 'eof');
  if (!first || first.kind !== 'ident' || first.value !== 'module') {
    const where = first ? at(text, first.offset) : { line: 1, col: 1 };
    const offset = first?.offset ?? 0;
    throw new ModuleLoadError(
      'an included file must start with `module <name> { ... }`: the include joins text, so every file names the module it belongs to',
      file,
      { line: where.line, col: where.col, endLine: where.line, endCol: where.col + 6, offset, end: offset + 1 },
    );
  }

  let i = tokens.indexOf(first) + 1;
  const nameToken = tokens[i];
  if (!nameToken || nameToken.kind !== 'ident') {
    throw new ModuleLoadError('expected a module name after `module`', file, locAt(text, first.offset, first.end, KEYWORD));
  }
  // B396: module names may be dotted (`module shared.orders @1.2.0`).
  let name = nameToken.value;
  i++;
  while (tokens[i]?.kind === 'punct' && tokens[i]?.value === '.' && tokens[i + 1]?.kind === 'ident') {
    name += '.' + tokens[i + 1].value;
    i += 2;
  }
  let version: string | undefined;
  if (tokens[i]?.kind === 'version') {
    version = tokens[i].value;
    i++;
  }
  const open = tokens[i];
  if (!open || open.kind !== 'punct' || open.value !== '{') {
    throw new ModuleLoadError('expected `{` after the module name', file, locAt(text, nameToken.offset, nameToken.end, nameToken.value.length));
  }

  let depth = 0;
  let close: Token | undefined;
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.kind !== 'punct') continue;
    if (t.value === '{') depth++;
    else if (t.value === '}') {
      depth--;
      if (depth === 0) {
        close = t;
        break;
      }
    }
  }
  if (!close) {
    throw new ModuleLoadError('unexpected end of file: missing closing `}` for the module header', file, locAt(text, first.offset, first.end, KEYWORD));
  }

  const includes: Scanned['includes'] = [];
  depth = 0;
  for (let j = tokens.indexOf(close) + 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.kind === 'eof') break;
    if (t.kind === 'punct' && t.value === '{') {
      depth++;
      continue;
    }
    if (t.kind === 'punct' && t.value === '}') {
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (t.kind === 'ident' && t.value === 'include') {
      const target = tokens[j + 1];
      if (!target || target.kind !== 'string') {
        throw new ModuleLoadError('`include` takes a quoted path, for example include "./billing.arc"', file, locAt(text, t.offset, t.end, KEYWORD + 1));
      }
      includes.push({ request: target.value, start: t.offset, end: target.end, line: t.line, col: t.col });
      j++;
    }
  }

  return {
    header: { name, version, start: first.offset, end: close.end, line: first.line, col: first.col },
    includes,
  };
}

export function loadModule(entry: string, options: LoaderOptions = {}): LoadedModule {
  const read = options.read ?? ((path: string) => readFileSync(path, 'utf8'));
  const root = resolve(entry);
  const entryLabel = options.label ?? entry;
  const seen = new Set<string>([root]);
  const order: Array<{ label: string; text: string }> = [];
  const includes: IncludeRef[] = [];
  let rootName: string | undefined;
  let rootVersion: string | undefined;

  const visit = (
    path: string,
    label: string,
    stack: string[],
    via?: { file: string; line: number; col: number; request: string },
  ): void => {
    let text: string;
    try {
      text = read(path);
    } catch {
      if (!via) {
        throw new ModuleLoadError(`cannot read ${label}`, label, { line: 1, col: 1, endLine: 1, endCol: 2, offset: 0, end: 1 });
      }
      throw new ModuleLoadError(`cannot read included file '${via.request}' (${path})`, via.file, {
        line: via.line,
        col: via.col,
        endLine: via.line,
        endCol: via.col + 7,
        offset: 0,
        end: 1,
      });
    }

    const scanned = scan(text, label);
    if (rootName === undefined) {
      rootName = scanned.header.name;
      rootVersion = scanned.header.version;
    } else {
      if (scanned.header.name !== rootName) {
        throw new ModuleLoadError(
          `included file declares module '${scanned.header.name}', but the entry declares '${rootName}': every included file joins the same module`,
          label,
          locAt(text, scanned.header.start, scanned.header.end, KEYWORD),
        );
      }
      if (scanned.header.version && rootVersion && scanned.header.version !== rootVersion) {
        throw new ModuleLoadError(
          `included file declares version ${scanned.header.version}, but the entry declares ${rootVersion}: the include shares one version`,
          label,
          locAt(text, scanned.header.start, scanned.header.end, KEYWORD),
        );
      }
    }

    // Blank the header of every file but the entry: parse() accepts exactly one
    // `module` header, and blanking keeps this file's line numbers intact.
    const isEntry = stack.length === 1;
    const body = isEntry ? text : blank(text, scanned.header.start, scanned.header.end);
    order.push({ label, text: body });

    for (const inc of scanned.includes) {
      const target = resolve(dirname(path), inc.request);
      includes.push({ from: label, request: inc.request, to: target, line: inc.line, col: inc.col });
      if (stack.includes(target)) {
        const rootDir = dirname(root);
        const chain = [...stack.slice(stack.indexOf(target)), target]
          .map((p) => {
            if (p === root) return entryLabel;
            const rel = relative(rootDir, p);
            return rel.startsWith('..') ? basename(p) : rel;
          })
          .join(' -> ');
        throw new ModuleLoadError(`include cycle: ${chain}`, label, {
          line: inc.line,
          col: inc.col,
          endLine: inc.line,
          endCol: inc.col + 7,
          offset: inc.start,
          end: inc.end,
        });
      }
      if (seen.has(target)) continue;
      seen.add(target);
      visit(target, target === root ? entryLabel : target, [...stack, target], {
        file: label,
        line: inc.line,
        col: inc.col,
        request: inc.request,
      });
    }
  };

  visit(root, entryLabel, [root]);

  let source = '';
  const files: ModuleFile[] = [];
  for (const item of order) {
    const startLine = source === '' ? 1 : source.split('\n').length - 1 + 1;
    const withNewline = item.text.endsWith('\n') ? item.text : item.text + '\n';
    const lineCount = withNewline.split('\n').length - 1;
    files.push({ file: item.label, startLine, lineCount });
    source += withNewline;
  }

  return { source, file: entryLabel, files, includes };
}

/** Which file, and which local line, a concatenated line came from. */
export function locate(loaded: LoadedModule, line: number): { file: string; line: number } {
  let found = loaded.files[0];
  for (const f of loaded.files) {
    if (line >= f.startLine) found = f;
    else break;
  }
  if (!found) return { file: loaded.file, line };
  return { file: found.file, line: line - found.startLine + 1 };
}

/** Rewrite a diagnostic range from concatenated lines to the file it belongs to. */
export function mapLoc<T extends { file: string; range: { line: number; endLine: number } }>(loaded: LoadedModule, diag: T): T {
  const start = locate(loaded, diag.range.line);
  const end = locate(loaded, diag.range.endLine);
  return {
    ...diag,
    file: start.file,
    range: { ...diag.range, line: start.line, endLine: end.file === start.file ? end.line : start.line },
  };
}
