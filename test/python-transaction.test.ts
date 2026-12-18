// B392 slice 2: a Python transactional op opens one transaction on its
// thread-local SQL connection, commits on success and rolls back on an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module ptx @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Order = { id: uuid, state: string }',
  'error Conflict',
  'service Shop : http {',
  '  language: python',
  '  uses store: sql',
  '  effects { allow store.insert }',
  '  contract {',
  '    transactional op place(id: uuid) -> Order {',
  '      route: "POST /v1/orders"',
  '      effects: store.insert',
  '      errors: Conflict',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> mysql }',
].join(String.fromCharCode(10));

const IMPL = [
  'def place(input, io):',
  '    io.insert("Order", {"id": input.get("id"), "state": "new"})',
  '    if input.get("fail"):',
  '        raise ArcError("Conflict")',
  '    return {"id": input.get("id"), "state": "new"}',
  '',
].join(String.fromCharCode(10));

const FAKE = [
  'LOG = []',
  'CONNECTIONS = []',
  'class IntegrityError(Exception):',
  '    pass',
  'class Cursor:',
  '    description = None',
  '    _rows = []',
  '    rowcount = 1',
  '    def execute(self, sql, params=()):',
  '        LOG.append((sql, tuple(params)))',
  '        if sql.lstrip().upper().startswith("SELECT"):',
  '            self.description = [("id",), ("state",)]',
  '            self._rows = []',
  '        else:',
  '            self.description = None',
  '            self._rows = []',
  '    def fetchall(self):',
  '        return self._rows',
  '    def close(self):',
  '        pass',
  'class Connection:',
  '    def cursor(self):',
  '        return Cursor()',
  '    def close(self):',
  '        pass',
  'def connect(**kwargs):',
  '    CONNECTIONS.append(kwargs)',
  '    return Connection()',
  '',
].join(String.fromCharCode(10));

const RUNNER = [
  'import json, os, sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import main, pymysql',
  'ok = main.dispatch("place", {"id": "o1"}, set())',
  'first = [sql.strip().upper() for sql, _ in pymysql.LOG]',
  'error = None',
  'try:',
  '    main.dispatch("place", {"id": "o2", "fail": True}, set())',
  'except main.ArcError as exc:',
  '    error = exc.name',
  'second = [sql.strip().upper() for sql, _ in pymysql.LOG]',
  'print(json.dumps({"ok": ok, "error": error, "first": first, "second": second, "begins": sum(1 for sql in second if sql in ("BEGIN", "START TRANSACTION"))}))',
  '',
].join(String.fromCharCode(10));

test('B392: Python transactional op commits on success and rolls back on error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pytx-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  const implDir = join(dir, 'impl');
  const fakeDir = join(dir, 'fake');
  await mkdir(implDir, { recursive: true });
  await mkdir(fakeDir, { recursive: true });
  await writeFile(join(implDir, 'place.py'), IMPL, 'utf8');
  await writeFile(join(fakeDir, 'pymysql.py'), FAKE, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const mainPy = await readFile(join(serviceDir, 'main.py'), 'utf8');
  assert.match(mainPy, /TRANSACTIONAL = frozenset\(\("place",\)\)/);
  assert.match(mainPy, /IO\.begin\(\)/);
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(serviceDir, 'main.py')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, 'main.py compiles: ' + compiled.stdout + compiled.stderr);
  const script = join(dir, 'runner.py');
  await writeFile(script, RUNNER, 'utf8');
  const run = spawnSync('python3', [script], {
    encoding: 'utf8',
    env: { ...process.env, SERVICE_DIR: serviceDir, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/arcod', ARCod_MIGRATE: '0' },
    timeout: 30000,
  });
  assert.equal(run.status, 0, 'python runner: ' + run.stdout + run.stderr);
  const answer = JSON.parse(run.stdout.trim().split(String.fromCharCode(10)).pop()!);
  assert.equal(answer.ok.state, 'new');
  assert.equal(answer.error, 'Conflict');
  assert.ok(answer.second.includes('START TRANSACTION'), 'a mysql transaction starts: ' + answer.second.join(' '));
  assert.ok(answer.second.includes('COMMIT'), 'success commits');
  assert.ok(answer.second.indexOf('COMMIT') < answer.second.lastIndexOf('ROLLBACK'), 'the failing call rolls back after the first commit');
  assert.equal(answer.begins, 2, 'each transactional call opens one transaction');
});

test('B392: check accepts both Python and Go transactional ops', () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A127'), []);
  const goSpec = SPEC.replace('  language: python', '  language: go');
  assert.deepEqual(check(parse(goSpec, 'main.arc')).filter((d) => d.code === 'A127'), []);
});
