// B393 slice 1: the AMQP 0-9-1 wire client. An in-process broker speaks the
// protocol header, connection.start/tune/open, channel.open, queue.declare,
// basic.publish (header + body frames), basic.get (get-ok/get-empty) and
// basic.ack/nack, so the generated client's framing and auth are under test.
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { AMQP_SOURCE } from '../src/emit/amqp.ts';
import { QUEUE_SOURCE } from '../src/emit/queue.ts';
import { startService } from './harness.ts';

type FakeAmqp = {
  port: number;
  methods: string[];
  auth: string;
  messages: Map<string, string[]>;
  acked: bigint[];
  nacked: Array<{ tag: bigint; requeue: boolean }>;
  close: () => Promise<void>;
};

function frame(type: number, channel: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(7);
  head[0] = type;
  head.writeUInt16BE(channel, 1);
  head.writeUInt32BE(payload.length, 3);
  return Buffer.concat([head, payload, Buffer.from([0xce])]);
}

function method(channel: number, classId: number, methodId: number, args: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(classId, 0);
  head.writeUInt16BE(methodId, 2);
  return frame(1, channel, Buffer.concat([head, args]));
}

function shortstr(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from([body.length]), body]);
}

function longstr(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

function readShortstr(buf: Buffer, offset: number): { value: string; next: number } {
  const length = buf[offset]!;
  return { value: buf.toString('utf8', offset + 1, offset + 1 + length), next: offset + 1 + length };
}

function fakeAmqp(): Promise<FakeAmqp> {
  const methods: string[] = [];
  const messages = new Map<string, string[]>();
  const acked: bigint[] = [];
  const nacked: Array<{ tag: bigint; requeue: boolean }> = [];
  const delivered = new Map<bigint, { queue: string; text: string }>();
  const record = { auth: '' };
  let nextTag = 0n;
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let header = false;
    let publish: { queue: string; size: number; parts: Buffer[]; got: number } | null = null;
    const send = (data: Buffer): void => { socket.write(data); };
    const getReply = (queue: string): void => {
      const list = messages.get(queue) || [];
      const text = list.shift();
      if (text === undefined) {
        send(method(1, 60, 72, shortstr('')));
        return;
      }
      nextTag += 1n;
      const tag = nextTag;
      delivered.set(tag, { queue, text });
      const tagBytes = Buffer.alloc(8);
      tagBytes.writeBigUInt64BE(tag, 0);
      const args = Buffer.concat([tagBytes, Buffer.from([0]), shortstr(''), shortstr(queue), Buffer.alloc(4)]);
      send(method(1, 60, 71, args));
      const body = Buffer.from(text, 'utf8');
      const head = Buffer.alloc(14);
      head.writeUInt16BE(60, 0);
      head.writeUInt16BE(0, 2);
      head.writeUInt32BE(Math.floor(body.length / 0x100000000), 4);
      head.writeUInt32BE(body.length >>> 0, 8);
      send(frame(2, 1, head));
      send(frame(3, 1, body));
    };
    const handle = (type: number, _channel: number, payload: Buffer): void => {
      if (type === 8) return;
      if (type === 2) {
        if (publish) publish.size = Number(payload.readBigUInt64BE(4));
        return;
      }
      if (type === 3) {
        if (!publish) return;
        publish.parts.push(payload);
        publish.got += payload.length;
        if (publish.got >= publish.size) {
          const list = messages.get(publish.queue) || [];
          list.push(Buffer.concat(publish.parts).toString('utf8'));
          messages.set(publish.queue, list);
          publish = null;
        }
        return;
      }
      if (type !== 1) return;
      const classId = payload.readUInt16BE(0);
      const methodId = payload.readUInt16BE(2);
      methods.push(classId + '.' + methodId);
      if (classId === 10 && methodId === 11) {
        const mechanism = readShortstr(payload, 8);
        const responseLength = payload.readUInt32BE(mechanism.next);
        record.auth = payload.subarray(mechanism.next + 4, mechanism.next + 4 + responseLength).toString('utf8');
        send(method(0, 10, 30, Buffer.concat([
          Buffer.from([0x07, 0xff]),
          Buffer.from([0x00, 0x02, 0x00, 0x00]),
          Buffer.from([0x00, 0x00]),
        ])));
        return;
      }
      if (classId === 10 && methodId === 40) {
        send(method(0, 10, 41, shortstr('')));
        return;
      }
      if (classId === 20 && methodId === 10) {
        send(method(1, 20, 11, longstr('')));
        return;
      }
      if (classId === 50 && methodId === 10) {
        const queue = readShortstr(payload, 6).value;
        send(method(1, 50, 11, Buffer.concat([shortstr(queue), Buffer.alloc(8)])));
        return;
      }
      if (classId === 60 && methodId === 40) {
        const exchange = readShortstr(payload, 6);
        const routing = readShortstr(payload, exchange.next);
        publish = { queue: routing.value, size: 0, parts: [], got: 0 };
        return;
      }
      if (classId === 60 && methodId === 70) {
        getReply(readShortstr(payload, 6).value);
        return;
      }
      if (classId === 60 && methodId === 80) {
        const tag = payload.readBigUInt64BE(4);
        acked.push(tag);
        delivered.delete(tag);
        return;
      }
      if (classId === 60 && methodId === 120) {
        const tag = payload.readBigUInt64BE(4);
        const requeue = payload[13] === 1;
        nacked.push({ tag, requeue });
        const entry = delivered.get(tag);
        if (entry) {
          delivered.delete(tag);
          if (requeue) {
            const list = messages.get(entry.queue) || [];
            list.unshift(entry.text);
            messages.set(entry.queue, list);
          }
        }
        return;
      }
      if (classId === 10 && methodId === 50) {
        send(method(0, 10, 51));
        socket.end();
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!header) {
        if (buffer.length < 8) return;
        assert.deepEqual([...buffer.subarray(0, 8)], [0x41, 0x4d, 0x51, 0x50, 0, 0, 9, 1]);
        buffer = buffer.subarray(8);
        header = true;
        send(method(0, 10, 10, Buffer.concat([
          Buffer.from([0, 9]),
          Buffer.alloc(4),
          longstr('PLAIN'),
          longstr('en_US'),
        ])));
      }
      for (;;) {
        if (buffer.length < 7) return;
        const size = buffer.readUInt32BE(3);
        if (buffer.length < 7 + size + 1) return;
        const type = buffer[0]!;
        const channel = buffer.readUInt16BE(1);
        const payload = buffer.subarray(7, 7 + size);
        buffer = buffer.subarray(7 + size + 1);
        handle(type, channel, payload);
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        methods,
        get auth() { return record.auth; },
        messages,
        acked,
        nacked,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

type AmqpClient = {
  connect: () => Promise<void>;
  publish: (topic: string, text: string) => Promise<boolean>;
  get: (topic: string) => Promise<null | { body: string; deliveryTag: bigint; redelivered: boolean; exchange: string; routingKey: string }>;
  ack: (tag: bigint, multiple?: boolean) => Promise<boolean>;
  nack: (tag: bigint, requeue?: boolean, multiple?: boolean) => Promise<boolean>;
  close: () => Promise<void>;
};

type AmqpQueueDriver = {
  publish: (topic: string, text: string) => Promise<boolean>;
  later: (topic: string, text: string, delayMs: number) => Promise<boolean>;
  receive: (topic: string) => Promise<string | null>;
  ack: (topic: string, text: string) => Promise<boolean>;
  requeue: (topic: string, text: string) => Promise<boolean>;
  dead: (topic: string) => Promise<string[]>;
  removeDead: (topic: string, text: string) => Promise<boolean>;
  cancel: (topic: string, id: string) => Promise<boolean>;
  isCancelled: (topic: string, id: string) => Promise<boolean>;
  forgetCancel: (topic: string, id: string) => Promise<boolean>;
  toDead: (topic: string, text: string) => Promise<boolean>;
  close: () => Promise<void>;
};

function loadFactory() {
  const factory = new Function('net', 'URL', 'Buffer', 'process', AMQP_SOURCE + '\nreturn { createAmqpClient, createAmqpQueueDriver };');
  return (factory as (n: unknown, u: unknown, b: unknown, p: unknown) => {
    createAmqpClient: (url: string) => AmqpClient;
    createAmqpQueueDriver: (url: string) => AmqpQueueDriver;
  })(net, URL, Buffer, process);
}

async function waitFor(what: string, check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for ' + what);
}

test('B393: a queue service selects the AMQP driver from AMQP_URL and ships its source', async () => {
  assert.match(QUEUE_SOURCE, /process\.env\.AMQP_URL \? createAmqpQueueDriver\(process\.env\.AMQP_URL\)/);
  const service = await readFile(new URL('../src/emit/service.ts', import.meta.url), 'utf8');
  assert.match(service, /QUEUE_SOURCE \+ AMQP_SOURCE/);
});

test('B393: the Node AMQP client connects, publishes, gets, acks and nacks', async () => {
  const amqp = await fakeAmqp();
  const { createAmqpClient } = loadFactory();
  const client = createAmqpClient('amqp://arcod:arcod@127.0.0.1:' + amqp.port + '/');
  try {
    assert.throws(() => createAmqpClient('http://127.0.0.1:5672/'), /cannot parse AMQP_URL/);
    await client.publish('jobs', '{"id":1}');
    await client.publish('jobs', 'hello');
    await waitFor('both publishes to reach the broker', () => (amqp.messages.get('jobs') || []).length === 2);
    assert.deepEqual(amqp.messages.get('jobs'), ['{"id":1}', 'hello']);
    assert.equal(amqp.auth, String.fromCharCode(0) + 'arcod' + String.fromCharCode(0) + 'arcod');

    const first = await client.get('jobs');
    assert.ok(first);
    assert.equal(first!.body, '{"id":1}');
    assert.equal(first!.routingKey, 'jobs');
    assert.equal(first!.deliveryTag, 1n);
    await client.ack(first!.deliveryTag);

    const second = await client.get('jobs');
    assert.ok(second);
    assert.equal(second!.body, 'hello');
    await client.nack(second!.deliveryTag, true);
    await waitFor('the nack to reach the broker', () => amqp.nacked.length === 1);
    assert.deepEqual(amqp.nacked, [{ tag: 2n, requeue: true }]);

    // The broker requeued the body; it arrives again with a fresh tag.
    const again = await client.get('jobs');
    assert.ok(again);
    assert.equal(again!.body, 'hello');
    assert.equal(again!.deliveryTag, 3n);
    await client.ack(again!.deliveryTag);
    await waitFor('both acks to reach the broker', () => amqp.acked.length === 2);
    assert.deepEqual(amqp.acked, [1n, 3n]);
    assert.equal(await client.get('jobs'), null);

    for (const seen of ['10.11', '10.31', '10.40', '20.10', '50.10', '60.40', '60.70', '60.80', '60.120']) {
      assert.ok(amqp.methods.includes(seen), 'method ' + seen + ' was on the wire');
    }
    assert.equal(amqp.methods.filter((item) => item === '50.10').length, 1, 'the queue is declared once');
  } finally {
    await client.close();
    await amqp.close();
  }
});

test('B393: a generated service with AMQP_URL publishes to RabbitMQ and its job runs', async () => {
  const amqp = await fakeAmqp();
  const spec = [
    'module amqpjobs @0.1.0 {}',
    'use capability arcod.std.queue @1',
    'error Invalid',
    'service Jobs : http {',
    '  uses events: queue',
    '  effects { allow events.publish }',
    '  contract {',
    '    public op send(id: string) -> bool {',
    '      route: "POST /v1/send"',
    '      effects: events.publish',
    '      errors: Invalid',
    '    }',
    '    public op seen() -> { ids: list<string> } {',
    '      route: "GET /v1/seen"',
    '      errors: Invalid',
    '    }',
    '    job work(id: string) { on: events.jobs retry: 0 }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const impl = {
    send: 'export async function send(input, io) { return { result: await io.queuePublish("jobs", { id: String(input.id) }) }; }',
    seen: 'export async function seen(input, io) { return { result: { ids: JSON.parse(await io.get("seen") || "[]") } }; }',
    work: [
      'export async function work(input, io) {',
      '  const ids = JSON.parse(await io.get("seen") || "[]");',
      '  ids.push(String(input.id));',
      '  await io.set("seen", JSON.stringify(ids));',
      '  return { result: true };',
      '}',
    ].join(String.fromCharCode(10)),
  };
  const svc = await startService(spec, {
    impl,
    env: { AMQP_URL: 'amqp://arcod:arcod@127.0.0.1:' + amqp.port + '/', QUEUE_REDIS_URL: '' },
  });
  try {
    const res = await fetch(svc.base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'g1' }),
    });
    assert.equal(res.status, 201, 'send answered ' + res.status);
    assert.equal(await res.json(), true);
    let ids: string[] = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const body = await (await fetch(svc.base + '/v1/seen')).json() as { ids: string[] };
      ids = body.ids;
      if (ids.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(ids, ['g1'], 'the job ran from the AMQP-delivered message');
    assert.ok(amqp.methods.includes('60.40'), 'the service published over basic.publish');
    assert.ok(amqp.methods.includes('60.70'), 'the consumer polled with basic.get');
    assert.ok(amqp.methods.includes('60.10'), 'the consumer set basic.qos prefetch');
    await waitFor('the job acked its delivery after the handler', () => amqp.acked.length === 1);
  } finally {
    await svc.stop();
    await amqp.close();
  }
});

test('B393: the AMQP driver withholds the ack until the handler settles and caps unacked deliveries', async () => {
  const amqp = await fakeAmqp();
  const { createAmqpQueueDriver } = loadFactory();
  const previous = process.env.ARCod_AMQP_PREFETCH;
  process.env.ARCod_AMQP_PREFETCH = '2';
  const driver = createAmqpQueueDriver('amqp://arcod:arcod@127.0.0.1:' + amqp.port + '/');
  try {
    await driver.publish('jobs', 'first');
    await driver.publish('jobs', 'second');
    await driver.publish('jobs', 'third');
    assert.equal(await driver.receive('jobs'), 'first');
    assert.equal(await driver.receive('jobs'), 'second');
    assert.equal(await driver.receive('jobs'), null, 'prefetch credit exhausted while two deliveries are unacked');
    assert.equal(amqp.acked.length, 0, 'receive must not ack before the handler settles');
    assert.equal(await driver.ack('jobs', 'first'), true);
    await waitFor('the explicit ack to reach the broker', () => amqp.acked.length === 1);
    assert.equal(await driver.receive('jobs'), 'third', 'an ack frees one prefetch credit');
    await driver.ack('jobs', 'second');
    await driver.ack('jobs', 'third');
    await waitFor('all acks to reach the broker', () => amqp.acked.length === 3);
    assert.equal(await driver.ack('jobs', 'missing'), false);
    // requeue settles the original delivery: publish the retry, then ack.
    await driver.publish('jobs', 'fourth');
    assert.equal(await driver.receive('jobs'), 'fourth');
    assert.equal(amqp.acked.length, 3, 'the fourth delivery is still unacked');
    await driver.requeue('jobs', 'fourth-retry');
    await waitFor('the requeued body and its ack to reach the broker', () => (amqp.messages.get('arcod.q.jobs') || []).includes('fourth-retry') && amqp.acked.length === 4);
  } finally {
    if (previous === undefined) delete process.env.ARCod_AMQP_PREFETCH;
    else process.env.ARCod_AMQP_PREFETCH = previous;
    await driver.close();
    await amqp.close();
  }
});

test('B393: the AMQP queue driver publishes, consumes, dead-letters and cancels', async () => {
  const amqp = await fakeAmqp();
  const { createAmqpQueueDriver } = loadFactory();
  const driver = createAmqpQueueDriver('amqp://arcod:arcod@127.0.0.1:' + amqp.port + '/');
  try {
    await driver.publish('jobs', 'one');
    await waitFor('publish to reach the broker', () => (amqp.messages.get('arcod.q.jobs') || []).length === 1);
    assert.equal(await driver.receive('jobs'), 'one');
    assert.equal(await driver.receive('jobs'), null);

    await driver.requeue('jobs', 'two');
    await waitFor('requeue to reach the broker', () => (amqp.messages.get('arcod.q.jobs') || []).length === 1);
    assert.equal(await driver.receive('jobs'), 'two');

    await driver.toDead('jobs', 'bad');
    await waitFor('dead letter to reach the broker', () => (amqp.messages.get('arcod.q.jobs.dead') || []).length === 1);
    assert.deepEqual(await driver.dead('jobs'), ['bad']);
    await waitFor('dead list restored', () => (amqp.messages.get('arcod.q.jobs.dead') || []).length === 1);
    assert.equal(await driver.removeDead('jobs', 'bad'), true);
    assert.equal(await driver.removeDead('jobs', 'bad'), false);
    assert.deepEqual(await driver.dead('jobs'), []);

    await driver.later('jobs', 'later', 20);
    await waitFor('delayed message to arrive', () => (amqp.messages.get('arcod.q.jobs') || []).includes('later'));

    await driver.cancel('jobs', 'job-1');
    assert.equal(await driver.isCancelled('jobs', 'job-1'), true);
    await driver.forgetCancel('jobs', 'job-1');
    assert.equal(await driver.isCancelled('jobs', 'job-1'), false);
  } finally {
    await driver.close();
    await amqp.close();
  }
});
