// B175: the live half of B174. The text tests pin the emitted strings; this
// one starts a generated Node service and a generated Go service on one
// broker and checks that they see the same records and the same counter:
// Node io.set -> Go io.KV.Get, Node io.counter -> Go io.KV.Incr and back.
// The broker is a RESP server in-process (docker is not on this VM).
// Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const header = [
  'module counters @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  'error NotFound',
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
  'service Meter : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op read(key: Key) -> string {',
  '      route: "GET /limits/:key"',
  '      errors: NotFound',
  '    }',
  '',
  '    public op meter(key: Key) -> number {',
  '      route: "POST /meter/:key"',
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
  'func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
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
].join('\n');

const meterBody = [
  'func opMeter(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\treturn io.KV.Incr(key, 1)',
  '}',
  '',
].join('\n');

type Store = { port: number; data: Map<string, string>; close: () => Promise<void> };

// GET/SET/DEL/EXISTS/INCRBY are all this test needs: no queue, no zset.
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
        } else if (name === 'INCRBY') {
          const current = data.get(args[0]!);
          if (current !== undefined && !/^-?[0-9]+$/.test(current)) {
            socket.write('-ERR value is not an integer' + crlf);
            continue;
          }
          const next = Number(current ?? '0') + Number(args[1]);
          data.set(args[0]!, String(next));
          socket.write(':' + next + crlf);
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
  'a record and a counter are one wire: node writes, go reads and counts',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-kvwire-'));
    const store = await fakeStore();
    let api: ReturnType<typeof spawn> | null = null;
    let meter: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
      await mkdir(join(dir, 'impl', 'Meter'), { recursive: true });
      await writeFile(join(dir, 'impl', 'Api', 'limit.mjs'), limitBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'bump.mjs'), bumpBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Meter', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Meter', 'meter.go'), meterBody, 'utf8');
      await buildExample(parse(header, 'main.arc'), dir, {});

      const meterDir = join(dir, '.arcod', 'build', 'service-meter');
      const binary = join(dir, 'meter');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: meterDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      const meterPort = await freePort();
      const meterLog: string[] = [];
      meter = spawn(binary, [], {
        env: { ...process.env, PORT: String(meterPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      meter.stderr?.on('data', (chunk: Buffer) => meterLog.push(chunk.toString()));
      meter.stdout?.on('data', (chunk: Buffer) => meterLog.push(chunk.toString()));
      const meterBase = 'http://127.0.0.1:' + meterPort;
      await waitFor('the go service to answer', () => listening(meterBase));

      const apiPort = await freePort();
      const apiLog: string[] = [];
      api = spawn(process.execPath, [join(dir, '.arcod', 'build', 'service', 'index.mjs')], {
        env: { ...process.env, PORT: String(apiPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      api.stderr?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      api.stdout?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      const apiBase = 'http://127.0.0.1:' + apiPort;
      await waitFor('the node service to answer', () => listening(apiBase));

      const post = async (url: string, body: unknown): Promise<Response> =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

      // 1. Node writes a record; Go reads it through the shared envelope.
      const written = await post(apiBase + '/limits/limit:x', { key: 'limit:x', value: '100000' });
      assert.equal(written.status, 201, 'the node write answered ' + written.status + ': ' + apiLog.join(''));
      assert.equal(store.data.get('msg:limit:x'), '{"b":"100000","h":null}');
      assert.equal(store.data.has('limit:x'), false, 'no raw key beside msg:limit:x');

      const read = await fetch(meterBase + '/limits/limit:x');
      assert.equal(read.status, 200, 'the go read answered ' + read.status + ': ' + meterLog.join(''));
      assert.equal((await read.text()).trim().replace(/^"|"$/g, ''), '100000');

      // 2. Node starts the counter, Go moves the same key, Node sees the sum.
      const first = await post(apiBase + '/usage/usage:x', { key: 'usage:x', by: 2 });
      assert.equal(first.status, 201, 'the node counter answered ' + first.status + ': ' + apiLog.join(''));
      assert.equal(store.data.get('usage:x'), '2', 'the counter lives at the raw key');

      const metered = await post(meterBase + '/meter/usage:x', { key: 'usage:x' });
      assert.ok(metered.status >= 200 && metered.status < 300, 'the go incr answered ' + metered.status + ': ' + meterLog.join(''));
      assert.equal(store.data.get('usage:x'), '3');

      const again = await post(apiBase + '/usage/usage:x', { key: 'usage:x', by: 1 });
      assert.equal(again.status, 201);
      const summed = await again.json();
      assert.equal((summed.result ?? summed).value, 4);
      assert.equal(store.data.get('usage:x'), '4');
    } finally {
      api?.kill('SIGKILL');
      meter?.kill('SIGKILL');
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
