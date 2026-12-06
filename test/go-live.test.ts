// The live half of B111: the generated Go service of examples/go-project1,
// compiled with the real toolchain and driven by `arcod test --url`. Until now
// every Go assertion was text: golden files and regexps cannot tell whether
// ServeMux panics at startup, whether a body's imports resolve, or whether the
// kv wire is spoken correctly. This test starts the binary against a fake RESP
// store on loopback and requires the same 5 checks the Node runtime answers.
//
// docker is not on this VM, so the store is a RESP server in-process: the
// service only needs GET/SET/DEL/EXISTS, which is exactly the kv facade.
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Socket } from 'node:net';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { main } from '../src/cli.ts';
import { GO_LUA_READ } from '../src/emit/arcodio.ts';

const here = dirname(fileURLToPath(import.meta.url));
// A fixture, not an example: examples/ is the "every demo builds a Node
// service and runs its examples" promise, and a Go service answers neither.
const example = join(here, 'fixtures', 'go-project1');
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

// A store that speaks just enough RESP for arcodio: inline arrays of bulk
// strings, GET/SET/DEL/EXISTS and the one EVAL script the kit ships (B116).
// SET's PX option is accepted and ignored; the live test does not sleep long
// enough to care about a ttl. Every command may be delayed: that is the slow
// runner window a Get-then-Del read loses, so the concurrency check is not a
// coin flip on this machine's speed.
function fakeStore(latencyMs = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const data = new Map<string, string>();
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
  const bulk = (value: string): string => '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
  const array = (items: string[]): string => '*' + items.length + '\r\n' + items.map(bulk).join('');
  const server = createServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = take(buf);
        if (parsed === null) return;
        buf = buf.subarray(parsed.used);
        const [command, ...args] = parsed.args;
        const name = (command ?? '').toUpperCase();
        const answer = () => {
          if (name === 'GET') {
            const value = data.get(args[0]!);
            socket.write(value === undefined ? '$-1\r\n' : bulk(value));
          } else if (name === 'SET') {
            data.set(args[0]!, args[1]!);
            socket.write('+OK\r\n');
          } else if (name === 'DEL') {
            socket.write(':' + (data.delete(args[0]!) ? 1 : 0) + '\r\n');
          } else if (name === 'EXISTS') {
            socket.write(':' + (data.has(args[0]!) ? 1 : 0) + '\r\n');
          } else if (name === 'INCRBY') {
            const next = Number(data.get(args[0]!) ?? '0') + Number(args[1]!);
            data.set(args[0]!, String(next));
            socket.write(':' + next + '\r\n');
          } else if (name === 'PING') {
            socket.write('+PONG\r\n');
          } else if (name === 'EVAL') {
            // The kit's Take script, executed as one step: this fake is a single
            // javascript thread, and the whole handler between read and write
            // never yields, which is exactly the atomicity EVAL gives on redis.
            const script = args[0] ?? '';
            const numKeys = Number(args[1] ?? 0);
            const keys = args.slice(2, 2 + numKeys);
            if (script !== GO_LUA_READ || keys.length !== 2) {
              socket.write('-ERR unknown script\r\n');
            } else {
              const value = data.get(keys[0]!);
              if (value === undefined) {
                socket.write(array([data.has(keys[1]!) ? 'gone' : 'missing']));
              } else {
                data.delete(keys[0]!);
                data.set(keys[1]!, '1');
                socket.write(array(['ok', value]));
              }
            }
          } else {
            socket.write('-ERR unknown command ' + name + '\r\n');
          }
        };
        if (latencyMs > 0) setTimeout(answer, latencyMs);
        else answer();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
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

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

test(
  'the generated go service answers every project1 example through test --url',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-golive-'));
    const store = await fakeStore(3);
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const spec = await readFile(join(example, 'main.arc'), 'utf8');
      const mod = parse(spec, 'main.arc');
      await buildExample(mod, dir, { implDir: join(example, 'impl') });
      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: 'ignore',
      });
      await waitForHealth(url);
      const out: string[] = [];
      const realLog = console.log;
      console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
      try {
        await main(['test', example, '--url', url]);
      } finally {
        console.log = realLog;
      }
      const text = out.join('\n');
      // Every example and both rules: the count is the criterion, a silent
      // '4 passed' must fail this test rather than shrink the run.
      assert.match(text, /5 passed, 0 failed/, 'arcod test --url answered:\n' + text);

      // B116: ten concurrent reads of one record must take it exactly once.
      // Go's response is the winner; the other nine see the gone marker or,
      // once it expires, NotFound — both are a refusal, never a second 200.
      const created = await fetch(url + '/v1/api/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ author: 'race', body: 'once' }),
      });
      assert.equal(created.status, 201, 'create answered ' + created.status);
      const id = (await created.json()) as string;
      // agent: false gives every read its own socket: a pooled client would
      // queue them on one and the race window would vanish even when the body
      // is a plain Get then Del.
      const readOnce = (): Promise<number> =>
        new Promise((resolve, reject) => {
          const req = httpRequest(url + '/v1/api/messages/' + id, { agent: false }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          });
          req.on('error', reject);
          req.end();
        });
      const codes = await Promise.all(Array.from({ length: 10 }, readOnce));
      const wins = codes.filter((code) => code === 200).length;
      const losses = codes.filter((code) => code === 404 || code === 410).length;
      assert.equal(wins, 1, 'the record was taken ' + wins + ' times: ' + codes.join(','));
      assert.equal(losses, 9, 'a losing read did not say Gone/NotFound: ' + codes.join(','));

      // B126.2: ten concurrent creates take ten counter steps through
      // INCRBY, so every id is unique; a read-modify-write counter would hand
      // the same id to two of them.
      const make = (): Promise<string> =>
        new Promise((resolve, reject) => {
          const req = httpRequest(
            url + '/v1/api/messages',
            { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } },
            (res) => {
              let text = '';
              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                text += chunk;
              });
              res.on('end', () => resolve(text));
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ author: 'counter', body: 'race' }));
        });
      const ids = await Promise.all(Array.from({ length: 10 }, make));
      assert.equal(new Set(ids).size, 10, 'duplicate ids: ' + ids.join(','));
    } finally {
      service?.kill('SIGKILL');
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
