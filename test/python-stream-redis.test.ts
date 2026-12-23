// The Python stream uses STREAM_REDIS_URL: with bind stream -> redis(...) every
// replica publishes and subscribes through the broker, matching Node and Go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, connect, type Socket } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const CRLF = String.fromCharCode(13, 10);

const SPEC = [
  'module pstreamredis @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'service Hub : http {',
  '  language: python',
  '  uses stream: stream',
  '  effects { allow stream.publish }',
  '  contract {',
  '    public op send(x: string) -> int { route: "POST /v1/send" effects: stream.publish }',
  '  }',
  '}',
  'environment dev { bind stream -> redis(host: "bus", port: 6379) }',
].join(String.fromCharCode(10));

const BODY = [
  'def send(input, io):',
  '    return io.publish("room:" + input["x"], {"type": "changed", "n": 1})',
  '',
].join(String.fromCharCode(10));

async function startFakeRedis(port: number, opts: { password?: string } = {}): Promise<{ stop: () => Promise<void>; dropSubs: () => void; events: string[]; subscribers: (channel: string) => number }> {
  const subs = new Map<string, Set<Socket>>();
  const events: string[] = [];
  const bulk = (value: string) => '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
  const array = (items: string[]) => '*' + items.length + '\r\n' + items.join('');
  const server = createServer((socket) => {
    let authed = !opts.password;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      for (;;) {
        if (buffer.length < 1 || buffer[0] !== 0x2a) break;
        const headEnd = buffer.indexOf('\r\n');
        if (headEnd === -1) break;
        const count = Number(buffer.toString('utf8', 1, headEnd));
        let offset = headEnd + 2;
        const args: string[] = [];
        let complete = true;
        for (let i = 0; i < count; i += 1) {
          if (offset >= buffer.length || buffer[offset] !== 0x24) { complete = false; break; }
          const lenEnd = buffer.indexOf('\r\n', offset);
          if (lenEnd === -1) { complete = false; break; }
          const len = Number(buffer.toString('utf8', offset + 1, lenEnd));
          const start = lenEnd + 2;
          if (buffer.length < start + len + 2) { complete = false; break; }
          args.push(buffer.toString('utf8', start, start + len));
          offset = start + len + 2;
        }
        if (!complete) break;
        buffer = buffer.subarray(offset);
        const cmd = args[0].toUpperCase();
        if (cmd === 'AUTH') {
          const pass = args[args.length - 1];
          if (pass === opts.password) {
            authed = true;
            events.push('AUTH ' + args.slice(1).join(' '));
            socket.write('+OK\r\n');
          } else {
            socket.write('-WRONGPASS invalid username-password pair\r\n');
          }
          continue;
        }
        if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
          continue;
        }
        if (cmd === 'SELECT') {
          events.push('SELECT ' + args[1]);
          socket.write('+OK\r\n');
          continue;
        }
        if (cmd === 'SUBSCRIBE') {
          const channel = args[1];
          events.push('SUBSCRIBE ' + channel);
          const set = subs.get(channel) || new Set();
          set.add(socket);
          subs.set(channel, set);
          socket.write(array([bulk('subscribe'), bulk(channel), ':1\r\n']));
        } else if (cmd === 'UNSUBSCRIBE') {
          events.push('UNSUBSCRIBE ' + args[1]);
          const set = subs.get(args[1]);
          if (set) { set.delete(socket); if (set.size === 0) subs.delete(args[1]); }
          socket.write(array([bulk('unsubscribe'), bulk(args[1]), ':0\r\n']));
        } else if (cmd === 'PUBLISH') {
          const set = subs.get(args[1]);
          let delivered = 0;
          if (set) {
            const frame = array([bulk('message'), bulk(args[1]), bulk(args[2])]);
            for (const client of set) { client.write(frame); delivered += 1; }
          }
          socket.write(':' + delivered + '\r\n');
        } else {
          socket.write('-ERR unknown command ' + cmd + '\r\n');
        }
      }
    });
    socket.on('close', () => {
      for (const [channel, set] of subs) { set.delete(socket); if (set.size === 0) subs.delete(channel); }
    });
  });
  const dropSubs = () => {
    for (const set of subs.values()) for (const client of set) client.destroy();
    subs.clear();
  };
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    dropSubs,
    events,
    subscribers: (channel: string) => (subs.get(channel)?.size ?? 0),
    stop: async () => {
      dropSubs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function wsOpen(port: number, query: string): Promise<{ frames: string[]; close: () => void; status: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /ws' + query + ' HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join(CRLF));
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let status = '';
    const frames: string[] = [];
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf(CRLF + CRLF);
        if (end < 0) return;
        status = buf.subarray(0, end).toString('utf8').split(CRLF)[0] ?? '';
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({ frames, close: () => socket.destroy(), status });
      }
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        let length = buf[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buf.length < 4) return;
          length = buf.readUInt16BE(2);
          offset = 4;
        }
        if (buf.length < offset + length) return;
        const payload = buf.subarray(offset, offset + length).toString('utf8');
        buf = buf.subarray(offset + length);
        if (opcode === 0x1) frames.push(payload);
      }
    });
    socket.on('error', reject);
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('socket timed out')); });
  });
}

