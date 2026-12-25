// B108.6: the queue side of the Python kit. A service that `uses bus: queue`
// gets the arcodio facade for publish/publishLater/dead/drop, and the wire is
// the Node runtime one: RPUSH on 'arcod:q:<topic>' with the envelope
// { payload, attempts }, '<topic>:later' scored by the due millisecond, and
// '<topic>:dead' for the dead letter. The test runs the generated main.py
// against a fake redis, so the key layout is proven, not assumed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { parse } from '../src/parser.ts';
import { respReader } from './resp.ts';

const SPEC = [
  'module pyqueue @0.1.0 {}',
  '',
  'service Outbox : http {',
  '  language: python',
  '  uses bus: queue',
  '',
  '  contract {',
  '    public op send(topic: string, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '    }',
  '',
  '    public op later(topic: string, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/later"',
  '    }',
  '',
  '    public op failures(topic: string) -> { count: int } {',
  '      route: "GET /v1/dead/:topic"',
  '    }',
  '',
  '    public op has(topic: string, payload: string) -> { found: boolean, attempts: int, lastError: string } {',
  '      route: "POST /v1/has"',
  '    }',
  '',
  '    public op clear(topic: string, payload: string) -> { removed: boolean } {',
  '      route: "POST /v1/clear"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  send: [
    'def send(input, io):',
    '    return {"ok": io.publish(input["topic"], {"text": input["body"]})}',
    '',
  ].join('\n'),
  later: [
    'def later(input, io):',
    '    return {"ok": io.publishLater(input["topic"], input["body"], 30)}',
    '',
  ].join('\n'),
  failures: [
    'def failures(input, io):',
    '    return {"count": len(io.queueDead(input["topic"]))}',
    '',
  ].join('\n'),
  has: [
    'def has(input, io):',
    '    entries = io.dead(input["topic"])',
    '    for entry in entries:',
    '        if entry["payload"] == input["payload"]:',
    '            return {"found": True, "attempts": entry["attempts"], "lastError": entry["lastError"]}',
    '    return {"found": False, "attempts": 0, "lastError": ""}',
    '',
  ].join('\n'),
  clear: [
    'def clear(input, io):',
    '    return {"removed": io.queueDeadDrop(input["topic"], input["payload"])}',
    '',
  ].join('\n'),
};

interface FakeRedis {
  port: number;
  lists: Map<string, string[]>;
  zsets: Map<string, Array<{ score: number; member: string }>>;
  commands: string[][];
  // Keys whose LRANGE answers a simple string instead of an array, and keys
  // whose LLEN answers a simple string, the reply a broken/other broker could
  // send.
  plainRange: Set<string>;
  plainLlen: Set<string>;
  close: () => Promise<void>;
}

