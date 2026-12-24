// KV_DRIVER=memory: a python queue falls back to the kv address, so the
// in-process store must carry the list and sorted-set commands publish,
// receive and delay drive. Without them io.publish raised "memory store does
// not carry RPUSH" and a python queue service could not run under arcod test,
// while the Node kit's memory queue driver answers the same calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  '    public op dropDead() -> { removed: boolean } {',
  '      route: "POST /v1/drop"',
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
    '    return {"removed": io.drop("bad", {"id": "x"})}',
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
    const dropped = await fetch(base + '/v1/drop', { method: 'POST' });
    assert.equal(dropped.status, 201);
    assert.deepEqual(await dropped.json(), { removed: true });
    await waitFor('drop to clear the dead letter', async () => (await dead()) === 0);
  } finally {
    child.kill('SIGKILL');
  }
});
