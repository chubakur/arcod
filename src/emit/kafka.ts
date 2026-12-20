// B393: Kafka wire client for the Node runtime (KAFKA_BROKERS). No packages,
// same rule as the AMQP and Redis clients: length-prefixed requests, Metadata
// v1 (leader lookup), Produce v0 and Fetch v0 with the legacy message set
// (magic 0). Consumer groups, offset commit and the driver wrapper come on
// top of this half in the next slices.
export const KAFKA_SOURCE = String.raw`// ---------- kafka ----------
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function kafkaError(code) {
  const names = {
    1: 'OFFSET_OUT_OF_RANGE',
    3: 'UNKNOWN_TOPIC_OR_PARTITION',
    5: 'LEADER_NOT_AVAILABLE',
    6: 'NOT_LEADER_FOR_PARTITION',
    7: 'REQUEST_TIMED_OUT',
  };
  return new Error('kafka: ' + (names[code] || 'error ' + code));
}

function createKafkaClient(brokers) {
  const list = String(brokers || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (list.length === 0) throw new Error('kafka: no brokers in KAFKA_BROKERS');
  const bootstrap = list.map((item) => {
    const idx = item.lastIndexOf(':');
    const host = idx > 0 ? item.slice(0, idx) : item;
    const port = Number(idx > 0 ? item.slice(idx + 1) : 9092);
    if (!host || !Number(port)) throw new Error('kafka: cannot parse broker ' + item);
    return { host, port };
  });
  const timeoutMs = Number(process.env.ARCod_KAFKA_TIMEOUT_MS || 5000);
  let socket = null;
  let endpointKey = '';
  let connecting = null;
  let buffer = Buffer.alloc(0);
  let correlation = 0;
  let current = null;
  let chain = Promise.resolve();
  const metadataCache = new Map();

  function serial(work) {
    const next = chain.then(work, work);
    chain = next.then(() => {}, () => {});
    return next;
  }

  function failCurrent(error) {
    if (current) {
      const waiter = current;
      current = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const size = buffer.readInt32BE(0);
      if (size < 4) {
        failCurrent(new Error('kafka: malformed response frame'));
        return;
      }
      if (buffer.length < 4 + size) return;
      const frame = buffer.subarray(4, 4 + size);
      buffer = buffer.subarray(4 + size);
      if (!current) continue;
      const waiter = current;
      current = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      const id = frame.readInt32BE(0);
      if (id !== waiter.id) {
        waiter.reject(new Error('kafka: correlation id mismatch'));
        continue;
      }
      waiter.resolve(frame.subarray(4));
    }
  }

  function connectTo(endpoint) {
    const key = endpoint.host + ':' + endpoint.port;
    if (socket && !socket.destroyed && endpointKey === key) return Promise.resolve();
    if (connecting && endpointKey === key) return connecting;
    if (socket && !socket.destroyed) {
      try { socket.destroy(); } catch (ignored) {}
    }
    socket = null;
    buffer = Buffer.alloc(0);
    endpointKey = key;
    connecting = new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.createConnection({ host: endpoint.host, port: endpoint.port });
      socket = sock;
      const timer = timeoutMs > 0 ? setTimeout(() => fail(new Error('kafka: connect timeout')), timeoutMs) : null;
      function fail(error) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        connecting = null;
        if (socket === sock) socket = null;
        failCurrent(error);
        reject(error);
        sock.destroy();
      }
      sock.on('connect', () => {
        if (timer) clearTimeout(timer);
        settled = true;
        connecting = null;
        resolve();
      });
      sock.on('data', onData);
      sock.on('error', (error) => {
        fail(error);
        failCurrent(error);
      });
      sock.on('close', () => {
        if (socket === sock) socket = null;
        failCurrent(new Error('kafka: connection closed'));
      });
    });
    return connecting;
  }

  function request(endpoint, apiKey, apiVersion, body) {
    return serial(async () => {
      await connectTo(endpoint);
      if (!socket || socket.destroyed) throw new Error('kafka: not connected');
      correlation = (correlation + 1) | 0;
      const id = correlation;
      const head = Buffer.alloc(8);
      head.writeInt16BE(apiKey, 0);
      head.writeInt16BE(apiVersion, 2);
      head.writeInt32BE(id, 4);
      const client = Buffer.from(clientId, 'utf8');
      const clientHead = Buffer.alloc(2);
      clientHead.writeInt16BE(client.length, 0);
      const payload = Buffer.concat([head, clientHead, client, body]);
      const frame = Buffer.alloc(4 + payload.length);
      frame.writeInt32BE(payload.length, 0);
      payload.copy(frame, 4);
      const result = new Promise((resolve, reject) => {
        const waiter = { id, resolve, reject, timer: null };
        if (timeoutMs > 0) {
          waiter.timer = setTimeout(() => {
            if (current === waiter) current = null;
            reject(new Error('kafka: request timeout'));
          }, timeoutMs);
        }
        current = waiter;
      });
      socket.write(frame);
      return result;
    });
  }

  function writer() {
    const parts = [];
    const api = {
      int8: (value) => { const b = Buffer.alloc(1); b.writeInt8(value, 0); parts.push(b); return api; },
      int16: (value) => { const b = Buffer.alloc(2); b.writeInt16BE(value, 0); parts.push(b); return api; },
      int32: (value) => { const b = Buffer.alloc(4); b.writeInt32BE(value, 0); parts.push(b); return api; },
      int64: (value) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(value), 0); parts.push(b); return api; },
      uint32: (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value >>> 0, 0); parts.push(b); return api; },
      str: (value) => {
        const body = Buffer.from(String(value), 'utf8');
        const head = Buffer.alloc(2);
        head.writeInt16BE(body.length, 0);
        parts.push(head, body);
        return api;
      },
      nullable: (value) => {
        if (value === null || value === undefined) return api.int32(-1);
        const body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
        api.int32(body.length);
        parts.push(body);
        return api;
      },
      raw: (value) => { parts.push(Buffer.isBuffer(value) ? value : Buffer.from(value)); return api; },
      build: () => Buffer.concat(parts),
    };
    return api;
  }

  const clientId = 'arcod';

  function reader(bytes) {
    let offset = 0;
    const need = (count) => {
      if (offset + count > bytes.length) throw new Error('kafka: truncated response');
    };
    const api = {
      int8: () => { need(1); const v = bytes.readInt8(offset); offset += 1; return v; },
      int16: () => { need(2); const v = bytes.readInt16BE(offset); offset += 2; return v; },
      int32: () => { need(4); const v = bytes.readInt32BE(offset); offset += 4; return v; },
      int64: () => { need(8); const v = Number(bytes.readBigInt64BE(offset)); offset += 8; return v; },
      str: () => {
        const length = api.int16();
        need(length);
        const v = bytes.toString('utf8', offset, offset + length);
        offset += length;
        return v;
      },
      nullableStr: () => {
        const length = api.int16();
        if (length < 0) return null;
        need(length);
        const v = bytes.toString('utf8', offset, offset + length);
        offset += length;
        return v;
      },
      nullableBytes: () => {
        const length = api.int32();
        if (length < 0) return null;
        need(length);
        const v = bytes.subarray(offset, offset + length);
        offset += length;
        return v;
      },
      array: (item) => {
        const count = api.int32();
        if (count < 0) return null;
        const out = [];
        for (let i = 0; i < count; i += 1) out.push(item(api));
        return out;
      },
      remaining: () => bytes.length - offset,
    };
    return api;
  }

  async function metadataRaw(topic) {
    const body = writer().int32(1).str(topic).build();
    const response = reader(await request(bootstrap[0], 3, 1, body));
    const brokers = response.array((r) => ({ id: r.int32(), host: r.str(), port: r.int32(), rack: r.nullableStr() })) || [];
    response.int32();
    const topics = response.array((r) => {
      const errorCode = r.int16();
      const name = r.str();
      r.int8();
      const partitions = r.array((p) => {
        const partError = p.int16();
        const partition = p.int32();
        const leader = p.int32();
        const replicas = p.array((x) => x.int32()) || [];
        const isr = p.array((x) => x.int32()) || [];
        return { errorCode: partError, partition, leader, replicas, isr };
      }) || [];
      return { errorCode, name, partitions };
    }) || [];
    if (topics.length === 0) throw new Error('kafka: no metadata for ' + topic);
    if (topics[0].errorCode !== 0) throw kafkaError(topics[0].errorCode);
    return { brokers, partitions: topics[0].partitions };
  }

  async function metadata(topic, force) {
    if (!force && metadataCache.has(topic)) return metadataCache.get(topic);
    const raw = await metadataRaw(topic);
    const byId = new Map(raw.brokers.map((broker) => [broker.id, { host: broker.host, port: broker.port }]));
    const partitions = raw.partitions.map((part) => {
      if (part.errorCode !== 0) throw kafkaError(part.errorCode);
      const leader = byId.get(part.leader);
      if (!leader) throw new Error('kafka: leader ' + part.leader + ' is not in metadata');
      return { partition: part.partition, leader };
    });
    if (partitions.length === 0) throw new Error('kafka: topic ' + topic + ' has no partitions');
    const result = { topic, partitions };
    metadataCache.set(topic, result);
    return result;
  }

  function messageSet(offset, value) {
    const valueBytes = value === null || value === undefined ? null : Buffer.from(String(value), 'utf8');
    const tail = writer().int8(0).int8(0).nullable(null).nullable(valueBytes).build();
    const crcHead = Buffer.alloc(4);
    crcHead.writeUInt32BE(crc32(tail), 0);
    const message = Buffer.concat([crcHead, tail]);
    return writer().int64(offset).int32(message.length).raw(message).build();
  }

  async function produce(topic, text, partition) {
    const info = await metadata(topic);
    const target = info.partitions.find((item) => item.partition === (partition || 0)) || info.partitions[0];
    const records = messageSet(0, text);
    const body = writer()
      .int16(1)
      .int32(5000)
      .int32(1).str(topic)
      .int32(1).int32(target.partition).nullable(records)
      .build();
    const response = reader(await request(target.leader, 0, 0, body));
    const topics = response.array((r) => ({
      name: r.str(),
      partitions: r.array((p) => ({ partition: p.int32(), errorCode: p.int16(), baseOffset: p.int64() })) || [],
    })) || [];
    const part = topics[0] && topics[0].partitions[0];
    if (!part) throw new Error('kafka: empty produce response');
    if (part.errorCode !== 0) throw kafkaError(part.errorCode);
    return { partition: part.partition, baseOffset: part.baseOffset };
  }

  async function fetch(topic, offset, partition, maxBytes) {
    const info = await metadata(topic);
    const target = info.partitions.find((item) => item.partition === (partition || 0)) || info.partitions[0];
    const limit = Math.max(1, Number(maxBytes) || 1048576);
    const body = writer()
      .int32(-1)
      .int32(100)
      .int32(1)
      .int32(1).str(topic)
      .int32(1).int32(target.partition).int64(offset).int32(limit)
      .build();
    const response = reader(await request(target.leader, 1, 0, body));
    const topics = response.array((r) => ({
      name: r.str(),
      partitions: r.array((p) => ({
        partition: p.int32(),
        errorCode: p.int16(),
        highWatermark: p.int64(),
        records: p.nullableBytes(),
      })) || [],
    })) || [];
    const part = topics[0] && topics[0].partitions[0];
    if (!part) throw new Error('kafka: empty fetch response');
    if (part.errorCode !== 0) throw kafkaError(part.errorCode);
    const messages = [];
    const records = part.records || Buffer.alloc(0);
    let pos = 0;
    while (pos + 12 <= records.length) {
      const msgOffset = Number(records.readBigInt64BE(pos));
      const size = records.readInt32BE(pos + 8);
      pos += 12;
      if (size < 9 || pos + size > records.length) break;
      const message = records.subarray(pos, pos + size);
      pos += size;
      const magic = message.readInt8(4);
      let mpos = 6;
      const keyLen = message.readInt32BE(mpos);
      mpos += 4;
      if (keyLen >= 0) mpos += keyLen;
      if (mpos + 4 > message.length) break;
      const valueLen = message.readInt32BE(mpos);
      mpos += 4;
      const value = valueLen >= 0 && mpos + valueLen <= message.length
        ? message.toString('utf8', mpos, mpos + valueLen)
        : null;
      const key = keyLen >= 0 ? message.toString('utf8', 10, 10 + keyLen) : null;
      messages.push({ offset: msgOffset, magic, key, value });
    }
    return { partition: part.partition, highWatermark: part.highWatermark, messages };
  }

  async function close() {
    if (socket && !socket.destroyed) {
      try { socket.end(); } catch (ignored) {}
    }
    socket = null;
    connecting = null;
    failCurrent(new Error('kafka: closed'));
  }

  return {
    metadata: (topic) => metadata(topic, true),
    produce: (topic, text, partition) => produce(topic, text, partition),
    fetch: (topic, offset, partition, maxBytes) => fetch(topic, offset, partition, maxBytes),
    close,
  };
}
`;
