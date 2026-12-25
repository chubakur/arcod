// KV_DRIVER=memory keeps the Node queue in process too: the kv address may
// be a redis left in the shell (KV_URL/REDIS_URL), but the memory driver
// answers the same publish/receive calls, so arcod test does not dial it.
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
  'module nodememq @0.1.0 {}',
  '',
  'service Worker : http {',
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
  '    public op nullsend() -> { ok: boolean } {',
  '      route: "POST /v1/nulls"',
  '    }',
  '',
  '    public op nulldead() -> { count: int, payloadNull: boolean, attempts: int, lastError: string } {',
  '      route: "GET /v1/nulldead"',
  '    }',
  '',
  '    public op nulldrop() -> { stringDrop: boolean, nullDrop: boolean, left: int } {',
  '      route: "GET /v1/nulldrop"',
  '    }',
  '',
  '    job work(id: string) {',
  '      on: events.orders',
  '      retry: 0',
  '    }',
  '',
  '    job nullwork(x: string) {',
  '      on: events.nulls',
  '      retry: 0',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind events -> redis(host: "q", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  send: `export async function send(input, io) {
  return { ok: await io.queuePublish("orders", { id: input.id }) };
}
`,
  later: `export async function later(input, io) {
  return { ok: await io.queuePublishLater("orders", { id: input.id }, 0.02) };
}
`,
  hits: `export async function hits(input, io) {
  return { count: await io.counter("hits", 0) };
}
`,
  work: `export async function work(input, io) {
  await io.counter("hits", 1);
  return { ok: true };
}
`,
  nullsend: `export async function nullsend(input, io) {
  return { ok: await io.queuePublish("nulls", null) };
}
`,
  nulldead: `export async function nulldead(input, io) {
  const entries = await io.dead("nulls");
  const first = entries[0];
  return { count: entries.length, payloadNull: entries.length === 1 && first.payload === null, attempts: first ? first.attempts : 0, lastError: first ? first.lastError : "" };
}
`,
  nulldrop: `export async function nulldrop(input, io) {
  const stringDrop = await io.drop("nulls", "null");
  const nullDrop = await io.drop("nulls", null);
  const left = await io.dead("nulls");
  return { stringDrop, nullDrop, left: left.length };
}
`,
  nullwork: `export async function nullwork(input, io) {
  throw new Error("null boom");
}
`,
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

test('node queue runs in-process under KV_DRIVER=memory, even with KV_URL set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-nodememq-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.mjs'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const port = await freePort();
  const child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory', KV_URL: 'redis://127.0.0.1:1' },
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

    // A null payload survives the failing job into the dead letter with its
    // history; drop(null) removes it while the string "null" is another
    // payload. The Go and Python memory tests pin the same case.
    const nullDead = async (): Promise<{ count: number; payloadNull: boolean; attempts: number; lastError: string }> => {
      const response = await fetch(base + '/v1/nulldead');
      assert.equal(response.status, 200);
      return (await response.json()) as { count: number; payloadNull: boolean; attempts: number; lastError: string };
    };
    assert.deepEqual(await nullDead(), { count: 0, payloadNull: false, attempts: 0, lastError: '' });
    const nullSent = await fetch(base + '/v1/nulls', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(nullSent.status, 201);
    assert.deepEqual(await nullSent.json(), { ok: true });
    await waitFor('the null job to reach the dead letter', async () => (await nullDead()).count === 1);
    assert.deepEqual(await nullDead(), { count: 1, payloadNull: true, attempts: 1, lastError: 'null boom' });
    const nullDrop = await fetch(base + '/v1/nulldrop');
    assert.equal(nullDrop.status, 200);
    assert.deepEqual(await nullDrop.json(), { stringDrop: false, nullDrop: true, left: 0 });
    assert.deepEqual(await nullDead(), { count: 0, payloadNull: false, attempts: 0, lastError: '' });
  } finally {
    child.kill('SIGKILL');
  }
});
