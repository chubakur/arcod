// The provider half of Sentry is data: bind errors -> sentry(dsn: ...) puts
// SENTRY_DSN into the container and provisions nothing. This suite proves the
// runtime half: a 500 leaves the service as a Sentry envelope, and a build
// without the bind carries no reporter at all. No SDK is installed; the mock
// collector is a plain http server, the same way the OTLP exporter is tested.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

function spec(errors: boolean): string {
  return [
    'module sentryprobe @0.1.0 {}',
    '',
    'service Api : http {',
    '  contract {',
    '    public op boom() -> string {',
    '      route: "GET /v1/boom"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    errors ? '  bind errors -> sentry(dsn: "http://public@127.0.0.1:1/42")' : '  bind store -> redis(host: "kv")',
    '}',
    '',
  ].join('\n');
}

const body = 'export async function boom(input, io) {\n  throw new Error("sentry boom");\n}\n';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test('a build without the errors bind carries no reporter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-sentry-off-'));
  try {
    const mod = parse(spec(false), 'main.arc');
    const built = await buildExample(mod, dir, {});
    const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.ok(!code.includes('sentryCapture'), 'no capture call without the bind');
    assert.ok(!code.includes('__SENTRY'), 'no placeholder survives the substitution');
    assert.ok(!code.includes('SENTRY_DSN'), 'the service does not read a DSN nobody bound');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed request becomes a Sentry envelope with its context', async () => {
  const received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"mock"}');
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const address = collector.address();
  const collectorPort = typeof address === 'object' && address ? address.port : 0;

  const dir = await mkdtemp(join(tmpdir(), 'arcod-sentry-on-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'boom.mjs'), body);
    const mod = parse(spec(true), 'main.arc');
    const built = await buildExample(mod, dir, { implDir });
    const service = join(built.dir, 'service', 'index.mjs');

    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, [service], {
      env: {
        ...process.env,
        PORT: String(port),
        KV_DRIVER: 'memory',
        SQL_DRIVER: 'memory',
        SENTRY_DSN: 'http://public@127.0.0.1:' + collectorPort + '/42',
        SENTRY_ENVIRONMENT: 'test',
      },
      stdio: 'ignore',
    });

    const deadline = Date.now() + 10000;
    for (;;) {
      if (Date.now() > deadline) throw new Error('the service never answered /healthz');
      try {
        const probe = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
        if (probe.status === 200) break;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const failed = await fetch(base + '/v1/boom');
    assert.equal(failed.status, 500, 'the body threw, so the route answers 500');

    const waitUntil = Date.now() + 8000;
    while (received.length === 0 && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(received.length, 1, 'one 500 produced exactly one envelope');

    const sent = received[0]!;
    assert.match(String(sent.headers['content-type']), /application\/x-sentry-envelope/);
    assert.match(String(sent.headers['x-sentry-auth']), /sentry_key=public/);
    assert.match(String(sent.headers['x-sentry-auth']), /sentry_client=arcod\//);

    const lines = sent.body.split('\n');
    assert.equal(lines.length, 4, 'header, item header, payload and the trailing newline');
    const envelopeHeader = JSON.parse(lines[0]!);
    assert.match(envelopeHeader.event_id, /^[a-f0-9]{32}$/);
    assert.ok(envelopeHeader.sent_at, 'the envelope is dated');
    const itemHeader = JSON.parse(lines[1]!);
    assert.equal(itemHeader.type, 'event');
    assert.equal(itemHeader.length, Buffer.byteLength(lines[2]!));

    const event = JSON.parse(lines[2]!);
    assert.equal(event.event_id, envelopeHeader.event_id);
    assert.equal(event.platform, 'node');
    assert.equal(event.level, 'error');
    assert.equal(event.environment, 'test');
    assert.equal(event.release, 'sentryprobe@0.1.0');
    assert.equal(event.transaction, 'boom');
    assert.equal(event.tags.service, 'Api');
    assert.equal(event.tags.operation, 'boom');
    assert.equal(event.tags.method, 'GET');
    assert.equal(event.tags.status, '500');
    assert.equal(event.request.url, '/v1/boom');
    const exception = event.exception.values[0];
    assert.equal(exception.value, 'sentry boom');
    assert.equal(exception.mechanism.handled, true);
    assert.ok(Array.isArray(exception.stacktrace.frames) && exception.stacktrace.frames.length > 0, 'the stack travels');
    assert.equal(exception.stacktrace.frames.at(-1).in_app, true, 'the innermost frame is ours');
  } finally {
    child?.kill('SIGKILL');
    await new Promise<void>((resolve) => collector.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('an uncaught exception is reported before the process exits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-sentry-crash-'));
  try {
    const mod = parse(spec(true), 'main.arc');
    const built = await buildExample(mod, dir, {});
    const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.ok(code.includes("process.on('uncaughtException'"), 'the crash path is wired');
    assert.ok(code.includes('sentryFlush(2000)'), 'the crash path waits for a bounded flush');
    assert.ok(code.includes('process.exit(1)'), 'the crash still exits non-zero');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
