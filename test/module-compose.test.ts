// B278 (issue #126): a project is one module, but the module can be several
// files. This test drives the CLI on a module split into entry, types and
// service: `check` is clean, the diagnostic of a broken include names the file
// that wrote it, and `build --reference` produces one runnable service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const NL = String.fromCharCode(10);
const block = (...rows: string[]): string => rows.join(NL) + NL;
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

interface Result {
  out: string;
  code: number;
}

function arcod(args: string[], cwd = repoRoot): Result {
  const run = spawnSync(process.execPath, [join(repoRoot, 'bin', 'arcod.mjs'), ...args], { cwd, encoding: 'utf8' });
  return { out: (run.stdout ?? '') + (run.stderr ?? ''), code: run.status ?? 1 };
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'arcod-compose-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const TYPES = block('module shop @0.1.0 {', '}', '', 'type Item = { id: string, title: string }');

const API = block(
  'module shop @0.1.0 {',
  '}',
  '',
  'service Shop : http {',
  '  contract {',
  '    public op create(title: string) -> Item {',
  '      route: "POST /v1/items"',
  '    }',
  '',
  '    public op read(id: string) -> Item {',
  '      route: "GET /v1/items/:id"',
  '    }',
  '  }',
  '}',
);

const MAIN = block('module shop @0.1.0 {', '}', '', 'include "./types.arc"', 'include "./api.arc"');

test('check is clean on a module split into three files', () => {
  const root = project({ 'main.arc': MAIN, 'types.arc': TYPES, 'api.arc': API });
  const result = arcod(['check', root]);
  assert.equal(result.code, 0, result.out);
  assert.ok(!result.out.includes('  error  '), result.out);
});

test('a diagnostic in an included file names that file and line', () => {
  const root = project({
    'main.arc': MAIN,
    'types.arc': block('module shop @0.1.0 {', '}', '', 'type Item = { id: Missing }'),
    'api.arc': API,
  });
  const result = arcod(['check', root]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /types\.arc:4:19  error  A088  unknown type Missing/, result.out);
});

test('build --reference of the split module writes one service with both routes', () => {
  const root = project({ 'main.arc': MAIN, 'types.arc': TYPES, 'api.arc': API });
  const result = arcod(['build', root, '--reference']);
  assert.equal(result.code, 0, result.out);
  const service = join(root, '.arcod', 'build', 'service', 'index.mjs');
  assert.ok(existsSync(service), 'the build wrote service/index.mjs');
  const code = readFileSync(service, 'utf8');
  assert.ok(code.includes('/v1/items'), 'the POST route is in the service');
  assert.ok(code.includes('/v1/items/:id'), 'the GET route is in the service');
  assert.ok(existsSync(join(root, '.arcod', 'build', 'service', 'Dockerfile')), 'the service is deployable');
});

test('a cycle stops check with the chain in the message', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', 'include "./a.arc"'),
    'a.arc': block('module shop @0.1.0 {', '}', 'include "./main.arc"'),
  });
  const result = arcod(['check', root]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /include cycle/, result.out);
  assert.match(result.out, /a\.arc:3:1  error  include  include cycle: main\.arc -> a\.arc -> main\.arc/, result.out);
});

test('fmt keeps the include lines as written', () => {
  const root = project({ 'main.arc': MAIN, 'types.arc': TYPES, 'api.arc': API });
  const result = arcod(['fmt', root, '--check']);
  assert.equal(result.code, 0, result.out);
});

const SQL_A = block(
  'module shop {',
  '}',
  '',
  'use capability arcod.std.sql @1',
  '',
  'type Item = { id: string, title: string }',
  '',
  'error Conflict',
  '',
  'service A : http {',
  '  uses store: sql',
  '  effects { allow store.insert, store.set }',
  '  rules { unique Item.title }',
  '  contract {',
  '    public op create(title: string) -> Item { route: "POST /v1/a" }',
  '  }',
  '}',
);

const SQL_B = block(
  'module shop {',
  '}',
  '',
  'use capability arcod.std.sql @1',
  '',
  'service B : http {',
  '  uses store: sql',
  '  effects { allow store.insert, store.set }',
  '  contract {',
  '    public op create(title: string) -> Item { route: "POST /v1/b" }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> mysql(host: "db")',
  '  deploy docker',
  '}',
);

