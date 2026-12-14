// B274: the Go kit streams an object in and out. BlobPutStream takes any
// io.Reader and uploads it through an S3 multipart upload one 8 MiB part at a
// time; BlobOpen hands back the response body. The fake bucket verifies every
// signature, including the query string a part carries, so a canonical request
// that drifted would be a 403 here as it would be in S3.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const SECRET = 'minio123';
const ACCESS = 'minio';
const BUCKET = 'files';
const REGION = 'us-east-1';
const PART = 8 * 1024 * 1024;

const spec = `module vaultstream @0.1.0 {}

use capability arcod.std.blob @1

error NotFound

service Vault : http {
  language: go
  uses files: blob

  contract {
    public op streamWrite(key: string) -> { size: int } {
      route: "POST /v1/stream/:key"
      status: 201
    }

    public op streamSum(key: string) -> { size: int, sum: int } {
      route: "GET /v1/sum/:key"
      errors: NotFound
    }
  }
}

environment dev {
  bind files -> s3(host: "s3", port: 9000)
  deploy docker
}
`;

const writeBody = `func opStreamWrite(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
    key, _ := in["key"].(string)
    body := strings.Repeat("0123456789abcdef", 786432)
    if err := io.BlobPutStream(key, strings.NewReader(body), "application/octet-stream"); err != nil {
        return nil, err
    }
    return map[string]any{"size": len(body)}, nil
}`;
const sumBody = `func opStreamSum(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
    key, _ := in["key"].(string)
    source, found, err := io.BlobOpen(key)
    if err != nil {
        return nil, err
    }
    if !found {
        return nil, ErrNotFound
    }
    defer source.Close()
    buffer := make([]byte, 64*1024)
    total, sum := 0, 0
    for {
        n, readErr := source.Read(buffer)
        for _, value := range buffer[:n] {
            sum = (sum + int(value)) % 1000003
        }
        total += n
        if n == 0 || readErr != nil {
            break
        }
    }
    return map[string]any{"size": total, "sum": sum}, nil
}`;

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

function signatureProblem(req: IncomingMessage, body: Buffer): string | null {
  const auth = String(req.headers.authorization ?? '');
  const prefix = 'AWS4-HMAC-SHA256 Credential=';
  if (!auth.startsWith(prefix)) return 'malformed: ' + auth;
  const rest = auth.slice(prefix.length);
  const comma = rest.indexOf(',');
  if (comma < 0) return 'no fields';
  const parts = rest.slice(0, comma).split('/');
  if (parts.length !== 5 || parts[3] !== 's3' || parts[4] !== 'aws4_request') return 'credential';
  const [access, date, region] = parts;
  if (access !== ACCESS || region !== REGION) return 'credential values';
  const tail = rest.slice(comma + 2);
  const sigAt = tail.indexOf(', Signature=');
  if (!tail.startsWith('SignedHeaders=') || sigAt < 0) return 'fields';
  const signedHeaders = tail.slice('SignedHeaders='.length, sigAt);
  const signature = tail.slice(sigAt + ', Signature='.length);
  const digest = sha256(body);
  if (req.headers['x-amz-content-sha256'] !== digest) return 'payload hash';
  const stamp = String(req.headers['x-amz-date'] ?? '');
  if (stamp.slice(0, 8) !== date) return 'date';
  const canonicalHeaders = 'host:' + req.headers.host + '\n'
    + 'x-amz-content-sha256:' + digest + '\n'
    + 'x-amz-date:' + stamp + '\n';
  const raw = req.url ?? '/';
  const question = raw.indexOf('?');
  const path = question < 0 ? raw : raw.slice(0, question);
  const query = question < 0 ? '' : raw.slice(question + 1);
  const canonical = (req.method ?? '') + '\n' + path + '\n' + query + '\n' + canonicalHeaders + '\n'
    + signedHeaders + '\n' + digest;
  const scope = date + '/' + REGION + '/s3/aws4_request';
  const toSign = 'AWS4-HMAC-SHA256\n' + stamp + '\n' + scope + '\n' + sha256(Buffer.from(canonical, 'utf8'));
  const signing = hmac(hmac(hmac(hmac('AWS4' + SECRET, date), REGION), 's3'), 'aws4_request');
  const expected = createHmac('sha256', signing).update(toSign).digest('hex');
  return expected === signature ? null : 'signature mismatch: ' + signature + ' != ' + expected;
}

