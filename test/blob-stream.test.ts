import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { BLOB_SOURCE } from '../src/emit/blob.ts';
import { startService } from './harness.ts';

type Reader = AsyncIterable<Buffer>;
type Driver = {
  blobPutBytes: (key: string, value: Uint8Array, type?: string) => Promise<void>;
  blobGetBytes: (key: string) => Promise<Buffer | null>;
  blobPutStream: (key: string, source: AsyncIterable<Uint8Array> | Uint8Array, type?: string) => Promise<void>;
  blobReadStream: (key: string) => Promise<Reader | null>;
  blobDelete: (key: string) => Promise<void>;
};

function loadDriver(env: Record<string, string>, fetchImpl: typeof fetch = fetch): Driver {
  const factory = new Function(
    'createHmac',
    'createHash',
    'fetch',
    'process',
    BLOB_SOURCE + '\nreturn { blobPutBytes, blobGetBytes, blobPutStream, blobReadStream, blobDelete };',
  ) as (...args: unknown[]) => Driver;
  return factory(createHmac, createHash, fetchImpl, { env });
}

async function collect(stream: Reader): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function chunked(bytes: Buffer, size: number): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
  })();
}

test('memory driver streams a body in and out without a text round-trip', async () => {
  const driver = loadDriver({ BLOB_DRIVER: 'memory' });
  const payload = Buffer.from('héllo-мир', 'utf8');
  await driver.blobPutStream('stream', chunked(payload, 3));
  const stream = await driver.blobReadStream('stream');
  assert.ok(stream);
  assert.deepEqual([...await collect(stream!)], [...payload]);
  // The byte getter sees what the stream wrote, and delete removes both maps.
  assert.deepEqual([...(await driver.blobGetBytes('stream'))!], [...payload]);
  await driver.blobDelete('stream');
  assert.equal(await driver.blobReadStream('stream'), null);
  assert.equal(await driver.blobGetBytes('stream'), null);
});

test('S3 driver uploads a stream in 8 MiB parts and reads it back in chunks', async () => {
  const parts = new Map<number, Buffer>();
  const bodies: number[] = [];
  let completed = '';
  let assembled: Buffer | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://x');
      bodies.push(body.length);
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>');
        return;
      }
      if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
        const number = Number(url.searchParams.get('partNumber'));
        parts.set(number, body);
        res.writeHead(200, { etag: '\"etag-' + number + '\"' });
        res.end();
        return;
      }
      if (req.method === 'POST' && url.searchParams.has('uploadId')) {
        completed = body.toString('utf8');
        assembled = Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((number) => parts.get(number)!));
        res.writeHead(200);
        res.end('<CompleteMultipartUploadResult/>');
        return;
      }
      if (req.method === 'GET') {
        if (!assembled || url.pathname !== '/files/big') {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(assembled);
        return;
      }
      res.writeHead(200).end();
    });
  });
  // A loaded host can pause between requests past the default 5 s keep-alive
  // timer: the server then closes the idle socket as undici picks it for the
  // next call and fetch fails with ECONNRESET. Keep the sockets longer than
  // any pause in this test.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = {
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  };
  try {
    const driver = loadDriver(env);
    const pattern = Buffer.alloc(1024 * 1024, 0x5a);
    const tail = Buffer.from([0x00, 0xff, 0x41]);
    const source = (async function* () {
      for (let index = 0; index < 20; index += 1) yield pattern;
      yield tail;
    })();
    await driver.blobPutStream('big', source, 'application/octet-stream');
    assert.deepEqual([...parts.keys()].sort((a, b) => a - b), [1, 2, 3]);
    assert.equal(parts.get(1)!.length, 8 * 1024 * 1024);
    assert.equal(parts.get(2)!.length, 8 * 1024 * 1024);
    assert.equal(parts.get(3)!.length, 4 * 1024 * 1024 + 3);
    // No request carried the whole object: memory is one part, not 20 MiB+.
    assert.ok(bodies.every((size) => size <= 8 * 1024 * 1024), 'bodies: ' + bodies.join(','));
    assert.ok(completed.includes('<PartNumber>1</PartNumber><ETag>"etag-1"</ETag>'), completed);
    assert.ok(completed.includes('<PartNumber>3</PartNumber>'), completed);
    const stream = await driver.blobReadStream('big');
    assert.ok(stream);
    const back = await collect(stream!);
    assert.equal(back.length, 20 * 1024 * 1024 + 3);
    assert.equal(createHash('sha256').update(back).digest('hex'), createHash('sha256').update(Buffer.concat([Buffer.alloc(20 * 1024 * 1024, 0x5a), tail])).digest('hex'));
    assert.equal(await driver.blobReadStream('missing'), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const spec = [
  'module blobstream @0.1.0 {',
  '  meta {',
  '    owner: "@me"',
  '  }',
  '}',
  'use capability arcod.std.blob @1',
  'error NotFound',
  'error Invalid',
  'service Files : http {',
  '  uses files: blob',
  '  effects {',
  '    allow files.putStream, files.getStream',
  '    deny net, fs, exec',
  '  }',
  '  contract {',
  '    public op upload(id: string, data: string) -> string {',
  '      route: "POST /v1/upload"',
  '      errors: Invalid',
  '    }',
  '    public op inspect(id: string) -> string {',
  '      route: "GET /v1/inspect/:id"',
  '      errors: NotFound',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '  deploy docker',
  '}',
  '',
].join('\n');

const bodies = {
  upload: 'export async function upload(input, io) {\n' +
    '  const bytes = Buffer.from(String(input.data), "base64");\n' +
    '  const source = (async function* () {\n' +
    '    for (let at = 0; at < bytes.length; at += 8192) yield bytes.subarray(at, at + 8192);\n' +
    '  })();\n' +
    '  await io.blobPutStream(String(input.id), source, "application/octet-stream");\n' +
    '  return { result: String(bytes.length) };\n' +
    '}',
  inspect: 'export async function inspect(input, io) {\n' +
    '  const stream = await io.blobReadStream(String(input.id));\n' +
    '  if (stream === null) return { error: "NotFound" };\n' +
    '  let total = 0;\n' +
    '  let sum = 0;\n' +
    '  for await (const chunk of stream) {\n' +
    '    total += chunk.length;\n' +
    '    for (const value of chunk) sum = (sum + value) % 1000003;\n' +
    '  }\n' +
    '  return { result: total + ":" + sum };\n' +
    '}',
};

test('a service body writes and reads a blob as a stream (B274)', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const payload = Buffer.from(Array.from({ length: 24 * 1024 }, (_, index) => index % 251));
    const saved = await fetch(svc.base + '/v1/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'big', data: payload.toString('base64') }),
    });
    assert.equal(saved.status, 201, await saved.text());
    const expectedSum = payload.reduce((sum, value) => (sum + value) % 1000003, 0);
    const inspected = await fetch(svc.base + '/v1/inspect/big');
    const inspectedText = await inspected.text();
    assert.equal(inspected.status, 200, inspectedText);
    assert.equal(inspectedText, payload.length + ':' + expectedSum);
    const missing = await fetch(svc.base + '/v1/inspect/none');
    assert.equal(missing.status, 404);
  } finally {
    await svc.stop();
  }
});

