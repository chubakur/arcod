// A dead letter line that is not an envelope (toDead writes the text as
// given) read as a payload with no retry history, as Go and Python read one.
// Node used to hand back whatever JSON.parse left, so a plain line was a bare
// string; drop() then compared a value it could never carry and answered
// false. The facade normalizes entries and compares payloads as JSON, so a
// legacy line is readable and removable and key order does not decide a drop.
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { QUEUE_SOURCE } from '../src/emit/queue.ts';
import { respReader } from './resp.ts';
import { startService } from './harness.ts';

function loadHelpers() {
  const process = { env: {} };
  const factory = new Function('process', 'setTimeout', 'clearTimeout',
    QUEUE_SOURCE + '\nreturn { queueDeadEntry, queueCanonical };');
  return factory(process, setTimeout, clearTimeout) as {
    queueDeadEntry(item: string): { payload: unknown; attempts: number; lastError: string };
    queueCanonical(value: unknown): string;
  };
}

test('a dead letter line reads as the contract entry, envelope or not', () => {
  const { queueDeadEntry } = loadHelpers();
  assert.deepEqual(queueDeadEntry('{"payload":{"id":"a"},"attempts":2,"lastError":"boom"}'),
    { payload: { id: 'a' }, attempts: 2, lastError: 'boom' });
  assert.deepEqual(queueDeadEntry('{"payload":1}'), { payload: 1, attempts: 0, lastError: '' },
    'an envelope without history keeps the defaults');
  assert.deepEqual(queueDeadEntry('{"payload":1,"attempts":"3","lastError":5}'),
    { payload: 1, attempts: 0, lastError: '' },
    'a non-number attempts and a non-string lastError read as no history');
  assert.deepEqual(queueDeadEntry('{"payload":1,"attempts":2.9,"lastError":"boom"}'),
    { payload: 1, attempts: 2, lastError: 'boom' },
    'a fractional attempts truncates to int like Go int(attempts)');
  assert.deepEqual(queueDeadEntry('{"payload":1,"attempts":2.0}'),
    { payload: 1, attempts: 2, lastError: '' },
    'an integral float attempts is still an int');
  assert.deepEqual(queueDeadEntry('plain'), { payload: 'plain', attempts: 0, lastError: '' },
    'a plain line is its own payload');
  assert.deepEqual(queueDeadEntry('5'), { payload: '5', attempts: 0, lastError: '' },
    'a JSON scalar is not an envelope, the raw line is the payload');
  assert.deepEqual(queueDeadEntry('[1,2]'), { payload: '[1,2]', attempts: 0, lastError: '' });
  assert.deepEqual(queueDeadEntry('null'), { payload: 'null', attempts: 0, lastError: '' });
  assert.deepEqual(queueDeadEntry('{"b":1}'), { payload: '{"b":1}', attempts: 0, lastError: '' },
    'an object without payload is not an envelope');
});

test('payloads compare as JSON, independent of key order', () => {
  const { queueCanonical } = loadHelpers();
  assert.equal(queueCanonical({ b: 1, a: [2, { d: 1, c: 2 }] }), queueCanonical({ a: [2, { c: 2, d: 1 }], b: 1 }));
  assert.notEqual(queueCanonical({ a: 1 }), queueCanonical({ a: 2 }));
  assert.equal(queueCanonical(undefined), 'null', 'an absent payload compares as null, like Go nil');
  // true and 1 are distinct JSON values: Python's == used to conflate them, so
  // these pins keep a drop by 1 from taking an entry published as true (and
  // the same inside an object or a list). 1.0 folds to 1 in all three kits.
  assert.notEqual(queueCanonical(true), queueCanonical(1), 'true is not 1');
  assert.notEqual(queueCanonical({ flag: true }), queueCanonical({ flag: 1 }), 'a flag true is not flag 1');
  assert.notEqual(queueCanonical([true]), queueCanonical([1]), 'a list of true is not a list of 1');
  assert.equal(queueCanonical(1.0), queueCanonical(1), '1.0 is the number 1, as in Python and Go');
  assert.notEqual(queueCanonical(true), queueCanonical('true'), 'true is not the string "true"');
  assert.equal(queueCanonical(null), 'null', 'a null payload compares as null, like an absent one');
});

