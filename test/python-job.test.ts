// B143: a Python service consumes a job off arcod:q:<topic> on the Node wire.
// The test runs the generated main.py against a fake redis, so the loop, the
// envelope, the retry backoff and the dead letter are proven, not assumed: a
// message written by a node publisher is drained by the Python consumer, and
// a failing body lands in the dead letter after `retry` attempts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { respReader } from './resp.ts';

const SPEC = [
  'module pyjob @0.1.0 {}',
  '',
  'use capability arcod.std.queue @1',
  '',
  'service Worker : http {',
  '  language: python',
  '  uses events: queue',
  '',
  '  contract {',
  '    job fulfil(id: string) -> { ok: boolean } {',
  '      on: events.orders',
  '      retry: 0',
  '    }',
  '',
  '    job fail(id: string) {',
  '      on: events.failures',
  '      retry: 1',
  '    }',
  '',
  '    job tally(count: int) -> { n: int } {',
  '      on: events.tally',
  '      retry: 0',
  '    }',
  '',
  '    public op failures(topic: string) -> { count: int } {',
  '      route: "GET /v1/dead/:topic"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind events -> redis',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  fulfil: [
    'def fulfil(input, io):',
    '    # A job body is a plain function of one message, like an op body.',
    '    io.publish("done", {"id": input["id"]})',
    '    return {"ok": True}',
    '',
  ].join('\n'),
  fail: [
    'def fail(input, io):',
    '    raise ArcError("Unavailable")',
    '',
  ].join('\n'),
  failures: [
    'def failures(input, io):',
    '    return {"count": len(io.dead(input["topic"]))}',
    '',
  ].join('\n'),
  tally: [
    'def tally(input, io):',
    '    # A string that arrived for an int parameter is coerced before the body.',
    '    io.publish("counted", {"n": input["count"] + 1})',
    '    return {"n": input["count"] + 1}',
    '',
  ].join('\n'),
};

interface FakeRedis {
  port: number;
  lists: Map<string, string[]>;
  zsets: Map<string, Array<{ score: number; member: string }>>;
  commands: string[][];
  close: () => Promise<void>;
}

