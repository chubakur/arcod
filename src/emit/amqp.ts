// B393 slice 1: the AMQP 0-9-1 wire client of the generated Node service.
// No packages (same rule as the store and queue clients): protocol header,
// connection.start/tune/open, channel.open, queue.declare, basic.publish,
// basic.get, basic.ack/nack, content header and body frames. The queue driver
// of slice 2 wraps this client behind the existing queueDriver interface.
export const AMQP_SOURCE = String.raw`// ---------- amqp 0-9-1 ----------

// The generated service has no dependencies. This is a minimal AMQP 0-9-1
// client over node:net with one channel: connect (PLAIN auth), queue.declare,
// basic.publish (persistent, direct exchange), basic.get (manual ack), ack and
// nack. It is the wire half of the RabbitMQ queue driver (B393).
function createAmqpClient(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (ignored) {
    throw new Error('amqp: cannot parse AMQP_URL');
  }
  if (parsed.protocol !== 'amqp:' && parsed.protocol !== 'amqps:') {
    throw new Error('amqp: cannot parse AMQP_URL');
  }
  const host = parsed.hostname || 'localhost';
  const port = Number(parsed.port || 5672);
  const user = decodeURIComponent(parsed.username || 'guest');
  const password = decodeURIComponent(parsed.password || 'guest');
  const vhost = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || '/';
  const timeoutMs = Number(process.env.ARCod_QUEUE_TIMEOUT_MS || process.env.ARCod_STORE_TIMEOUT_MS || 5000);
  const state = {
    socket: null,
    buffer: Buffer.alloc(0),
    frames: [],
    waiters: [],
    error: null,
    connecting: null,
    ready: false,
    frameMax: 131072,
    nextTag: 0,
    declared: new Set(),
  };
  let chain = Promise.resolve();

  function serial(work) {
    const next = chain.then(work, work);
    chain = next.then(() => {}, () => {});
    return next;
  }

  function shortstr(text) {
    const body = Buffer.from(String(text), 'utf8');
    if (body.length > 255) throw new Error('amqp: short string too long');
    return Buffer.concat([Buffer.from([body.length]), body]);
  }

  function longstr(value) {
    const body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    return Buffer.concat([head, body]);
  }

  function frame(type, channel, payload) {
    const head = Buffer.alloc(7);
    head[0] = type;
    head.writeUInt16BE(channel, 1);
    head.writeUInt32BE(payload.length, 3);
    return Buffer.concat([head, payload, Buffer.from([0xce])]);
  }

  function method(channel, classId, methodId, args) {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(classId, 0);
    head.writeUInt16BE(methodId, 2);
    return frame(1, channel, Buffer.concat([head, args || Buffer.alloc(0)]));
  }

  function readShortstr(buf, offset) {
    const length = buf[offset];
    return { value: buf.toString('utf8', offset + 1, offset + 1 + length), next: offset + 1 + length };
  }

  function rejectWaiters(error) {
    const waiting = state.waiters;
    state.waiters = [];
    for (const item of waiting) item.reject(error);
  }

  function pushFrame(parsed) {
    if (state.waiters.length > 0) {
      state.waiters.shift().resolve(parsed);
      return;
    }
    state.frames.push(parsed);
  }

  function onData(chunk) {
    state.buffer = Buffer.concat([state.buffer, chunk]);
    for (;;) {
      if (state.buffer.length < 7) return;
      const size = state.buffer.readUInt32BE(3);
      const total = 7 + size + 1;
      if (state.buffer.length < total) return;
      const parsed = {
        type: state.buffer[0],
        channel: state.buffer.readUInt16BE(1),
        payload: state.buffer.subarray(7, 7 + size),
      };
      state.buffer = state.buffer.subarray(total);
      pushFrame(parsed);
    }
  }

  function nextFrame() {
    if (state.frames.length > 0) return Promise.resolve(state.frames.shift());
    if (state.error) return Promise.reject(state.error);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          const error = new Error('amqp: timeout');
          if (state.socket) state.socket.destroy();
          reject(error);
        }, timeoutMs);
      }
      const originalResolve = waiter.resolve;
      waiter.resolve = (value) => {
        if (waiter.timer) clearTimeout(waiter.timer);
        originalResolve(value);
      };
      const originalReject = waiter.reject;
      waiter.reject = (error) => {
        if (waiter.timer) clearTimeout(waiter.timer);
        originalReject(error);
      };
      state.waiters.push(waiter);
    });
  }

  function write(data) {
    if (!state.socket || state.socket.destroyed) throw new Error('amqp: not connected');
    state.socket.write(data);
  }

  async function expectMethod(classId, ...methods) {
    for (;;) {
      const incoming = await nextFrame();
      if (incoming.type === 8) continue;
      if (incoming.type !== 1) continue;
      const cid = incoming.payload.readUInt16BE(0);
      const mid = incoming.payload.readUInt16BE(2);
      if (cid === 10 && mid === 50) {
        const code = incoming.payload.readUInt16BE(4);
        const text = readShortstr(incoming.payload, 6).value;
        throw new Error('amqp: server closed ' + code + ' ' + text);
      }
      if (cid === classId && methods.includes(mid)) return incoming.payload;
    }
  }

  function connect() {
    if (state.ready) return Promise.resolve();
    if (state.connecting) return state.connecting;
    state.buffer = Buffer.alloc(0);
    state.frames = [];
    state.error = null;
    state.declared = new Set();
    state.connecting = new Promise((resolve, reject) => {
      let settled = false;
      const socket = net.createConnection({ host, port });
      state.socket = socket;
      const timer = timeoutMs > 0
        ? setTimeout(() => fail(new Error('amqp: connect timeout')), timeoutMs)
        : null;
      function fail(error) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        state.connecting = null;
        state.ready = false;
        state.socket = null;
        rejectWaiters(error);
        socket.destroy();
        reject(error);
      }
      socket.on('connect', async () => {
        try {
          socket.write(Buffer.from([0x41, 0x4d, 0x51, 0x50, 0x00, 0x00, 0x09, 0x01]));
          await expectMethod(10, 10);
          write(method(0, 10, 11, Buffer.concat([
            Buffer.alloc(4),
            shortstr('PLAIN'),
            longstr(Buffer.from('\0' + user + '\0' + password, 'utf8')),
            shortstr('en_US'),
          ])));
          const tune = await expectMethod(10, 30);
          const channelMax = tune.readUInt16BE(4);
          const frameMax = tune.readUInt32BE(6);
          const heartbeat = tune.readUInt16BE(10);
          state.frameMax = frameMax > 0 ? Math.min(frameMax, 131072) : 131072;
          const tuneOk = Buffer.alloc(8);
          tuneOk.writeUInt16BE(channelMax, 0);
          tuneOk.writeUInt32BE(state.frameMax, 2);
          tuneOk.writeUInt16BE(heartbeat, 6);
          write(method(0, 10, 31, tuneOk));
          write(method(0, 10, 40, Buffer.concat([shortstr(vhost), shortstr(''), Buffer.from([0])])));
          await expectMethod(10, 41);
          write(method(1, 20, 10, shortstr('')));
          await expectMethod(20, 11);
          if (timer) clearTimeout(timer);
          settled = true;
          state.ready = true;
          state.connecting = null;
          resolve();
        } catch (error) {
          fail(error);
        }
      });
      socket.on('data', onData);
      socket.on('error', (error) => {
        state.error = error;
        state.ready = false;
        rejectWaiters(error);
        if (!settled) fail(error);
      });
      socket.on('close', () => {
        state.ready = false;
        state.error = new Error('amqp: connection closed');
        rejectWaiters(state.error);
      });
    });
    return state.connecting;
  }

  async function declareQueue(name, durable) {
    await connect();
    if (state.declared.has(name)) return;
    const args = Buffer.concat([
      Buffer.alloc(2),
      shortstr(name),
      Buffer.from([durable ? 0x02 : 0x00]),
      Buffer.alloc(4),
    ]);
    write(method(1, 50, 10, args));
    await expectMethod(50, 11);
    state.declared.add(name);
  }

  async function publish(topic, text) {
    await declareQueue(topic, true);
    write(method(1, 60, 40, Buffer.concat([Buffer.alloc(2), shortstr(''), shortstr(topic), Buffer.from([0])])));
    const body = Buffer.from(String(text), 'utf8');
    const header = Buffer.alloc(12);
    header.writeUInt16BE(60, 0);
    header.writeUInt16BE(0, 2);
    header.writeUInt32BE(Math.floor(body.length / 0x100000000), 4);
    header.writeUInt32BE(body.length >>> 0, 8);
    write(frame(2, 1, Buffer.concat([header, Buffer.alloc(2)])));
    const limit = Math.max(1, state.frameMax - 8);
    for (let offset = 0; offset < body.length; offset += limit) {
      write(frame(3, 1, body.subarray(offset, offset + limit)));
    }
    return true;
  }

  async function get(topic) {
    await declareQueue(topic, true);
    write(method(1, 60, 70, Buffer.concat([Buffer.alloc(2), shortstr(topic), Buffer.from([0])])));
    const reply = await expectMethod(60, 71, 72);
    if (reply.readUInt16BE(2) === 72) return null;
    const head = reply.subarray(4);
    const deliveryTag = head.readBigUInt64BE(0);
    const redelivered = (head[8] & 1) === 1;
    const exchange = readShortstr(head, 9);
    const routingKey = readShortstr(head, exchange.next).value;
    let headerFrame = await nextFrame();
    while (headerFrame.type === 8) headerFrame = await nextFrame();
    if (headerFrame.type !== 2) throw new Error('amqp: expected content header');
    const bodySize = Number(headerFrame.payload.readBigUInt64BE(4));
    const parts = [];
    let received = 0;
    while (received < bodySize) {
      let bodyFrame = await nextFrame();
      while (bodyFrame.type === 8) bodyFrame = await nextFrame();
      if (bodyFrame.type !== 3) throw new Error('amqp: expected content body');
      parts.push(bodyFrame.payload);
      received += bodyFrame.payload.length;
    }
    state.nextTag = Math.max(state.nextTag, Number(deliveryTag));
    return {
      body: Buffer.concat(parts).toString('utf8'),
      deliveryTag,
      redelivered,
      exchange: exchange.value,
      routingKey,
    };
  }

  async function ack(deliveryTag, multiple) {
    await connect();
    const args = Buffer.alloc(9);
    args.writeBigUInt64BE(BigInt(deliveryTag), 0);
    args[8] = multiple ? 1 : 0;
    write(method(1, 60, 80, args));
    return true;
  }

  async function nack(deliveryTag, requeue, multiple) {
    await connect();
    const args = Buffer.alloc(10);
    args.writeBigUInt64BE(BigInt(deliveryTag), 0);
    args[8] = multiple ? 1 : 0;
    args[9] = requeue === false ? 0 : 1;
    write(method(1, 60, 120, args));
    return true;
  }

  async function qos(prefetchCount) {
    await connect();
    const count = Math.max(0, Math.min(65535, Number(prefetchCount) || 0));
    const args = Buffer.alloc(7);
    args.writeUInt32BE(0, 0);
    args.writeUInt16BE(count, 4);
    args[6] = 0;
    write(method(1, 60, 10, args));
    return true;
  }

  async function close() {
    if (state.socket && !state.socket.destroyed) {
      try {
        const args = Buffer.alloc(6);
        args.writeUInt16BE(200, 0);
        const text = Buffer.from('OK', 'utf8');
        const payload = Buffer.alloc(1 + text.length + 4);
        payload[0] = text.length;
        text.copy(payload, 1);
        payload[1 + text.length] = 0;
        payload[2 + text.length] = 0;
        payload[3 + text.length] = 0;
        payload[4 + text.length] = 0;
        write(method(0, 10, 50, Buffer.concat([args.subarray(0, 2), payload])));
      } catch (ignored) {}
      state.socket.end();
    }
    state.ready = false;
    state.connecting = null;
  }

  return {
    connect: () => serial(connect),
    declareQueue: (name, durable) => serial(() => declareQueue(String(name), durable !== false)),
    publish: (topic, text) => serial(() => publish(String(topic), text)),
    get: (topic) => serial(() => get(String(topic))),
    ack: (tag, multiple) => serial(() => ack(tag, multiple)),
    nack: (tag, requeue, multiple) => serial(() => nack(tag, requeue, multiple)),
    qos: (prefetchCount) => serial(() => qos(prefetchCount)),
    close,
  };
}

// The queueDriver of a RabbitMQ-bound Node service (B393 slice 2): the same
// publish/receive/requeue/dead/cancel surface the memory and redis drivers
// expose. Delivery is basic.get + ack (the consumer republishes a failed body),
// delayed messages are held by a timer in this process, and the dead letter is
// a durable queue per topic whose bodies are read and re-published by dead()
// so listing does not lose them.
function createAmqpQueueDriver(url) {
  const client = createAmqpClient(url);
  const prefix = 'arcod.q.';
  const deadSuffix = '.dead';
  const cancelSets = new Map();
  // Broker prefetch (B393): deliveries stay unacked until the handler succeeds
  // (queueDriver.ack), is requeued or dead-lettered. RabbitMQ withholds more
  // deliveries past the credit, so a crash returns the unacked message to the
  // queue instead of losing it. The polling consumer runs one message at a
  // time, so the cap is a ceiling, not a batch size.
  const prefetch = Math.max(1, Number(process.env.ARCod_AMQP_PREFETCH || 0) || 8);
  const pending = new Map();
  let qosSent = false;
  function pendingList(topic) {
    const key = String(topic);
    const list = pending.get(key) || [];
    pending.set(key, list);
    return list;
  }
  function pendingCount() {
    let total = 0;
    for (const list of pending.values()) total += list.length;
    return total;
  }
  function settle(topic, text, exact) {
    const list = pendingList(topic);
    let index = exact ? list.findIndex((item) => item.body === text) : -1;
    if (index < 0 && list.length > 0 && !exact) index = 0;
    if (index < 0) return null;
    return list.splice(index, 1)[0];
  }
  async function ready() {
    if (qosSent) return;
    qosSent = true;
    await client.qos(prefetch);
  }
  function deadQueue(topic) {
    return prefix + topic + deadSuffix;
  }
  async function drain(topic) {
    const items = [];
    for (;;) {
      const got = await client.get(deadQueue(topic));
      if (!got) break;
      await client.ack(got.deliveryTag);
      items.push(got.body);
    }
    return items;
  }
  async function restore(topic, items) {
    for (const item of items) await client.publish(deadQueue(topic), item);
  }
  return {
    async publish(topic, text) {
      return client.publish(prefix + topic, text);
    },
    async later(topic, text, delayMs) {
      const wait = Math.max(0, Number(delayMs) || 0);
      const timer = setTimeout(() => {
        client.publish(prefix + topic, String(text)).catch(() => {});
      }, wait);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return true;
    },
    async receive(topic) {
      if (pendingCount() >= prefetch) return null;
      await ready();
      const got = await client.get(prefix + topic);
      if (!got) return null;
      // Ack is deferred until the handler settles the message (ack/requeue/
      // toDead): the broker keeps it and redelivers after a crash.
      pendingList(topic).push({ tag: got.deliveryTag, body: got.body });
      return got.body;
    },
    async ack(topic, text) {
      const item = settle(topic, text, true);
      if (!item) return false;
      await client.ack(item.tag);
      return true;
    },
    async requeue(topic, text) {
      // Publish the retry first, then ack the original: a crash between the
      // two duplicates the attempt instead of dropping the message.
      const published = await client.publish(prefix + topic, text);
      const item = settle(topic, text, false);
      if (item) await client.ack(item.tag);
      return published;
    },
    async dead(topic) {
      const items = await drain(topic);
      await restore(topic, items);
      return items;
    },
    async removeDead(topic, text) {
      const items = await drain(topic);
      const index = items.indexOf(text);
      if (index < 0) {
        await restore(topic, items);
        return false;
      }
      items.splice(index, 1);
      await restore(topic, items);
      return true;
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
      const published = await client.publish(deadQueue(topic), text);
      const item = settle(topic, text, false);
      if (item) await client.ack(item.tag);
      return published;
    },
    close: () => client.close(),
  };
}
`;
