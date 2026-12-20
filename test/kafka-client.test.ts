// B393 slice 4: the Kafka wire client. An in-process broker answers Metadata v1,
// Produce v0 and Fetch v0 with the legacy message set (magic 0), so the
// generated client's framing, leader lookup and message set are under test.
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { KAFKA_SOURCE } from '../src/emit/kafka.ts';
import { startService } from './harness.ts';

type FakeKafka = {
  port: number;
  methods: string[];
  topics: Map<string, string[]>;
  close: () => Promise<void>;
};

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function str(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(2);
  head.writeInt16BE(body.length, 0);
  return Buffer.concat([head, body]);
}

function int16(value: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16BE(value, 0);
  return b;
}

function int32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value, 0);
  return b;
}

function int64(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(value), 0);
  return b;
}

function messageSet(offset: number, value: string): Buffer {
  const body = Buffer.from(value, 'utf8');
  const tail = Buffer.concat([Buffer.from([0, 0]), int32(-1), int32(body.length), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(tail), 0);
  const message = Buffer.concat([crc, tail]);
  return Buffer.concat([int64(offset), int32(message.length), message]);
}

function fakeKafka(): Promise<FakeKafka> {
  const methods: string[] = [];
  const topics = new Map<string, string[]>();
  const committed = new Map<string, number>();
  let generation = 0;
  let leaderMember = '';
  const assignmentByMember = new Map<string, Buffer>();
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    const send = (correlation: number, body: Buffer): void => {
      const payload = Buffer.concat([int32(correlation), body]);
      socket.write(Buffer.concat([int32(payload.length), payload]));
    };
    const handle = (frame: Buffer): void => {
      const apiKey = frame.readInt16BE(0);
      const apiVersion = frame.readInt16BE(2);
      const correlation = frame.readInt32BE(4);
      let pos = 8;
      const clientLen = frame.readInt16BE(pos);
      pos += 2 + clientLen;
      methods.push(apiKey + '.' + apiVersion);
      const readStr = (): string => {
        const len = frame.readInt16BE(pos);
        pos += 2;
        const value = frame.toString('utf8', pos, pos + len);
        pos += len;
        return value;
      };
      if (apiKey === 10) {
        readStr();
        send(correlation, Buffer.concat([int16(0), int32(0), str('127.0.0.1'), int32(port)]));
        return;
      }
      if (apiKey === 11) {
        readStr();
        pos += 4;
        let memberId = readStr();
        readStr();
        const protocolCount = frame.readInt32BE(pos);
        pos += 4;
        let protocolName = '';
        for (let i = 0; i < protocolCount; i += 1) {
          protocolName = readStr();
          const size = frame.readInt32BE(pos);
          pos += 4 + size;
        }
        if (!memberId) memberId = 'member-1';
        leaderMember = memberId;
        generation += 1;
        const metadata = Buffer.concat([int16(0), int32(1), str('jobs'), int32(-1)]);
        const member = Buffer.concat([str(memberId), int32(metadata.length), metadata]);
        send(correlation, Buffer.concat([
          int16(0), int32(generation), str(protocolName), str(leaderMember), str(memberId), int32(1), member,
        ]));
        return;
      }
      if (apiKey === 14) {
        readStr();
        pos += 4;
        const memberId = readStr();
        const count = frame.readInt32BE(pos);
        pos += 4;
        for (let i = 0; i < count; i += 1) {
          const id = readStr();
          const size = frame.readInt32BE(pos);
          pos += 4;
          assignmentByMember.set(id, frame.subarray(pos, pos + size));
          pos += size;
        }
        const assigned = assignmentByMember.get(memberId) || Buffer.concat([int16(0), int32(0), int32(-1)]);
        send(correlation, Buffer.concat([int16(0), int32(assigned.length), assigned]));
        return;
      }
      if (apiKey === 12) {
        readStr();
        pos += 4;
        readStr();
        send(correlation, int16(0));
        return;
      }
      if (apiKey === 8) {
        readStr();
        pos += 4;
        readStr();
        pos += 8;
        const topicCount = frame.readInt32BE(pos);
        pos += 4;
        const out: Buffer[] = [int32(topicCount)];
        for (let t = 0; t < topicCount; t += 1) {
          const name = readStr();
          const partCount = frame.readInt32BE(pos);
          pos += 4;
          const parts: Buffer[] = [int32(partCount)];
          for (let p = 0; p < partCount; p += 1) {
            const partition = frame.readInt32BE(pos);
            pos += 4;
            const offset = Number(frame.readBigInt64BE(pos));
            pos += 8;
            readStr();
            committed.set(name + ':' + partition, offset);
            parts.push(int32(partition), int16(0));
          }
          out.push(str(name), ...parts);
        }
        send(correlation, Buffer.concat(out));
        return;
      }
      if (apiKey === 9) {
        readStr();
        const topicCount = frame.readInt32BE(pos);
        pos += 4;
        const out: Buffer[] = [int32(topicCount)];
        for (let t = 0; t < topicCount; t += 1) {
          const name = readStr();
          const partCount = frame.readInt32BE(pos);
          pos += 4;
          const parts: Buffer[] = [int32(partCount)];
          for (let p = 0; p < partCount; p += 1) {
            const partition = frame.readInt32BE(pos);
            pos += 4;
            const offset = committed.has(name + ':' + partition) ? committed.get(name + ':' + partition)! : -1;
            parts.push(int32(partition), int64(offset), str(''), int16(0));
          }
          out.push(str(name), ...parts);
        }
        send(correlation, Buffer.concat(out));
        return;
      }
      if (apiKey === 13) {
        readStr();
        readStr();
        send(correlation, int16(0));
        return;
      }
      if (apiKey === 3) {
        const count = frame.readInt32BE(pos);
        pos += 4;
        const wanted: string[] = [];
        for (let i = 0; i < count; i += 1) {
          const len = frame.readInt16BE(pos);
          wanted.push(frame.toString('utf8', pos + 2, pos + 2 + len));
          pos += 2 + len;
        }
        const brokers = Buffer.concat([int32(1), int32(0), str('127.0.0.1'), int32(port), int16(-1)]);
        const controller = int32(0);
        const topicParts = [int32(wanted.length)];
        for (const name of wanted) {
          topicParts.push(int16(0), str(name), Buffer.from([0]));
          topicParts.push(int32(1), int16(0), int32(0), int32(0), int32(1), int32(0), int32(1), int32(0));
        }
        send(correlation, Buffer.concat([brokers, controller, ...topicParts]));
        return;
      }
      if (apiKey === 0) {
        pos += 2 + 4; // acks, timeout
        const topicCount = frame.readInt32BE(pos);
        pos += 4;
        const out: Buffer[] = [int32(topicCount)];
        for (let t = 0; t < topicCount; t += 1) {
          const len = frame.readInt16BE(pos);
          const name = frame.toString('utf8', pos + 2, pos + 2 + len);
          pos += 2 + len;
          const partCount = frame.readInt32BE(pos);
          pos += 4;
          const list = topics.get(name) || [];
          const parts: Buffer[] = [int32(partCount)];
          for (let p = 0; p < partCount; p += 1) {
            const partition = frame.readInt32BE(pos);
            pos += 4;
            const size = frame.readInt32BE(pos);
            pos += 4;
            const set = frame.subarray(pos, pos + size);
            pos += size;
            let ipos = 0;
            while (ipos + 12 <= set.length) {
              const msize = set.readInt32BE(ipos + 8);
              const message = set.subarray(ipos + 12, ipos + 12 + msize);
              const keyLen = message.readInt32BE(6);
              const valueLen = message.readInt32BE(10 + (keyLen >= 0 ? keyLen : 0));
              const vpos = 14 + (keyLen >= 0 ? keyLen : 0);
              list.push(message.toString('utf8', vpos, vpos + valueLen));
              ipos += 12 + msize;
            }
            topics.set(name, list);
            parts.push(int32(partition), int16(0), int64(list.length - 1));
          }
          out.push(str(name), ...parts);
        }
        send(correlation, Buffer.concat(out));
        return;
      }
      if (apiKey === 1) {
        pos += 4 + 4 + 4; // replica, max wait, min bytes
        const topicCount = frame.readInt32BE(pos);
        pos += 4;
        const out: Buffer[] = [int32(topicCount)];
        for (let t = 0; t < topicCount; t += 1) {
          const len = frame.readInt16BE(pos);
          const name = frame.toString('utf8', pos + 2, pos + 2 + len);
          pos += 2 + len;
          const partCount = frame.readInt32BE(pos);
          pos += 4;
          const list = topics.get(name) || [];
          const parts: Buffer[] = [int32(partCount)];
          for (let p = 0; p < partCount; p += 1) {
            const partition = frame.readInt32BE(pos);
            const offset = Number(frame.readBigInt64BE(pos + 4));
            pos += 12 + 4; // partition, offset, max bytes
            const sets = list.slice(offset).map((text, idx) => messageSet(offset + idx, text));
            const records = Buffer.concat(sets);
            parts.push(int32(partition), int16(0), int64(list.length), int32(records.length), records);
          }
          out.push(str(name), ...parts);
        }
        send(correlation, Buffer.concat(out));
        return;
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const size = buffer.readInt32BE(0);
        if (buffer.length < 4 + size) return;
        const frame = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        handle(frame);
      }
    });
    socket.on('error', () => {});
  });
  let port = 0;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, methods, topics, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

