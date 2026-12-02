// B196 + B205: a Python service can finally hold an object. Before this the
// Python kit had no blob at all, so a Python job could not read a CSV that a
// Node service wrote. The test builds one, starts it under BLOB_DRIVER=memory
// (no bucket, no docker) and drives put, list (two pages), stat and the sign
// refusal through the io methods a body calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const NL = String.fromCharCode(10);

const SPEC = [
  'module pyblob @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service Vault : http {',
  '  language: python',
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
    'def put(input, io):',
    '    io.blobPut(input.get("key"), input.get("body") or "", "text/plain")',
    '    return {"ok": True}',
  ].join(NL),
  list: [
    'def list(input, io):',
    '    page = io.blobList(input.get("prefix") or "", 1, input.get("cursor") or "")',
    '    return {"keys": [item["key"] for item in page["items"]], "next": page["next"]}',
  ].join(NL),
  stat: [
    'def stat(input, io):',
    '    item = io.blobStat(input.get("key"))',
    '    if item is None:',
    '        return {"size": 0, "found": False}',
    '    return {"size": item["size"], "found": True}',
  ].join(NL),
  sign: [
    'def sign(input, io):',
    '    return io.blobSign(input.get("key"), "GET", 60)',
  ].join(NL),
};

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
      probe.close();
    });
  });
}

test('a Python service lists, stats and refuses to presign under the memory driver (B196/B205)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyblob-'));
  let child: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    for (const [op, body] of Object.entries(BODIES)) {
      await writeFile(join(dir, 'impl', op + '.py'), body, 'utf8');
    }
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
    assert.match(main, /IO = arcodio\.BlobIo\(/);
    const kit = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
    assert.match(kit, /class BlobIo:/);
    assert.match(kit, /def blobList\(self, prefix, limit=None, cursor=None\):/);
    assert.match(kit, /BLOB_DRIVER=memory cannot presign/);

    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: { ...process.env, PORT: String(port), BLOB_DRIVER: 'memory' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        if ((await fetch(base + '/healthz')).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const put = (key: string, body: string): Promise<Response> =>
      fetch(base + '/v1/objects/' + encodeURIComponent(key), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, body }),
      });
    // A slash inside a path parameter is not round-tripped by the router, so
    // the fixture uses flat keys; the prefix is still a real prefix.
    assert.equal((await put('docs-a.txt', 'one')).status, 201, log.join(''));
    assert.equal((await put('docs-b.txt', 'three')).status, 201, log.join(''));

    const first = await (await fetch(base + '/v1/objects?prefix=docs-&cursor=')).json() as { keys: string[]; next: string | null };
    assert.deepEqual(first.keys, ['docs-a.txt'], log.join(''));
    assert.equal(first.next, 'docs-a.txt');
    const second = await (await fetch(base + '/v1/objects?prefix=docs-&cursor=' + encodeURIComponent(String(first.next)))).json() as { keys: string[]; next: string | null };
    assert.deepEqual(second.keys, ['docs-b.txt'], log.join(''));
    assert.equal(second.next, null);

    const stat = await (await fetch(base + '/v1/objects/docs-a.txt/stat')).json() as { size: number; found: boolean };
    assert.deepEqual(stat, { size: 3, found: true }, log.join(''));
    const missing = await (await fetch(base + '/v1/objects/docs-gone.txt/stat')).json() as { size: number; found: boolean };
    assert.deepEqual(missing, { size: 0, found: false }, log.join(''));

    // The kit refuses (asserted on arcodio.py above); the runtime answers the
    // client a bare 500 rather than leaking the reason.
    const signed = await fetch(base + '/v1/objects/docs-a.txt/sign');
    assert.equal(signed.status, 500, 'a memory driver cannot presign');
  } finally {
    child?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(dir, { recursive: true, force: true });
  }
});
