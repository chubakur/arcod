// B176: B174 aligned the kv wire in text and B175 proved it live for node/go.
// The third language was still only asserted as generated text: nothing ran a
// Python service against a Node one on one broker. This test does that — Node
// writes the record and counts, Python reads the record and moves the same
// counter — so a future emitter change cannot quietly break the wire for the
// language that only has the string test.
// Skipped while no python3 is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module counterlink @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  'error NotFound',
  'error Gone',
  '',
  'type Order = {',
  '  id: Key,',
  '  sku: string,',
  '  qty: number,',
  "  status: string = \"new\"",
  '}',
  '',
  'service Api : http {',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op limit(key: Key, value: string) -> { ok: bool } {',
  '      route: "POST /limits/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op bump(key: Key, by: number) -> { value: number } {',
  '      route: "POST /usage/:key"',
  '      status: 201',
  '    }',
  '  }',
  '}',
  '',
  'service Ledger : http {',
  '  language: python',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op read(key: Key) -> string {',
  '      route: "GET /limits/:key"',
  '      errors: NotFound',
  '    }',
  '',
  '    public op meter(key: Key, by: number) -> number {',
  '      route: "POST /meter/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op take(key: Key) -> string {',
  '      route: "POST /take/:key"',
  '      status: 200',
  '      errors: NotFound, Gone',
  '    }',
  '',
  '    public op keep(id: Key, sku: string, qty: number) -> Order {',
  '      route: "POST /orders/:id"',
  '      status: 201',
  '      effects: store.insert',
  '    }',
  '',
  '    public op see(id: Key) -> Order {',
  '      route: "GET /orders/:id"',
  '      errors: NotFound',
  '      effects: store.fetch',
  '    }',
  '',
  '    public op patch(id: Key, by: number) -> Order {',
  '      route: "POST /patch/:id"',
  '      status: 200',
  '      errors: NotFound',
  '      effects: store.update',
  '    }',
  '',
  '    public op drop(id: Key) -> bool {',
  '      route: "POST /drop/:id"',
  '      status: 200',
  '      effects: store.remove',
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

const limitBody = [
  'export async function limit(input, io) {',
  '  await io.set(input.key, input.value);',
  '  return { ok: true };',
  '}',
  '',
].join('\n');

const bumpBody = [
  'export async function bump(input, io) {',
  '  const value = await io.counter(input.key, Number(input.by));',
  '  return { value };',
  '}',
  '',
].join('\n');

const readBody = [
  'def read(input, io):',
  '    value = io.get(input["key"])',
  '    if value is None:',
  '        raise ArcError("NotFound")',
  '    return value',
  '',
].join('\n');

const meterBody = [
  'def meter(input, io):',
  '    return io.counter(input["key"], int(input["by"]))',
  '',
].join('\n');

const takeBody = [
  'def take(input, io):',
  '    key = input["key"]',
  '    rec = io.load(key)',
  '    if rec is None:',
  '        if io.seen(key):',
  '            raise ArcError("Gone")',
  '        raise ArcError("NotFound")',
  '    if not io.takeIf(key, rec):',
  '        raise ArcError("Gone")',
  '    return rec["b"]',
  '',
].join('\n');

// B185: the entity pair, so the live proof covers the table layout too.
const keepBody = [
  'def keep(input, io):',
  "    return io.insert(\"Order\", {\"id\": input[\"id\"], \"sku\": input[\"sku\"], \"qty\": int(input[\"qty\"])})",
  '',
].join('\n');

const seeBody = [
  'def see(input, io):',
  "    record = io.fetch(\"Order\", input[\"id\"])",
  '    if record is None:',
  '        raise ArcError("NotFound")',
  '    return record',
  '',
].join('\n');

// B193: the last word of the entity family, proven on one store: a python
// patch reads the envelope a node fetch would answer and writes it back.
const patchBody = [
  'def patch(input, io):',
  "    answer = io.updateWhere(\"Order\", {\"id\": input[\"id\"]}, {\"qty\": {\"inc\": int(input[\"by\"])}})",
  '    if answer["updated"] == 0:',
  '        raise ArcError("NotFound")',
  '    return answer["record"]',
  '',
].join('\n');

// B186: remove walks the same table: the envelope goes, and a fetch after it
// is a declared NotFound rather than a stale record.
const dropBody = [
  'def drop(input, io):',
  "    return io.remove(\"Order\", input[\"id\"])",
  '',
].join('\n');

type Store = { port: number; data: Map<string, string>; close: () => Promise<void> };

// GET/SET/DEL/EXISTS/INCRBY/PING: the same slice of RESP the go test uses, so
// a Python client is proven against the same broker shape, not a kinder one.
function fakeStore(): Promise<Store> {
  const data = new Map<string, string>();
  const crlf = '\r\n';
  const bulk = (value: string): string => '$' + Buffer.byteLength(value) + crlf + value + crlf;
  const take = (buf: Buffer): { args: string[]; used: number } | null => {
    if (buf.length === 0 || buf[0] !== 42) return null;
    let pos = buf.indexOf('\r\n');
    if (pos < 0) return null;
    const count = Number(buf.subarray(1, pos).toString());
    pos += 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      if (buf[pos] !== 36) return null;
      const end = buf.indexOf('\r\n', pos);
      if (end < 0) return null;
      const len = Number(buf.subarray(pos + 1, end).toString());
      const start = end + 2;
      if (buf.length < start + len + 2) return null;
      args.push(buf.subarray(start, start + len).toString());
      pos = start + len + 2;
    }
    return { args, used: pos };
  };
  const server = createServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    // The client is killed with SIGTERM at cleanup; its socket can reset while
    // this broker is still writing, and an unhandled 'error' would fail the
    // file with ECONNRESET (the same artifact CI hit on python-job.test.ts).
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
          socket.write(value === undefined ? '$-1' + crlf : bulk(value));
        } else if (name === 'SET') {
          data.set(args[0]!, args[1]!);
          socket.write('+OK' + crlf);
        } else if (name === 'DEL') {
          socket.write(':' + (data.delete(args[0]!) ? 1 : 0) + crlf);
        } else if (name === 'EXISTS') {
          socket.write(':' + (data.has(args[0]!) ? 1 : 0) + crlf);
        } else if (name === 'KEYS') {
          const pattern = args[0] ?? '';
          const star = pattern.endsWith('*');
          const prefix = star ? pattern.slice(0, -1) : pattern;
          const found = [...data.keys()].filter((key) => (star ? key.startsWith(prefix) : key === pattern));
          socket.write('*' + found.length + crlf + found.map(bulk).join(''));
        } else if (name === 'INCRBY') {
          const current = data.get(args[0]!);
          if (current !== undefined && !/^-?[0-9]+$/.test(current)) {
            socket.write('-ERR value is not an integer' + crlf);
            continue;
          }
          const next = Number(current ?? '0') + Number(args[1]);
          data.set(args[0]!, String(next));
          socket.write(':' + next + crlf);
        } else if (name === 'EVAL') {
          // The B183 take script: compare, delete and leave the gone marker in
          // one step. The fake is single-threaded between read and write, so
          // this handler is the atomicity EVAL gives on redis.
          const numKeys = Number(args[1] ?? 0);
          const keys = args.slice(2, 2 + numKeys);
          const argv = args.slice(2 + numKeys);
          const value = data.get(keys[0]!);
          // B193: the unlock script carries one key and the holder's token, so
          // a patch's lease is released instead of being read as a take.
          if (numKeys === 1) {
            if (value !== undefined && value === argv[0]) {
              data.delete(keys[0]!);
              socket.write(':1' + crlf);
            } else {
              socket.write(':0' + crlf);
            }
            continue;
          }
          if (value === undefined) {
            socket.write('+' + (data.has(keys[1]!) ? 'gone' : 'missing') + crlf);
          } else if (value !== argv[0]) {
            socket.write('+conflict' + crlf);
          } else {
            data.delete(keys[0]!);
            data.set(keys[1]!, '1');
            socket.write('+ok' + crlf);
          }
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
      resolve({
        port,
        data,
        close: () => new Promise((done) => { server.close(() => done()); }),
      });
    });
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function listening(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/nope');
    return response.status > 0;
  } catch {
    return false;
  }
}

