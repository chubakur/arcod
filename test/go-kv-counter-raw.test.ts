// B199: Incr writes a counter at the raw key (INCRBY <key>), while Get reads
// the record envelope under 'msg:'. A go body could not read its own counter:
// Get("guard:seen:x") answered found false, and the only workaround was
// Incr(key, 0), which created a zero key. GetRaw and Counter read the raw key
// without writing anything, so a counter written by Go, Node or Python reads
// back here. Skipped while no Go toolchain is on PATH.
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
  'module rawego @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  '',
  'service Api : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op bump(key: Key, by: number) -> number {',
  '      route: "POST /usage/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op raw(key: Key) -> { value: string, found: bool, counter: int, counterFound: bool } {',
  '      route: "GET /raw/:key"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join(String.fromCharCode(10));

const bumpBody = [
  'func opBump(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tby, _ := in["by"].(float64)',
  '\treturn io.KV.Incr(key, int64(by))',
  '}',
  '',
].join(String.fromCharCode(10));

const rawBody = [
  'func opRaw(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tvalue, found, err := io.KV.GetRaw(key)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tcounter, counterFound, err := io.KV.Counter(key)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"value": value, "found": found, "counter": counter, "counterFound": counterFound}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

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
      if ((await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

test(
  'Incr then GetRaw/Counter reads the counter back, and a missing key is not created',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goraw-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
      await writeFile(join(dir, 'impl', 'Api', 'bump.go'), bumpBody, 'utf8');
      await writeFile(join(dir, 'impl', 'Api', 'raw.go'), rawBody, 'utf8');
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
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      service.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      service.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      await waitForHealth(base);

      const bump = await fetch(base + '/usage/guard:seen:x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'guard:seen:x', by: 3 }),
      });
      assert.equal(bump.status, 201, 'the bump answered ' + bump.status + ': ' + log.join(''));
      assert.equal((await bump.text()).trim(), '3');

      const seen = await fetch(base + '/raw/guard:seen:x');
      assert.equal(seen.status, 200, 'raw answered ' + seen.status + ': ' + log.join(''));
      assert.deepEqual(await seen.json(), { value: '3', found: true, counter: 3, counterFound: true });

      // A missing key: found false, no zero key left behind.
      const absent = await fetch(base + '/raw/guard:seen:none');
      assert.equal(absent.status, 200);
      assert.deepEqual(await absent.json(), { value: '', found: false, counter: 0, counterFound: false });
      const stillAbsent = await fetch(base + '/raw/guard:seen:none');
      assert.deepEqual(await stillAbsent.json(), { value: '', found: false, counter: 0, counterFound: false });
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
