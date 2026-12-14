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
import { createServer as createNetServer, connect, type Socket } from 'node:net';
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

    public op list(prefix: string) -> { keys: list<string>, next: string | null } {
      route: "GET /v1/list"
    }

    public op stat(key: Key) -> { size: int, found: bool } {
      route: "GET /v1/objects/:key/stat"
    }
  }
}

environment dev {
  bind files -> s3(host: "s3", port: 9000)
  deploy docker
}
`;

const readBody = `func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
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

const writeBody = `func opWrite(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	body, _ := in["body"].(string)
	if err := io.BlobPut(key, body, "text/plain"); err != nil {
		return nil, err
	}
	return map[string]any{"size": len(body)}, nil
}
`;


const listBody = `func opList(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	prefix, _ := in["prefix"].(string)
	page, err := io.BlobList(prefix, 100, "")
	if err != nil {
		return nil, err
	}
	keys := make([]string, 0, len(page.Items))
	for _, item := range page.Items {
		keys = append(keys, item.Key)
	}
	if page.Next == "" {
		return map[string]any{"keys": keys, "next": nil}, nil
	}
	return map[string]any{"keys": keys, "next": page.Next}, nil
}`;

const statBody = `func opStat(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	item, found, err := io.BlobStat(key)
	if err != nil {
		return nil, err
	}
	return map[string]any{"size": item.Size, "found": found}, nil
}`;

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
  // B205: a list signs a query string, so the request line is path and query
  // on their own lines; a request without a query keeps the empty line.
  const raw = req.url ?? '/';
  const question = raw.indexOf('?');
  const path = question < 0 ? raw : raw.slice(0, question);
  const query = question < 0 ? '' : raw.slice(question + 1);
  const canonical = (req.method ?? '') + '\n' + path + '\n' + query + '\n' + canonicalHeaders + '\n'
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
      const parsed = new URL(url, 'http://bucket');
      if (req.method === 'GET' && parsed.searchParams.get('list-type') === '2') {
        // B205: one page and a continuation token, the shape S3 answers with.
        const prefix = parsed.searchParams.get('prefix') ?? '';
        const max = Number(parsed.searchParams.get('max-keys') ?? '100');
        const cursor = parsed.searchParams.get('continuation-token') ?? '';
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
        const page = keys.slice(0, max);
        const more = keys.length > page.length;
        let xml = '<ListBucketResult><IsTruncated>' + (more ? 'true' : 'false') + '</IsTruncated>';
        if (more) xml += '<NextContinuationToken>' + page[page.length - 1] + '</NextContinuationToken>';
        for (const k of page) {
          xml += '<Contents><Key>' + k + '</Key><Size>' + Buffer.byteLength(objects.get(k) ?? '') + '</Size></Contents>';
        }
        xml += '</ListBucketResult>';
        res.writeHead(200, { 'content-type': 'application/xml' }).end(xml);
        return;
      }
      if (req.method === 'HEAD') {
        const headKey = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        const object = headKey.startsWith(BUCKET + '/') ? headKey.slice(BUCKET.length + 1) : null;
        const value = object === null ? undefined : objects.get(object);
        if (value === undefined) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          'content-length': String(Buffer.byteLength(value)),
          'content-type': 'text/plain',
        }).end();
        return;
      }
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

