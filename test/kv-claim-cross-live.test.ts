// B285: the live half of io.release. Slice 1 proved the Node cycle; the
// contract says claim -> release -> claim is true,true,true in Node, Go and
// Python on one broker. Here all three services run against one RESP store:
// the Node service grabs the key, both other languages are refused, each frees
// it in turn, and the next language takes the same raw key before any ttl.
// Skipped unless both toolchains are on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const spec = [
  'module claimcross @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  '',
  'service Gate : http {',
  '  uses store: kv',
  '  effects { allow store.claim, store.release }',
  '',
  '  contract {',
  '    public op grab(id: Key) -> bool {',
  '      route: "POST /v1/grab"',
  '      status: 201',
  '      effects: store.claim',
  '    }',
  '',
  '    public op free(id: Key) -> bool {',
  '      route: "POST /v1/free"',
  '      status: 201',
  '      effects: store.release',
  '    }',
  '  }',
  '}',
  '',
  'service Watch : http {',
  '  language: go',
  '  uses store: kv',
  '  effects { allow store.claim, store.release }',
  '',
  '  contract {',
  '    public op grab(id: Key) -> bool {',
  '      route: "POST /v1/grab"',
  '      status: 201',
  '      effects: store.claim',
  '    }',
  '',
  '    public op free(id: Key) -> bool {',
  '      route: "POST /v1/free"',
  '      status: 201',
  '      effects: store.release',
  '    }',
  '  }',
  '}',
  '',
  'service Desk : http {',
  '  language: python',
  '  uses store: kv',
  '  effects { allow store.claim, store.release }',
  '',
  '  contract {',
  '    public op grab(id: Key) -> bool {',
  '      route: "POST /v1/grab"',
  '      status: 201',
  '      effects: store.claim',
  '    }',
  '',
  '    public op free(id: Key) -> bool {',
  '      route: "POST /v1/free"',
  '      status: 201',
  '      effects: store.release',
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

const nodeBodies = {
  grab: 'export async function grab(input, io) { return { result: await io.claim(input.id, 0) }; }',
  free: 'export async function free(input, io) { return { result: await io.release(input.id) }; }',
};

const goBodies = {
  grab: [
    'func opGrab(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\tkey, _ := in["id"].(string)',
    '\treturn io.KV.Claim(key, 0)',
    '}',
    '',
  ].join('\n'),
  free: [
    'func opFree(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\tkey, _ := in["id"].(string)',
    '\treturn io.KV.Release(key)',
    '}',
    '',
  ].join('\n'),
};

const pythonBodies = {
  grab: [
    'def grab(input, io):',
    '    return io.claim(input["id"], 0)',
    '',
  ].join('\n'),
  free: [
    'def free(input, io):',
    '    return io.release(input["id"])',
    '',
  ].join('\n'),
};

type Store = { port: number; data: Map<string, string>; close: () => Promise<void> };

