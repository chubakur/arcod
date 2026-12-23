// A redis URL may name a database in its path (redis://host:6379/2). The
// managed offers and docker compose hand out such URLs, yet every kit kept
// the authority and dropped the path, so a service silently wrote to db 0.
// These tests run the three kits against a broker that keeps a separate
// keyspace per SELECTed database.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { emitService } from '../src/emit/service.ts';
import { QUEUE_SOURCE } from '../src/emit/queue.ts';
import { respReader } from './resp.ts';

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

interface FakeRedis {
  port: number;
  commands: string[][];
  values: Map<string, string>;
  pushes: Array<{ db: number; topic: string; payload: string }>;
  stop: () => Promise<void>;
}

function bulk(value: string | null): string {
  if (value === null) return '$-1\r\n';
  return '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
}

// dbRedis keeps one keyspace per database: a client that never sends SELECT
// writes under "0:k", so a URL with /2 is visible as the "2:k" key.
function dbRedis(): Promise<FakeRedis> {
  const values = new Map<string, string>();
  const pushes: Array<{ db: number; topic: string; payload: string }> = [];
  const commands: string[][] = [];
  const sockets = new Set<net.Socket>();
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const reader = respReader();
      let db = 0;
      socket.on('data', (chunk) => {
        for (const args of reader.feed(chunk)) {
          commands.push(args);
          const verb = (args[0] ?? '').toUpperCase();
          if (verb === 'SELECT') {
            db = Number(args[1] ?? '0') || 0;
            socket.write('+OK\r\n');
          } else if (verb === 'PING') socket.write('+PONG\r\n');
          else if (verb === 'SET') {
            values.set(db + ':' + (args[1] ?? ''), args[2] ?? '');
            socket.write('+OK\r\n');
          } else if (verb === 'GET') socket.write(bulk(values.get(db + ':' + (args[1] ?? '')) ?? null));
          else if (verb === 'RPUSH') {
            pushes.push({ db, topic: args[1] ?? '', payload: args[args.length - 1] ?? '' });
            socket.write(':1\r\n');
          } else socket.write('-ERR unknown command ' + verb + '\r\n');
        }
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        commands,
        values,
        pushes,
        stop: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

const spec = (language: string): string => [
  'module redisdb @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  '',
  'type KeyId = string',
  'error NotFound',
  '',
  'service Store : http {',
  '  language: ' + language,
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    public op put(id: KeyId, value: string) -> { ok: boolean } {',
  '      route: "POST /v1/put"',
  '      status: 201',
  '    }',
  '',
  '    public op read(id: KeyId) -> string {',
  '      route: "GET /v1/read/:id"',
  '      errors: NotFound',
  '    }',
  '',
  '    public op publish(topic: string, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/publish"',
  '      status: 201',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join('\n');

const pythonBodies: Record<string, string> = {
  put: ['def put(input, io):', '    io.set(input["id"], input["value"])', '    return {"ok": True}', ''].join('\n'),
  read: [
    'def read(input, io):',
    '    value = io.get(input["id"])',
    '    if value is None:',
    '        return {"error": "NotFound"}',
    '    return {"result": value}',
    '',
  ].join('\n'),
  publish: ['def publish(input, io):', '    return {"ok": io.publish(input["topic"], {"text": input["body"]})}', ''].join('\n'),
};

const goBodies: Record<string, string> = {
  put: [
    'func opPut(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\tkey, _ := in["id"].(string)',
    '\tvalue, _ := in["value"].(string)',
    '\tif err := io.KV.Set(key, value, 0); err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\treturn map[string]any{"ok": true}, nil',
    '}',
    '',
  ].join('\n'),
  read: [
    'func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\tkey, _ := in["id"].(string)',
    '\tvalue, ok, err := io.KV.Get(key)',
    '\tif err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\tif !ok {',
    '\t\treturn nil, ErrNotFound',
    '\t}',
    '\treturn value, nil',
    '}',
    '',
  ].join('\n'),
  publish: [
    'func opPublish(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\ttopic, _ := in["topic"].(string)',
    '\tbody, _ := in["body"].(string)',
    '\tok, err := io.QueuePublish(topic, map[string]any{"text": body})',
    '\tif err != nil {',
    '\t\treturn nil, err',
    '\t}',
    '\treturn map[string]any{"ok": ok}, nil',
    '}',
    '',
  ].join('\n'),
};

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + url);
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test('Python kv and queue select the database named in the URL', { skip: hasPython ? false : 'no python3' }, async () => {
  const redis = await dbRedis();
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pydb-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const impl = join(dir, 'impl', 'Store');
    await mkdir(impl, { recursive: true });
    for (const [name, body] of Object.entries(pythonBodies)) {
      await writeFile(join(impl, name + '.py'), body, 'utf8');
    }
    await buildExample(parse(spec('python'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
    const main = join(dir, '.arcod', 'build', 'service', 'main.py');
    const compiled = spawnSync('python3', ['-m', 'py_compile', main], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
    const port = await freePort();
    let pyLog = '';
    child = spawn('python3', [main], {
      env: {
        ...process.env,
        PORT: String(port),
        KV_URL: 'redis://127.0.0.1:' + redis.port + '/2',
        QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port + '/3',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => { pyLog += chunk.toString(); });
    const base = 'http://127.0.0.1:' + port;
    await waitForHealth(base).catch((error) => { throw new Error(String(error) + ' log: ' + pyLog); });
    const put = await fetch(base + '/v1/put', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k', value: 'v' }),
    });
    assert.equal(put.status, 201, pyLog);
    const read = await fetch(base + '/v1/read/k');
    assert.equal(read.status, 200, pyLog);
    assert.equal((await read.text()).trim(), '{"result": "v"}');
    const published = await fetch(base + '/v1/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 't', body: 'b' }),
    });
    assert.equal(published.status, 201, pyLog);
    assert.match(redis.values.get('2:msg:k') ?? '', /"b":"v"/, 'the kv write lands in database 2: ' + JSON.stringify([...redis.values.entries()]));
    assert.ok(!redis.values.has('0:msg:k'), 'nothing leaks into database 0');
    assert.equal(redis.pushes.length, 1);
    assert.equal(redis.pushes[0].db, 3, 'the queue publish lands in database 3');
    assert.ok(redis.commands.some((args) => args[0] === 'SELECT' && args[1] === '2'), 'kv SELECT 2');
    assert.ok(redis.commands.some((args) => args[0] === 'SELECT' && args[1] === '3'), 'queue SELECT 3');
  } finally {
    child?.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Go kv and queue select the database named in the URL', { skip: hasGo ? false : 'no go toolchain on PATH' }, async () => {
  const redis = await dbRedis();
  const dir = await mkdtemp(join(tmpdir(), 'arcod-godb-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const impl = join(dir, 'impl', 'Store');
    await mkdir(impl, { recursive: true });
    for (const [name, body] of Object.entries(goBodies)) {
      await writeFile(join(impl, name + '.go'), body, 'utf8');
    }
    await buildExample(parse(spec('go'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
    const serviceDir = join(dir, '.arcod', 'build', 'service');
    const binary = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: serviceDir,
      encoding: 'utf8',
      env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
    let goLog = '';
    const port = await freePort();
    child = spawn(binary, [], {
      env: {
        ...process.env,
        PORT: String(port),
        KV_URL: 'redis://127.0.0.1:' + redis.port + '/2',
        QUEUE_REDIS_URL: 'redis://127.0.0.1:' + redis.port + '/3',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => { goLog += chunk.toString(); });
    const base = 'http://127.0.0.1:' + port;
    await waitForHealth(base).catch((error) => { throw new Error(String(error) + ' log: ' + goLog); });
    const put = await fetch(base + '/v1/put', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k', value: 'v' }),
    });
    assert.equal(put.status, 201, goLog + ' commands: ' + JSON.stringify(redis.commands));
    const read = await fetch(base + '/v1/read/k');
    assert.equal(read.status, 200, goLog);
    assert.equal((await read.text()).trim(), '"v"');
    const published = await fetch(base + '/v1/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 't', body: 'b' }),
    });
    assert.equal(published.status, 201);
    assert.match(redis.values.get('2:msg:k') ?? '', /"b":"v"/, 'the kv write lands in database 2: ' + JSON.stringify([...redis.values.entries()]));
    assert.ok(!redis.values.has('0:msg:k'), 'nothing leaks into database 0');
    assert.equal(redis.pushes.length, 1);
    assert.equal(redis.pushes[0].db, 3, 'the queue publish lands in database 3');
  } finally {
    child?.kill('SIGKILL');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Node kv selects the database named in KV_URL', async () => {
  const redis = await dbRedis();
  const saved = process.env.KV_URL;
  try {
    process.env.KV_URL = 'redis://127.0.0.1:' + redis.port + '/2';
    const source = emitService(parse(spec('node'), 'main.arc'));
    const start = source.indexOf('function parseReply(');
    const end = source.indexOf('// __REDIS_END__');
    assert.ok(start > 0 && end > start, 'the kv kit is part of a node service');
    const chunk = source.slice(start, end);
    const factory = new Function('net', 'Buffer', 'setTimeout', 'clearTimeout',
      chunk + '\nreturn { kvStoreFromEnv, RedisStore };');
    const { kvStoreFromEnv } = factory(net, Buffer, setTimeout, clearTimeout) as {
      kvStoreFromEnv: () => { set(key: string, value: string, ttlMs?: number): Promise<unknown>; get(key: string): Promise<string | null> };
    };
    const store = kvStoreFromEnv();
    await store.set('k', 'v');
    assert.equal(await store.get('k'), 'v');
    assert.equal(redis.values.get('2:k'), 'v', 'the write lands in database 2: ' + JSON.stringify([...redis.values.entries()]));
    assert.ok(!redis.values.has('0:k'), 'nothing leaks into database 0');
    const select = redis.commands.findIndex((args) => args[0] === 'SELECT' && args[1] === '2');
    const set = redis.commands.findIndex((args) => args[0] === 'SET' && args[1] === 'k');
    assert.ok(select >= 0 && set > select, 'SELECT 2 precedes the first command: ' + JSON.stringify(redis.commands));
  } finally {
    if (saved === undefined) delete process.env.KV_URL;
    else process.env.KV_URL = saved;
    await redis.stop();
  }
});

test('Node queue sends SELECT for a database path before its first command', async () => {
  interface FakeSocket {
    destroyed: boolean;
    handlers: Record<string, (chunk?: Buffer) => void>;
    writes: string[];
    on(event: string, handler: (chunk?: Buffer) => void): void;
    write(text: string): void;
    destroy(): void;
  }
  const sockets: FakeSocket[] = [];
  const net = {
    createConnection(_options: unknown, connected: () => void) {
      const socket: FakeSocket = {
        destroyed: false,
        handlers: {},
        writes: [],
        on(event, handler) {
          socket.handlers[event] = handler;
        },
        write(text) {
          socket.writes.push(text);
        },
        destroy() {
          if (socket.destroyed) return;
          socket.destroyed = true;
          socket.handlers.close?.();
        },
      };
      sockets.push(socket);
      setTimeout(() => {
        if (!socket.destroyed) connected();
      }, 0);
      return socket;
    },
  };
  const process = { env: { QUEUE_REDIS_URL: 'redis://kv:6379/2' } };
  const factory = new Function('process', 'net', 'Buffer', 'setTimeout', 'clearTimeout',
    QUEUE_SOURCE + '\nreturn { queueDriver };');
  const driver = (factory(process, net, Buffer, setTimeout, clearTimeout) as {
    queueDriver: { publish(topic: string, text: string): Promise<boolean> };
  }).queueDriver;
  const publish = driver.publish('deliveries', 'one');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sockets.length, 1, 'one connection');
  assert.match(sockets[0].writes[0], /SELECT\r\n\$1\r\n2\r\n/, 'SELECT 2 goes out before AUTH/RPUSH: ' + JSON.stringify(sockets[0].writes));
  sockets[0].handlers.data?.(Buffer.from('+OK\r\n+OK\r\n'));
  assert.equal(await publish, true);
});

test('Node queue falls back to the kv address and selects its database', async () => {
  interface FakeSocket {
    destroyed: boolean;
    handlers: Record<string, (chunk?: Buffer) => void>;
    writes: string[];
    on(event: string, handler: (chunk?: Buffer) => void): void;
    write(text: string): void;
    destroy(): void;
  }
  const sockets: FakeSocket[] = [];
  const net = {
    createConnection(_options: unknown, connected: () => void) {
      const socket: FakeSocket = {
        destroyed: false,
        handlers: {},
        writes: [],
        on(event, handler) {
          socket.handlers[event] = handler;
        },
        write(text) {
          socket.writes.push(text);
        },
        destroy() {
          if (socket.destroyed) return;
          socket.destroyed = true;
          socket.handlers.close?.();
        },
      };
      sockets.push(socket);
      setTimeout(() => {
        if (!socket.destroyed) connected();
      }, 0);
      return socket;
    },
  };
  const process = { env: { KV_URL: 'redis://kv:6379/2' } };
  const factory = new Function('process', 'net', 'Buffer', 'setTimeout', 'clearTimeout',
    QUEUE_SOURCE + '\nreturn { queueDriver };');
  const driver = (factory(process, net, Buffer, setTimeout, clearTimeout) as {
    queueDriver: { publish(topic: string, text: string): Promise<boolean> };
  }).queueDriver;
  const publish = driver.publish('deliveries', 'one');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sockets.length, 1, 'one connection to the kv broker');
  assert.match(sockets[0].writes[0], /SELECT\r\n\$1\r\n2\r\n/, 'SELECT 2 goes out first: ' + JSON.stringify(sockets[0].writes));
  assert.match(sockets[0].writes[1], /RPUSH\r\n\$18\r\narcod:q:deliveries\r\n/, 'then the RPUSH: ' + JSON.stringify(sockets[0].writes));
  sockets[0].handlers.data?.(Buffer.from('+OK\r\n+OK\r\n'));
  assert.equal(await publish, true);
});

