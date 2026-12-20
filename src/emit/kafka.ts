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
    15: 'COORDINATOR_NOT_AVAILABLE',
    16: 'NOT_COORDINATOR',
    22: 'ILLEGAL_GENERATION',
    25: 'UNKNOWN_MEMBER_ID',
    27: 'REBALANCE_IN_PROGRESS',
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

  // B393 slice 5: consumer groups. The client joins a group, takes the
  // leader's partition assignment (range over topic partitions), heartbeats
  // and commits/fetches offsets. Wire versions: FindCoordinator v0,
  // JoinGroup v0, SyncGroup v0, Heartbeat v0, OffsetCommit v2, OffsetFetch
  // v1, LeaveGroup v0 — all served by Kafka 3.x.
  const coordinators = new Map();
  let memberSeq = 0;

  function expectOk(api, code, what) {
    if (code !== 0) throw new Error(what + ': ' + kafkaError(code).message);
    return api;
  }

  async function findCoordinator(group, force) {
    if (!force && coordinators.has(group)) return coordinators.get(group);
    const body = writer().str(group).build();
    const response = reader(await request(bootstrap[0], 10, 0, body));
    expectOk(response, response.int16(), 'find coordinator');
    const nodeId = response.int32();
    const host = response.str();
    const port = response.int32();
    if (!host || !Number(port)) throw new Error('kafka: bad coordinator endpoint');
    const endpoint = { nodeId, host, port };
    coordinators.set(group, endpoint);
    return endpoint;
  }

  function subscriptionBytes(topics) {
    const api = writer().int16(0).int32(topics.length);
    for (const topic of topics) api.str(topic);
    api.nullable(null);
    return api.build();
  }

  function parseSubscription(bytes) {
    if (!bytes) return [];
    const r = reader(bytes);
    r.int16();
    return r.array((x) => x.str()) || [];
  }

  function assignmentBytes(assignments) {
    const api = writer().int16(0).int32(assignments.length);
    for (const item of assignments) {
      api.str(item.topic).int32(item.partitions.length);
      for (const part of item.partitions) api.int32(part);
    }
    api.nullable(null);
    return api.build();
  }

  function parseAssignment(bytes) {
    const out = [];
    if (!bytes || bytes.length === 0) return out;
    const r = reader(bytes);
    r.int16();
    const topics = r.array((x) => {
      const topic = x.str();
      const partitions = x.array((p) => p.int32()) || [];
      return { topic, partitions };
    }) || [];
    for (const topic of topics) {
      for (const partition of topic.partitions) out.push({ topic: topic.topic, partition });
    }
    return out;
  }

  async function joinGroup(group, memberId, topics, options) {
    const opts = options || {};
    const sessionTimeout = Math.max(1000, Number(opts.sessionTimeoutMs || process.env.ARCod_KAFKA_SESSION_MS || 10000));
    const protocol = 'arcod';
    const body = writer()
      .str(group)
      .int32(sessionTimeout)
      .str(memberId || '')
      .str('consumer')
      .int32(1).str(protocol).nullable(subscriptionBytes(topics))
      .build();
    let coord = await findCoordinator(group);
    let response = reader(await request(coord, 11, 0, body));
    let errorCode = response.int16();
    if (errorCode === 15 || errorCode === 16) {
      coordinators.delete(group);
      coord = await findCoordinator(group, true);
      response = reader(await request(coord, 11, 0, body));
      errorCode = response.int16();
    }
    expectOk(response, errorCode, 'join group');
    const generationId = response.int32();
    const groupProtocol = response.str();
    const leaderId = response.str();
    const assignedMemberId = response.str();
    const members = response.array((r) => ({ memberId: r.str(), metadata: r.nullableBytes() })) || [];
    return { generationId, protocol: groupProtocol, leaderId, memberId: assignedMemberId, members };
  }

  async function syncGroup(group, generationId, memberId, assignments) {
    const list = assignments || [];
    const api = writer().str(group).int32(generationId).str(memberId).int32(list.length);
    for (const item of list) api.str(item.memberId).nullable(item.assignment);
    const coord = await findCoordinator(group);
    const response = reader(await request(coord, 14, 0, api.build()));
    expectOk(response, response.int16(), 'sync group');
    return parseAssignment(response.nullableBytes());
  }

  async function heartbeat(group, generationId, memberId) {
    const body = writer().str(group).int32(generationId).str(memberId).build();
    const coord = await findCoordinator(group);
    const response = reader(await request(coord, 12, 0, body));
    const errorCode = response.int16();
    if (errorCode === 15 || errorCode === 16) coordinators.delete(group);
    expectOk(response, errorCode, 'heartbeat');
    return true;
  }

  async function offsetFetch(group, topics) {
    const api = writer().str(group).int32(topics.length);
    for (const item of topics) {
      api.str(item.topic).int32(item.partitions.length);
      for (const part of item.partitions) api.int32(part);
    }
    const coord = await findCoordinator(group);
    const response = reader(await request(coord, 9, 1, api.build()));
    const out = new Map();
    const list = response.array((r) => ({
      topic: r.str(),
      partitions: r.array((p) => ({ partition: p.int32(), offset: p.int64(), metadata: p.str(), errorCode: p.int16() })) || [],
    })) || [];
    for (const topic of list) {
      for (const part of topic.partitions) {
        if (part.errorCode !== 0) throw kafkaError(part.errorCode);
        out.set(topic.topic + ':' + part.partition, part.offset);
      }
    }
    return out;
  }

  async function offsetCommit(group, generationId, memberId, offsets) {
    const api = writer()
      .str(group)
      .int32(generationId)
      .str(memberId)
      .int64(-1)
      .int32(offsets.length);
    for (const item of offsets) {
      api.str(item.topic).int32(1).int32(item.partition).int64(item.offset).str(item.metadata || '');
    }
    const coord = await findCoordinator(group);
    const response = reader(await request(coord, 8, 2, api.build()));
    const topics = response.array((r) => ({
      topic: r.str(),
      partitions: r.array((p) => ({ partition: p.int32(), errorCode: p.int16() })) || [],
    })) || [];
    for (const topic of topics) {
      for (const part of topic.partitions) {
        if (part.errorCode !== 0) throw kafkaError(part.errorCode);
      }
    }
    return true;
  }

  async function leaveGroup(group, memberId) {
    if (!memberId) return true;
    const body = writer().str(group).str(memberId).build();
    const coord = await findCoordinator(group);
    const response = reader(await request(coord, 13, 0, body));
    coordinators.delete(group);
    const errorCode = response.int16();
    if (errorCode !== 0 && errorCode !== 25) throw kafkaError(errorCode);
    return true;
  }

  // The leader's assignment: all partitions of every subscribed topic split
  // by range across the members, in member order. One consumer gets all
  // partitions; a second takes the tail half, and so on.
  async function assign(group, generationId, memberId, members) {
    const topicSet = new Set();
    const decoded = members.map((member) => {
      const topics = parseSubscription(member.metadata);
      for (const topic of topics) topicSet.add(topic);
      return { memberId: member.memberId, topics };
    });
    const partitionsByTopic = new Map();
    for (const topic of topicSet) {
      const info = await metadata(topic);
      partitionsByTopic.set(topic, info.partitions.map((item) => item.partition).sort((a, b) => a - b));
    }
    const assignments = decoded.map((member) => ({ memberId: member.memberId, assignment: [] }));
    for (const topic of topicSet) {
      const parts = partitionsByTopic.get(topic) || [];
      const eligible = decoded.filter((member) => member.topics.includes(topic));
      if (eligible.length === 0) continue;
      eligible.forEach((member, index) => {
        const share = parts.filter((part, partIndex) => partIndex % eligible.length === index);
        assignments.find((item) => item.memberId === member.memberId).assignment.push({ topic, partitions: share });
      });
    }
    return assignments.map((item) => ({ memberId: item.memberId, assignment: assignmentBytes(item.assignment) }));
  }

  // joinConsumer subscribes to topics and keeps a member alive: JoinGroup,
  // leader computes the assignment, SyncGroup, Heartbeat. onRebalance gets
  // the assigned partitions. Handlers do not run here; the driver polls.
  async function joinConsumer(group, topics, callbacks) {
    const cb = callbacks || {};
    const memberId = 'arcod-' + process.pid + '-' + (++memberSeq) + '-' + Math.random().toString(36).slice(2, 8);
    const joined = await joinGroup(group, memberId, topics);
    let assignments;
    if (joined.leaderId === joined.memberId) {
      assignments = await assign(group, joined.generationId, joined.memberId, joined.members);
    } else {
      assignments = [];
    }
    const assigned = await syncGroup(group, joined.generationId, joined.memberId, assignments);
    const state = {
      group,
      memberId: joined.memberId,
      generationId: joined.generationId,
      partitions: assigned,
      timer: null,
      closed: false,
    };
    const interval = Math.max(1000, Number(process.env.ARCod_KAFKA_HEARTBEAT_MS || 3000));
    state.timer = setInterval(() => {
      if (state.closed) return;
      heartbeat(group, state.generationId, state.memberId).catch((error) => {
        if (cb.onError) cb.onError(error);
      });
    }, interval);
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
    if (cb.onAssigned) cb.onAssigned(assigned);
    state.leave = async () => {
      state.closed = true;
      if (state.timer) clearInterval(state.timer);
      await leaveGroup(group, state.memberId).catch(() => {});
    };
    return state;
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
    joinGroup: (group, memberId, topics, options) => joinGroup(group, memberId, topics, options),
    syncGroup: (group, generationId, memberId, assignments) => syncGroup(group, generationId, memberId, assignments),
    heartbeat: (group, generationId, memberId) => heartbeat(group, generationId, memberId),
    offsetFetch: (group, topics) => offsetFetch(group, topics),
    offsetCommit: (group, generationId, memberId, offsets) => offsetCommit(group, generationId, memberId, offsets),
    leaveGroup: (group, memberId) => leaveGroup(group, memberId),
    joinConsumer: (group, topics, callbacks) => joinConsumer(group, topics, callbacks),
    close,
  };
}

