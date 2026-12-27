// B205: a tree of objects needs a listing, metadata without the bytes, and a
// URL a client can use without the service. The Node adapter gets all three;
// this file pins the page shape, the memory driver's honesty about signing,
// the presigned URL, and the check that names a provider which cannot sign.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { BLOB_SOURCE, BLOB_SURFACE_SOURCE } from '../src/emit/blob.ts';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { builtinRegistry } from '../src/registry.ts';
import { emitService } from '../src/emit/service.ts';

type Item = { key: string; size: number; type: string | null };
type Driver = {
  blobPut: (key: string, value: string, type?: string) => Promise<void>;
  blobPutBytes: (key: string, value: Uint8Array, type?: string) => Promise<void>;
  blobGet: (key: string) => Promise<string | null>;
  blobGetBytes: (key: string) => Promise<Buffer | null>;
  blobList: (prefix: string, limit?: number, cursor?: string | null) => Promise<{ items: Item[]; next: string | null }>;
  blobStat: (key: string) => Promise<{ size: number; type: string | null } | null>;
  blobSign: (key: string, method?: string, ttlSeconds?: number) => string;
};

function loadDriver(env: Record<string, string>, fetchImpl: typeof fetch = fetch): Driver {
  const factory = new Function(
    'createHmac',
    'createHash',
    'fetch',
    'process',
    BLOB_SOURCE + BLOB_SURFACE_SOURCE + String.fromCharCode(10) +
      'return { blobPut, blobGet, blobPutBytes, blobGetBytes, blobList, blobStat, blobSign };',
  ) as (...args: unknown[]) => Driver;
  return factory(createHmac, createHash, fetchImpl, { env });
}

test('memory driver lists one page at a time and names the next cursor', async () => {
  const driver = loadDriver({ BLOB_DRIVER: 'memory' });
  await driver.blobPut('docs/a.txt', 'one');
  await driver.blobPutBytes('docs/b.bin', Uint8Array.from([1, 2, 3]), 'image/png');
  await driver.blobPut('docs/c.txt', 'three');
  await driver.blobPut('other/d.txt', 'four');

  const first = await driver.blobList('docs/', 2);
  assert.deepEqual(first.items, [
    { key: 'docs/a.txt', size: 3, type: 'text/plain' },
    { key: 'docs/b.bin', size: 3, type: 'image/png' },
  ]);
  assert.equal(first.next, 'docs/b.bin');

  const second = await driver.blobList('docs/', 2, first.next);
  assert.deepEqual(second.items, [{ key: 'docs/c.txt', size: 5, type: 'text/plain' }]);
  assert.equal(second.next, null);

  // The prefix is a key prefix, not a directory listing of the whole bucket.
  const other = await driver.blobList('other/');
  assert.deepEqual(other.items.map((item) => item.key), ['other/d.txt']);
});

test('memory driver stats an object without reading it, and refuses to sign', async () => {
  const driver = loadDriver({ BLOB_DRIVER: 'memory' });
  await driver.blobPutBytes('x/blob.bin', Uint8Array.from([9, 9, 9, 9]), 'application/octet-stream');
  assert.deepEqual(await driver.blobStat('x/blob.bin'), { size: 4, type: 'application/octet-stream' });
  assert.equal(await driver.blobStat('x/missing.bin'), null);
  assert.throws(() => driver.blobSign('x/blob.bin', 'PUT'), /BLOB_DRIVER=memory cannot presign/);
});

// A list request signs a query string, and a canonical request that drifted
// from the bucket's reading would be a 403 against a real S3. Verify it here
// the way the bucket does, without a regex: split the authorization apart.
function verifyListSignature(req: http.IncomingMessage, secret: string): string | null {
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
  const canonicalHeaders = 'host:' + String(req.headers.host ?? '') + String.fromCharCode(10)
    + 'x-amz-content-sha256:' + payloadHash + String.fromCharCode(10)
    + 'x-amz-date:' + stamp + String.fromCharCode(10);
  const canonical = 'GET' + String.fromCharCode(10) + path + String.fromCharCode(10) + query + String.fromCharCode(10)
    + canonicalHeaders + String.fromCharCode(10) + 'host;x-amz-content-sha256;x-amz-date' + String.fromCharCode(10) + payloadHash;
  const scope = date + '/us-east-1/s3/aws4_request';
  const toSign = 'AWS4-HMAC-SHA256' + String.fromCharCode(10) + stamp + String.fromCharCode(10) + scope + String.fromCharCode(10)
    + createHash('sha256').update(canonical).digest('hex');
  const hmac = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value).digest();
  const signing = hmac(hmac(hmac(hmac('AWS4' + secret, date), 'us-east-1'), 's3'), 'aws4_request');
  const expected = createHmac('sha256', signing).update(toSign).digest('hex');
  return expected === signature ? null : 'signature mismatch';
}

