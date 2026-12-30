// B278 (issue #126): one module can be several files. The loader joins them
// into one text and keeps a line table, so `check` still prints a real
// file:line for a diagnostic that points into an included file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadModule, locate, mapLoc, ModuleLoadError, type LoadedModule } from '../src/modules.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

// No backslash escapes in this file: the fixtures are arc source, and a
// doubled newline is easier to read as NL than as an escape in a string.
const NL = String.fromCharCode(10);
const block = (...rows: string[]): string => rows.join(NL) + NL;

function temp(): string {
  return mkdtempSync(join(tmpdir(), 'arcod-module-'));
}

function put(root: string, name: string, text: string): string {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const TYPES = block('module shop @0.1.0 {}', '', 'type Item = { id: string, title: string }');

const API = block(
  'module shop @0.1.0 {}',
  '',
  'service Shop : http {',
  '  contract {',
  '    public op read(id: string) -> Item {',
  '      route: "GET /v1/items/:id"',
  '    }',
  '  }',
  '}',
);

const MAIN = block('module shop @0.1.0 {}', '', 'include "./types.arc"', 'include "./api.arc"');

test('a type from an included file is visible to a service in the entry', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  put(root, 'api.arc', API);
  const entry = put(root, 'main.arc', MAIN);

  const loaded = loadModule(entry, { label: 'main.arc' });
  assert.equal(loaded.files.length, 3, 'entry plus two includes');
  assert.equal(loaded.files[0].file, 'main.arc');
  assert.ok(loaded.files[1].file.endsWith('types.arc'));
  assert.ok(loaded.files[2].file.endsWith('api.arc'));
  const mod = parse(loaded.source, loaded.file);
  assert.deepEqual(mod.includes?.map((i) => i.path), ['./types.arc', './api.arc'], 'parse sees the include lines');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error').map((d) => d.code + ' ' + d.message), []);
});

test('a diagnostic inside an included file names that file and its own line', () => {
  const root = temp();
  put(root, 'types.arc', block('module shop @0.1.0 {}', '', 'type Item = { id: Missing }'));
  put(root, 'api.arc', API);
  const entry = put(root, 'main.arc', MAIN);

  const loaded = loadModule(entry, { label: 'main.arc' });
  const diags = check(parse(loaded.source, loaded.file)).filter((d) => d.severity === 'error');
  assert.equal(diags.length, 1, 'one error: the unknown type');
  const mapped = mapLoc(loaded, diags[0]);
  assert.ok(mapped.file.endsWith('types.arc'), 'the error points at the file that wrote the type');
  assert.equal(mapped.range.line, 3, 'line 3 of types.arc is the type line');
  assert.ok(mapped.message.includes('Missing'), 'the message is unchanged');
});

test('the entry file keeps its own line numbers', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  put(root, 'api.arc', API);
  const entry = put(root, 'main.arc', block(
    'module shop @0.1.0 {}',
    '',
    'include "./types.arc"',
    'include "./api.arc"',
    '',
    'type Broken = { id: Missing }',
  ));

  const loaded = loadModule(entry, { label: 'main.arc' });
  const diags = check(parse(loaded.source, loaded.file)).filter((d) => d.severity === 'error');
  const mapped = mapLoc(loaded, diags[0]);
  assert.equal(mapped.file, 'main.arc');
  assert.equal(mapped.range.line, 6);
});