function fakeRedis(): Promise<FakeRedis> {
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Array<{ score: number; member: string }>>();
  const commands: string[][] = [];
  const server = net.createServer((socket) => {
    const reader = respReader();
    // The test kills the consumer with SIGTERM; the socket can reset while the
    // fake broker is still writing, and an unhandled 'error' on the accepted
    // socket fails the whole file with ECONNRESET - a transport artifact, not
    // the behaviour under test (CI on f70d70a). Ignore resets; a closed socket
    // simply stops answering.
    socket.on('error', () => {});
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
      if (verb === 'PING') return '+PONG\r\n';
      if (verb === 'RPUSH' && key !== undefined && args[2] !== undefined) {
        const list = lists.get(key) ?? [];
        list.push(args[2]!);
        lists.set(key, list);
        return ':' + list.length + '\r\n';
      }
      if (verb === 'LPUSH' && key !== undefined && args[2] !== undefined) {
        const list = lists.get(key) ?? [];
        list.unshift(args[2]!);
        lists.set(key, list);
        return ':' + list.length + '\r\n';
      }
      if (verb === 'LPOP' && key !== undefined) {
        const list = lists.get(key) ?? [];
        if (list.length === 0) return bulk(null);
        return bulk(list.shift()!);
      }
      if (verb === 'LLEN' && key !== undefined) return ':' + (lists.get(key)?.length ?? 0) + '\r\n';
      if (verb === 'LRANGE' && key !== undefined) {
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
      if (verb === 'ZRANGEBYSCORE' && key !== undefined) {
        // LIMIT 0 100 is the only form the consumer asks for: min, max, LIMIT.
        const max = Number(args[3]);
        const chunk = (zsets.get(key) ?? []).filter((item) => item.score <= max).slice(0, 100);
        return '*' + chunk.length + '\r\n' + chunk.map((item) => bulk(item.member)).join('');
      }
      if (verb === 'ZREM' && key !== undefined && args[2] !== undefined) {
        const set = zsets.get(key) ?? [];
        const index = set.findIndex((item) => item.member === args[2]);
        if (index === -1) return ':0\r\n';
        set.splice(index, 1);
        return ':1\r\n';
      }
      return '-ERR unknown command ' + String(verb) + '\r\n';
    };
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, lists, zsets, commands, close: () => new Promise<void>((done) => server.close(() => done())) });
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

// A loaded batch run (five test files per process) gave this file's consumer
// far less share of the CPU than a solo run, and a 10 s cap turned that into a
// red test with no regression behind it (seen 2026-12-01). The consumer's own
// backoff tops out at 30 s, so the harness waits longer than the slowest retry
// it is watching instead of racing it.
async function waitFor(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

function deadEntries(redis: FakeRedis, topic: string): Array<Record<string, unknown>> {
  return (redis.lists.get('arcod:q:' + topic + ':dead') ?? []).map((item) => JSON.parse(item));
}

test('a python job consumes the Node envelope, retries, and dead-letters (B143.2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-job-live-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  // The runtime loop, not a body: a consumer per job, started with the service.
  assert.match(main, /def consume_fulfil\(\):/);
  assert.match(main, /raw = IO\.receive\(topic\)/);
  assert.match(main, /threading\.Thread\(target=worker, daemon=True\)\.start\(\)/);
  // The body replaced the stub, and a job is still a plain function.
  assert.doesNotMatch(main, /def fulfil\(input, io\):\n {4}raise ArcError\("NotImplemented"\)/);
  assert.match(main, /io\.publish\("done", \{"id": input\["id"\]\}\)/);
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY main\.py arcodio\.py \.\//, 'the queue facade ships with the service');
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.match(facade, /def receive\(self, topic\):/);
  assert.match(facade, /def requeue\(self, topic, text\):/);
  assert.match(facade, /def toDead\(self, topic, text\):/);

  const redis = await fakeRedis();
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        return false;
      }
    });

    // What a node publisher writes: RPUSH arcod:q:orders with the envelope.
    redis.lists.set('arcod:q:orders', [JSON.stringify({ payload: { id: 'a1' }, attempts: 0 })]);
    await waitFor('the job to run the message', () => (redis.lists.get('arcod:q:done')?.length ?? 0) === 1);
    const delivered = JSON.parse(redis.lists.get('arcod:q:done')![0]!);
    // The body republished through io.publish, which stamps a fresh uuid id
    // like Node; the payload and attempt count stay the wire ones.
    assert.deepEqual({ payload: delivered.payload, attempts: delivered.attempts }, { payload: { id: 'a1' }, attempts: 0 });
    assert.match(String(delivered.id), /^[0-9a-f-]{36}$/, 'publisher stamped a uuid id');

    // A delayed message parked by publishLater is promoted and consumed, with
    // the nonce stripped at the newline (the Node member format).
    redis.zsets.set('arcod:q:orders:later', [{ score: Date.now() - 1000, member: 'nonce-1\n' + JSON.stringify({ payload: { id: 'a2' }, attempts: 0 }) }]);
    await waitFor('the delayed message to be promoted', () => (redis.lists.get('arcod:q:done')?.length ?? 0) === 2);
    const delayed = JSON.parse(redis.lists.get('arcod:q:done')![1]!);
    assert.deepEqual({ payload: delayed.payload, attempts: delayed.attempts }, { payload: { id: 'a2' }, attempts: 0 });
    assert.match(String(delayed.id), /^[0-9a-f-]{36}$/, 'publishLater stamped a uuid id');

    // Declared parameter kinds still coerce: a publisher that sends "5" for
    // an int reaches the body as 5, as on the http path.
    redis.lists.set('arcod:q:tally', [JSON.stringify({ payload: { count: '5' }, attempts: 0 })]);
    await waitFor('the int parameter to be coerced', () => (redis.lists.get('arcod:q:counted')?.length ?? 0) === 1);
    assert.deepEqual(JSON.parse(redis.lists.get('arcod:q:counted')![0]!).payload, { n: 6 });

    // A body that fails: attempt 1 requeued with the Node backoff, then dead.
    redis.lists.set('arcod:q:failures', [JSON.stringify({ payload: { id: 'x' }, attempts: 0, id: 'm1' })]);
    await waitFor('the failed message to reach the dead letter', () => deadEntries(redis, 'failures').length === 1);
    const dead = deadEntries(redis, 'failures')[0]!;
    assert.deepEqual(dead, { payload: { id: 'x' }, attempts: 2, lastError: 'Unavailable' });
    const requeued = redis.commands.find((args) => args[0] === 'LPUSH' && args[1] === 'arcod:q:failures');
    assert.match(String(requeued?.[2]), /"attempts":1/, 'the retry keeps the payload and counts the attempt');
    assert.match(String(requeued?.[2]), /"id":"m1"/, 'the retry keeps the message id, as Node does');

    // The same dead letter is readable through the facade an op uses, so a
    // consumer and an operation in one service see one list.
    const listed = await fetch('http://127.0.0.1:' + port + '/v1/dead/failures');
    assert.deepEqual(await listed.json(), { count: 1 });

    // An unreadable line is dead on arrival, with no payload echoed back.
    redis.lists.set('arcod:q:failures', ['not json']);
    await waitFor('the unreadable message to reach the dead letter', () => deadEntries(redis, 'failures').length === 2);
    assert.deepEqual(deadEntries(redis, 'failures')[1], { payload: null, attempts: 0, lastError: 'unreadable message' });
    const listedAgain = await fetch('http://127.0.0.1:' + port + '/v1/dead/failures');
    assert.deepEqual(await listedAgain.json(), { count: 2 });

    // A bad attempts field reads as 0 and a fractional one truncates, the
    // dead-letter reader's rule and Node's: "abc" requeues once and dies with
    // attempts 2; 2.9 counts as 2, so the next failure dead-letters as 3.
    redis.lists.set('arcod:q:failures', [JSON.stringify({ payload: { id: 'abc' }, attempts: 'abc' })]);
    await waitFor('a non-numeric attempts to dead-letter after the retry', () => deadEntries(redis, 'failures').length === 3);
    assert.deepEqual(deadEntries(redis, 'failures')[2], { payload: { id: 'abc' }, attempts: 2, lastError: 'Unavailable' });
    redis.lists.set('arcod:q:failures', [JSON.stringify({ payload: { id: 'frac' }, attempts: 2.9 })]);
    await waitFor('a fractional attempts to dead-letter', () => deadEntries(redis, 'failures').length === 4);
    assert.deepEqual(deadEntries(redis, 'failures')[3], { payload: { id: 'frac' }, attempts: 3, lastError: 'Unavailable' });

    // A JSON array or scalar is not the envelope: dead-lettered as unreadable
    // on arrival, the same as Go.
    redis.lists.set('arcod:q:failures', ['[]']);
    await waitFor('a JSON array to dead-letter as unreadable', () => deadEntries(redis, 'failures').length === 5);
    assert.deepEqual(deadEntries(redis, 'failures')[4], { payload: null, attempts: 0, lastError: 'unreadable message' });
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