type KafkaClient = {
  metadata: (topic: string) => Promise<{ topic: string; partitions: Array<{ partition: number; leader: { host: string; port: number } }> }>;
  produce: (topic: string, text: string, partition?: number) => Promise<{ partition: number; baseOffset: number }>;
  fetch: (topic: string, offset: number, partition?: number, maxBytes?: number) => Promise<{ partition: number; highWatermark: number; messages: Array<{ offset: number; value: string | null }> }>;
  joinGroup: (group: string, memberId: string, topics: string[], options?: { sessionTimeoutMs?: number }) => Promise<{ generationId: number; leaderId: string; memberId: string; members: Array<{ memberId: string; metadata: Buffer | null }> }>;
  syncGroup: (group: string, generationId: number, memberId: string, assignments: Array<{ memberId: string; assignment: Buffer }>) => Promise<Array<{ topic: string; partition: number }>>;
  heartbeat: (group: string, generationId: number, memberId: string) => Promise<boolean>;
  offsetFetch: (group: string, topics: Array<{ topic: string; partitions: number[] }>) => Promise<Map<string, number>>;
  offsetCommit: (group: string, generationId: number, memberId: string, offsets: Array<{ topic: string; partition: number; offset: number }>) => Promise<boolean>;
  leaveGroup: (group: string, memberId: string) => Promise<boolean>;
  joinConsumer: (group: string, topics: string[], callbacks?: { onAssigned?: (parts: Array<{ topic: string; partition: number }>) => void; onError?: (error: unknown) => void }) => Promise<{ memberId: string; generationId: number; partitions: Array<{ topic: string; partition: number }>; leave: () => Promise<void> }>;
  close: () => Promise<void>;
};

