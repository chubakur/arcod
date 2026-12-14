// B205: the Go kit's blob surface. A Go service could read one object by the
// key its body invented but could not list a tree or stat an object, so a job
// that reads a folder of documents still needed a manifest. This builds a Go
// service with blob, runs it under BLOB_DRIVER=memory (no bucket, no docker),
// and drives list/stat through the io methods a body calls; sign must refuse
// instead of handing back a URL into a map.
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
const NL = String.fromCharCode(10);

const SPEC = [
  'module goblobsurf @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service Vault : http {',
  '  language: go',
  '  uses files: blob',
  '',
  '  contract {',
  '    public op put(key: Key, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/objects/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op list(prefix: string, cursor: string) -> { keys: list<string>, next: string | null } {',
  '      route: "GET /v1/objects"',
  '    }',
  '',
  '    public op stat(key: Key) -> { size: int, found: boolean } {',
  '      route: "GET /v1/objects/:key/stat"',
  '    }',
  '',
  '    public op sign(key: Key) -> string {',
  '      route: "GET /v1/objects/:key/sign"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '}',
  '',
].join(NL);

const BODIES: Record<string, string> = {
  put: [
    'func opPut(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '  key, _ := in["key"].(string)',
    '  body, _ := in["body"].(string)',
    '  if err := io.BlobPut(key, body, "text/plain"); err != nil {',
    '    return nil, err',
    '  }',
    '  return map[string]any{"ok": true}, nil',
    '}',
  ].join(NL),
  list: [
    'func opList(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '  prefix, _ := in["prefix"].(string)',
    '  cursor, _ := in["cursor"].(string)',
    '  page, err := io.BlobList(prefix, 1, cursor)',
    '  if err != nil {',
    '    return nil, err',
    '  }',
    '  keys := make([]string, 0, len(page.Items))',
    '  for _, item := range page.Items {',
    '    keys = append(keys, item.Key)',
    '  }',
    '  next := page.Next',
    '  if next == "" {',
    '    return map[string]any{"keys": keys, "next": nil}, nil',
    '  }',
    '  return map[string]any{"keys": keys, "next": next}, nil',
    '}',
  ].join(NL),
  stat: [
    'func opStat(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '  key, _ := in["key"].(string)',
    '  item, found, err := io.BlobStat(key)',
    '  if err != nil {',
    '    return nil, err',
    '  }',
    '  return map[string]any{"size": item.Size, "found": found}, nil',
    '}',
  ].join(NL),
  sign: [
    'func opSign(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '  key, _ := in["key"].(string)',
    '  url, err := io.BlobSign(key, "GET", 60)',
    '  if err != nil {',
    '    return nil, err',
    '  }',
    '  return url, nil',
    '}',
  ].join(NL),
};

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
  'a go service lists, stats and refuses to presign under the memory driver (B205)',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goblob-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl', 'Vault'), { recursive: true });
      for (const [op, body] of Object.entries(BODIES)) {
        await writeFile(join(dir, 'impl', 'Vault', op + '.go'), body, 'utf8');
      }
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
        env: { ...process.env, PORT: String(port), BLOB_DRIVER: 'memory' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      service.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      service.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      await waitForHealth(base);

      const put = (key: string, body: string): Promise<Response> =>
        fetch(base + '/v1/objects/' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key, body }),
        });
      assert.equal((await put('docs/a.txt', 'one')).status, 201, log.join(''));
      assert.equal((await put('docs/b.txt', 'three')).status, 201, log.join(''));

      // limit is 1 in the fixture body: two pages, the second one last.
      const first = await (await fetch(base + '/v1/objects?prefix=docs/&cursor=')).json() as { keys: string[]; next: string | null };
      assert.deepEqual(first.keys, ['docs/a.txt'], log.join(''));
      assert.equal(first.next, 'docs/a.txt');
      const second = await (await fetch(base + '/v1/objects?prefix=docs/&cursor=' + encodeURIComponent(String(first.next)))).json() as { keys: string[]; next: string | null };
      assert.deepEqual(second.keys, ['docs/b.txt'], log.join(''));
      assert.equal(second.next, null);

      const stat = await (await fetch(base + '/v1/objects/docs%2Fa.txt/stat')).json() as { size: number; found: boolean };
      assert.deepEqual(stat, { size: 3, found: true }, log.join(''));
      const missing = await (await fetch(base + '/v1/objects/docs%2Fgone.txt/stat')).json() as { size: number; found: boolean };
      assert.deepEqual(missing, { size: 0, found: false }, log.join(''));

      // The runtime answers a bare Internal to the client; the reason is in the
      // log, and that is what a Go author reads when the sign call fails.
      const signed = await fetch(base + '/v1/objects/docs%2Fa.txt/sign');
      assert.equal(signed.status, 500, 'a memory driver cannot presign');
      assert.match(log.join(''), /cannot presign/);
    } finally {
      service?.kill();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
