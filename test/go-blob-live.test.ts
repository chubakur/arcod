// The blob half of the Go kit (B144), live: the generated Go service reads an
// object a Node service wrote (the same bucket, the same SigV4 wire) and writes
// one another runtime can read. The fake S3 verifies the signature instead of
// accepting anything — a canonical request that drifted from src/emit/blob.ts
// would be a 403, so this is the wire under test, not just the HTTP shape.
//
// docker is not on this VM, so the bucket is an http server in-process: it
// speaks the four verbs the kit uses (bucket PUT, object PUT/GET/DELETE).
// Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const spec = `module vault @0.1.0 {}

use capability arcod.std.blob @1

type Key = string
error NotFound

service Vault : http {
  language: go
  uses files: blob

  contract {
    public op read(key: Key) -> { body: string, size: int } {
      route: "GET /v1/objects/:key"
      errors: NotFound
    }

    public op write(key: Key, body: string) -> { size: int } {
      route: "PUT /v1/objects/:key"
      status: 201
      errors: none
    }
  }
}

environment dev {
  bind files -> s3(host: "s3", port: 9000)
  deploy docker
}
`;

const readBody = `func opRead(io *arcodio.IO, in map[string]any) (any, error) {
	key, _ := in["key"].(string)
	body, found, err := io.BlobGet(key)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, ErrNotFound
	}
	return map[string]any{"body": body, "size": len(body)}, nil
}
`;

const writeBody = `func opWrite(io *arcodio.IO, in map[string]any) (any, error) {
	key, _ := in["key"].(string)
	body, _ := in["body"].(string)
	if err := io.BlobPut(key, body, "text/plain"); err != nil {
		return nil, err
	}
	return map[string]any{"size": len(body)}, nil
}
`;

const SECRET = 'minio123';
const ACCESS = 'minio';
const BUCKET = 'files';
const REGION = 'us-east-1';

type FakeS3 = {
  port: number;
  objects: Map<string, string>;
  rejected: string[];
  close: () => Promise<void>;
};

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

// The same canonical request src/emit/blob.ts signs. A Go client that signs a
// different path, timestamp or payload hash is refused, as S3 would refuse it.
function checkSignature(req: IncomingMessage, body: string): string | null {
  const authorization = req.headers.authorization ?? '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
    authorization,
  );
  if (!match) return 'malformed authorization: ' + JSON.stringify(authorization);
  const [, access, date, region, signedHeaders, signature] = match;
  if (access !== ACCESS || region !== REGION) return 'unexpected credential ' + access + '/' + region;
  const digest = sha256(Buffer.from(body, 'utf8'));
  if (req.headers['x-amz-content-sha256'] !== digest) return 'payload hash mismatch';
  const stamp = req.headers['x-amz-date'];
  if (typeof stamp !== 'string' || stamp.slice(0, 8) !== date) return 'date mismatch';
  const canonicalHeaders = 'host:' + req.headers.host + '\n'
    + 'x-amz-content-sha256:' + digest + '\n'
    + 'x-amz-date:' + stamp + '\n';
  const canonical = (req.method ?? '') + '\n' + req.url + '\n\n' + canonicalHeaders + '\n'
    + signedHeaders + '\n' + digest;
  const scope = date + '/' + REGION + '/s3/aws4_request';
  const toSign = 'AWS4-HMAC-SHA256\n' + stamp + '\n' + scope + '\n' + sha256(canonical);
  const signing = hmac(hmac(hmac(hmac('AWS4' + SECRET, date), REGION), 's3'), 'aws4_request');
  const expected = createHmac('sha256', signing).update(toSign).digest('hex');
  if (expected !== signature) return 'signature mismatch: signed ' + signature + ', expected ' + expected;
  return null;
}

function fakeS3(): Promise<FakeS3> {
  const objects = new Map<string, string>();
  const rejected: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const problem = checkSignature(req, body);
      if (problem !== null) {
        rejected.push(problem);
        res.writeHead(403).end('forbidden');
        return;
      }
      const url = req.url ?? '/';
      const key = decodeURIComponent(url.replace(/^\/+/, ''));
      if (req.method === 'PUT' && (key === BUCKET || key === BUCKET + '/')) {
        // The bucket exists: 200 is the Node client's first-put answer.
        res.writeHead(200).end();
        return;
      }
      const object = key.startsWith(BUCKET + '/') ? key.slice(BUCKET.length + 1) : null;
      if (object === null) {
        res.writeHead(400).end('bad path');
        return;
      }
      if (req.method === 'PUT') {
        objects.set(object, body);
        res.writeHead(200).end();
      } else if (req.method === 'GET') {
        const value = objects.get(object);
        if (value === undefined) res.writeHead(404).end('missing');
        else res.writeHead(200, { 'content-type': 'text/plain' }).end(value);
      } else if (req.method === 'DELETE') {
        objects.delete(object);
        res.writeHead(204).end();
      } else {
        res.writeHead(405).end('method');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        objects,
        rejected,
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

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz');
    return response.ok;
  } catch {
    return false;
  }
}

test(
  'the go service reads an object the Node wire wrote, and writes one back',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goblob-'));
    const bucket = await fakeS3();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'write.go'), writeBody, 'utf8');
      const result = await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'blob.go'))), 'blob.go is emitted');

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      // What a Node service left in the bucket before this one booted.
      bucket.objects.set('reports/q1.csv', 'sku,qty\nA,1\n');

      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: {
          ...process.env,
          PORT: String(port),
          S3_ENDPOINT: 'http://127.0.0.1:' + bucket.port,
          S3_BUCKET: BUCKET,
          S3_ACCESS_KEY: ACCESS,
          S3_SECRET_KEY: SECRET,
          S3_REGION: REGION,
        },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const read = await fetch(url + '/v1/objects/reports%2Fq1.csv');
      assert.equal(read.status, 200, 'read answered ' + read.status);
      const got = (await read.json()) as { body?: string; size?: number };
      assert.equal(got.body, 'sku,qty\nA,1\n');
      assert.equal(got.size, 12);

      // Missing key: the body's ErrNotFound becomes the declared 404.
      const missing = await fetch(url + '/v1/objects/none');
      assert.equal(missing.status, 404);

      // The key travels as one escaped segment; Go's ServeMux splits on the
      // escaped path, so a key with a slash stays one capture.
      const write = await fetch(url + '/v1/objects/out%2Freport.txt', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'out/report.txt', body: 'done' }),
      });
      const writeText = await write.text();
      assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + writeText);
      assert.equal(bucket.objects.get('out/report.txt'), 'done');
      // Every request the service made was signed the way S3 verifies; a
      // rejected signature is the failure this test must never hide.
      assert.deepEqual(bucket.rejected, []);
    } finally {
      service?.kill('SIGKILL');
      await bucket.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
