// B361 follow-up: a Python sql+queue service publishes through arcod_outbox,
// not straight to the broker, and starts the relay thread beside the http
// server. The publish row is written in the caller's connection, so an
// explicit transactional op commits the fact and the event together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module poutp @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.queue @1',
  'type Order = { id: uuid, state: string }',
  'service Shop : http {',
  '  language: python',
  '  uses store: sql',
  '  uses events: queue',
  '  effects { allow store.insert, events.publish }',
  '  contract {',
  '    public op send(message: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '      effects: store.insert, events.publish',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> mysql',
  '  bind events -> redis(host: "q", port: 6379)',
  '}',
].join(String.fromCharCode(10));

const IMPL = [
  'def send(input, io):',
  '    io.insert("Order", {"id": "o1", "state": "new"})',
  '    io.publish("orders", {"text": input.get("message")})',
  '    io.publishLater("orders", {"text": input.get("message")}, 30)',
  '    return {"ok": True}',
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
  '        self.description = None',
  '        self._rows = []',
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
  'import main, pymysql',
  'res = main.dispatch("send", {"message": "hi"}, set())',
  'print(json.dumps({"res": res, "log": [[q, list(p)] for q, p in pymysql.LOG]}))',
  '',
].join(String.fromCharCode(10));

test('python sql+queue publish writes an outbox row and starts the relay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyoutp-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  const implDir = join(dir, 'impl');
  const fakeDir = join(dir, 'fake');
  await mkdir(implDir, { recursive: true });
  await mkdir(fakeDir, { recursive: true });
  await writeFile(join(implDir, 'send.py'), IMPL, 'utf8');
  await writeFile(join(fakeDir, 'pymysql.py'), FAKE, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const mainPy = await readFile(join(serviceDir, 'main.py'), 'utf8');
  const arcodioPy = await readFile(join(serviceDir, 'arcodio.py'), 'utf8');
  assert.match(mainPy, /class OutboxIo:/);
  assert.match(mainPy, /IO = OutboxIo\(Io\(SQL, CLIENT\), SQL\)/);
  assert.match(mainPy, /threading\.Thread\(target=outbox_loop, daemon=True\)\.start\(\)/);
  // effects write+publish is wrapped in one transaction like Node outboxOps.
  assert.match(mainPy, /TRANSACTIONAL = frozenset\(\("send",\)\)/);
  assert.match(mainPy, /SQL\.outbox_pending\(20\)/);
  assert.match(arcodioPy, /def publishEnvelope\(self, topic, text\):/);
  for (const name of ['main.py', 'arcodio.py', 'arcodsql.py']) {
    const compiled = spawnSync('python3', ['-m', 'py_compile', join(serviceDir, name)], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, name + ' compiles: ' + compiled.stdout + compiled.stderr);
  }
  const script = join(dir, 'runner.py');
  await writeFile(script, RUNNER, 'utf8');
  const run = spawnSync('python3', [script], {
    encoding: 'utf8',
    env: { ...process.env, SERVICE_DIR: serviceDir, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/arcod', ARCod_MIGRATE: '0' },
    timeout: 30000,
  });
  assert.equal(run.status, 0, 'python runner: ' + run.stdout + run.stderr);
  const answer = JSON.parse(run.stdout.trim().split(String.fromCharCode(10)).pop()!);
  const upper = answer.log.map(([sql]: [string]) => sql.trim().toUpperCase());
  assert.ok(upper.includes('START TRANSACTION'), 'send opens a transaction: ' + JSON.stringify(upper));
  assert.ok(upper.includes('COMMIT'), 'send commits');
  const inserts = answer.log.filter(([sql]: [string]) => sql.startsWith('INSERT INTO arcod_outbox'));
  assert.equal(inserts.length, 2, 'publish and publishLater each write a row: ' + JSON.stringify(answer.log));
  const first = JSON.parse(inserts[0][1][2]);
  assert.deepEqual(first.payload, { text: 'hi' });
  assert.equal(first.attempts, 0);
  assert.match(String(first.id), /^[0-9a-f-]{36}$/);
  assert.notEqual(inserts[0][1][0], first.id, 'the row id and the message id are distinct uuids');
  assert.ok(Number(inserts[1][1][3]) > Date.now() + 25_000, 'publishLater stores the due moment as created_at');
});