type Bucket = {
  port: number;
  partSizes: number[];
  requests: number[];
  rejected: string[];
  close: () => Promise<void>;
};

async function fakeMultipartBucket(): Promise<Bucket> {
  const parts = new Map<number, Buffer>();
  const partSizes: number[] = [];
  const requests: number[] = [];
  const rejected: string[] = [];
  let assembled: Buffer | null = null;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push(body.length);
      const problem = signatureProblem(req, body);
      if (problem !== null) {
        rejected.push(problem);
        res.writeHead(403).end('forbidden');
        return;
      }
      const parsed = new URL(req.url ?? '/', 'http://bucket');
      if (req.method === 'POST' && parsed.searchParams.has('uploads')) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<InitiateMultipartUploadResult><UploadId>up-go-1</UploadId></InitiateMultipartUploadResult>');
        return;
      }
      if (req.method === 'PUT' && parsed.searchParams.has('partNumber')) {
        const number = Number(parsed.searchParams.get('partNumber'));
        parts.set(number, body);
        partSizes.push(body.length);
        res.writeHead(200, { etag: 'part-' + number });
        res.end();
        return;
      }
      if (req.method === 'POST' && parsed.searchParams.has('uploadId')) {
        const ordered = [...parts.keys()].sort((a, b) => a - b).map((number) => parts.get(number) as Buffer);
        assembled = Buffer.concat(ordered);
        res.writeHead(200);
        res.end('<CompleteMultipartUploadResult/>');
        return;
      }
      if (req.method === 'GET') {
        if (!assembled || parsed.pathname !== '/files/big') {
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
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ port, partSizes, requests, rejected, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('service did not answer /healthz');
}

test(
  'a go body streams 12 MiB in 8 MiB parts and reads it back in chunks',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gostream-'));
    const bucket = await fakeMultipartBucket();
    let child: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'streamWrite.go'), writeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'streamSum.go'), sumBody, 'utf8');
      await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: join(dir, '.arcod', 'build', 'service'),
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      child = spawn(binary, [], {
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
      await waitFor(() => health(url));

      const written = await fetch(url + '/v1/stream/big', { method: 'POST' });
      const writtenText = await written.text();
      assert.equal(written.status, 201, writtenText);
      assert.equal(JSON.parse(writtenText).size, 12 * 1024 * 1024);

      // The object went up in two parts, and no request carried all 12 MiB.
      assert.deepEqual(bucket.partSizes, [PART, 4 * 1024 * 1024]);
      assert.ok(bucket.requests.every((size) => size <= PART), 'requests: ' + bucket.requests.join(','));
      assert.deepEqual(bucket.rejected, []);

      const pattern = Buffer.from('0123456789abcdef', 'ascii');
      const expectedSum = pattern.reduce((sum, value) => (sum + value) % 1000003, 0) * 786432 % 1000003;
      const read = await fetch(url + '/v1/sum/big');
      const readText = await read.text();
      assert.equal(read.status, 200, readText);
      const got = JSON.parse(readText) as { size: number; sum: number };
      assert.equal(got.size, 12 * 1024 * 1024);
      assert.equal(got.sum, expectedSum);

      const missing = await fetch(url + '/v1/sum/none');
      assert.equal(missing.status, 404);
    } finally {
      child?.kill('SIGKILL');
      await bucket.close();
    }
  },
);