test('two sql services from different files that disagree on a table get A141 in the file that wrote the second', () => {
  const root = project({
    'main.arc': block('module shop {', '}', '', 'include "./a.arc"', 'include "./b.arc"'),
    'a.arc': SQL_A,
    'b.arc': SQL_B,
  });
  const result = arcod(['check', root]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /b\.arc:\d+:\d+  error  A141  table item is created by both A and B/, result.out);
  assert.equal(result.out.includes('main.arc:') && /main\.arc:\d+:\d+  error/.test(result.out), false, 'the error is not blamed on the entry');
});
test('an unknown module in an included file is refused', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', 'include "./part.arc"'),
    'part.arc': block('module other @0.1.0 {', '}'),
  });
  const result = arcod(['check', root]);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /declares module 'other'/, result.out);
});
test('fmt --check on a module reads every file, not just the entry', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', '', 'include "./b.arc"'),
    'b.arc': block('module shop @0.1.0 {', '}', '', '', 'service   X : http {', '}'),
  });
  const result = arcod(['fmt', '--check', 'main.arc'], root);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /main\.arc: ok/, result.out);
  assert.match(result.out, /b\.arc: not formatted/, result.out);
  const json = JSON.parse(arcod(['fmt', '--check', '--json', 'main.arc'], root).out);
  assert.equal(json.ok, false);
  assert.equal(json.files.length, 2, 'the verdict names both files');
  assert.equal(json.changed, 1);
});

test('fmt --write on a module rewrites the included file too', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', '', 'include "./b.arc"'),
    'b.arc': block('module shop @0.1.0 {', '}', '', '', 'service   X : http {', '}'),
  });
  const wrote = arcod(['fmt', '--write', 'main.arc'], root);
  assert.equal(wrote.code, 0, wrote.out);
  assert.equal(readFileSync(join(root, 'b.arc'), 'utf8'), block('module shop @0.1.0 {', '}', '', 'service X : http {', '}'));
  const again = JSON.parse(arcod(['fmt', '--check', '--json', 'main.arc'], root).out);
  assert.equal(again.ok, true);
  assert.equal(again.files.length, 2);
  assert.deepEqual(again.files.map((item: { status: string }) => item.status), ['ok', 'ok']);
});
test('fmt --to refuses a module: migrating the entry alone would break the version', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', '', 'include "./b.arc"'),
    'b.arc': block('module shop @0.1.0 {', '}'),
  });
  const before = readFileSync(join(root, 'main.arc'), 'utf8');
  const result = arcod(['fmt', 'main.arc', '--to', '0.2.0', '--write'], root);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /fmt --to migrates one file/, result.out);
  assert.match(result.out, /b\.arc/, 'the refusal names the include');
  assert.equal(readFileSync(join(root, 'main.arc'), 'utf8'), before, 'nothing is written');
});

test('fmt --to on a module answers the same refusal as JSON in check and write mode', () => {
  const root = project({
    'main.arc': block('module shop @0.1.0 {', '}', '', 'include "./b.arc"'),
    'b.arc': block('module shop @0.1.0 {', '}'),
  });
  const before = readFileSync(join(root, 'main.arc'), 'utf8');
  for (const mode of ['--check', '--write']) {
    const result = arcod(['fmt', 'main.arc', '--to', '0.2.0', mode, '--json'], root);
    assert.equal(result.code, 1, result.out);
    const report = JSON.parse(result.out);
    assert.equal(report.mode, mode === '--write' ? 'write' : 'check');
    assert.equal(report.ok, false);
    assert.equal(report.changed, 0);
    assert.equal(report.failed, 1);
    assert.equal(report.files.length, 1);
    assert.equal(report.files[0].file, 'main.arc');
    assert.equal(report.files[0].status, 'failed');
    assert.match(report.files[0].error, /fmt --to migrates one file/);
    assert.equal(readFileSync(join(root, 'main.arc'), 'utf8'), before, 'nothing is written');
  }
});