async function startPython(main: string, port: number, env: Record<string, string>): Promise<{ child: ChildProcess; log: () => string }> {
  let log = '';
  const child = spawn('python3', [main], { env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.on('data', (chunk) => { log += chunk; });
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const probe = await fetch('http://127.0.0.1:' + port + '/healthz');
      if (probe.ok) return { child, log: () => log };
    } catch (ignored) {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGTERM');
  throw new Error('python service started: ' + log);
}

test('Python stream replicas share events through STREAM_REDIS_URL', { skip: hasPython ? false : 'no python3' }, async () => {
  const redisPort = await freePort();
  const redis = await startFakeRedis(redisPort);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-redis-'));
  const children: ChildProcess[] = [];
  const clients: Array<{ close: () => void }> = [];
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'send.py'), BODY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    const compose = await readFile(join(built.dir, 'docker-compose.yml'), 'utf8');
    assert.match(compose, /STREAM_REDIS_URL: "redis:\/\/bus:6379"/, 'compose hands the broker URL to the Python service');
    const main = join(built.dir, 'service', 'main.py');
    const py = spawnSync('python3', ['-m', 'py_compile', main], { encoding: 'utf8' });
    assert.equal(py.status, 0, py.stderr || py.stdout);
    const portA = await freePort();
    const portB = await freePort();
    const env = { STREAM_REDIS_URL: 'redis://127.0.0.1:' + redisPort };
    const a = await startPython(main, portA, env);
    children.push(a.child);
    const b = await startPython(main, portB, env);
    children.push(b.child);

    const onA = await wsOpen(portA, '?topic=room:1');
    clients.push(onA);
    const onB = await wsOpen(portB, '?topic=room:1');
    clients.push(onB);
    assert.match(onB.status, /101 Switching Protocols/);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const answer = await fetch('http://127.0.0.1:' + portA + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: '1' }),
    });
    assert.equal(answer.status, 201);
    assert.equal((await answer.text()).trim(), '1', 'publish answers local clients only');
    for (const [name, client] of [['A', onA], ['B', onB]] as const) {
      const deadline = Date.now() + 3000;
      while (client.frames.filter((frame) => frame.includes('"changed"')).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(client.frames.filter((frame) => frame.includes('"changed"')).length, 1, 'replica ' + name + ' got the event once: ' + JSON.stringify(client.frames));
    }
  } finally {
    for (const client of clients) client.close();
    for (const child of children) child.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// The reader thread reconnects and SUBSCRIBEs again after the broker closes the
// subscription socket: an event published after the outage still reaches the
// websocket client, like the Node and Go readers.
test('Python stream replica resubscribes after the broker drops it', { skip: hasPython ? false : 'no python3' }, async () => {
  const redisPort = await freePort();
  const redis = await startFakeRedis(redisPort);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-reconnect-'));
  const children: ChildProcess[] = [];
  const clients: Array<{ close: () => void }> = [];
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'send.py'), BODY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    const port = await freePort();
    const py = await startPython(join(built.dir, 'service', 'main.py'), port, { STREAM_REDIS_URL: 'redis://127.0.0.1:' + redisPort });
    children.push(py.child);
    const client = await wsOpen(port, '?topic=room:9');
    clients.push(client);
    assert.match(client.status, /101 Switching Protocols/);
    await new Promise((resolve) => setTimeout(resolve, 300));

    redis.dropSubs();
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const answer = await fetch('http://127.0.0.1:' + port + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: '9' }),
    });
    assert.equal(answer.status, 201);
    const deadline = Date.now() + 3000;
    while (client.frames.filter((frame) => frame.includes('"changed"')).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(client.frames.filter((frame) => frame.includes('"changed"')).length, 1, 'event arrives after resubscribe: ' + JSON.stringify(client.frames));
  } finally {
    for (const client of clients) client.close();
    for (const child of children) child.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// Two sockets on one topic share a single broker subscription; closing one
// keeps it, closing the last unsubscribes so no reader thread outlives the hub.
test('Python stream hub takes one subscription per topic and drops it with the last client', { skip: hasPython ? false : 'no python3' }, async () => {
  const redisPort = await freePort();
  const redis = await startFakeRedis(redisPort);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-leave-'));
  const children: ChildProcess[] = [];
  const clients: Array<{ close: () => void }> = [];
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'send.py'), BODY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    const port = await freePort();
    const py = await startPython(join(built.dir, 'service', 'main.py'), port, { STREAM_REDIS_URL: 'redis://127.0.0.1:' + redisPort });
    children.push(py.child);
    const first = await wsOpen(port, '?topic=room:5');
    clients.push(first);
    const second = await wsOpen(port, '?topic=room:5');
    clients.push(second);
    assert.match(second.status, /101 Switching Protocols/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const channel = 'arcod:stream:room:5';
    assert.equal(redis.events.filter((event) => event === 'SUBSCRIBE ' + channel).length, 1, 'one subscription for two sockets: ' + JSON.stringify(redis.events));
    assert.equal(redis.subscribers(channel), 1, 'the broker holds one subscriber socket for the topic');

    first.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(redis.subscribers(channel), 1, 'closing one socket keeps the subscription');

    second.close();
    const deadline = Date.now() + 2500;
    while (redis.subscribers(channel) !== 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(redis.subscribers(channel), 0, 'closing the last socket closes the broker subscription: ' + JSON.stringify(redis.events));

    // The map forgot the topic with its last socket: a later client has to
    // subscribe again and receive events, not sit on a dead subscription.
    const third = await wsOpen(port, '?topic=room:5');
    clients.push(third);
    const reopen = Date.now() + 2500;
    while (redis.subscribers(channel) !== 1 && Date.now() < reopen) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(redis.subscribers(channel), 1, 'a new client subscribes the topic again: ' + JSON.stringify(redis.events));
    assert.equal(redis.events.filter((event) => event === 'SUBSCRIBE ' + channel).length, 2, 'the topic was announced twice: ' + JSON.stringify(redis.events));
    const later = await fetch('http://127.0.0.1:' + port + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: '5' }),
    });
    assert.equal(later.status, 201);
    const delivered = Date.now() + 3000;
    while (third.frames.filter((frame) => frame.includes('"changed"')).length === 0 && Date.now() < delivered) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(third.frames.filter((frame) => frame.includes('"changed"')).length, 1, 'a client after the drop gets the event: ' + JSON.stringify(third.frames));
  } finally {
    for (const client of clients) client.close();
    for (const child of children) child.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// A websocket that subscribes while the broker is still down keeps retrying;
// once redis comes up, the topic is announced and events arrive.
test('Python stream subscription survives a broker that starts later', { skip: hasPython ? false : 'no python3' }, async () => {
  const redisPort = await freePort();
  let redis: Awaited<ReturnType<typeof startFakeRedis>> | null = null;
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-late-'));
  const children: ChildProcess[] = [];
  const clients: Array<{ close: () => void }> = [];
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'send.py'), BODY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    const port = await freePort();
    const py = await startPython(join(built.dir, 'service', 'main.py'), port, { STREAM_REDIS_URL: 'redis://127.0.0.1:' + redisPort });
    children.push(py.child);
    const client = await wsOpen(port, '?topic=room:7');
    clients.push(client);
    assert.match(client.status, /101 Switching Protocols/);
    await new Promise((resolve) => setTimeout(resolve, 600));

    redis = await startFakeRedis(redisPort);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const answer = await fetch('http://127.0.0.1:' + port + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: '7' }),
    });
    assert.equal(answer.status, 201);
    const deadline = Date.now() + 3000;
    while (client.frames.filter((frame) => frame.includes('"changed"')).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(client.frames.filter((frame) => frame.includes('"changed"')).length, 1, 'event arrives once the broker is up: ' + JSON.stringify(client.frames));
  } finally {
    for (const client of clients) client.close();
    for (const child of children) child.kill('SIGTERM');
    if (redis) await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

// A managed redis usually requires AUTH; the URL carries the password (and
// optionally an ACL user), and the generated client sends it on both the
// subscription and the publish socket before any stream command.
test('Python stream authenticates to a broker that requires a password', { skip: hasPython ? false : 'no python3' }, async () => {
  const redisPort = await freePort();
  const redis = await startFakeRedis(redisPort, { password: 's3cr@t' });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-auth-'));
  const children: ChildProcess[] = [];
  const clients: Array<{ close: () => void }> = [];
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'send.py'), BODY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    const py = spawnSync('python3', ['-m', 'py_compile', join(built.dir, 'service', 'main.py')], { encoding: 'utf8' });
    assert.equal(py.status, 0, py.stderr || py.stdout);
    const portA = await freePort();
    const portB = await freePort();
    const url = 'redis://:s3cr%40t@127.0.0.1:' + redisPort + '/3?timeout=1';
    const env = { STREAM_REDIS_URL: url };
    const a = await startPython(join(built.dir, 'service', 'main.py'), portA, env);
    children.push(a.child);
    const b = await startPython(join(built.dir, 'service', 'main.py'), portB, env);
    children.push(b.child);
    const onA = await wsOpen(portA, '?topic=room:4');
    clients.push(onA);
    const onB = await wsOpen(portB, '?topic=room:4');
    clients.push(onB);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const answer = await fetch('http://127.0.0.1:' + portA + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: '4' }),
    });
    assert.equal(answer.status, 201);
    for (const [name, client] of [['A', onA], ['B', onB]] as const) {
      const deadline = Date.now() + 3000;
      while (client.frames.filter((frame) => frame.includes('"changed"')).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(client.frames.filter((frame) => frame.includes('"changed"')).length, 1, 'replica ' + name + ' got the event once after AUTH: ' + JSON.stringify(client.frames));
    }
    assert.ok(redis.events.filter((event) => event === 'AUTH s3cr@t').length >= 2, 'both sockets authenticated: ' + JSON.stringify(redis.events));
    assert.ok(redis.events.filter((event) => event === 'SELECT 3').length >= 3, 'every socket selected the path database: ' + JSON.stringify(redis.events));
  } finally {
    for (const client of clients) client.close();
    for (const child of children) child.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