function fakeRedis(): Promise<FakeRedis> {
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Array<{ score: number; member: string }>>();
  const commands: string[][] = [];
  const plainRange = new Set<string>();
  const plainLlen = new Set<string>();
  const server = net.createServer((socket) => {
    const reader = respReader();
    socket.on('data', (chunk) => {
      // B235: a bulk size is bytes, so the reader keeps bytes; a multi-byte
      // character split across chunks must not shift the next frame.
      for (const args of reader.feed(chunk)) {
        commands.push(args);
        socket.write(answer(args));
      }
    });
    const bulk = (value: string | null): string => {
      if (value === null) return '$-1\r\n';
      return '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
    };
    const answer = (args: string[]): string => {
      const [verb, key] = args;
      // The Python /healthz probe pings the kv store, so the fake must answer.
      if (verb === 'PING') return '+PONG\r\n';
      if (verb === 'RPUSH' && key !== undefined && args[2] !== undefined) {
        const list = lists.get(key) ?? [];
        list.push(args[2]!);
        lists.set(key, list);
        return ':' + list.length + '\r\n';
      }
      if (verb === 'LLEN' && key !== undefined) {
        if (plainLlen.has(key)) return '+not-a-count\r\n';
        return ':' + (lists.get(key)?.length ?? 0) + '\r\n';
      }
      if (verb === 'LRANGE' && key !== undefined) {
        if (plainRange.has(key)) return '+not-an-array\r\n';
        const list = lists.get(key) ?? [];
        const stop = Number(args[3]);
        const chunk = list.slice(Number(args[2]), stop < 0 ? list.length : stop + 1);
        return '*' + chunk.length + '\r\n' + chunk.map((item) => bulk(item)).join('');
      }
      if (verb === 'LREM' && key !== undefined && args[3] !== undefined) {
        const list = lists.get(key) ?? [];
        const index = list.indexOf(args[3]!);
        if (index === -1) return ':0\r\n';
        list.splice(index, 1);
        return ':1\r\n';
      }
      if (verb === 'ZADD' && key !== undefined && args[2] !== undefined && args[3] !== undefined) {
        const set = zsets.get(key) ?? [];
        set.push({ score: Number(args[2]), member: args[3]! });
        zsets.set(key, set);
        return ':1\r\n';
      }
      return '-ERR unknown command ' + String(verb) + '\r\n';
    };
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, lists, zsets, commands, plainRange, plainLlen, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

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

test('language: python + uses queue publishes on the Node runtime wire', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-queue-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY main\.py arcodio\.py \.\//, 'the facade ships with the service');
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.match(facade, /QUEUE_PREFIX = "arcod:q:"/);
  assert.match(facade, /def publishLater\(self, topic, message, delaySeconds\)/);

  const redis = await fakeRedis();
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port },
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

    const publish = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', body: 'hi' }),
    });
    assert.deepEqual(await publish.json(), { ok: true });
    // The Node runtime envelope and key: a Node consumer drains this message.
    // The publisher stamps a fresh id like Node, so a consumer in any kit
    // sees the message as io.message_id and cancelJob can find it.
    const sent = JSON.parse(redis.lists.get('arcod:q:orders')![0]!);
    assert.deepEqual(sent.payload, { text: 'hi' });
    assert.equal(sent.attempts, 0);
    assert.match(String(sent.id), /^[0-9a-f-]{36}$/, 'publisher stamped a uuid id');
    const push = redis.commands.find((args) => args[0] === 'RPUSH');
    assert.deepEqual(push?.slice(0, 2), ['RPUSH', 'arcod:q:orders']);

    const before = Date.now();
    const later = await fetch(base + '/v1/later', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', body: 'later' }),
    });
    assert.deepEqual(await later.json(), { ok: true });
    const parked = redis.zsets.get('arcod:q:orders:later') ?? [];
    assert.equal(parked.length, 1);
    const dueIn = parked[0]!.score - before;
    assert.ok(dueIn > 25_000 && dueIn < 40_000, 'the score is the due millisecond, ~30s out: ' + dueIn);
    // The member carries a nonce, so two identical payloads do not collapse in
    // the sorted set; the consumer strips everything up to the first newline,
    // the Node member format (a space here was a wire bug: the Node promote
    // would have pushed the nonce into the payload).
    assert.match(parked[0]!.member, /^[0-9a-z-]+\n\{"payload":"later","attempts":0,"id":"[0-9a-f-]{36}"\}$/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

test('language: python dead() and drop() read the dead letter the runtime writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-dead-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const redis = await fakeRedis();
  const port = await freePort();
  // Three dead letters: the runtime envelope, a legacy plain string and an
  // envelope whose attempts and lastError are not the declared types.
  redis.lists.set('arcod:q:orders:dead', [
    '{"payload":"alpha","attempts":3,"lastError":"boom"}',
    'plain',
    '{"payload":"beta","attempts":"3","lastError":7}',
  ]);
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port },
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
    const count = await fetch(base + '/v1/dead/orders');
    assert.deepEqual(await count.json(), { count: 3 });
    const has = await fetch(base + '/v1/has', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', payload: 'alpha' }),
    });
    assert.deepEqual(await has.json(), { found: true, attempts: 3, lastError: 'boom' }, 'the envelope is what dead() reports');
    const typed = await fetch(base + '/v1/has', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', payload: 'beta' }),
    });
    assert.deepEqual(await typed.json(), { found: true, attempts: 0, lastError: '' },
      'a non-integer attempts and a non-string lastError read as no history');
    const clear = await fetch(base + '/v1/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', payload: 'plain' }),
    });
    assert.deepEqual(await clear.json(), { removed: true });
    assert.deepEqual(redis.lists.get('arcod:q:orders:dead'), [
      '{"payload":"alpha","attempts":3,"lastError":"boom"}',
      '{"payload":"beta","attempts":"3","lastError":7}',
    ]);
    const gone = await fetch(base + '/v1/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'orders', payload: 'plain' }),
    });
    assert.deepEqual(await gone.json(), { removed: false }, 'a second drop of the same payload is false');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

