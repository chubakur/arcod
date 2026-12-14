// B177: the Go kit had no memory driver, so a Go service could only run
// against a real redis — and `arcod test`, which starts every service with
// KV_DRIVER=memory, therefore could not start one at all. This test builds a
// Go service with a kv store, starts it with KV_DRIVER=memory and *no* redis
// address, and drives the four store calls a body can make: set, get, counter
// and the one-step take. If the driver disagrees with the RESP path on any of
// them, the test fails here instead of in a customer's test run.
// Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module memgo @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  'error NotFound',
  '',
  'service Api : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op limit(key: Key, value: string) -> { ok: bool } {',
  '      route: "POST /limits/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op read(key: Key) -> string {',
  '      route: "GET /limits/:key"',
  '      errors: NotFound',
  '    }',
  '',
  '    public op bump(key: Key, by: number) -> number {',
  '      route: "POST /usage/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op take(key: Key) -> string {',
  '      route: "POST /take/:key"',
  '      status: 201',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join('\n');

const limitBody = [
  'func opLimit(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tvalue, _ := in["value"].(string)',
  '\tif err := io.KV.Set(key, value, 0); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"ok": true}, nil',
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

const bumpBody = [
  'func opBump(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tby, _ := in["by"].(float64)',
  '\treturn io.KV.Incr(key, int64(by))',
  '}',
  '',
].join('\n');

const takeBody = [
  'func opTake(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\t_, state, err := io.KV.Take(key, 0)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn state, nil',
  '}',
  '',
].join('\n');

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
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

test(
  'a go service keeps its store in memory when KV_DRIVER=memory',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomem-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
      await writeFile(join(dir, 'impl', 'Api', 'limit.go'), limitBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'bump.go'), bumpBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'take.go'), takeBody, 'utf8');
      await buildExample(parse(SPEC, 'main.arc'), dir, {});

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      const port = await freePort();
      const base = 'http://127.0.0.1:' + port;
      const log: string[] = [];
      // The only store variable set is the driver: no KV_HOST, no KV_PORT,
      // no KV_URL and no REDIS_URL, so a fall-through to a socket would fail
      // on the first call instead of quietly reaching some other redis.
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      service.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      service.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      await waitForHealth(base);

      const post = (path: string, body: unknown): Promise<Response> =>
        fetch(base + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const written = await post('/limits/plan:a', { key: 'plan:a', value: '100000' });
      assert.equal(written.status, 201, 'the write answered ' + written.status + ': ' + log.join(''));

      const read = await fetch(base + '/limits/plan:a');
      assert.equal(read.status, 200, 'the read answered ' + read.status + ': ' + log.join(''));
      assert.equal((await read.text()).trim(), '"100000"');

      const missing = await fetch(base + '/limits/plan:none');
      assert.equal(missing.status, 404, 'a missing record is the declared NotFound');

      const first = await post('/usage/plan:a', { key: 'plan:a', by: 2 });
      assert.equal(first.status, 201);
      // The go emitter answers with json.Encoder, which ends its body in a
      // newline; the numbers are the same ones the node runtime prints.
      assert.equal((await first.text()).trim(), '2');
      const second = await post('/usage/plan:a', { key: 'plan:a', by: 3 });
      assert.equal((await second.text()).trim(), '5');

      // Take is the one-step read: the first caller wins, the second sees the
      // gone marker, and the record is no longer readable.
      const won = await post('/take/plan:a', { key: 'plan:a' });
      assert.equal(won.status, 201, 'take answered ' + won.status + ': ' + log.join(''));
      assert.equal((await won.text()).trim(), '"ok"');
      const lost = await post('/take/plan:a', { key: 'plan:a' });
      assert.equal((await lost.text()).trim(), '"gone"');
      const after = await fetch(base + '/limits/plan:a');
      assert.equal(after.status, 404, 'the record is gone after a take');
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