// SET stays the only writer: the options NX/PX the three kits send must be
// honoured, or every claim would look free and the test would prove nothing.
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
          const options = args.slice(2).map((option) => option.toUpperCase());
          if (options.includes('NX') && data.has(args[0]!)) {
            socket.write('$-1' + crlf);
          } else {
            data.set(args[0]!, args[1]!);
            socket.write('+OK' + crlf);
          }
        } else if (name === 'DEL') {
          socket.write(':' + (data.delete(args[0]!) ? 1 : 0) + crlf);
        } else if (name === 'EXISTS') {
          socket.write(':' + (data.has(args[0]!) ? 1 : 0) + crlf);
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
      resolve({ port, data, close: () => new Promise((done) => { server.close(() => done()); }) });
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
  for (let attempt = 0; attempt < 160; attempt += 1) {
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
  'claim, release, claim again cross one broker: node, go and python',
  { skip: hasGo && hasPython ? false : 'go or python3 is not on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-claimcross-'));
    const store = await fakeStore();
    const children: Array<ReturnType<typeof spawn>> = [];
    try {
      await mkdir(join(dir, 'impl', 'Gate'), { recursive: true });
      await mkdir(join(dir, 'impl', 'Watch'), { recursive: true });
      await mkdir(join(dir, 'impl', 'Desk'), { recursive: true });
      await writeFile(join(dir, 'impl', 'Gate', 'grab.mjs'), nodeBodies.grab, 'utf8');
      await writeFile(join(dir, 'impl', 'Gate', 'free.mjs'), nodeBodies.free, 'utf8');
      await writeFile(join(dir, 'impl', 'Watch', 'grab.go'), goBodies.grab, 'utf8');
      await writeFile(join(dir, 'impl', 'Watch', 'free.go'), goBodies.free, 'utf8');
      await writeFile(join(dir, 'impl', 'Desk', 'grab.py'), pythonBodies.grab, 'utf8');
      await writeFile(join(dir, 'impl', 'Desk', 'free.py'), pythonBodies.free, 'utf8');
      const built = await buildExample(parse(spec, 'main.arc'), dir, {});

      // Go: one binary per go service.
      const watchDir = join(built.dir, 'service-watch');
      const binary = join(dir, 'watch');
      const goBuild = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: watchDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(goBuild.status, 0, 'go build failed: ' + goBuild.stderr);

      // Python: locate the emitted entry point instead of guessing the suffix.
      let deskDir: string | null = null;
      for (const name of await readdir(built.dir)) {
        const files = await readdir(join(built.dir, name)).catch(() => null);
        if (files?.includes('main.py')) deskDir = join(built.dir, name);
      }
      assert.ok(deskDir, 'the build wrote main.py for the python service');

      const watchPort = await freePort();
      const watchLog: string[] = [];
      const watch = spawn(binary, [], {
        env: { ...process.env, PORT: String(watchPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(watch);
      watch.stderr?.on('data', (chunk: Buffer) => watchLog.push(chunk.toString()));
      watch.stdout?.on('data', (chunk: Buffer) => watchLog.push(chunk.toString()));
      const watchBase = 'http://127.0.0.1:' + watchPort;
      await waitFor('the go service to answer', () => listening(watchBase));

      const deskPort = await freePort();
      const deskLog: string[] = [];
      const desk = spawn('python3', [join(deskDir!, 'main.py')], {
        cwd: deskDir!,
        env: { ...process.env, PORT: String(deskPort), REDIS_URL: 'redis://127.0.0.1:' + store.port },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(desk);
      desk.stderr?.on('data', (chunk: Buffer) => deskLog.push(chunk.toString()));
      desk.stdout?.on('data', (chunk: Buffer) => deskLog.push(chunk.toString()));
      const deskBase = 'http://127.0.0.1:' + deskPort;
      await waitFor('the python service to answer', () => listening(deskBase));

      const apiPort = await freePort();
      const apiLog: string[] = [];
      const api = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
        env: { ...process.env, PORT: String(apiPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(api);
      api.stderr?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      api.stdout?.on('data', (chunk: Buffer) => apiLog.push(chunk.toString()));
      const apiBase = 'http://127.0.0.1:' + apiPort;
      await waitFor('the node service to answer', () => listening(apiBase));

      const post = async (base: string, op: 'grab' | 'free', id: string): Promise<boolean> => {
        const response = await fetch(base + '/v1/' + op, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        const text = await response.text();
        assert.equal(response.status, 201, op + ' on ' + base + ' answered ' + response.status + ' ' + text);
        return JSON.parse(text) === true;
      };

      // Node grabs the raw key; both other languages see the same lock.
      assert.equal(await post(apiBase, 'grab', 'lock:report'), true, 'node takes the key: ' + apiLog.join(''));
      assert.equal(store.data.get('lock:report'), '1', 'the claim is the raw key, not msg:lock:report');
      assert.equal(await post(watchBase, 'grab', 'lock:report'), false, 'go is refused: ' + watchLog.join(''));
      assert.equal(await post(deskBase, 'grab', 'lock:report'), false, 'python is refused: ' + deskLog.join(''));

      // Go frees it and Python takes the same name before any ttl.
      assert.equal(await post(watchBase, 'free', 'lock:report'), true, 'go releases the held claim: ' + watchLog.join(''));
      assert.equal(store.data.has('lock:report'), false, 'release deleted the raw key');
      assert.equal(await post(deskBase, 'grab', 'lock:report'), true, 'python takes it right after go: ' + deskLog.join(''));

      // Python frees it, Node takes it; a free key answers false.
      assert.equal(await post(deskBase, 'free', 'lock:report'), true, 'python releases the held claim: ' + deskLog.join(''));
      assert.equal(await post(apiBase, 'grab', 'lock:report'), true, 'node takes it right after python: ' + apiLog.join(''));
      assert.equal(await post(watchBase, 'free', 'lock:report'), true);
      assert.equal(await post(deskBase, 'free', 'lock:report'), false, 'releasing a free key answers false');
    } finally {
      for (const child of children) child.kill('SIGKILL');
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
