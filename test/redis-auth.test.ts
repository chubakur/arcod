// The kv and queue clients read a broker URL, and a managed redis hands out
// redis://user:password@host:port (percent-encoded). The Python and Go kits
// passed the whole authority as the host and never sent AUTH, so a protected
// broker was unreachable. These tests run generated services against a fake
// broker that rejects every command until AUTH succeeds.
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
import { respReader } from './resp.ts';

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

interface FakeRedis {
  port: number;
  commands: string[][];
  stop: () => Promise<void>;
}

function bulk(value: string | null): string {
  if (value === null) return '$-1\r\n';
  return '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
}

// authRedis rejects GET/SET/RPUSH until the client authenticates, either with
// a password alone or an ACL user and password.
function authRedis(options: { password: string }): Promise<FakeRedis> {
  const values = new Map<string, string>();
  const commands: string[][] = [];
  const sockets = new Set<net.Socket>();
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const reader = respReader();
      let authed = false;
      socket.on('data', (chunk) => {
        for (const args of reader.feed(chunk)) {
          commands.push(args);
          const verb = (args[0] ?? '').toUpperCase();
          if (verb === 'AUTH') {
            const password = args[args.length - 1];
            if (password === options.password) {
              authed = true;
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
          if (verb === 'PING') socket.write('+PONG\r\n');
          else if (verb === 'SET') {
            values.set(args[1] ?? '', args[2] ?? '');
            socket.write('+OK\r\n');
          } else if (verb === 'GET') socket.write(bulk(values.get(args[1] ?? '') ?? null));
          else if (verb === 'RPUSH') socket.write(':1\r\n');
          else socket.write('-ERR unknown command ' + verb + '\r\n');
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
        stop: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

const pythonSpec = (language: string): string => [
  'module redisauth @0.1.0 {}',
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

test('Python kv and queue authenticate to a broker URL with credentials', { skip: hasPython ? false : 'no python3' }, async () => {
  const redis = await authRedis({ password: 's@cret' });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyauth-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const impl = join(dir, 'impl', 'Store');
    await mkdir(impl, { recursive: true });
    for (const [name, body] of Object.entries(pythonBodies)) {
      await writeFile(join(impl, name + '.py'), body, 'utf8');
    }
    await buildExample(parse(pythonSpec('python'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
    const main = join(dir, '.arcod', 'build', 'service', 'main.py');
    const compiled = spawnSync('python3', ['-m', 'py_compile', main], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
    const port = await freePort();
    let pyLog = '';
    child = spawn('python3', [main], {
      env: {
        ...process.env,
        PORT: String(port),
        KV_URL: 'redis://app:s%40cret@127.0.0.1:' + redis.port,
        QUEUE_REDIS_URL: 'redis://:s%40cret@127.0.0.1:' + redis.port,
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
    assert.ok(redis.commands.some((args) => args[0] === 'AUTH' && args.length === 3 && args[1] === 'app' && args[2] === 's@cret'), 'kv AUTH carries the ACL user and decoded password: ' + JSON.stringify(redis.commands));
    assert.ok(redis.commands.some((args) => args[0] === 'AUTH' && args.length === 2 && args[1] === 's@cret'), 'queue AUTH carries the password alone');
  } finally {
    child?.kill('SIGTERM');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Go kv and queue authenticate to a broker URL with credentials', { skip: hasGo ? false : 'no go toolchain on PATH' }, async () => {
  const redis = await authRedis({ password: 's@cret' });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-goauth-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const impl = join(dir, 'impl', 'Store');
    await mkdir(impl, { recursive: true });
    for (const [name, body] of Object.entries(goBodies)) {
      await writeFile(join(impl, name + '.go'), body, 'utf8');
    }
    await buildExample(parse(pythonSpec('go'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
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
        KV_URL: 'redis://:s%40cret@127.0.0.1:' + redis.port,
        QUEUE_REDIS_URL: 'redis://app:s%40cret@127.0.0.1:' + redis.port,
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
    assert.ok(redis.commands.some((args) => args[0] === 'AUTH' && args.length === 2 && args[1] === 's@cret'), 'kv AUTH carries the password alone');
    assert.ok(redis.commands.some((args) => args[0] === 'AUTH' && args.length === 3 && args[1] === 'app' && args[2] === 's@cret'), 'queue AUTH carries the ACL user and decoded password');
  } finally {
    child?.kill('SIGKILL');
    await redis.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Node kv reads KV_URL credentials and sends AUTH before the command', async () => {
  const redis = await authRedis({ password: 's@cret' });
  const saved = process.env.KV_URL;
  try {
    process.env.KV_URL = 'redis://app:s%40cret@127.0.0.1:' + redis.port;
    const source = emitService(parse(pythonSpec('node'), 'main.arc'));
    const start = source.indexOf('function parseReply(');
    const end = source.indexOf('// __REDIS_END__');
    assert.ok(start > 0 && end > start, 'the kv kit is part of a node service');
    const chunk = source.slice(start, end);
    const factory = new Function('net', 'Buffer', 'setTimeout', 'clearTimeout',
      chunk + '\nreturn { kvStoreFromEnv, RedisStore };');
    const { kvStoreFromEnv, RedisStore } = factory(net, Buffer, setTimeout, clearTimeout) as {
      kvStoreFromEnv: () => { get(key: string): Promise<string | null> };
      RedisStore: new (host: string, port: number, timeoutMs?: number, username?: string, password?: string) => { get(key: string): Promise<string | null> };
    };
    const store = kvStoreFromEnv();
    assert.equal(await store.get('missing'), null);
    assert.ok(redis.commands.some((args) => args[0] === 'AUTH' && args.length === 3 && args[1] === 'app' && args[2] === 's@cret'), 'AUTH carries the ACL user and decoded password: ' + JSON.stringify(redis.commands));
    assert.ok(redis.commands.some((args) => args[0] === 'GET' && args[1] === 'missing'), 'the command follows the accepted AUTH');

    // A wrong password rejects instead of leaving the caller to hang.
    const wrong = new RedisStore('127.0.0.1', redis.port, undefined, 'app', 'nope');
    await assert.rejects(wrong.get('missing'), /WRONGPASS/);
  } finally {
    if (saved === undefined) delete process.env.KV_URL;
    else process.env.KV_URL = saved;
    await redis.stop();
  }
});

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