function loadFactory() {
  const factory = new Function('net', 'Buffer', 'process', KAFKA_SOURCE + '\nreturn { createKafkaClient };');
  return (factory as (n: unknown, b: unknown, p: unknown) => { createKafkaClient: (brokers: string) => KafkaClient })(net, Buffer, process);
}

test('B393: the Kafka client looks up a leader, produces and fetches by offset', async () => {
  const kafka = await fakeKafka();
  const { createKafkaClient } = loadFactory();
  assert.throws(() => createKafkaClient(''), /no brokers/);
  const client = createKafkaClient(' 127.0.0.1:' + kafka.port + ' ');
  try {
    const meta = await client.metadata('jobs');
    assert.equal(meta.topic, 'jobs');
    assert.equal(meta.partitions.length, 1);
    assert.deepEqual(meta.partitions[0]!.leader, { host: '127.0.0.1', port: kafka.port });

    const first = await client.produce('jobs', 'one');
    assert.deepEqual(first, { partition: 0, baseOffset: 0 });
    const second = await client.produce('jobs', 'two');
    assert.deepEqual(second, { partition: 0, baseOffset: 1 });
    assert.deepEqual(kafka.topics.get('jobs'), ['one', 'two']);

    const all = await client.fetch('jobs', 0);
    assert.equal(all.highWatermark, 2);
    assert.deepEqual(all.messages.map((item) => [item.offset, item.value]), [[0, 'one'], [1, 'two']]);

    const rest = await client.fetch('jobs', 1);
    assert.deepEqual(rest.messages.map((item) => [item.offset, item.value]), [[1, 'two']]);

    const empty = await client.fetch('jobs', 2);
    assert.deepEqual(empty.messages, []);
    assert.ok(kafka.methods.includes('3.1'), 'metadata v1 on the wire');
    assert.ok(kafka.methods.includes('0.0'), 'produce v0 on the wire');
    assert.ok(kafka.methods.includes('1.0'), 'fetch v0 on the wire');
  } finally {
    await client.close();
    await kafka.close();
  }
});

