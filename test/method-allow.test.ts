// B326: a path that exists is not a missing route. Go's ServeMux answers 405
// with an Allow header for a method the path does not declare; Node answered
// 404 NotFound and Python answered 501 "Unsupported method" from
// BaseHTTPRequestHandler. An OPTIONS probe (or a wrong verb) therefore saw
// three different servers depending on the kit. The rule pinned here: an
// existing path answers 405 with Allow naming its methods (GET implies HEAD,
// the built-in probe and scrape are reads), a path nobody declared stays 404.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { startService } from './harness.ts';

const specFor = (language: string): string => `module methodallow @0.1.0 {}

service Allow : http {
  language: ${language}

  contract {
    public op read(text: string) -> string {
      route: "GET /v1/read"
    }

    public op write(text: string) -> string {
      route: "POST /v1/read"
    }

    public op onlyRead() -> string {
      route: "GET /v1/only-read"
    }
  }
}

environment dev {}
`;

const spec = specFor('node');

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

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

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + url);
}

function methods(allow: string | null): string[] {
  return (allow ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function assertAllow(allow: string | null, expected: string[], label: string): void {
  const got = methods(allow);
  assert.deepEqual(got.slice().sort(), expected.slice().sort(), label + ': Allow was ' + JSON.stringify(allow));
}


async function raw(base: string, request: string): Promise<string> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    let reply = '';
    // net/http keeps the connection open after 200/400 with no body, so the
    // answer is one read, not an end of stream.
    const socket = connect(Number(url.port), '127.0.0.1', () => socket.write(request));
    socket.once('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); socket.destroy(); resolve(reply); });
    socket.on('error', reject);
    setTimeout(() => { socket.destroy(); resolve(reply); }, 2000);
  });
}

function statusOf(reply: string): string {
  return reply.split(' ')[1] ?? '';
}

test('node: a wrong method on a declared path is a 405 with Allow', async () => {
  const svc = await startService(spec, {
    impl: {
      read: 'export async function read(input) { return "ok"; }',
      write: 'export async function write(input) { return "ok"; }',
      onlyRead: 'export async function onlyRead() { return "ok"; }',
    },
  });
  try {
    const options = await fetch(svc.base + '/v1/read', { method: 'OPTIONS' });
    assert.equal(options.status, 405, 'OPTIONS on a declared path: ' + options.status);
    assertAllow(options.headers.get('allow'), ['GET', 'HEAD', 'POST'], 'OPTIONS /v1/read');
    assert.match(await options.text(), /"error":"MethodNotAllowed"/);

    const wrong = await fetch(svc.base + '/v1/only-read', { method: 'POST' });
    assert.equal(wrong.status, 405, 'POST on a GET-only path: ' + wrong.status);
    assertAllow(wrong.headers.get('allow'), ['GET', 'HEAD'], 'POST /v1/only-read');

    const probe = await fetch(svc.base + '/healthz', { method: 'OPTIONS' });
    assert.equal(probe.status, 405, 'OPTIONS on the probe: ' + probe.status);
    assertAllow(probe.headers.get('allow'), ['GET', 'HEAD'], 'OPTIONS /healthz');

    const missing = await fetch(svc.base + '/v1/missing', { method: 'OPTIONS' });
    assert.equal(missing.status, 404, 'an undeclared path stays 404');

    // B327: asterisk-form is not a path; net/http answers OPTIONS * with 200.
    const star = await raw(svc.base, 'OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n');
    assert.equal(statusOf(star), '200', 'OPTIONS * is a bare 200: ' + JSON.stringify(star.slice(0, 40)));
    const starGet = await raw(svc.base, 'GET * HTTP/1.1\r\nHost: x\r\n\r\n');
    assert.equal(statusOf(starGet), '400', 'GET * is a 400: ' + JSON.stringify(starGet.slice(0, 40)));

    const ok = await fetch(svc.base + '/v1/read?text=hi');
    assert.equal(ok.status, 200, 'the declared method still routes: ' + ok.status);
  } finally {
    await svc.stop();
  }
});

function opBody(name: string): string {
  return 'def ' + name + '(input, io):\n    return "ok"\n';
}

