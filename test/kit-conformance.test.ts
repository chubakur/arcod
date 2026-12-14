// B208 slice 1: one bucket, two runtimes. A Node service writes an object and a
// Python service reads the same key back over the same S3 wire — the check that
// a kit cannot quietly change the key layout or the bucket namespace without
// the other one noticing. Go is covered against the same fake bucket by
// test/go-blob-live.test.ts (Node write, Go read); this file closes the Python
// half of the conformance contract, and keeps the "no objects/ prefix" clause
// from B197 visible in one place.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { startService } from './harness.ts';

const NL = String.fromCharCode(10);
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const NODE_SPEC = [
  'module vault @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service Vault : http {',
  '  uses files: blob',
  '',
  '  contract {',
  '    public op write(key: Key, body: string) -> { size: int } {',
  '      route: "PUT /v1/objects/:key"',
  '      status: 201',
  '      errors: none',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '}',
  '',
].join(NL);

const PY_SPEC = [
  'module vaultpy @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service VaultPy : http {',
  '  language: python',
  '  uses files: blob',
  '',
  '  contract {',
  '    public op read(key: Key) -> { body: string } {',
  '      route: "GET /v1/objects/:key"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '}',
  '',
].join(NL);

const NODE_IMPL = {
  write: 'export async function write(input, io) { const body = String(input.body); await io.blobPut(String(input.key), body); return { result: { size: body.length } }; }',
};

const PY_IMPL = {
  read: [
    'def read(input, io):',
    '    body = io.blobGet(input.get("key"))',
    '    return {"body": body or ""}',
  ].join(NL),
};

function fakeBucket() {
  const objects = new Map<string, string>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') {
        if (path !== '/files') objects.set(path, Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'GET') {
        const value = objects.get(path);
        if (value === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end(value);
        return;
      }
      res.writeHead(200).end();
    });
  });
  return { objects, server };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
      probe.close();
    });
  });
}

async function waitForHealth(base: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + base);
}

