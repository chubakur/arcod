// B203 live half: a Python service with sql AND kv in one process. The io
// routing is proven without a database in test/python-sql-kv.test.ts; this file
// proves the two stores through the wire — a row lands in Postgres/MySQL, a
// counter lands in Redis, and both are still there after the process restarts.
// Skipped unless both ARCOD_LIVE_DB (postgres:// or mysql://) and
// ARCOD_LIVE_REDIS (redis://host:port/db) point at servers; the CI job
// `live-db` supplies both, so a host without docker stays green.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const LIVE_DB = process.env.ARCOD_LIVE_DB ?? '';
const LIVE_REDIS = process.env.ARCOD_LIVE_REDIS ?? '';
const SKIP = LIVE_DB === '' || LIVE_REDIS === ''
  ? 'ARCOD_LIVE_DB and ARCOD_LIVE_REDIS are required'
  : false;

function dialectOf(url: string): 'postgres' | 'mysql' {
  const scheme = url.slice(0, url.indexOf(':'));
  if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres';
  if (scheme === 'mysql') return 'mysql';
  throw new Error('ARCOD_LIVE_DB must start with postgres:// or mysql://');
}

function spec(dialect: 'postgres' | 'mysql'): string {
  return [
    'module pysqlkvlive @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.kv @1',
    'use capability arcod.std.ids @1',
    'type Task = { id: string, title: string }',
    'error NotFound',
    'service Auditor : http {',
    '  language: python',
    '  uses store: sql',
    '  uses counters: kv',
    '  uses uuid: ids',
    '  effects {',
    '    allow store.insert, store.fetch, counters.counter, uuid.new',
    '  }',
    '  contract {',
    '    public op record(title: string) -> { id: string } {',
    '      route: "POST /v1/tasks"',
    '      effects: store.insert, counters.counter, uuid.new',
    '    }',
    '    public op read(id: string) -> { id: string, title: string, count: int } {',
    '      route: "GET /v1/tasks/:id"',
    '      effects: store.fetch, counters.counter',
    '      errors: NotFound',
    '    }',
    '  }',
    '}',
    'environment live {',
    '  bind store -> ' + dialect,
    '  bind counters -> redis',
    '  bind uuid -> local',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
}

const RECORD_BODY = [
  'def record(input, io):',
  '    task_id = io.new()',
  '    io.sql.insert("Task", {"id": task_id, "title": input.get("title")})',
  '    io.kv.counter("tasks")',
  '    return {"id": task_id}',
].join(String.fromCharCode(10));

const READ_BODY = [
  'def read(input, io):',
  '    row = io.sql.fetch("Task", input.get("id"))',
  '    if row is None:',
  '        raise ArcError("NotFound")',
  // A counter lives at the raw key, not in the msg: record namespace (B174):
  // INCRBY by 0 reads it back without moving it.
  '    counter = io.kv.counter("tasks", 0)',
  '    return {"id": row["id"], "title": row["title"], "count": int(counter or 0)}',
].join(String.fromCharCode(10));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
      probe.close();
    });
  });
}

interface Running {
  base: string;
  child: ChildProcess;
  log: () => string;
  stop: () => Promise<void>;
}

// The generated service reports 503 "sql down" for any failure inside the
// probe, so the live test asks each store first and the CI log names the one
// that is actually ill.
function preflight(serviceDir: string): void {
  const script = "import sys\nsys.path.insert(0, sys.argv[1])\nimport arcodsql\nclient = arcodsql.connect()\nclient.ping()\nprint('sql ok')\nimport arcodio\nkv = arcodio.connect()\nkv.ping()\nprint('kv ok')";
  const run = spawnSync('python3', ['-c', script, serviceDir], {
    env: { ...process.env, DATABASE_URL: LIVE_DB, KV_URL: LIVE_REDIS },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, 'preflight failed: ' + (run.stdout || '') + (run.stderr || ''));
}

async function start(dir: string, port: number): Promise<Running> {
  const child = spawn('python3', ['main.py'], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: LIVE_DB,
      KV_URL: LIVE_REDIS,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 20000;
  let healthy = false;
  let health = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('python service exited: ' + log.join('').slice(-2000));
    try {
      const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
      health = response.status + ' ' + (await response.text());
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!healthy) {
    child.kill('SIGKILL');
    throw new Error('the python service never became healthy: ' + health + String.fromCharCode(10) + log.join('').slice(-3000));
  }
  return {
    base,
    child,
    // /healthz retries fill the buffer and would push the one traceback out of
    // the slice; the test only needs what is not the probe.
    log: () => log.join('').split(String.fromCharCode(10)).filter((line) => !line.includes('/healthz')).join(String.fromCharCode(10)).slice(-4000),
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 100));
    },
  };
}

test('python sql + kv: a row and a counter survive a restart (B203)', { skip: SKIP }, async () => {
  const dialect = dialectOf(LIVE_DB);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysqlkv-live-'));
  const impl = join(dir, 'impl');
  await mkdir(impl, { recursive: true });
  await writeFile(join(impl, 'record.py'), RECORD_BODY, 'utf8');
  await writeFile(join(impl, 'read.py'), READ_BODY, 'utf8');
  const built = await buildExample(parse(spec(dialect), 'main.arc'), dir, { implDir: impl });
  const serviceDir = join(built.dir, 'service');
  preflight(serviceDir);
  const port = await freePort();

  let running = await start(serviceDir, port);
  let id = '';
  let count = 0;
  try {
    for (const title of ['first', 'second']) {
      const created = await fetch(running.base + '/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      // The third argument of assert.equal is evaluated eagerly, and reading
      // the body there consumed it before json() (B203 CI). Read only on a
      // failure, then parse the same response once.
      if (created.status !== 201) {
        assert.fail('POST answered ' + created.status + ': ' + (await created.text()) + '\n' + running.log());
      }
      id = ((await created.json()) as { id: string }).id;
    }
    const read = await fetch(running.base + '/v1/tasks/' + id);
    assert.equal(read.status, 200);
    const body = (await read.json()) as { title: string; count: number };
    assert.equal(body.title, 'second');
    assert.equal(body.count, 2, 'the counter holds both calls');
    count = body.count;
  } finally {
    await running.stop();
  }

  // A new process, the same two servers. A memory driver would answer 404 and
  // count 0 here; the row and the counter have to come back from the stores.
  running = await start(serviceDir, port);
  try {
    const read = await fetch(running.base + '/v1/tasks/' + id);
    assert.equal(read.status, 200, 'the row survives the restart');
    const body = (await read.json()) as { title: string; count: number };
    assert.equal(body.title, 'second');
    assert.equal(body.count, count, 'the kv counter survives the restart');
  } finally {
    await running.stop();
  }
});