// The queueDriver of a Kafka-bound Node service (B393 slice 6): publish appends
// to the topic, receive reads the next record of the consumer group from its
// committed offset, and ack commits offset+1. Requeue and dead-letter publish
// the message to the topic or the .dead topic and then commit the consumed
// offset, so a crash after publish duplicates (at-least-once) instead of losing.
function createKafkaQueueDriver(brokers) {
  const client = createKafkaClient(brokers);
  const prefix = 'arcod.';
  const deadSuffix = '.dead';
  const cancelSets = new Map();
  const consumers = new Map();
  const pendingByTopic = new Map();

  function groupFor(topic) {
    return 'arcod-q-' + topic;
  }
  function topicName(topic) {
    return prefix + topic;
  }
  function deadTopic(topic) {
    return prefix + topic + deadSuffix;
  }
  function pendingFor(topic) {
    const key = String(topic);
    if (!pendingByTopic.has(key)) pendingByTopic.set(key, []);
    return pendingByTopic.get(key);
  }
  function settle(topic, text, exact) {
    const list = pendingFor(topic);
    let index = exact ? list.findIndex((item) => item.value === text) : -1;
    if (index < 0 && list.length > 0 && !exact) index = 0;
    if (index < 0) return null;
    return list.splice(index, 1)[0];
  }

  async function openConsumer(topic) {
    const name = topicName(topic);
    const state = { topic, name, member: null, parts: [], offsets: new Map(), buffer: [], needsRejoin: false };
    async function join() {
      const member = await client.joinConsumer(groupFor(topic), [name], {
        onError: () => { state.needsRejoin = true; },
      });
      const parts = member.partitions.length > 0 ? member.partitions : [{ topic: name, partition: 0 }];
      const fetched = await client.offsetFetch(groupFor(topic), [{ topic: name, partitions: parts.map((item) => item.partition) }]);
      state.member = member;
      state.parts = parts;
      state.offsets = new Map();
      for (const part of parts) {
        const committed = fetched.get(name + ':' + part.partition);
        state.offsets.set(part.partition, committed == null || committed < 0 ? 0 : committed);
      }
      state.needsRejoin = false;
    }
    await join();
    state.rejoin = join;
    return state;
  }

  async function ensureConsumer(topic) {
    const key = String(topic);
    let state = consumers.get(key);
    if (state && !state.needsRejoin) return state;
    if (state) {
      try { await state.member.leave(); } catch (ignored) {}
      consumers.delete(key);
    }
    state = await openConsumer(topic);
    consumers.set(key, state);
    return state;
  }

  async function receive(topic) {
    const state = await ensureConsumer(topic);
    if (state.buffer.length === 0) {
      for (const part of state.parts) {
        const offset = state.offsets.get(part.partition) || 0;
        const got = await client.fetch(state.name, offset, part.partition, 1048576);
        for (const item of got.messages) {
          state.buffer.push({ partition: part.partition, offset: item.offset, value: item.value });
        }
      }
    }
    const next = state.buffer.shift();
    if (!next) return null;
    pendingFor(topic).push(next);
    return next.value;
  }

  async function settleCommit(topic, item) {
    if (!item) return false;
    const state = await ensureConsumer(topic);
    await client.offsetCommit(groupFor(topic), state.member.generationId, state.member.memberId, [
      { topic: state.name, partition: item.partition, offset: item.offset + 1 },
    ]);
    const current = state.offsets.get(item.partition) || 0;
    if (item.offset + 1 > current) state.offsets.set(item.partition, item.offset + 1);
    return true;
  }

  return {
    async publish(topic, text) {
      await client.produce(topicName(topic), text, 0);
      return true;
    },
    async later(topic, text, delayMs) {
      const wait = Math.max(0, Number(delayMs) || 0);
      const timer = setTimeout(() => {
        client.produce(topicName(topic), String(text), 0).catch(() => {});
      }, wait);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return true;
    },
    async receive(topic) {
      return receive(topic);
    },
    async ack(topic, text) {
      const item = settle(topic, text, true);
      if (!item) return false;
      return settleCommit(topic, item);
    },
    async requeue(topic, text) {
      // Publish the retry first, then commit the original: a crash between
      // the two duplicates the attempt instead of dropping the message.
      await client.produce(topicName(topic), text, 0);
      const item = settle(topic, text, false);
      if (item) await settleCommit(topic, item);
      return true;
    },
    async dead(topic) {
      const name = deadTopic(topic);
      const info = await client.metadata(name);
      const items = [];
      for (const part of info.partitions) {
        let offset = 0;
        for (;;) {
          const got = await client.fetch(name, offset, part.partition, 1048576);
          if (!got.messages || got.messages.length === 0) break;
          for (const item of got.messages) {
            if (item.value != null) items.push(item.value);
            offset = item.offset + 1;
          }
          if (offset >= got.highWatermark) break;
        }
      }
      return items;
    },
    async removeDead() {
      // A Kafka log is append-only: the dead-letter topic keeps history and
      // there is no broker delete-record before v2 tombstones. Report that
      // the entry was not removed instead of pretending it was.
      return false;
    },
    async cancel(topic, id) {
      const key = String(topic);
      const set = cancelSets.get(key) || new Set();
      set.add(String(id));
      cancelSets.set(key, set);
      return true;
    },
    async isCancelled(topic, id) {
      const set = cancelSets.get(String(topic));
      return !!(set && set.has(String(id)));
    },
    async forgetCancel(topic, id) {
      const set = cancelSets.get(String(topic));
      if (set) set.delete(String(id));
      return true;
    },
    async toDead(topic, text) {
      await client.produce(deadTopic(topic), text, 0);
      const item = settle(topic, text, false);
      if (item) await settleCommit(topic, item);
      return true;
    },
    async close() {
      for (const state of consumers.values()) {
        try { await state.member.leave(); } catch (ignored) {}
      }
      consumers.clear();
      await client.close();
    },
  };
}
`;