test('a Python service reads the object a Node service wrote, on one S3 key', async () => {
  const bucket = fakeBucket();
  await new Promise<void>((resolve) => bucket.server.listen(0, '127.0.0.1', resolve));
  const address = bucket.server.address();
  assert.ok(address && typeof address === 'object');
  const s3 = {
    BLOB_DRIVER: '',
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  };
  const node = await startService(NODE_SPEC, { impl: NODE_IMPL, env: s3 });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-'));
  let child: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    const key = 'conformance/report.csv';
    const body = 'sku,qty' + NL + 'A,1' + NL;
    const write = await fetch(node.base + '/v1/objects/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, body }),
    });
    assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));
    assert.equal(bucket.objects.get('/files/' + key), body, 'the bucket key is the key the body named');
    assert.deepEqual([...bucket.objects.keys()].filter((item) => item.includes('objects/')), [],
      'no object lands under an objects/ layout');

    await mkdir(join(dir, 'impl', 'VaultPy'), { recursive: true });
    await writeFile(join(dir, 'impl', 'VaultPy', 'read.py'), PY_IMPL.read, 'utf8');
    await buildExample(parse(PY_SPEC, 'main.arc'), dir);
    const port = await freePort();
    const pyBase = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(dir, '.arcod', 'build', 'service', 'main.py')], {
      env: { ...process.env, ...s3, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    await waitForHealth(pyBase);

    const read = await fetch(pyBase + '/v1/objects/' + encodeURIComponent(key));
    assert.equal(read.status, 200, 'read answered ' + read.status + ': ' + log.join(''));
    assert.deepEqual(await read.json(), { body });
  } finally {
    child?.kill('SIGKILL');
    await node.stop();
    await new Promise<void>((resolve) => bucket.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


type KvStore = {
  port: number;
  data: Map<string, string>;
  lists: Map<string, string[]>;
  zsets: Map<string, Map<string, number>>;
  close: () => Promise<void>;
};

// GET/SET/EXISTS/DEL/INCRBY/PING: the commands an entity insert and fetch use.
// The list and sorted-set verbs carry the queue half (B208 slice 3): a Go job
// publishes with RPUSH, drains with LPOP and promotes delayed members with
// ZRANGEBYSCORE/ZREM, the same wire and the same order the Node runtime uses.
function fakeKv(): Promise<KvStore> {
  const data = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Map<string, number>>();
  const list = (key: string): string[] => {
    const found = lists.get(key);
    if (found) return found;
    const created: string[] = [];
    lists.set(key, created);
    return created;
  };
  const zset = (key: string): Map<string, number> => {
    const found = zsets.get(key);
    if (found) return found;
    const created = new Map<string, number>();
    zsets.set(key, created);
    return created;
  };
  const crlf = String.fromCharCode(13) + String.fromCharCode(10);
  const bulk = (value: string): string => '$' + String(value.length) + crlf + value + crlf;
  const take = (buf: Buffer): { args: string[]; used: number } | null => {
    if (buf.length === 0 || buf[0] !== 42) return null;
    let pos = buf.indexOf(crlf);
    if (pos < 0) return null;
    const count = Number(buf.subarray(1, pos).toString());
    pos += 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      if (buf[pos] !== 36) return null;
      const end = buf.indexOf(crlf, pos);
      if (end < 0) return null;
      const len = Number(buf.subarray(pos + 1, end).toString());
      const start = end + 2;
      if (buf.length < start + len + 2) return null;
      args.push(buf.subarray(start, start + len).toString());
      pos = start + len + 2;
    }
    return { args, used: pos };
  };
  const server = createNetServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = take(buf);
        if (parsed === null) return;
        buf = buf.subarray(parsed.used);
        const [command, ...args] = parsed.args;
        const name = (command ?? '').toUpperCase();
        if (name === 'GET') {
          const value = data.get(args[0]!);
          socket.write(value === undefined ? '-1' + crlf : bulk(value));
        } else if (name === 'SET') {
          data.set(args[0]!, args[1]!);
          socket.write('+OK' + crlf);
        } else if (name === 'DEL') {
          socket.write(':' + (data.delete(args[0]!) ? 1 : 0) + crlf);
        } else if (name === 'EXISTS') {
          socket.write(':' + (data.has(args[0]!) ? 1 : 0) + crlf);
        } else if (name === 'INCRBY') {
          const current = data.get(args[0]!);
          if (current !== undefined && !/^-?[0-9]+$/.test(current)) {
            socket.write('-ERR value is not an integer' + crlf);
            continue;
          }
          const next = Number(current ?? '0') + Number(args[1]);
          data.set(args[0]!, String(next));
          socket.write(':' + next + crlf);
        } else if (name === 'RPUSH') {
          const target = list(args[0]!);
          for (const value of args.slice(1)) target.push(value);
          socket.write(':' + target.length + crlf);
        } else if (name === 'LPUSH') {
          const target = list(args[0]!);
          for (const value of args.slice(1)) target.unshift(value);
          socket.write(':' + target.length + crlf);
        } else if (name === 'LPOP') {
          const target = lists.get(args[0]!);
          const value = target && target.length > 0 ? target.shift()! : undefined;
          socket.write(value === undefined ? '$-1' + crlf : bulk(value));
        } else if (name === 'ZADD') {
          const target = zset(args[0]!);
          const added = target.has(args[2]!) ? 0 : 1;
          target.set(args[2]!, Number(args[1]));
          socket.write(':' + added + crlf);
        } else if (name === 'ZRANGEBYSCORE') {
          const target = zset(args[0]!);
          const min = args[1] === '-inf' ? -Infinity : Number(args[1]);
          const max = args[2] === '+inf' ? Infinity : Number(args[2]);
          let members = [...target.entries()]
            .filter(([, score]) => score >= min && score <= max)
            .sort((a, b) => a[1] - b[1])
            .map(([member]) => member);
          if ((args[3] ?? '').toUpperCase() === 'LIMIT') {
            const offset = Number(args[4] ?? 0);
            const count = Number(args[5] ?? 0);
            members = members.slice(offset, count > 0 ? offset + count : undefined);
          }
          socket.write('*' + members.length + crlf + members.map(bulk).join(''));
        } else if (name === 'ZREM') {
          socket.write(':' + (zset(args[0]!).delete(args[1]!) ? 1 : 0) + crlf);
        } else if (name === 'PING') {
          socket.write('+PONG' + crlf);
        } else {
          socket.write('-ERR unknown command ' + name + crlf);
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, data, lists, zsets, close: () => new Promise<void>((done) => { server.close(() => done()); }) });
    });
  });
}


