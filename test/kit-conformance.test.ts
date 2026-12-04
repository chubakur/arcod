// B208 slice 1: one bucket, two runtimes. A Node service writes an object and a
// Python service reads the same key back over the same S3 wire — the check that
// a kit cannot quietly change the key layout or the bucket namespace without
// the other one noticing. Go is covered against the same fake bucket by
// test/go-blob-live.test.ts (Node write, Go read); this file closes the Python
// half of the conformance contract, and keeps the "no objects/ prefix" clause
// from B197 visible in one place.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { startService } from './harness.ts';

const NL = String.fromCharCode(10);

const NODE_SPEC = [
  'module vault @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service Vault : http {',
  '  uses files: blob',
  '',
  '  contract {',
  '    public op write(key: Key, body: string) -> { size: int } {',
  '      route: "PUT /v1/objects/:key"',
  '      status: 201',
  '      errors: none',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '}',
  '',
].join(NL);

const PY_SPEC = [
  'module vaultpy @0.1.0 {}',
  '',
  'use capability arcod.std.blob @1',
  '',
  'type Key = string',
  '',
  'service VaultPy : http {',
  '  language: python',
  '  uses files: blob',
  '',
  '  contract {',
  '    public op read(key: Key) -> { body: string } {',
  '      route: "GET /v1/objects/:key"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '}',
  '',
].join(NL);

const NODE_IMPL = {
  write: 'export async function write(input, io) { const body = String(input.body); await io.blobPut(String(input.key), body); return { result: { size: body.length } }; }',
};

const PY_IMPL = {
  read: [
    'def read(input, io):',
    '    body = io.blobGet(input.get("key"))',
    '    return {"body": body or ""}',
  ].join(NL),
};

function fakeBucket() {
  const objects = new Map<string, string>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') {
        if (path !== '/files') objects.set(path, Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'GET') {
        const value = objects.get(path);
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
  return { objects, server };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
      probe.close();
    });
  });
}

async function waitForHealth(base: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      if ((await fetch(base + '/healthz')).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + base);
}

test('a Python service reads the object a Node service wrote, on one S3 key', async () => {
  const bucket = fakeBucket();
  await new Promise<void>((resolve) => bucket.server.listen(0, '127.0.0.1', resolve));
  const address = bucket.server.address();
  assert.ok(address && typeof address === 'object');
  const s3 = {
    BLOB_DRIVER: '',
    S3_ENDPOINT: 'http://127.0.0.1:' + address.port,
    S3_BUCKET: 'files',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio123',
    S3_REGION: 'us-east-1',
  };
  const node = await startService(NODE_SPEC, { impl: NODE_IMPL, env: s3 });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-conformance-'));
  let child: ReturnType<typeof spawn> | null = null;
  const log: string[] = [];
  try {
    const key = 'conformance/report.csv';
    const body = 'sku,qty' + NL + 'A,1' + NL;
    const write = await fetch(node.base + '/v1/objects/' + encodeURIComponent(key), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, body }),
    });
    assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));
    assert.equal(bucket.objects.get('/files/' + key), body, 'the bucket key is the key the body named');
    assert.deepEqual([...bucket.objects.keys()].filter((item) => item.includes('objects/')), [],
      'no object lands under an objects/ layout');

    await mkdir(join(dir, 'impl', 'VaultPy'), { recursive: true });
    await writeFile(join(dir, 'impl', 'VaultPy', 'read.py'), PY_IMPL.read, 'utf8');
    await buildExample(parse(PY_SPEC, 'main.arc'), dir);
    const port = await freePort();
    const pyBase = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(dir, '.arcod', 'build', 'service', 'main.py')], {
      env: { ...process.env, ...s3, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
    await waitForHealth(pyBase);

    const read = await fetch(pyBase + '/v1/objects/' + encodeURIComponent(key));
    assert.equal(read.status, 200, 'read answered ' + read.status + ': ' + log.join(''));
    assert.deepEqual(await read.json(), { body });
  } finally {
    child?.kill('SIGKILL');
    await node.stop();
    await new Promise<void>((resolve) => bucket.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