test(
  'python: a wrong method on a declared path is a 405 with Allow',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pymethodallow-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Allow');
      await mkdir(implDir, { recursive: true });
      for (const name of ['read', 'write', 'onlyRead']) {
        await writeFile(join(implDir, name + '.py'), opBody(name), 'utf8');
      }
      const built = await buildExample(parse(specFor('python'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
      let serviceDir: string | null = null;
      for (const entry of await readdir(built.dir)) {
        const files = await readdir(join(built.dir, entry)).catch(() => [] as string[]);
        if (files.includes('main.py')) serviceDir = join(built.dir, entry);
      }
      assert.ok(serviceDir, 'the build wrote main.py for the python service');
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn('python3', [join(serviceDir!, 'main.py')], {
        cwd: serviceDir!,
        env: { ...process.env, PORT: String(port) },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      await waitForHealth(url);

      const options = await fetch(url + '/v1/read', { method: 'OPTIONS' });
      assert.equal(options.status, 405, 'OPTIONS on a declared path: ' + options.status);
      assertAllow(options.headers.get('allow'), ['GET', 'HEAD', 'POST'], 'OPTIONS /v1/read');
      assert.match(await options.text(), /"error": "MethodNotAllowed"/);

      const wrong = await fetch(url + '/v1/only-read', { method: 'POST' });
      assert.equal(wrong.status, 405, 'POST on a GET-only path: ' + wrong.status);
      assertAllow(wrong.headers.get('allow'), ['GET', 'HEAD'], 'POST /v1/only-read');

      const probe = await fetch(url + '/healthz', { method: 'OPTIONS' });
      assert.equal(probe.status, 405, 'OPTIONS on the probe: ' + probe.status);
      assertAllow(probe.headers.get('allow'), ['GET', 'HEAD'], 'OPTIONS /healthz');

      const missing = await fetch(url + '/v1/missing', { method: 'OPTIONS' });
      assert.equal(missing.status, 404, 'an undeclared path stays 404');

      const star = await raw(url, 'OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n');
      assert.equal(statusOf(star), '200', 'OPTIONS * is a bare 200: ' + JSON.stringify(star.slice(0, 60)));
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

function goOps(): string {
  return ['Read', 'Write', 'OnlyRead']
    .map(
      (symbol) =>
        'func op' + symbol + '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn "ok", nil\n}\n',
    )
    .join('');
}

test(
  'go: a wrong method on a declared path is a 405 with Allow',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomethodallow-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'ops.go'), goOps(), 'utf8');
      await buildExample(parse(specFor('go'), 'main.arc'), dir, { implDir });
      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
      await waitForHealth(url);

      const options = await fetch(url + '/v1/read', { method: 'OPTIONS' });
      assert.equal(options.status, 405, 'OPTIONS on a declared path: ' + options.status);
      assertAllow(options.headers.get('allow'), ['GET', 'HEAD', 'POST'], 'OPTIONS /v1/read');

      const wrong = await fetch(url + '/v1/only-read', { method: 'POST' });
      assert.equal(wrong.status, 405, 'POST on a GET-only path: ' + wrong.status);
      assertAllow(wrong.headers.get('allow'), ['GET', 'HEAD'], 'POST /v1/only-read');

      const probe = await fetch(url + '/healthz', { method: 'OPTIONS' });
      assert.equal(probe.status, 405, 'OPTIONS on the probe: ' + probe.status);
      assertAllow(probe.headers.get('allow'), ['GET', 'HEAD'], 'OPTIONS /healthz');

      const missing = await fetch(url + '/v1/missing', { method: 'OPTIONS' });
      assert.equal(missing.status, 404, 'an undeclared path stays 404');

      const star = await raw(url, 'OPTIONS * HTTP/1.1\r\nHost: x\r\n\r\n');
      assert.equal(statusOf(star), '200', 'OPTIONS * is a bare 200: ' + JSON.stringify(star.slice(0, 60)));
      const starGet = await raw(url, 'GET * HTTP/1.1\r\nHost: x\r\n\r\n');
      assert.equal(statusOf(starGet), '400', 'GET * is a 400 in net/http');
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