async function waitFor(what: string, check: () => Promise<boolean>, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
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
      await writeFile(join(dir, 'impl', 'list.go'), listBody, 'utf8');
      await writeFile(join(dir, 'impl', 'stat.go'), statBody, 'utf8');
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

      // B205: the tree the other runtime left is listed and stat-ed from Go,
      // over a signed ListObjectsV2 request the fake bucket verifies.
      const listedResponse = await fetch(url + '/v1/list?prefix=reports/');
      const listedText = await listedResponse.text();
      assert.equal(listedResponse.status, 200, 'list answered ' + listedResponse.status + ': ' + listedText + ' rejected=' + JSON.stringify(bucket.rejected));
      const listed = JSON.parse(listedText) as { keys?: string[]; next?: string | null };
      assert.deepEqual(listed.keys, ['reports/q1.csv'], listedText);
      assert.equal(listed.next, null);
      const listedOut = await (await fetch(url + '/v1/list?prefix=out/')).json() as { keys?: string[] };
      assert.deepEqual(listedOut.keys, ['out/report.txt']);
      const stat = await (await fetch(url + '/v1/objects/reports%2Fq1.csv/stat')).json() as { size?: number; found?: boolean };
      assert.deepEqual(stat, { size: 12, found: true });
      const statMissing = await (await fetch(url + '/v1/objects/none/stat')).json() as { size?: number; found?: boolean };
      assert.deepEqual(statMissing, { size: 0, found: false });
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

// A queue for the job half: RESP enough for the consumer loop (LPOP, RPUSH,
// LPUSH and the due set). No kv verbs: this job answers into the bucket, which
// is the point of B144.
type FakeQueue = { port: number; lists: Map<string, string[]>; close: () => Promise<void> };

function fakeQueue(): Promise<FakeQueue> {
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Map<string, number>>();
  const list = (key: string): string[] => {
    const found = lists.get(key);
    if (found) return found;
    const created: string[] = [];
    lists.set(key, created);
    return created;
  };
  const zset = (key: string): Map<string, number> => {
    const found = zsets.get(key);
    if (found) return found;
    const created = new Map<string, number>();
    zsets.set(key, created);
    return created;
  };
  const bulk = (value: string): string => '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
  const take = (buf: Buffer): { args: string[]; used: number } | null => {
    if (buf.length === 0 || buf[0] !== 42) return null;
    let pos = buf.indexOf('\r\n');
    if (pos < 0) return null;
    const count = Number(buf.subarray(1, pos).toString());
    pos += 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      if (buf[pos] !== 36) return null;
      const end = buf.indexOf('\r\n', pos);
      if (end < 0) return null;
      const length = Number(buf.subarray(pos + 1, end).toString());
      const start = end + 2;
      if (buf.length < start + length + 2) return null;
      args.push(buf.subarray(start, start + length).toString());
      pos = start + length + 2;
    }
    return { args, used: pos };
  };
  const server = createNetServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = take(buf);
        if (parsed === null) return;
        buf = buf.subarray(parsed.used);
        const [command, ...args] = parsed.args;
        const name = (command ?? '').toUpperCase();
        if (name === 'LPOP') {
          const target = lists.get(args[0]!);
          const value = target && target.length > 0 ? target.shift()! : undefined;
          socket.write(value === undefined ? '$-1\r\n' : bulk(value));
        } else if (name === 'RPUSH') {
          const target = list(args[0]!);
          for (const value of args.slice(1)) target.push(value);
          socket.write(':' + target.length + '\r\n');
        } else if (name === 'LPUSH') {
          const target = list(args[0]!);
          for (const value of args.slice(1)) target.unshift(value);
          socket.write(':' + target.length + '\r\n');
        } else if (name === 'ZADD') {
          const target = zset(args[0]!);
          target.set(args[2]!, Number(args[1]));
          socket.write(':1\r\n');
        } else if (name === 'ZRANGEBYSCORE') {
          const target = zset(args[0]!);
          const max = args[2] === '+inf' ? Infinity : Number(args[2]);
          const members = [...target.entries()].filter(([, score]) => score <= max).map(([member]) => member);
          socket.write('*' + members.length + '\r\n' + members.map(bulk).join(''));
        } else if (name === 'ZREM') {
          socket.write(':' + (zset(args[0]!).delete(args[1]!) ? 1 : 0) + '\r\n');
        } else if (name === 'LLEN') {
          socket.write(':' + (lists.get(args[0]!) ?? []).length + '\r\n');
        } else {
          socket.write('-ERR unknown command ' + name + '\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        lists,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function respCommand(port: number, args: string[]): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let buf = '';
    socket.setEncoding('utf8');
    const parts = ['*' + args.length + '\r\n'];
    for (const arg of args) parts.push('$' + Buffer.byteLength(arg) + '\r\n' + arg + '\r\n');
    socket.on('connect', () => {
      socket.write(parts.join(''));
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const line = buf.split('\r\n')[0] ?? '';
      if (line.length === 0) return;
      if (line[0] === '$') {
        const size = Number(line.slice(1));
        const start = buf.indexOf('\r\n') + 2;
        socket.end();
        resolve(size < 0 ? null : buf.slice(start, start + size));
      } else {
        socket.end();
        resolve(line.slice(1));
      }
    });
    socket.on('error', reject);
  });
}

// The job half of B144: the message carries a key, never the file. The job
// reads the object the message names and leaves its answer in the bucket, so a
// 100k-row CSV costs one blob read instead of one Redis message.
const jobSpec = `module importer @0.1.0 {}

use capability arcod.std.blob @1
use capability arcod.std.queue @1

type Key = string
error NotFound

service Import : http {
  language: go
  uses files: blob
  uses events: queue

  contract {
    public op status() -> { state: string } {
      route: "GET /v1/status"
      errors: none
    }

    job ingest(key: Key) {
      on: events.import
      retry: 0
    }
  }
}

environment dev {
  bind files -> s3(host: "s3", port: 9000)
  bind events -> redis(host: "q", port: 6379)
  deploy docker
}
`;

const ingestBody = `func opIngest(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	body, found, err := io.BlobGet(key)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errors.New("blob " + key + " is missing")
	}
	if err := io.BlobPut("done/"+key, strconv.Itoa(len(body)), "text/plain"); err != nil {
		return nil, err
	}
	return map[string]any{"bytes": len(body)}, nil
}
`;

const statusBody = `func opStatus(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	return map[string]any{"state": "ready"}, nil
}
`;

test(
  'the go job reads the file by the key in the message, not the file in the message',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gojobblob-'));
    const bucket = await fakeS3();
    const queue = await fakeQueue();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'ingest.go'), ingestBody, 'utf8');
      await writeFile(join(dir, 'impl', 'status.go'), statusBody, 'utf8');
      await buildExample(parse(jobSpec, 'main.arc'), dir, { reference: true });
      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      // A 100k-row CSV stands in as one object; the message carries its key.
      bucket.objects.set('imports/orders.csv', 'id,sku\n' + '1,A\n'.repeat(100000));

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
          QUEUE_REDIS_URL: 'redis://127.0.0.1:' + queue.port,
        },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      await respCommand(queue.port, [
        'RPUSH',
        'arcod:q:import',
        JSON.stringify({ payload: { key: 'imports/orders.csv' }, attempts: 0 }),
      ]);
      // The job parses 100k rows; ten seconds is enough on an idle host but a
      // loaded box (two test files per batch, plus a Go build) can exceed it,
      // so this one wait gets 60 s: 30 s went red once in the 2026-12-07 batch
      // while the file passed alone in 2.4 s. A real hang still fails.
      await waitFor('the job to leave its answer in the bucket', async () => bucket.objects.has('done/imports/orders.csv'), 600);
      // 'id,sku\n' (7 bytes) plus 100000 rows of '1,A\n' (4 each).
      assert.equal(bucket.objects.get('done/imports/orders.csv'), '400007');
      assert.equal((queue.lists.get('arcod:q:import') ?? []).length, 0, 'the message was acked');
      assert.deepEqual(bucket.rejected, []);
    } finally {
      service?.kill('SIGKILL');
      await bucket.close();
      await queue.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