test('a python consumer logs one receive failure per outage, as Node does (B143.2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-job-outage-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const port = await freePort();
  // Nothing listens on this port: every receive fails, as when the broker is
  // down for a while.
  const deadPort = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), QUEUE_REDIS_URL: 'redis://127.0.0.1:' + deadPort },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  try {
    // Wait for the line, not for a guessed 1.2 s: on a loaded host the loop
    // may not have reached its first receive yet, and a fixed pause fails the
    // assertion with "0 lines" that says nothing about the debounce.
    await waitFor('the first receive failure', () => stderr.includes('queue orders: receive failed'));
    // One more attempt interval, then the count must still be one.
    await new Promise((resolve) => setTimeout(resolve, 400));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const orders = stderr.split('\n').filter((line) => line.includes('queue orders: receive failed'));
  assert.equal(orders.length, 1, stderr);
  assert.match(orders[0]!, /\(1 in a row\)/);
  // And the recovery is one line with the count, not silence.
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.match(main, /receive recovered after /);
});

test('B392: a python job that drives a saga emits the runner instead of a refusal', async () => {
  const source = [
    'module pyjob @0.1.0 {}',
    '',
    'use capability arcod.std.queue @1',
    '',
    'service Py : http {',
    '  language: python',
    '  uses events: queue',
    '',
    '  contract {',
    '    internal op mark(id: string) -> string {}',
    '    job fulfil(id: string) {',
    '      on: events.orders',
    '      saga: checkout',
    '    }',
    '  }',
    '',
    '  saga checkout {',
    '    step mark { call: mark }',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-job-saga-'));
  await writeFile(join(dir, 'main.arc'), source, 'utf8');
  const built = await buildExample(parse(source, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.match(main, /def run_saga\(/);
  assert.match(main, /run_saga\("checkout", values, IO/);
  assert.ok(!main.includes('def fulfil('), 'a saga job has no body stub');
});