test(
  'a record and a counter are one wire: node writes, python reads and counts',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-kvwire-py-'));
    const store = await fakeStore();
    let api: ReturnType<typeof spawn> | null = null;
    let ledger: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
      await mkdir(join(dir, 'impl', 'Ledger'), { recursive: true });
      await writeFile(join(dir, 'impl', 'Api', 'limit.mjs'), limitBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'bump.mjs'), bumpBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'read.py'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'meter.py'), meterBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'take.py'), takeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'keep.py'), keepBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'see.py'), seeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'patch.py'), patchBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Ledger', 'drop.py'), dropBody, 'utf8');
      const built = await buildExample(parse(SPEC, 'main.arc'), dir, {});

      // The python service directory is named after the service; find it by
      // its entry point instead of assuming the suffix scheme.
      const dirs = await readdir(built.dir);
      let ledgerDir: string | null = null;
      for (const name of dirs) {
        const files = await readdir(join(built.dir, name)).catch(() => null);
        if (files?.includes('main.py')) ledgerDir = join(built.dir, name);
      }
      assert.ok(ledgerDir, 'the build wrote main.py for the python service');

      const ledgerPort = await freePort();
      const ledgerLog: string[] = [];
      ledger = spawn('python3', [join(ledgerDir!, 'main.py')], {
        cwd: ledgerDir!,
        env: { ...process.env, PORT: String(ledgerPort), REDIS_URL: 'redis://127.0.0.1:' + store.port },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      ledger.stderr?.on('data', (chunk: Buffer) => ledgerLog.push(chunk.toString()));
      ledger.stdout?.on('data', (chunk: Buffer) => ledgerLog.push(chunk.toString()));
      const ledgerBase = 'http://127.0.0.1:' + ledgerPort;
      await waitFor('the python service to answer', () => listening(ledgerBase));

      const apiPort = await freePort();
      const apiLog: string[] = [];
      api = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
        env: { ...process.env, PORT: String(apiPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      api.stderr?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      api.stdout?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      const apiBase = 'http://127.0.0.1:' + apiPort;
      await waitFor('the node service to answer', () => listening(apiBase));

      const post = async (url: string, body: unknown): Promise<Response> =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

      // 1. Node writes; the store holds one envelope and no raw twin.
      const written = await post(apiBase + '/limits/limit:x', { key: 'limit:x', value: '100000' });
      assert.equal(written.status, 201, 'the node write answered ' + written.status + ': ' + apiLog.join(''));
      assert.equal(store.data.get('msg:limit:x'), '{"b":"100000","h":null}');
      assert.equal(store.data.has('limit:x'), false, 'no raw key beside msg:limit:x');

      // 2. Python reads that record through the same envelope.
      const read = await fetch(ledgerBase + '/limits/limit:x');
      assert.equal(read.status, 200, 'the python read answered ' + read.status + ': ' + ledgerLog.join(''));
      assert.equal((await read.text()).trim(), '"100000"');

      // 3. The counter is one counter: node starts it, python moves it, node sees the sum.
      const first = await post(apiBase + '/usage/usage:x', { key: 'usage:x', by: 2 });
      assert.equal(first.status, 201, 'the node counter answered ' + first.status + ': ' + apiLog.join(''));
      assert.equal(store.data.get('usage:x'), '2', 'the counter lives at the raw key');

      const metered = await post(ledgerBase + '/meter/usage:x', { key: 'usage:x', by: 1 });
      assert.equal(metered.status, 201, 'the python counter answered ' + metered.status + ': ' + ledgerLog.join(''));
      assert.equal(await metered.json(), 3, 'the python counter answers the new value');
      assert.equal(store.data.get('usage:x'), '3');

      const again = await post(apiBase + '/usage/usage:x', { key: 'usage:x', by: 1 });
      assert.equal(again.status, 201);
      const summed = await again.json();
      assert.equal((summed.result ?? summed).value, 4);
      assert.equal(store.data.get('usage:x'), '4');

      // B183: python loads the envelope, takes it once through EVAL, and the
      // gone marker answers Gone on the second call instead of NotFound.
      const seeded = await post(apiBase + '/limits/take:x', { key: 'take:x', value: 'take-me' });
      assert.equal(seeded.status, 201, 'the node seed answered ' + seeded.status + ': ' + apiLog.join(''));
      const taken = await post(ledgerBase + '/take/take:x', { key: 'take:x' });
      assert.equal(taken.status, 200, 'the python take answered ' + taken.status + ': ' + ledgerLog.join(''));
      assert.equal((await taken.text()).trim(), '"take-me"');
      assert.equal(store.data.has('msg:take:x'), false, 'take deleted the record');
      assert.equal(store.data.get('gone:take:x'), '1', 'take left the gone marker');
      const twice = await post(ledgerBase + '/take/take:x', { key: 'take:x' });
      assert.equal(twice.status, 410, 'the second take answered ' + twice.status + ': ' + ledgerLog.join(''));

      // A missing record stays a declared error on the python side, not a 500.
      const absent = await fetch(ledgerBase + '/limits/absent');
      assert.equal(absent.status, 404, 'the python miss answered ' + absent.status + ': ' + ledgerLog.join(''));

      // B185: the entity pair reads and writes the tables the Node adapter
      // owns. A record seeded under the node layout is fetched with its
      // declared default and every column filled, and a python insert lands in
      // the same envelope a node fetch would answer.
      store.data.set('msg:order:o1', '{"b":{"id":"o1","sku":"s1","qty":2},"h":null}');
      const seen = await fetch(ledgerBase + '/orders/o1');
      assert.equal(seen.status, 200, 'the python fetch answered ' + seen.status + ': ' + ledgerLog.join(''));
      assert.deepEqual(await seen.json(), { id: 'o1', sku: 's1', qty: 2, status: 'new' });

      const kept = await post(ledgerBase + '/orders/o2', { id: 'o2', sku: 's2', qty: 5 });
      assert.equal(kept.status, 201, 'the python insert answered ' + kept.status + ': ' + ledgerLog.join(''));
      assert.equal(store.data.get('msg:order:o2'),
        '{"b":{"id":"o2","sku":"s2","qty":5,"status":"new"},"h":null}');

      // B193: updateWhere moves the step under its lease and writes the same
      // envelope back, node layout kept. A node-seeded row takes the patch too.
      const patched = await post(ledgerBase + '/patch/o2', { id: 'o2', by: 3 });
      const patchedText = await patched.text();
      assert.equal(patched.status, 200, 'the python patch answered ' + patched.status + ' ' + patchedText + ': ' + ledgerLog.join(''));
      assert.deepEqual(JSON.parse(patchedText), { id: 'o2', sku: 's2', qty: 8, status: 'new' });
      assert.equal(store.data.get('msg:order:o2'),
        '{"b":{"id":"o2","sku":"s2","qty":8,"status":"new"},"h":null}');
      const seededPatch = await post(ledgerBase + '/patch/o1', { id: 'o1', by: 4 });
      assert.equal(seededPatch.status, 200, 'the seeded patch answered ' + seededPatch.status + ': ' + ledgerLog.join(''));
      assert.deepEqual(await seededPatch.json(), { id: 'o1', sku: 's1', qty: 6, status: 'new' });
      // A duplicate id stays a Conflict with the node row untouched, not a
      // silent last-write-wins overwrite of the shared table.
      const duplicate = await post(ledgerBase + '/orders/o1', { id: 'o1', sku: 'other', qty: 1 });
      assert.equal(duplicate.status, 409, 'a duplicate insert answered ' + duplicate.status + ': ' + ledgerLog.join(''));
      assert.equal(store.data.get('msg:order:o1'),
        '{"b":{"id":"o1","sku":"s1","qty":6,"status":"new"},"h":null}');
      // B186: the node-seeded row is gone from the shared table after a python
      // remove, and the same fetch is NotFound, not a stale envelope.
      const dropped = await post(ledgerBase + '/drop/o1', { id: 'o1' });
      assert.equal(dropped.status, 200, 'the python remove answered ' + dropped.status + ': ' + ledgerLog.join(''));
      assert.equal(await dropped.text(), 'true');
      assert.equal(store.data.has('msg:order:o1'), false, 'remove deleted the envelope');
      const afterDrop = await fetch(ledgerBase + '/orders/o1');
      assert.equal(afterDrop.status, 404, 'the removed row fetched ' + afterDrop.status + ': ' + ledgerLog.join(''));
      const missingPatch = await post(ledgerBase + '/patch/none', { id: 'none', by: 1 });
      assert.equal(missingPatch.status, 404, 'a patch on an absent row answered ' + missingPatch.status + ': ' + ledgerLog.join(''));
      const leftovers = [...store.data.keys()].filter((key) => key.includes('lock'));
      assert.deepEqual(leftovers, [], 'the patch released its lease');

      const absentOrder = await fetch(ledgerBase + '/orders/none');
      assert.equal(absentOrder.status, 404, 'the python entity miss answered ' + absentOrder.status + ': ' + ledgerLog.join(''));
    } finally {
      api?.kill('SIGKILL');
      ledger?.kill('SIGKILL');
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