test('a cycle is an error that names the chain', () => {
  const root = temp();
  put(root, 'b.arc', block('module shop @0.1.0 {}', 'include "./main.arc"'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./b.arc"'));
  assert.throws(() => loadModule(entry, { label: 'main.arc' }), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.ok(error.message.startsWith('include cycle:'), error.message);
    assert.ok(error.message.includes('main.arc'));
    assert.ok(error.message.includes('b.arc'));
    return true;
  });
});

test('an included file that names another module is rejected', () => {
  const root = temp();
  put(root, 'other.arc', block('module other @0.1.0 {}'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./other.arc"'));
  assert.throws(() => loadModule(entry, { label: 'main.arc' }), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.ok(error.message.includes("declares module 'other'"), error.message);
    assert.ok(error.file.endsWith('other.arc'));
    return true;
  });
});

test('a version mismatch is rejected', () => {
  const root = temp();
  put(root, 'v2.arc', block('module shop @0.2.0 {}'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./v2.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError && error.message.includes('version 0.2.0, but the entry declares 0.1.0'),
  );
});

test('a missing include is an error at the include line', () => {
  const root = temp();
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', '', 'include "./gone.arc"'));
  assert.throws(() => loadModule(entry, { label: 'main.arc' }), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.ok(error.message.includes("cannot read included file './gone.arc'"), error.message);
    assert.equal(error.file, 'main.arc');
    assert.equal(error.loc.line, 3);
    return true;
  });
});

test('the same file included twice is joined once', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./types.arc"', 'include "./types.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  assert.equal(loaded.files.length, 2);
  const mod = parse(loaded.source, loaded.file);
  assert.equal(mod.types.length, 1, 'the type is declared once, so check does not report a duplicate');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
});

test('a nested include resolves against the file that wrote it', () => {
  const root = temp();
  put(root, 'sub/leaf.arc', block('module shop @0.1.0 {', '}', '', 'type Leaf = string'));
  put(root, 'sub/mid.arc', block('module shop @0.1.0 {', '}', 'include "./leaf.arc"', '', 'type Mid = Leaf'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {', '}', 'include "./sub/mid.arc"'));

  const loaded = loadModule(entry, { label: 'main.arc' });
  assert.equal(loaded.files.length, 3, 'entry, mid and leaf');
  assert.ok(loaded.files[2].file.endsWith(join('sub', 'leaf.arc')), 'the leaf is its own file');
  const mod = parse(loaded.source, loaded.file);
  // The join follows the text: mid.arc writes its own type after its include,
  // so the declaration order is the order a reader of the files would see.
  assert.deepEqual(mod.types.map((t) => t.name), ['Mid', 'Leaf'], 'both types are declared');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
});

test('an included file may omit the version of the entry', () => {
  const root = temp();
  put(root, 'plain.arc', block('module shop {', '}', 'type Item = string'));
  const entry = put(root, 'main.arc', block('module shop @0.2.0 {', '}', 'include "./plain.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  const mod = parse(loaded.source, loaded.file);
  assert.deepEqual(mod.types.map((t) => t.name), ['Item']);
});
test('include without a quoted path is refused at the line', () => {
  const root = temp();
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {', '}', 'include ./types.arc'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError && error.message.includes('takes a quoted path'),
  );
});

test('the parser records every include with its own line', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {', '}', 'include "./types.arc"', '', 'include "./types.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  const mod = parse(loaded.source, loaded.file);
  assert.deepEqual(mod.includes?.map((i) => i.loc.line), [3, 5]);
});
test('locate maps a line to the file that owns it', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./types.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  const types = loaded.files[1];
  assert.equal(locate(loaded, types.startLine).file, types.file);
  assert.equal(locate(loaded, types.startLine).line, 1);
  assert.equal(locate(loaded, loaded.files[0].startLine).file, 'main.arc');
});

test('an included file without a module header is rejected', () => {
  const root = temp();
  put(root, 'frag.arc', block('type Item = string'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./frag.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError && error.message.includes('must start with `module'),
  );
});

test('a lex error in an included file keeps its own file, line and column', () => {
  const root = temp();
  put(root, 'bad.arc', block('module shop @0.1.0 {}', 'type Item = "unterminated'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./bad.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError
      && error.message.includes('unterminated string')
      && error.file.endsWith('bad.arc')
      && error.loc.line === 2,
  );
});

test('a module header without a name is rejected at the module keyword', () => {
  const root = temp();
  put(root, 'noname.arc', block('module @0.1.0 {}'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./noname.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError
      && error.message.includes('expected a module name after `module`')
      && error.file.endsWith('noname.arc'),
  );
});

test('a dotted module name in an included file matches the dotted entry', () => {
  const root = temp();
  put(root, 'types.arc', block('module shared.orders @0.1.0 {}', '', 'type Item = { id: string }'));
  const entry = put(root, 'main.arc', block('module shared.orders @0.1.0 {}', '', 'include "./types.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  const mod = parse(loaded.source, loaded.file);
  assert.deepEqual(mod.types.map((type) => type.name), ['Item']);
});

test('a module header without an opening brace is rejected', () => {
  const root = temp();
  put(root, 'noopen.arc', block('module shop @0.1.0'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./noopen.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError && error.message.includes('expected `{` after the module name'),
  );
});

test('a module header without a closing brace reports a missing `}`', () => {
  const root = temp();
  put(root, 'noclose.arc', block('module shop @0.1.0 {'));
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./noclose.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError && error.message.includes('missing closing `}`'),
  );
});

test('the default label is the entry path as given', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./types.arc"'));
  const loaded = loadModule(entry);
  assert.equal(loaded.file, entry, 'no label option keeps the path the caller passed');
  assert.equal(loaded.files[0].file, entry);
  assert.ok(loaded.files[1].file.endsWith('types.arc'));
});

test('an empty included file is refused at 1:1, not as a read failure', () => {
  const root = temp();
  put(root, 'empty.arc', '');
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./empty.arc"'));
  assert.throws(
    () => loadModule(entry, { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError
      && error.message.includes('must start with `module')
      && error.file.endsWith('empty.arc')
      && error.loc.line === 1
      && error.loc.col === 1
      && error.loc.offset === 0,
  );
});

test('an unreadable entry is reported with its label and 1:1', () => {
  const root = temp();
  const missing = join(root, 'missing.arc');
  assert.throws(
    () => loadModule(missing, { label: 'missing.arc' }),
    (error: unknown) => error instanceof ModuleLoadError
      && error.message === 'cannot read missing.arc'
      && error.file === 'missing.arc'
      && error.loc.line === 1
      && error.loc.col === 1,
  );
});

test('files without a trailing newline still keep their line table', () => {
  const root = temp();
  put(root, 'types.arc', ['module shop @0.1.0 {}', 'type Item = { id: string }'].join(NL));
  const entry = put(root, 'main.arc', ['module shop @0.1.0 {}', 'include "./types.arc"'].join(NL));
  const loaded = loadModule(entry, { label: 'main.arc' });
  assert.ok(loaded.source.endsWith(NL), 'the joined source ends with a newline');
  const types = loaded.files[1];
  assert.equal(types.startLine, 3, 'the include sits on the entry line after its own lines');
  assert.equal(types.lineCount, 2);
  const mod = parse(loaded.source, loaded.file);
  assert.deepEqual(mod.types.map((type) => type.name), ['Item']);
});

test('a cycle through a file outside the entry directory names it by basename', () => {
  const root = temp();
  // The entry directory is temp(), so the sibling must sit next to it.
  const mainDir = join(root, 'main');
  const otherDir = join(root, 'elsewhere');
  mkdirSync(mainDir);
  mkdirSync(otherDir);
  put(mainDir, 'main.arc', block('module shop @0.1.0 {}', 'include "../elsewhere/b.arc"'));
  put(otherDir, 'b.arc', block('module shop @0.1.0 {}', 'include "../main/main.arc"'));
  assert.throws(
    () => loadModule(join(mainDir, 'main.arc'), { label: 'main.arc' }),
    (error: unknown) => error instanceof ModuleLoadError
      && error.message.includes('include cycle: main.arc -> b.arc -> main.arc'),
  );
});

test('mapLoc clamps a range that ends in another file to the start line', () => {
  const root = temp();
  put(root, 'types.arc', TYPES);
  put(root, 'api.arc', API);
  const entry = put(root, 'main.arc', block('module shop @0.1.0 {}', 'include "./types.arc"', 'include "./api.arc"'));
  const loaded = loadModule(entry, { label: 'main.arc' });
  const types = loaded.files[1];
  const api = loaded.files[2];
  const mapped = mapLoc(loaded, {
    code: 'A000',
    severity: 'error',
    file: 'main.arc',
    message: 'spans two files',
    range: { line: types.startLine + 1, col: 1, endLine: api.startLine, endCol: 1 },
  } as Parameters<typeof mapLoc>[1]);
  assert.equal(mapped.file, types.file);
  assert.equal(mapped.range.line, 2, 'line within the included file');
  assert.equal(mapped.range.endLine, mapped.range.line, 'end line in another file falls back to the start line');
});

test('locate falls back to the entry file for an empty line table', () => {
  const loaded: LoadedModule = { source: '', file: 'main.arc', files: [], includes: [] };
  assert.deepEqual(locate(loaded, 7), { file: 'main.arc', line: 7 });
});
