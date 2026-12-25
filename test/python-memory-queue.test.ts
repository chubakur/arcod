// KV_DRIVER=memory: a python queue falls back to the kv address, so the
// in-process store must carry the list and sorted-set commands publish,
// receive and delay drive. Without them io.publish raised "memory store does
// not carry RPUSH" and a python queue service could not run under arcod test,
// while the Node kit's memory queue driver answers the same calls.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pymemq @0.1.0 {}',
  '',
  'service Worker : http {',
  '  language: python',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    public op send(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '    }',
  '',
  '    public op later(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/later"',
  '    }',
  '',
  '    public op hits() -> { count: int } {',
  '      route: "GET /v1/hits"',
  '    }',
  '',
  '    public op fail(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/fail"',
  '    }',
  '',
  '    public op deadCount() -> { count: int } {',
  '      route: "GET /v1/dead"',
  '    }',
  '',
  '    public op dropDead(topic: string, id: string) -> { removed: boolean } {',
  '      route: "POST /v1/drop"',
  '    }',
  '',
  '    public op deadInfo(topic: string) -> { attempts: int, lastError: string, payloadId: string } {',
  '      route: "GET /v1/dead-info/:topic"',
  '    }',
  '',
  '    public op flakySend(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/flaky"',
  '    }',
  '',
  '    job work(id: string) -> { ok: boolean } {',
  '      on: events.orders',
  '      retry: 0',
  '    }',
  '',
  '    job bad(id: string) {',
  '      on: events.bad',
  '      retry: 0',
  '    }',
  '',
  '    job flaky(id: string) {',
  '      on: events.flaky',
  '      retry: 1',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis',
  '  bind events -> redis',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  send: [
    'def send(input, io):',
    '    return {"ok": io.publish("orders", {"id": input["id"]})}',
    '',
  ].join('\n'),
  later: [
    'def later(input, io):',
    '    return {"ok": io.publishLater("orders", {"id": input["id"]}, 0.02)}',
    '',
  ].join('\n'),
  hits: [
    'def hits(input, io):',
    '    return {"count": int(io.counter("hits", 0))}',
    '',
  ].join('\n'),
  work: [
    'def work(input, io):',
    '    io.counter("hits", 1)',
    '    return {"ok": True}',
    '',
  ].join('\n'),
  fail: [
    'def fail(input, io):',
    '    return {"ok": io.publish("bad", {"id": input["id"]})}',
    '',
  ].join('\n'),
  deadCount: [
    'def deadCount(input, io):',
    '    return {"count": len(io.dead("bad"))}',
    '',
  ].join('\n'),
  dropDead: [
    'def dropDead(input, io):',
    '    return {"removed": io.drop(input["topic"], {"id": input["id"]})}',
    '',
  ].join('\n'),
  deadInfo: [
    'def deadInfo(input, io):',
    '    entries = io.dead(input["topic"])',
    '    if not entries:',
    '        return {"attempts": 0, "lastError": "", "payloadId": ""}',
    '    entry = entries[0]',
    '    payload = entry["payload"]',
    '    ident = payload.get("id", "") if isinstance(payload, dict) else ""',
    '    return {"attempts": entry["attempts"], "lastError": entry["lastError"], "payloadId": str(ident)}',
    '',
  ].join('\n'),
  flakySend: [
    'def flakySend(input, io):',
    '    return {"ok": io.publish("flaky", {"id": input["id"]})}',
    '',
  ].join('\n'),
  flaky: [
    'def flaky(input, io):',
    '    raise ValueError("boom")',
    '',
  ].join('\n'),
  bad: [
    'def bad(input, io):',
    '    raise ValueError("boom")',
    '',
  ].join('\n'),
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

test('python queue runs in-process under KV_DRIVER=memory, without redis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-memq-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const port = await freePort();
  // No broker anywhere: an ambient URL must lose to KV_DRIVER=memory.
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), KV_DRIVER: 'memory' };
  delete env.KV_URL;
  delete env.REDIS_URL;
  delete env.KV_HOST;
  delete env.KV_PORT;
  delete env.QUEUE_REDIS_URL;
  delete env.QUEUE_URL;
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        return false;
      }
    });
    const hits = async (): Promise<number> => {
      const response = await fetch(base + '/v1/hits');
      assert.equal(response.status, 200);
      return ((await response.json()) as { count: number }).count;
    };
    assert.equal(await hits(), 0);
    const sent = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a1' }),
    });
    assert.equal(sent.status, 201);
    assert.deepEqual(await sent.json(), { ok: true });
    await waitFor('the job consumer to count a1', async () => (await hits()) === 1);
    const later = await fetch(base + '/v1/later', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a2' }),
    });
    assert.equal(later.status, 201);
    assert.deepEqual(await later.json(), { ok: true });
    await waitFor('the delayed job consumer to count a2', async () => (await hits()) === 2);
    // HTTP handlers and the consumer share one memory store: ten concurrent
    // publishes must all land and the consumer must count every one.
    const burst = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        fetch(base + '/v1/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'b' + index }),
        }),
      ),
    );
    for (const response of burst) assert.equal(response.status, 201);
    await waitFor('the consumer to count all ten concurrent publishes', async () => (await hits()) === 12);
    // dead()/drop() drive LLEN/LRANGE/LREM on the memory store: a failing job
    // lands in the dead letter and drop removes that exact entry.
    const failed = await fetch(base + '/v1/fail', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'x' }),
    });
    assert.equal(failed.status, 201);
    const dead = async (): Promise<number> => {
      const response = await fetch(base + '/v1/dead');
      assert.equal(response.status, 200);
      return ((await response.json()) as { count: number }).count;
    };
    await waitFor('the failing job to reach the dead letter', async () => (await dead()) === 1);
    // The runtime envelope under KV_DRIVER=memory is what dead() reports:
    // retry: 0 lands attempts 1 with the body's error, payload intact.
    const info = async (topic: string): Promise<{ attempts: number; lastError: string; payloadId: string }> => {
      const response = await fetch(base + '/v1/dead-info/' + topic);
      assert.equal(response.status, 200);
      return (await response.json()) as { attempts: number; lastError: string; payloadId: string };
    };
    assert.deepEqual(await info('bad'), { attempts: 1, lastError: 'boom', payloadId: 'x' },
      'a failing job with retry: 0 carries attempts 1 and its error on the memory store');
    const dropped = await fetch(base + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'bad', id: 'x' }),
    });
    assert.equal(dropped.status, 201);
    assert.deepEqual(await dropped.json(), { removed: true });
    await waitFor('drop to clear the dead letter', async () => (await dead()) === 0);
    const again = await fetch(base + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'bad', id: 'x' }),
    });
    assert.deepEqual(await again.json(), { removed: false }, 'a second drop of the same payload is false');
    // retry: 1 requeues once through LPUSH on the memory store, then the
    // second failure lands in the dead letter with attempts 2.
    const flaky = await fetch(base + '/v1/flaky', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'y' }),
    });
    assert.equal(flaky.status, 201);
    await waitFor('the flaky job to exhaust its retry', async () => (await info('flaky')).attempts === 2);
    assert.deepEqual(await info('flaky'), { attempts: 2, lastError: 'boom', payloadId: 'y' });
    const droppedFlaky = await fetch(base + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'flaky', id: 'y' }),
    });
    assert.deepEqual(await droppedFlaky.json(), { removed: true });
    assert.deepEqual(await info('flaky'), { attempts: 0, lastError: '', payloadId: '' },
      'dead() on an empty topic is empty, not an error');
  } finally {
    child.kill('SIGKILL');
  }
});