const SPEC = [
  'module nodedlq @0.1.0 {}',
  '',
  'use capability arcod.std.queue @1',
  '',
  'error Invalid',
  '',
  'service Dlq : http {',
  '  uses events: queue',
  '',
  '  effects {',
  '    allow events.dead, events.drop',
  '  }',
  '',
  '  contract {',
  '    public op readDead(topic: string) -> { items: list<{ payload: json, attempts: int, lastError: string }> } {',
  '      route: "POST /v1/dead"',
  '      effects: events.dead',
  '      errors: Invalid',
  '    }',
  '',
  '    public op dropIt(topic: string, payload: json) -> { dropped: bool } {',
  '      route: "POST /v1/drop"',
  '      effects: events.drop',
  '      errors: Invalid',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const impl = {
  readDead: 'export async function readDead(input, io) { return { result: { items: await io.dead(String(input.topic)) } }; }',
  dropIt: 'export async function dropIt(input, io) { return { result: { dropped: await io.drop(String(input.topic), input.payload) } }; }',
};

function fakeRedis(seed: Record<string, string[]>, oddLlen: Set<string> = new Set()) {
  const lists = new Map<string, string[]>(Object.entries(seed));
  const server = net.createServer((socket) => {
    const reader = respReader();
    const bulk = (value: string) => '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
    socket.on('data', (chunk) => {
      for (const args of reader.feed(chunk)) {
        const [verb, key] = args;
        if (verb === 'PING') { socket.write('+PONG\r\n'); continue; }
        if (verb === 'LLEN' && key !== undefined) {
          if (oddLlen.has(key)) { socket.write('+not-a-count\r\n'); continue; }
          socket.write(':' + (lists.get(key)?.length ?? 0) + '\r\n');
          continue;
        }
        if (verb === 'LRANGE' && key !== undefined) {
          if (args[3] === undefined || !/^-?[0-9]+$/.test(args[3])) {
            socket.write('-ERR value is not an integer or out of range\r\n');
            continue;
          }
          const list = lists.get(key) ?? [];
          const stop = Number(args[3]);
          const chunk2 = list.slice(Number(args[2]), stop < 0 ? list.length : stop + 1);
          socket.write('*' + chunk2.length + '\r\n' + chunk2.map(bulk).join(''));
          continue;
        }
        if (verb === 'LREM' && key !== undefined && args[3] !== undefined) {
          const list = lists.get(key) ?? [];
          const index = list.indexOf(args[3]);
          if (index === -1) { socket.write(':0\r\n'); continue; }
          list.splice(index, 1);
          socket.write(':1\r\n');
          continue;
        }
        socket.write('-ERR unknown command ' + String(verb) + '\r\n');
      }
    });
  });
  return new Promise<{ port: number; lists: Map<string, string[]>; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, lists, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

test('the node facade reads and drops a plain dead letter line like its siblings', async () => {
  const redis = await fakeRedis({
    'arcod:q:jobs:dead': [
      '{"payload":{"id":"a"},"attempts":2,"lastError":"boom"}',
      'plain',
      '{"payload":{"b":1,"a":2},"attempts":1,"lastError":"x"}',
    ],
  });
  const svc = await startService(SPEC, { impl, env: { QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port } });
  const post = (path: string, body: unknown) => fetch(svc.base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const read = await post('/v1/dead', { topic: 'jobs' });
    assert.equal(read.status, 201);
    assert.deepEqual((await read.json() as { items: unknown }).items, [
      { payload: { id: 'a' }, attempts: 2, lastError: 'boom' },
      { payload: 'plain', attempts: 0, lastError: '' },
      { payload: { b: 1, a: 2 }, attempts: 1, lastError: 'x' },
    ], 'the plain line is a payload with no history');

    const dropped = await post('/v1/drop', { topic: 'jobs', payload: 'plain' });
    assert.deepEqual(await dropped.json(), { dropped: true }, 'the plain line is removable by its payload');
    assert.deepEqual(redis.lists.get('arcod:q:jobs:dead'), [
      '{"payload":{"id":"a"},"attempts":2,"lastError":"boom"}',
      '{"payload":{"b":1,"a":2},"attempts":1,"lastError":"x"}',
    ]);

    const reordered = await post('/v1/drop', { topic: 'jobs', payload: { a: 2, b: 1 } });
    assert.deepEqual(await reordered.json(), { dropped: true }, 'key order does not decide a drop');

    const missing = await post('/v1/drop', { topic: 'jobs', payload: 'plain' });
    assert.deepEqual(await missing.json(), { dropped: false }, 'a second drop is false');
  } finally {
    await svc.stop();
    await redis.close();
  }
});

test('a non-integer LLEN reads as an empty dead letter in the node redis driver', async () => {
  const redis = await fakeRedis(
    { 'arcod:q:weird:dead': ['{"payload":"a","attempts":1,"lastError":"boom"}'] },
    new Set(['arcod:q:weird:dead']),
  );
  const svc = await startService(SPEC, { impl, env: { QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port } });
  const post = (path: string, body: unknown) => fetch(svc.base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const read = await post('/v1/dead', { topic: 'weird' });
    assert.equal(read.status, 201, 'dead() must not turn a bogus LLEN into an LRANGE error');
    assert.deepEqual((await read.json() as { items: unknown }).items, []);
    const dropped = await post('/v1/drop', { topic: 'weird', payload: 'a' });
    assert.equal(dropped.status, 201);
    assert.deepEqual(await dropped.json(), { dropped: false });
  } finally {
    await svc.stop();
    await redis.close();
  }
});