test('S3 driver lists with a continuation token and stats with HEAD', async () => {
  const seen: string[] = [];
  const rejected: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(req.method + ' ' + url.pathname + url.search);
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const problem = verifyListSignature(req, 'minio123');
      if (problem !== null) {
        rejected.push(problem);
        res.writeHead(403).end('forbidden');
        return;
      }
      const cursor = url.searchParams.get('continuation-token');
      const body = cursor
        ? '<ListBucketResult><IsTruncated>false</IsTruncated>' +
          '<Contents><Key>two.txt</Key><Size>6</Size></Contents></ListBucketResult>'
        : '<ListBucketResult><IsTruncated>true</IsTruncated>' +
          '<NextContinuationToken>tok-1</NextContinuationToken>' +
          '<Contents><Key>one.txt</Key><Size>5</Size></Contents>' +
          '<Contents><Key>a&amp;lt;b</Key><Size>3</Size></Contents></ListBucketResult>';
      res.writeHead(200, { 'content-type': 'application/xml' }).end(body);
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': '7', 'content-type': 'text/plain' }).end();
      return;
    }
    if (req.method === 'PUT') {
      // ensureBucket creates the bucket before the first list.
      res.writeHead(200).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const driver = loadDriver({
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  });
  try {
    const first = await driver.blobList('', 1);
    // A key that really spells `&lt;` is escaped twice; decoding `&amp;` first
    // would turn it into `<` and name an object that is not there.
    assert.deepEqual(first.items, [
      { key: 'one.txt', size: 5, type: null },
      { key: 'a&lt;b', size: 3, type: null },
    ]);
    assert.equal(first.next, 'tok-1');
    const second = await driver.blobList('', 1, first.next);
    assert.deepEqual(second.items.map((item) => item.key), ['two.txt']);
    assert.equal(second.next, null);
    // The continuation token travelled in the signed query string.
    assert.ok(seen.some((line) => line.includes('continuation-token=tok-1')));

    assert.deepEqual(await driver.blobStat('one.txt'), { size: 7, type: 'text/plain' });
    assert.ok(seen.some((line) => line === 'HEAD /files/one.txt'));
    // Every list request that reached the bucket carried the signature the
    // bucket expects: the canonical query string is not decorative.
    assert.deepEqual(rejected, []);
  } finally {
    server.close();
  }
});

test('a presigned PUT names the bucket, the method and an expiry', () => {
  const driver = loadDriver({
    S3_ENDPOINT: 'http://s3:9000',
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
    BLOB_PREFIX: 'tenant/',
  });
  const url = new URL(driver.blobSign('uploads/a.txt', 'PUT', 120));
  assert.equal(url.pathname, '/files/tenant/uploads/a.txt');
  assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '120');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
  const credential = url.searchParams.get('X-Amz-Credential') ?? '';
  assert.ok(credential.startsWith('minio/'), credential);
  assert.ok(credential.endsWith('/us-east-1/s3/aws4_request'), credential);
  assert.equal(credential.split('/')[1].length, 8, 'the credential carries the UTC date');
  const signature = url.searchParams.get('X-Amz-Signature') ?? '';
  assert.match(signature, /^[0-9a-f]{64}$/);

  // Recompute the signature the way the bucket does: the URL is only a
  // presigned URL if the query it carries is the one that was signed.
  const query = url.search.slice(1, url.search.indexOf('&X-Amz-Signature='));
  const stamp = url.searchParams.get('X-Amz-Date') ?? '';
  const scope = (url.searchParams.get('X-Amz-Credential') ?? '').split('/').slice(1).join('/');
  const canonical = 'PUT' + String.fromCharCode(10) + url.pathname + String.fromCharCode(10) + query + String.fromCharCode(10)
    + 'host:' + url.host + String.fromCharCode(10) + String.fromCharCode(10) + 'host' + String.fromCharCode(10) + 'UNSIGNED-PAYLOAD';
  const toSign = 'AWS4-HMAC-SHA256' + String.fromCharCode(10) + stamp + String.fromCharCode(10) + scope + String.fromCharCode(10)
    + createHash('sha256').update(canonical).digest('hex');
  const mac = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value).digest();
  const signing = mac(mac(mac(mac('AWS4' + 'minio123', stamp.slice(0, 8)), 'us-east-1'), 's3'), 'aws4_request');
  assert.equal(createHmac('sha256', signing).update(toSign).digest('hex'), signature);
});