test('python memory dead() reads a planted plain line and drops by the parsed payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-memdead-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  // No broker and no body write reaches a plain dead letter line: the parse
  // of a line written by an older runtime is proven by planting one in the
  // memory store the service binds, the way the fake redis test does.
  const script = [
    'import json, os, sys',
    'sys.path.insert(0, os.environ["SERVICE_DIR"])',
    'import arcodio',
    'io = arcodio.connect()',
    'key = "arcod:q:letters:dead"',
    'io.queue.call("RPUSH", key, "plain")',
    'io.queue.call("RPUSH", key, json.dumps({"payload": {"b": 1, "a": 2}, "attempts": "3", "lastError": 7}))',
    'print(json.dumps(io.dead("letters")))',
    'print(json.dumps(io.dead("nobody")))',
    'print(json.dumps(io.drop("letters", "plain")))',
    'print(json.dumps(io.drop("letters", {"a": 2, "b": 1})))',
    'print(json.dumps(io.dead("letters")))',
    'print(json.dumps(io.drop("letters", "plain")))',
    'io.queue.call("RPUSH", "arcod:q:bools:dead", json.dumps({"payload": True, "attempts": 1, "lastError": "flag"}))',
    'io.queue.call("RPUSH", "arcod:q:nums:dead", json.dumps({"payload": 1.0}))',
    'io.queue.call("RPUSH", "arcod:q:flags:dead", json.dumps({"payload": {"flag": True}}))',
    'io.queue.call("RPUSH", "arcod:q:counts:dead", json.dumps({"payload": {"flag": 1}}))',
    'io.queue.call("RPUSH", "arcod:q:flaglists:dead", json.dumps({"payload": [True]}))',
    'io.queue.call("RPUSH", "arcod:q:numlists:dead", json.dumps({"payload": [1.0]}))',
    'print(json.dumps([',
    '    io.drop("bools", 1), io.drop("bools", True),',
    '    io.drop("nums", True), io.drop("nums", 1),',
    '    io.drop("flags", {"flag": 1}), io.drop("flags", {"flag": True}),',
    '    io.drop("counts", {"flag": True}), io.drop("counts", {"flag": 1}),',
    '    io.drop("flaglists", [1]), io.drop("flaglists", [True]),',
    '    io.drop("numlists", [True]), io.drop("numlists", [1]),',
    ']))',
    '# A JSON null payload is read as None with its retry history, and drop(None)',
    '# matches it; the string "null" is a different payload.',
    'io.queue.call("RPUSH", "arcod:q:nulls:dead", json.dumps({"payload": None, "attempts": 2, "lastError": "empty"}))',
    'print(json.dumps(io.dead("nulls")))',
    'print(json.dumps(io.drop("nulls", "null")))',
    'print(json.dumps(io.drop("nulls", None)))',
    'print(json.dumps(io.drop("nulls", None)))',
    'print(json.dumps(io.dead("nulls")))',
    '# JSON 2.9 truncates to 2 as Go int(attempts) does.',
    'io.queue.call("RPUSH", "arcod:q:frac:dead", json.dumps({"payload": "f", "attempts": 2.9, "lastError": "boom"}))',
    'print(json.dumps(io.dead("frac")))',
  ].join('\n');
  const env: NodeJS.ProcessEnv = { ...process.env, SERVICE_DIR: join(built.dir, 'service'), KV_DRIVER: 'memory' };
  delete env.KV_URL;
  delete env.REDIS_URL;
  delete env.KV_HOST;
  delete env.KV_PORT;
  delete env.QUEUE_REDIS_URL;
  delete env.QUEUE_URL;
  const run = spawnSync('python3', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const lines = run.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines[0], [
    { payload: 'plain', attempts: 0, lastError: '' },
    { payload: { b: 1, a: 2 }, attempts: 0, lastError: '' },
  ], 'a plain line is a payload without history; malformed envelope fields read as defaults');
  assert.deepEqual(lines[1], [], 'dead() on a topic with no dead letter is empty');
  assert.equal(lines[2], true, 'drop matches the plain line by its payload');
  assert.equal(lines[3], true, 'drop matches an envelope payload regardless of key order');
  assert.deepEqual(lines[4], []);
  assert.equal(lines[5], false, 'the dropped plain line is gone');
  // JSON values, not Python objects: == would call True equal to 1 and 1.0,
  // so a wrong-type drop would take the line meant for the other call.
  assert.deepEqual(lines[6], [false, true, false, true, false, true, false, true, false, true, false, true],
    'true and 1 (and 1.0, in objects and lists) are distinct payloads');
  assert.deepEqual(lines[7], [{ payload: null, attempts: 2, lastError: 'empty' }],
    'a null payload keeps its retry history and reads as None');
  assert.equal(lines[8], false, 'the string "null" is not the null payload');
  assert.equal(lines[9], true, 'drop(None) matches the null payload');
  assert.equal(lines[10], false, 'the null payload is gone after the drop');
  assert.deepEqual(lines[11], []);
  assert.deepEqual(lines[12], [{ payload: 'f', attempts: 2, lastError: 'boom' }],
    'a fractional attempts truncates like Go');
});
