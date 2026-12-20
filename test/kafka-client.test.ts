// B393 slice 4: the Kafka wire client. An in-process broker answers Metadata v1,
// Produce v0 and Fetch v0 with the legacy message set (magic 0), so the
// generated client's framing, leader lookup and message set are under test.
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { KAFKA_SOURCE } from '../src/emit/kafka.ts';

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