test('a Python service may carry both kv and queue: one facade, one broker', async () => {
  const spec = SPEC.replace('  uses bus: queue', '  uses store: kv\n  uses bus: queue');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-both-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.match(facade, /def get\(self, key\)/, 'kv half stays');
  assert.match(facade, /def publish\(self, topic, message\)/, 'queue half arrives');
  assert.match(facade, /def __init__\(self, redis, queue\)/);

  // One broker serves both halves: with only REDIS_URL the queue falls back to
  // the kv address, the same precedence the Node runtime uses. The kv half is
  // bound too, so /healthz pings it and the probe is green.
  const redis = await fakeRedis();
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), REDIS_URL: 'redis://127.0.0.1:' + redis.port },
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
    const publish = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'both', body: 'x' }),
    });
    assert.deepEqual(await publish.json(), { ok: true });
    const both = JSON.parse(redis.lists.get('arcod:q:both')![0]!);
    assert.deepEqual(both.payload, { text: 'x' });
    assert.equal(both.attempts, 0);
    assert.match(String(both.id), /^[0-9a-f-]{36}$/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

// B198: the capability names the method queuePublish/queuePublishLater (Node
// and Go spell them so). The Python kit carried only publish/publishLater, so
// a body written to the signature died on AttributeError and the message never
// left. The alias is one implementation, and the wire is the Node one.
const ALIAS_SPEC = [
  'module pyalias @0.1.0 {}',
  '',
  'service Outbox : http {',
  '  language: python',
  '  uses bus: queue',
  '',
  '  contract {',
  '    public op send(topic: string, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

test('a python body calls io.queuePublish, the spelling the capability declares', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-alias-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), ALIAS_SPEC, 'utf8');
  await writeFile(
    join(dir, 'impl', 'send.py'),
    ['def send(input, io):', '    return {"ok": io.queuePublish(input["topic"], {"text": input["body"]})}', ''].join('\n'),
    'utf8',
  );
  const built = await buildExample(parse(ALIAS_SPEC, 'main.arc'), dir);
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.match(facade, /^    queuePublish = publish$/m, 'the capability spelling resolves to the implementation');
  assert.match(facade, /^    queuePublishLater = publishLater$/m);
  // Node's dead-letter names beside dead/drop: both exist on the facade.
  assert.match(facade, /^    queueDead = dead$/m);
  assert.match(facade, /^    queueDeadDrop = drop$/m);

  const redis = await fakeRedis();
  const port = await freePort();
  const url = 'redis://127.0.0.1:' + redis.port;
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: url, REDIS_URL: url },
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
    const published = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'alias', body: 'hi' }),
    });
    assert.ok(published.ok, 'queuePublish answered ' + published.status);
    assert.deepEqual(await published.json(), { ok: true });
    const alias = JSON.parse(redis.lists.get('arcod:q:alias')![0]!);
    assert.deepEqual(alias.payload, { text: 'hi' });
    assert.equal(alias.attempts, 0);
    assert.match(String(alias.id), /^[0-9a-f-]{36}$/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

test('language: python dead() and drop() treat a non-array LRANGE or non-integer LLEN as an empty dead letter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-deadrange-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const redis = await fakeRedis();
  const port = await freePort();
  redis.lists.set('arcod:q:odd:dead', ['{"payload":"alpha","attempts":1,"lastError":"boom"}']);
  redis.plainRange.add('arcod:q:odd:dead');
  redis.lists.set('arcod:q:weird:dead', ['{"payload":"beta","attempts":1,"lastError":"boom"}']);
  redis.plainLlen.add('arcod:q:weird:dead');
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port },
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
    const count = await fetch(base + '/v1/dead/odd');
    assert.equal(count.status, 200);
    assert.deepEqual(await count.json(), { count: 0 },
      'a non-array LRANGE is an empty dead letter, not one entry per character');
    const clear = await fetch(base + '/v1/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'odd', payload: 'alpha' }),
    });
    assert.ok(clear.ok, 'clear answered ' + clear.status);
    assert.deepEqual(await clear.json(), { removed: false });
    assert.equal(redis.commands.some((args) => args[0] === 'LREM' && args[1] === 'arcod:q:odd:dead'), false,
      'drop must not LREM from a non-array reply');
    const weirdCount = await fetch(base + '/v1/dead/weird');
    assert.equal(weirdCount.status, 200, 'dead() must not crash on a non-integer LLEN');
    assert.deepEqual(await weirdCount.json(), { count: 0 });
    const weirdClear = await fetch(base + '/v1/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'weird', payload: 'beta' }),
    });
    assert.ok(weirdClear.ok, 'clear on a non-integer LLEN answered ' + weirdClear.status);
    assert.deepEqual(await weirdClear.json(), { removed: false });
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});
