// B197: one blob key contract across runtimes. A body names the object
// (`attestations/b1.txt`); the adapter owns the bucket namespace through
// BLOB_PREFIX, empty by default. Before this, the Node facade prefixed every
// key with `objects/` while the Go kit wrote the key as given, so a Go service
// could not read what Node wrote.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';
import { BLOB_SOURCE } from '../src/emit/blob.ts';
import { arcodioBlobSource } from '../src/emit/arcodio-blob.ts';
import { startService } from './harness.ts';

function specFor(language: string): string {
  return `module vault @0.1.0 {}

use capability arcod.std.blob @1

type Key = string
error NotFound

service Vault : http {
  language: ${language}
  uses files: blob

  contract {
    public op write(key: Key, body: string) -> { size: int } {
      route: "PUT /v1/objects/:key"
      status: 201
      errors: none
    }

    public op read(key: Key) -> { body: string } {
      route: "GET /v1/objects/:key"
      errors: NotFound
    }
  }
}

environment dev {
  bind files -> s3(host: "s3", port: 9000)
}
`;
}

const nodeImpl = {
  write: 'export async function write(input, io) { const key = String(input.key); const body = String(input.body); await io.blobPut(key, body); return { result: { size: body.length } }; }',
  read: 'export async function read(input, io) { const body = await io.blobGet(String(input.key)); if (body == null) return { error: "NotFound" }; return { result: { body } }; }',
};

test('a Node body writes and reads the key it named, with no objects/ layout', async () => {
  const stored = new Map<string, string>();
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      paths.push(req.method + ' ' + path);
      if (req.method === 'PUT') {
        if (path !== '/files') stored.set(path, Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'GET') {
        const value = stored.get(path);
        if (value === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end(value);
        return;
      }
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const svc = await startService(specFor('node'), {
    impl: nodeImpl,
    env: {
      BLOB_DRIVER: '',
      S3_ENDPOINT: base,
      S3_BUCKET: 'files',
      S3_ACCESS_KEY: 'minio',
      S3_SECRET_KEY: 'minio123',
      S3_REGION: 'us-east-1',
    },
  });
  try {
    const write = await fetch(svc.base + '/v1/objects/attestations%2Fb1.txt', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'attestations/b1.txt', body: 'one' }),
    });
    assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));
    assert.equal(stored.get('/files/attestations/b1.txt'), 'one', 'the bucket key is the key the body named');
    assert.deepEqual(paths.filter((item) => item.includes('objects/')), [], 'no request carries an objects/ prefix');

    stored.set('/files/reports/q1.csv', 'sku,qty\nA,1\n');
    const read = await fetch(svc.base + '/v1/objects/reports%2Fq1.csv');
    assert.equal(read.status, 200, 'read answered ' + read.status);
    assert.deepEqual(await read.json(), { body: 'sku,qty\nA,1\n' });
  } finally {
    await svc.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('BLOB_PREFIX is the adapter namespace: the same body key lands under it', async () => {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(req.method + ' ' + new URL(req.url ?? '/', 'http://x').pathname);
    if (req.method === 'GET') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const factory = new Function(
      'createHmac',
      'createHash',
      'fetch',
      'process',
      BLOB_SOURCE + '\nreturn { blobPut, blobGet, blobPutBytes, blobGetBytes, blobDelete };',
    ) as (...args: unknown[]) => Record<string, (key: string, value?: unknown, type?: string) => Promise<unknown>>;
    const driver = factory(createHmac, createHash, fetch, {
      env: {
        S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
        S3_BUCKET: 'files',
        S3_ACCESS_KEY: 'minio',
        S3_SECRET_KEY: 'minio123',
        S3_REGION: 'us-east-1',
        BLOB_PREFIX: 'tenant-a/',
      },
    });
    await driver.blobPut('attestations/b1.txt', 'one');
    assert.ok(paths.includes('PUT /files/tenant-a/attestations/b1.txt'), 'paths: ' + paths.join(', '));
    await driver.blobGet('attestations/b1.txt');
    assert.ok(paths.includes('GET /files/tenant-a/attestations/b1.txt'), 'paths: ' + paths.join(', '));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('both kits emit the same key contract: no objects/ in Node, blobKey in Go', () => {
  const nodeSource = emitService(parse(specFor('node'), 'main.arc'), { impl: nodeImpl });
  assert.ok(!nodeSource.includes("'objects/'"), 'the Node facade no longer prefixes keys');
  assert.match(nodeSource, /async blobPut\(id, value, type\) \{ return blobPut\(id, value, type\); \}/);
  assert.match(nodeSource, /const BLOB_PREFIX = process\.env\.BLOB_PREFIX \|\| '';/);

  const goSource = arcodioBlobSource();
  assert.match(goSource, /var blobPrefix = os\.Getenv\("BLOB_PREFIX"\)/);
  // B205 added BlobStat, which normalizes the key the same way; B274 added
  // BlobPutStream and BlobOpen.
  assert.equal((goSource.match(/key = blobKey\(key\)/g) || []).length, 8, 'put, putBytes, putStream, get, getBytes, open, delete and stat all normalize');
});