test('B393: a Kafka consumer joins a group, commits offsets and fetches them back', async () => {
  const kafka = await fakeKafka();
  const { createKafkaClient } = loadFactory();
  const client = createKafkaClient('127.0.0.1:' + kafka.port);
  try {
    const joined = await client.joinGroup('arcod-jobs', '', ['jobs']);
    assert.equal(joined.memberId, 'member-1');
    assert.equal(joined.leaderId, 'member-1');
    assert.equal(joined.generationId, 1);

    const before = await client.offsetFetch('arcod-jobs', [{ topic: 'jobs', partitions: [0] }]);
    assert.equal(before.get('jobs:0'), -1);

    assert.equal(await client.heartbeat('arcod-jobs', joined.generationId, joined.memberId), true);
    assert.equal(await client.offsetCommit('arcod-jobs', joined.generationId, joined.memberId, [{ topic: 'jobs', partition: 0, offset: 2 }]), true);
    const after = await client.offsetFetch('arcod-jobs', [{ topic: 'jobs', partitions: [0] }]);
    assert.equal(after.get('jobs:0'), 2);

    const consumer = await client.joinConsumer('arcod-jobs', ['jobs']);
    assert.deepEqual(consumer.partitions, [{ topic: 'jobs', partition: 0 }]);
    await consumer.leave();
    await client.leaveGroup('arcod-jobs', joined.memberId);

    assert.ok(kafka.methods.includes('10.0'), 'find coordinator v0');
    assert.ok(kafka.methods.includes('11.0'), 'join group v0');
    assert.ok(kafka.methods.includes('14.0'), 'sync group v0');
    assert.ok(kafka.methods.includes('12.0'), 'heartbeat v0');
    assert.ok(kafka.methods.includes('8.2'), 'offset commit v2');
    assert.ok(kafka.methods.includes('9.1'), 'offset fetch v1');
    assert.ok(kafka.methods.includes('13.0'), 'leave group v0');
  } finally {
    await client.close();
    await kafka.close();
  }
});

test('B393: the Kafka queue driver publishes, consumes with a group, acks and dead-letters', async () => {
  const kafka = await fakeKafka();
  const factory = new Function('net', 'Buffer', 'process', KAFKA_SOURCE + '\nreturn { createKafkaQueueDriver };');
  const load = factory as (n: unknown, b: unknown, p: unknown) => {
    createKafkaQueueDriver: (brokers: string) => {
      publish: (topic: string, text: string) => Promise<boolean>;
      receive: (topic: string) => Promise<string | null>;
      ack: (topic: string, text: string) => Promise<boolean>;
      toDead: (topic: string, text: string) => Promise<boolean>;
      dead: (topic: string) => Promise<string[]>;
      close: () => Promise<void>;
    };
  };
  const { createKafkaQueueDriver } = load(net, Buffer, process);
  const driver = createKafkaQueueDriver('127.0.0.1:' + kafka.port);
  try {
    await driver.publish('jobs', 'one');
    const got = await driver.receive('jobs');
    assert.equal(got, 'one');
    assert.equal(await driver.ack('jobs', 'one'), true);
    assert.equal(await driver.receive('jobs'), null);

    await driver.publish('jobs', 'two');
    const second = await driver.receive('jobs');
    assert.equal(second, 'two');
    assert.equal(await driver.toDead('jobs', 'two'), true);
    assert.deepEqual(await driver.dead('jobs'), ['two']);
  } finally {
    await driver.close();
  }

  const restarted = createKafkaQueueDriver('127.0.0.1:' + kafka.port);
  try {
    assert.equal(await restarted.receive('jobs'), null, 'the committed offset survives a worker restart');
    await restarted.publish('jobs', 'three');
    assert.equal(await restarted.receive('jobs'), 'three');
  } finally {
    await restarted.close();
    await kafka.close();
  }
});

test('B393: a generated service with KAFKA_BROKERS publishes to Kafka and its job runs', async () => {
  const kafka = await fakeKafka();
  const spec = [
    'module kafkajobs @0.1.0 {}',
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
    env: { KAFKA_BROKERS: '127.0.0.1:' + kafka.port, AMQP_URL: '', QUEUE_REDIS_URL: '' },
  });
  try {
    const res = await fetch(svc.base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k1' }),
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
    assert.deepEqual(ids, ['k1'], 'the job ran from the Kafka-delivered message');
    assert.ok(kafka.methods.includes('0.0'), 'the service produced over Produce v0');
    assert.ok(kafka.methods.includes('1.0'), 'the consumer fetched with Fetch v0');
    assert.ok(kafka.methods.includes('11.0'), 'the consumer joined a group');
    assert.ok(kafka.methods.includes('8.2'), 'the consumer committed its offset after the handler');
  } finally {
    await svc.stop();
    await kafka.close();
  }
});