const NODE_KV_SPEC = [
  'module ledger @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Item = { id: string, sku: string, qty: int }',
  '',
  'service Ledger : http {',
  '  uses store: kv',
  '',
  '  effects {',
  '    allow store.insert',
  '  }',
  '',
  '  contract {',
  '    public op put(id: string, sku: string, qty: int) -> Item {',
  '      route: "POST /v1/items"',
  '      status: 201',
  '      effects: store.insert',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join(NL);

const PY_KV_SPEC = [
  'module ledgerpy @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Item = { id: string, sku: string, qty: int }',
  '',
  'service LedgerPy : http {',
  '  language: python',
  '  uses store: kv',
  '',
  '  effects {',
  '    allow store.fetch',
  '  }',
  '',
  '  contract {',
  '    public op read(id: string) -> { sku: string, qty: int } {',
  '      route: "GET /v1/items/:id"',
  '      effects: store.fetch',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join(NL);

// B214, found by this slice: Node's kv entity ops used to write at `item:<id>`
// (the envelope { b, h } without the `msg:` namespace), while the Go kit's
// KV.Get and the Python facade read `msg:` + key. A row inserted by a Node
// service was therefore invisible to a Python or Go reader — each runtime was
// consistent with itself, and the contract between them was not. Node now
// writes under `msg:` like the other two, and this case keeps the line.
test('a Python service fetches the row a Node service inserted, on one kv envelope', async () => {
  const store = await fakeKv();
  // startService defaults to KV_DRIVER=memory; an empty value sends the body to
  // the generated Redis client, which is the wire this test is about.
  const env = { KV_DRIVER: '', KV_HOST: '127.0.0.1', KV_PORT: String(store.port) };
  const node = await startService(NODE_KV_SPEC, {
    impl: {
      put: 'export async function put(input, io) { return { result: await io.insert("Item", { id: String(input.id), sku: String(input.sku), qty: Number(input.qty) }) }; }',
    },
    env,
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-kv-'));
  let child: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    const write = await fetch(node.base + '/v1/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'i-1', sku: 'A', qty: 3 }),
    });
    assert.equal(write.status, 201, 'insert answered ' + write.status + ': ' + (await write.text()));
    assert.ok(store.data.has('msg:item:i-1'), 'the row lives under msg:item:i-1, saw: ' + [...store.data.keys()].join(','));
    assert.equal(store.data.has('item:i-1'), false, 'no raw key beside the envelope');

    await mkdir(join(dir, 'impl', 'LedgerPy'), { recursive: true });
    await writeFile(join(dir, 'impl', 'LedgerPy', 'read.py'), [
      'def read(input, io):',
      '    item = io.fetch("Item", input.get("id")) or {}',
      '    return {"sku": item.get("sku") or "", "qty": int(item.get("qty") or 0)}',
    ].join(NL), 'utf8');
    await buildExample(parse(PY_KV_SPEC, 'main.arc'), dir);

    const port = await freePort();
    const pyBase = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(dir, '.arcod', 'build', 'service', 'main.py')], {
      env: { ...process.env, ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    await waitForHealth(pyBase);

    const read = await fetch(pyBase + '/v1/items/i-1');
    assert.equal(read.status, 200, 'fetch answered ' + read.status + ': ' + log.join(''));
    assert.deepEqual(await read.json(), { sku: 'A', qty: 3 });
  } finally {
    child?.kill('SIGKILL');
    await node.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});


const GO_KV_SPEC = [
  'module ledgergo @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Item = { id: string, sku: string, qty: int }',
  '',
  'service LedgerGo : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  effects {',
  '    allow store.fetch',
  '  }',
  '',
  '  contract {',
  '    public op read(id: string) -> { sku: string, qty: int } {',
  '      route: "GET /v1/items/:id"',
  '      effects: store.fetch',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join(NL);

// The Go half of B214: io.KV.GetValue adds the msg: namespace itself, so the
// body names the row the way the entity key is written (item:<id>) and the two
// runtimes meet on one key.
const GO_KV_IMPL = [
  'func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '  id, _ := in["id"].(string)',
  '  value, ok, err := io.KV.GetValue("item:" + id)',
  '  if err != nil {',
  '    return nil, err',
  '  }',
  '  if !ok {',
  '    return map[string]any{"sku": "", "qty": 0}, nil',
  '  }',
  '  rec, _ := value.(map[string]any)',
  '  sku, _ := rec["sku"].(string)',
  '  qty := 0',
  '  if number, ok := rec["qty"].(float64); ok {',
  '    qty = int(number)',
  '  }',
  '  return map[string]any{"sku": sku, "qty": qty}, nil',
  '}',
  '',
].join(NL);

test('a Go service fetches the row a Node service inserted, on one kv envelope', {
  skip: hasGo ? false : 'no go toolchain on PATH',
}, async () => {
  const store = await fakeKv();
  const env = { KV_DRIVER: '', KV_HOST: '127.0.0.1', KV_PORT: String(store.port) };
  const node = await startService(NODE_KV_SPEC, {
    impl: {
      put: 'export async function put(input, io) { return { result: await io.insert("Item", { id: String(input.id), sku: String(input.sku), qty: Number(input.qty) }) }; }',
    },
    env,
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-go-'));
  let service: ReturnType<typeof spawn> | null = null;
  try {
    const write = await fetch(node.base + '/v1/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'i-1', sku: 'A', qty: 3 }),
    });
    assert.equal(write.status, 201, 'insert answered ' + write.status + ': ' + (await write.text()));
    assert.ok(store.data.has('msg:item:i-1'), 'the row lives under msg:item:i-1, saw: ' + [...store.data.keys()].join(','));

    await mkdir(join(dir, 'impl', 'LedgerGo'), { recursive: true });
    await writeFile(join(dir, 'impl', 'LedgerGo', 'read.go'), GO_KV_IMPL, 'utf8');
    await buildExample(parse(GO_KV_SPEC, 'main.arc'), dir);
    const binary = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: join(dir, '.arcod', 'build', 'service'),
      encoding: 'utf8',
      env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    service = spawn(binary, [], {
      env: { ...process.env, ...env, PORT: String(port) },
      stdio: 'ignore',
    });
    await waitForHealth(base);
    const read = await fetch(base + '/v1/items/i-1');
    assert.equal(read.status, 200, 'fetch answered ' + read.status);
    assert.deepEqual(await read.json(), { sku: 'A', qty: 3 });
  } finally {
    service?.kill('SIGKILL');
    await node.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});


// B208 slice 3: the queue crossing. The object comes from the Node service
// above; a Go job drains a trigger from the same fake broker, reads that object
// through the Go blob kit and publishes the result to 'scan.done'. Nothing in
// the body names a key layout: io.BlobGet receives the key the Node service
// wrote, and io.QueuePublish lands where a Node consumer would listen.
const GO_SCAN_SPEC = [
  'module scanner @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  'use capability arcod.std.queue @1',
  '',
  'service Scanner : http {',
  '  language: go',
  '  uses files: blob',
  '  uses events: queue',
  '',
  '  contract {',
  '    job scan(key: string) -> { size: int } {',
  '      on: events.scan',
  '      retry: 0',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '  bind events -> redis(host: "q", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join(NL);

const GO_SCAN_IMPL = [
  'func opScan(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tbody, found, err := io.BlobGet(key)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tif !found {',
  '\t\treturn nil, errors.New("missing object " + key)',
  '\t}',
  '\tif _, err := io.QueuePublish("scan.done", map[string]any{"key": key, "size": len(body)}); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"size": len(body)}, nil',
  '}',
  '',
].join(NL);

async function waitFor(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

function respCommand(port: number, args: string[]): Promise<string | number | null> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let buf = '';
    socket.setEncoding('utf8');
    const parts = ['*' + args.length + '\r\n'];
    for (const arg of args) parts.push('$' + Buffer.byteLength(arg) + '\r\n' + arg + '\r\n');
    socket.on('connect', () => socket.write(parts.join('')));
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const line = buf.split('\r\n')[0] ?? '';
      if (line.length === 0) return;
      const kind = line[0];
      if (kind === '+') {
        socket.end();
        resolve(line.slice(1));
      } else if (kind === ':') {
        socket.end();
        resolve(Number(line.slice(1)));
      } else if (kind === '$') {
        const size = Number(line.slice(1));
        if (size < 0) {
          socket.end();
          resolve(null);
          return;
        }
        const start = buf.indexOf('\r\n') + 2;
        socket.end();
        resolve(buf.slice(start, start + size));
      } else {
        socket.end();
        reject(new Error('fake broker answered ' + line));
      }
    });
    socket.on('error', reject);
  });
}

test('a Go job reads the blob a Node service wrote and publishes to the shared broker', {
  skip: hasGo ? false : 'no go toolchain on PATH',
}, async () => {
  const bucket = fakeBucket();
  await new Promise<void>((resolve) => bucket.server.listen(0, '127.0.0.1', resolve));
  const address = bucket.server.address();
  assert.ok(address && typeof address === 'object');
  const s3 = {
    BLOB_DRIVER: '',
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  };
  const broker = await fakeKv();
  const node = await startService(NODE_SPEC, { impl: NODE_IMPL, env: s3 });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-go-job-'));
  let service: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    const key = 'conformance/scan.csv';
    const body = 'sku,qty' + NL + 'A,1' + NL;
    const write = await fetch(node.base + '/v1/objects/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, body }),
    });
    assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));
    assert.equal(bucket.objects.get('/files/' + key), body, 'the object is under the key the body named');

    await mkdir(join(dir, 'impl', 'Scanner'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Scanner', 'scan.go'), GO_SCAN_IMPL, 'utf8');
    await buildExample(parse(GO_SCAN_SPEC, 'main.arc'), dir);
    const binary = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: join(dir, '.arcod', 'build', 'service'),
      encoding: 'utf8',
      env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    service = spawn(binary, [], {
      // The Go job reads the blob through S3_* and publishes through KV_*: the
      // same two wires the Node runtime uses, so one fake broker serves both.
      env: { ...process.env, ...s3, KV_HOST: '127.0.0.1', KV_PORT: String(broker.port), PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    service.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    service.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    await waitForHealth(base);

    const trigger = JSON.stringify({ payload: { key }, attempts: 0 });
    await respCommand(broker.port, ['RPUSH', 'arcod:q:scan', trigger]);
    await waitFor('the Go job to publish scan.done', () => (broker.lists.get('arcod:q:scan.done') ?? []).length > 0);

    const delivered = JSON.parse((broker.lists.get('arcod:q:scan.done') ?? [])[0]!) as {
      payload: { key: string; size: number };
    };
    assert.deepEqual(delivered.payload, { key, size: body.length }, 'the message carries the bytes the Node service wrote: ' + log.join(''));
    assert.equal((broker.lists.get('arcod:q:scan') ?? []).length, 0, 'the trigger was acked off the topic');
  } finally {
    service?.kill('SIGKILL');
    await node.stop();
    await broker.close();
    await new Promise<void>((resolve) => bucket.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


// B208 slice 4: the Python half of the same crossing. The same object a Node
// service wrote is read by a Python job through the Python blob kit, and the
// result goes back to the broker with io.publish — no key layout or namespace
// in the body, so a kit that drifts from the Node wire fails here.
const PY_SCAN_SPEC = [
  'module pyscanner @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  'use capability arcod.std.queue @1',
  '',
  'service PyScanner : http {',
  '  language: python',
  '  uses files: blob',
  '  uses events: queue',
  '',
  '  contract {',
  '    job scan(key: string) -> { size: int } {',
  '      on: events.scanpy',
  '      retry: 0',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '  bind events -> redis(host: "q", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join(NL);

const PY_SCAN_IMPL = [
  'def scan(input, io):',
  '    body = io.blobGet(input.get("key"))',
  '    text = body or ""',
  '    io.publish("scanpy.done", {"key": input.get("key"), "size": len(text)})',
  '    return {"size": len(text)}',
  '',
].join(NL);

test('a Python job reads the blob a Node service wrote and publishes to the shared broker', async () => {
  const bucket = fakeBucket();
  await new Promise<void>((resolve) => bucket.server.listen(0, '127.0.0.1', resolve));
  const address = bucket.server.address();
  assert.ok(address && typeof address === 'object');
  const s3 = {
    BLOB_DRIVER: '',
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  };
  const broker = await fakeKv();
  const node = await startService(NODE_SPEC, { impl: NODE_IMPL, env: s3 });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-py-job-'));
  let child: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    const key = 'conformance/scan-py.csv';
    const body = 'sku,qty' + NL + 'B,2' + NL;
    const write = await fetch(node.base + '/v1/objects/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, body }),
    });
    assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));

    await mkdir(join(dir, 'impl', 'PyScanner'), { recursive: true });
    await writeFile(join(dir, 'impl', 'PyScanner', 'scan.py'), PY_SCAN_IMPL, 'utf8');
    await buildExample(parse(PY_SCAN_SPEC, 'main.arc'), dir);
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(dir, '.arcod', 'build', 'service', 'main.py')], {
      // The Python job reads the blob through S3_* and publishes through
      // QUEUE_REDIS_URL: the env names the Python kit documents, not a copy of
      // the Go one, so this leg exercises the kit's own wiring.
      env: { ...process.env, ...s3, QUEUE_REDIS_URL: 'redis://127.0.0.1:' + broker.port, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    await waitForHealth(base);

    const trigger = JSON.stringify({ payload: { key }, attempts: 0 });
    await respCommand(broker.port, ['RPUSH', 'arcod:q:scanpy', trigger]);
    await waitFor('the Python job to publish scanpy.done', () => (broker.lists.get('arcod:q:scanpy.done') ?? []).length > 0);

    const delivered = JSON.parse((broker.lists.get('arcod:q:scanpy.done') ?? [])[0]!) as {
      payload: { key: string; size: number };
    };
    assert.deepEqual(delivered.payload, { key, size: body.length }, 'the message carries the bytes the Node service wrote: ' + log.join(''));
    assert.equal((broker.lists.get('arcod:q:scanpy') ?? []).length, 0, 'the trigger was acked off the topic');
  } finally {
    child?.kill('SIGKILL');
    await node.stop();
    await broker.close();
    await new Promise<void>((resolve) => bucket.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


// B208's negative half: a service that asks its target kit for something the
// kit does not carry is refused by name, before a build or a deploy. The
// conformance module keeps this next to the live legs so a future kit change
// that silently drops an effect has to delete an assertion, not just miss one.
test('check names the runtime when the target kit does not carry the effect', () => {
  const spec = [
    'module mailer @0.1.0 {}',
    '',
    'use capability arcod.std.mail @1',
    '',
    'service Mailer : http {',
    '  language: python',
    '  uses mail: mail',
    '',
    '  contract {',
    '    public op send(to: string) -> { ok: boolean } {',
    '      route: "POST /v1/send"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join(NL);
  const found = check(parse(spec, 'main.arc')).filter((item) => item.code === 'A115');
  assert.equal(found.length, 1, 'one A115 for the unsupported clause');
  assert.match(found[0]!.message, /service Mailer is language: python, but the Python kit does not carry uses mail: mail yet/);
});