test('the generated service carries the whole surface, not just the adapter', () => {
  const source = emitService(parse(signSpec('uses files: blob', 'bind files -> s3(host: "s3", port: 9000)', signBody), 'main.arc'), {
    impl: { upload: signBody },
  });
  // Both halves: the io method a body calls and the adapter function behind it.
  assert.match(source, /async blobList\(prefix, limit, cursor\) \{ return blobList\(prefix, limit, cursor\); \}/);
  assert.match(source, /async blobStat\(id\) \{ return blobStat\(id\); \}/);
  assert.match(source, /async blobSign\(id, method, ttlSeconds\) \{ return blobSign\(id, method, ttlSeconds\); \}/);
  assert.match(source, /^async function blobList\(prefix, limit, cursor\)/m);
  assert.match(source, /^function blobSign\(key, method, ttlSeconds\)/m);
});

function signSpec(uses: string, bind: string, body: string): string {
  return [
    'module vault @0.1.0 {}',
    '',
    'use capability arcod.std.blob @1',
    '',
    'service Vault : http {',
    '  ' + uses,
    '',
    '  contract {',
    '    public op upload(key: string) -> { url: string } {',
    '      route: "PUT /v1/upload"',
    '      errors: none',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  ' + bind,
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
}

const signBody = 'export async function upload(input, io) { const url = io.blobSign(String(input.key), "PUT", 600); return { result: { url } }; }';

function codes(text: string, body: string, bind: string): string[] {
  const mod = parse(text, 'main.arc');
  return check(mod, { impl: { upload: body } }).map((entry) => entry.code);
}

test('check accepts blobSign on s3 and names a provider that cannot sign (B205)', () => {
  // W011 (declared but unchecked effects) and W012 (no examples) are about the
  // fixture, not the rule: only errors matter here.
  const errors = codes(signSpec('uses files: blob', 'bind files -> s3(host: "s3", port: 9000)', signBody), signBody, 's3')
    .filter((code) => !code.startsWith('W'));
  assert.deepEqual(errors, []);

  const text = signSpec('uses files: blob', 'bind files -> disk(host: "disk", port: 9300)', signBody);
  const base = builtinRegistry();
  const registry = {
    ...base,
    specs: { ...base.specs, disk: { name: 'disk', capability: 'blob' } },
  };
  const diags = check(parse(text, 'main.arc'), { impl: { upload: signBody }, registry });
  const a124 = diags.find((entry) => entry.code === 'A124');
  assert.ok(a124, JSON.stringify(diags.map((entry) => entry.code)));
  assert.match(a124!.message, /provider disk does not sign URLs/);

  // A service with no blob capability at all still gets A124, naming the gap
  // before the author looks for a provider that cannot possibly sign.
  const noBlob = check(parse(signSpec('', 'bind files -> s3(host: "s3", port: 9000)', signBody), 'main.arc'),
    { impl: { upload: signBody } });
  const noBlobDiag = noBlob.find((entry) => entry.code === 'A124');
  assert.ok(noBlobDiag, JSON.stringify(noBlob.map((entry) => entry.code)));
  assert.match(noBlobDiag!.message, /io\.blobSign needs a blob capability, and service Vault does not declare one/);

  // The same rule reads a Python body: the kit refuses at runtime, and check
  // should not make the author find that out from a 500.
  const pythonBody = ['def upload(input, io):', '    return io.blobSign(str(input.get("key")), "PUT", 600)'].join(String.fromCharCode(10));
  const pythonSpec = signSpec('uses files: blob', 'bind files -> disk(host: "disk", port: 9300)', pythonBody)
    .replace('service Vault : http {', ['service Vault : http {', '  language: python'].join(String.fromCharCode(10)));
  const pythonDiags = check(parse(pythonSpec, 'main.arc'), {
    impl: undefined,
    implPython: { upload: pythonBody },
    registry,
  });
  assert.ok(pythonDiags.some((entry) => entry.code === 'A124'), JSON.stringify(pythonDiags.map((entry) => entry.code)));
});
