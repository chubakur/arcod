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
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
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
        if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) break;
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


// The same bucket the Go wire test uses, small: it verifies the list
// signature and answers one page, so a Python client that signs a different
// canonical request is a 403 rather than a passing test.
function signedListProblem(req: IncomingMessage, secret: string): string | null {
  const authorization = String(req.headers.authorization ?? '');
  const marker = 'AWS4-HMAC-SHA256 Credential=';
  if (!authorization.startsWith(marker)) return 'malformed authorization';
  const rest = authorization.slice(marker.length);
  const split = rest.split(', SignedHeaders=');
  if (split.length !== 2) return 'malformed signed headers';
  const credential = split[0].split('/');
  const signature = split[1].split(', Signature=')[1] ?? '';
  if (credential.length !== 5) return 'malformed credential';
  const [access, date, region, service, terminator] = credential;
  if (access !== 'minio' || region !== 'us-east-1' || service !== 's3' || terminator !== 'aws4_request') return 'unexpected scope';
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '');
  const stamp = String(req.headers['x-amz-date'] ?? '');
  if (stamp.slice(0, 8) !== date) return 'date mismatch';
  const raw = req.url ?? '/';
  const question = raw.indexOf('?');
  const path = question < 0 ? raw : raw.slice(0, question);
  const query = question < 0 ? '' : raw.slice(question + 1);
  const nl = String.fromCharCode(10);
  const canonicalHeaders = 'host:' + String(req.headers.host ?? '') + nl
    + 'x-amz-content-sha256:' + payloadHash + nl
    + 'x-amz-date:' + stamp + nl;
  const canonical = 'GET' + nl + path + nl + query + nl + canonicalHeaders + nl
    + 'host;x-amz-content-sha256;x-amz-date' + nl + payloadHash;
  const scope = date + '/us-east-1/s3/aws4_request';
  const toSign = 'AWS4-HMAC-SHA256' + nl + stamp + nl + scope + nl + createHash('sha256').update(canonical).digest('hex');
  const mac = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value).digest();
  const signing = mac(mac(mac(mac('AWS4' + secret, date), 'us-east-1'), 's3'), 'aws4_request');
  const expected = createHmac('sha256', signing).update(toSign).digest('hex');
  return expected === signature ? null : 'signature mismatch';
}

test('a Python service lists what the bucket holds, over a verified signature (B196/B205)', async () => {
  // A slash inside a path parameter does not survive the router, so the key is
  // flat while the prefix still filters.
  const objects = new Map<string, string>([['reports-q1.csv', 'sku,qty']]);
  const rejected: string[] = [];
  const bucket = createHttpServer((req, res) => {
    const raw = req.url ?? '/';
    const parsed = new URL(raw, 'http://bucket');
    if (req.method === 'PUT' && parsed.pathname === '/files') {
      res.writeHead(200).end();
      return;
    }
    if (req.method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const problem = signedListProblem(req, 'minio123');
      if (problem !== null) {
        rejected.push(problem);
        res.writeHead(403).end('forbidden');
        return;
      }
      const prefix = parsed.searchParams.get('prefix') ?? '';
      let xml = '<ListBucketResult><IsTruncated>false</IsTruncated>';
      for (const [key, value] of objects) {
        if (!key.startsWith(prefix)) continue;
        xml += '<Contents><Key>' + key + '</Key><Size>' + Buffer.byteLength(value) + '</Size></Contents>';
      }
      res.writeHead(200, { 'content-type': 'application/xml' }).end(xml + '</ListBucketResult>');
      return;
    }
    if (req.method === 'HEAD') {
      const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).replace(/^files\//, '');
      const value = objects.get(key);
      if (value === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-length': String(Buffer.byteLength(value)), 'content-type': 'text/plain' }).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  const address = bucket.address();
  assert.ok(address && typeof address === 'object');

  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyblob-live-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    await writeFile(join(dir, 'impl', 'list.py'), BODIES.list, 'utf8');
    await writeFile(join(dir, 'impl', 'stat.py'), BODIES.stat, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: {
        ...process.env,
        PORT: String(port),
        S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
        S3_BUCKET: 'files',
        S3_ACCESS_KEY: 'minio',
        S3_SECRET_KEY: 'minio123',
        S3_REGION: 'us-east-1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const listedResponse = await fetch(base + '/v1/objects?prefix=reports-&cursor=');
    const listedText = await listedResponse.text();
    assert.equal(listedResponse.status, 200, 'list answered ' + listedResponse.status + ': ' + listedText + ' rejected=' + JSON.stringify(rejected) + ' log=' + log.join(''));
    const listed = JSON.parse(listedText) as { keys?: string[]; next?: string | null };
    assert.deepEqual(listed.keys, ['reports-q1.csv'], log.join(''));
    assert.equal(listed.next, null);
    const stat = await (await fetch(base + '/v1/objects/reports-q1.csv/stat')).json() as { size?: number; found?: boolean };
    assert.deepEqual(stat, { size: 7, found: true }, log.join(''));
    assert.deepEqual(rejected, []);
  } finally {
    child?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise<void>((resolve) => bucket.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
