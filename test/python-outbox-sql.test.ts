// B361 follow-up: the Python sql client carries the transactional outbox that
// Node relays. outbox_append writes a row in the open transaction (a future
// due_at parks a delayed publish), outbox_pending selects only due unpublished
// rows, and outbox_mark stamps published_at.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module pout @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Order = { id: uuid, state: string }',
  'service Shop : http {',
  '  language: python',
  '  uses store: sql',
  '  contract {',
  '    public op place(id: uuid) -> Order {',
  '      route: "POST /v1/orders"',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> mysql }',
].join(String.fromCharCode(10));

const IMPL = [
  'def place(input, io):',
  '    return {"id": input.get("id"), "state": "new"}',
  '',
].join(String.fromCharCode(10));

const FAKE = [
  'LOG = []',
  'class IntegrityError(Exception):',
  '    pass',
  'class Cursor:',
  '    description = None',
  '    rowcount = 1',
  '    _rows = []',
  '    def execute(self, sql, params=()):',
  '        LOG.append((sql, tuple(params)))',
  '        if "FROM arcod_outbox" in sql:',
  '            self.description = [("id",), ("topic",), ("payload",)]',
  '            self._rows = [("m1", "orders", "{\\"payload\\":\\"hi\\"}")]',
  '        elif sql.lstrip().upper().startswith("SELECT"):',
  '            self.description = [("ok",)]',
  '            self._rows = [(1,)]',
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
  '    return Connection()',
  '',
].join(String.fromCharCode(10));

const RUNNER = [
  'import json, os, sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import arcodsql, pymysql',
  'sql = arcodsql.connect()',
  'sql.begin()',
  'sql.outbox_append("m1", "orders", \'{"payload":"hi"}\')',
  'sql.outbox_append("m2", "orders", \'{"payload":"later"}\', 1234567890)',
  'sql.commit()',
  'rows = sql.outbox_pending(5)',
  'sql.outbox_mark("m1")',
  'print(json.dumps({"rows": rows, "log": [[q, list(p)] for q, p in pymysql.LOG]}))',
  '',
].join(String.fromCharCode(10));

test('python sql client writes, reads and marks outbox rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyoutbox-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  const implDir = join(dir, 'impl');
  const fakeDir = join(dir, 'fake');
  await mkdir(implDir, { recursive: true });
  await mkdir(fakeDir, { recursive: true });
  await writeFile(join(implDir, 'place.py'), IMPL, 'utf8');
  await writeFile(join(fakeDir, 'pymysql.py'), FAKE, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(serviceDir, 'arcodsql.py')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, 'arcodsql.py compiles: ' + compiled.stdout + compiled.stderr);
  const script = join(dir, 'runner.py');
  await writeFile(script, RUNNER, 'utf8');
  const run = spawnSync('python3', [script], {
    encoding: 'utf8',
    env: { ...process.env, SERVICE_DIR: serviceDir, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/arcod', ARCod_MIGRATE: '0' },
    timeout: 30000,
  });
  assert.equal(run.status, 0, 'python runner: ' + run.stdout + run.stderr);
  const answer = JSON.parse(run.stdout.trim().split(String.fromCharCode(10)).pop()!);
  const upper = answer.log.map(([sql]: [string, unknown[]]) => sql.trim().toUpperCase());
  assert.ok(upper.includes('START TRANSACTION'));
  assert.ok(upper.includes('COMMIT'));
  const inserts = answer.log.filter(([sql]: [string]) => sql.startsWith('INSERT INTO arcod_outbox'));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0][1][0], 'm1');
  assert.equal(inserts[0][1][1], 'orders');
  assert.equal(inserts[0][1][2], '{"payload":"hi"}');
  assert.ok(Number(inserts[0][1][3]) > 1_600_000_000_000, 'created_at is a millisecond clock');
  assert.equal(inserts[1][1][3], 1234567890, 'a future due_at is kept as created_at');
  const pending = answer.log.find(([sql]: [string]) => sql.startsWith('SELECT id, topic, payload FROM arcod_outbox'));
  assert.ok(pending, 'pending query logged');
  assert.equal(pending[1][1], 5);
  assert.ok(Number(pending[1][0]) > 1_600_000_000_000, 'pending compares against now');
  assert.deepEqual(answer.rows, [{ id: 'm1', topic: 'orders', payload: '{"payload":"hi"}' }]);
  const mark = answer.log.find(([sql]: [string]) => sql.startsWith('UPDATE arcod_outbox'));
  assert.ok(mark, 'mark query logged');
  assert.equal(mark[1][1], 'm1');
});