test('a failed part aborts the multipart upload and surfaces the error', async () => {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      calls.push(req.method + ' ' + url.pathname + (url.search || ''));
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<InitiateMultipartUploadResult><UploadId>up-2</UploadId></InitiateMultipartUploadResult>');
        return;
      }
      if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
        res.writeHead(500).end('part failed');
        return;
      }
      res.writeHead(200).end();
    });
  });
  // A loaded host can pause between requests past the default 5 s keep-alive
  // timer: the server then closes the idle socket as undici picks it for the
  // next call and fetch fails with ECONNRESET. Keep the sockets longer than
  // any pause in this test.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const driver = loadDriver({
      S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
      S3_BUCKET: 'files',
      S3_ACCESS_KEY: 'minio',
      S3_SECRET_KEY: 'minio123',
      S3_REGION: 'us-east-1',
    });
    const source = (async function* () {
      yield Buffer.alloc(9 * 1024 * 1024, 0x61);
    })();
    await assert.rejects(driver.blobPutStream('broken', source), /blob: part 500/);
    const aborted = calls.find((call) => call.startsWith('DELETE') && call.includes('uploadId=up-2'));
    assert.ok(aborted, 'the upload was aborted: ' + calls.join(', '));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('an empty stream stores an empty object instead of an empty upload', async () => {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = Buffer.concat(chunks);
      calls.push(req.method + ' ' + url.pathname + (url.search || '') + ' ' + body.length);
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<InitiateMultipartUploadResult><UploadId>up-3</UploadId></InitiateMultipartUploadResult>');
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end();
        return;
      }
      res.writeHead(200).end();
    });
  });
  // A loaded host can pause between requests past the default 5 s keep-alive
  // timer: the server then closes the idle socket as undici picks it for the
  // next call and fetch fails with ECONNRESET. Keep the sockets longer than
  // any pause in this test.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const driver = loadDriver({
      S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
      S3_BUCKET: 'files',
      S3_ACCESS_KEY: 'minio',
      S3_SECRET_KEY: 'minio123',
      S3_REGION: 'us-east-1',
    });
    await driver.blobPutStream('empty', (async function* () {})(), 'text/plain');
    const aborted = calls.find((call) => call.startsWith('DELETE') && call.includes('uploadId=up-3'));
    assert.ok(aborted, 'the empty multipart was aborted: ' + calls.join(', '));
    // The object still exists: a plain zero-length PUT, not a dangling upload.
    assert.ok(calls.some((call) => call.startsWith('PUT /files/empty') && call.endsWith(' 0')), calls.join(', '));
    const stream = await driver.blobReadStream('empty');
    assert.ok(stream);
    assert.equal((await collect(stream!)).length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
