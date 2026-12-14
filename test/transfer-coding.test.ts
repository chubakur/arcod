// B328: a transfer coding other than chunked is not decoded by any kit. Go's
// net/http answers 501 "Unsupported transfer encoding" to gzip, identity and
// "gzip, chunked"; llhttp refuses a bare coding with 400 before the handler
// runs, but it decodes the chunked half of "gzip, chunked" and handed the
// compressed bytes to the route as a plain body (200). Python tested the field
// with a substring, so it did the same. The rule pinned here: a coding chain
// naming anything but chunked never reaches a route - 501 in Node, Python and
// Go for the request llhttp lets through, and no 200 anywhere.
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

const specFor = (language: string): string => `module transfercoding @0.1.0 {}

service Coding : http {
  language: ${language}

  contract {
    public op echo(body: string) -> string {
      route: "POST /v1/echo"
    }
  }
}

environment dev {}
`;

const spec = specFor('node');

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const CHUNKED_GZIP =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: gzip, chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n';
const CHUNKED_IDENTITY =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: identity, chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n';
const BARE_GZIP =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: gzip\r\n\r\n';
const PLAIN_CHUNKED =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n';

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

// The status line arrives before the body: keep reading until the peer closes
// or the socket stays quiet, so a JSON error body is not cut off.
function raw(base: string, request: string): Promise<string> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    let reply = '';
    let done = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const socket = connect(Number(url.port), '127.0.0.1', () => socket.write(request));
    const finish = (): void => {
      if (done) return;
      done = true;
      if (idle !== null) clearTimeout(idle);
      socket.destroy();
      resolve(reply);
    };
    socket.on('data', (chunk: Buffer) => {
      reply += chunk.toString('utf8');
      if (idle !== null) clearTimeout(idle);
      idle = setTimeout(finish, 250);
    });
    socket.on('end', finish);
    socket.on('error', reject);
    idle = setTimeout(finish, 3000);
  });
}

function statusOf(reply: string): string {
  return reply.split(' ')[1] ?? '';
}

test('node: a coding chain other than chunked is a 501, never a body', async () => {
  const svc = await startService(spec, {
    impl: { echo: 'export async function echo(input) { return input.body; }' },
  });
  try {
    const gzip = await raw(svc.base, CHUNKED_GZIP);
    assert.equal(statusOf(gzip), '501', 'gzip, chunked is a 501: ' + JSON.stringify(gzip.slice(0, 120)));
    assert.match(gzip, /NotImplemented/);
    assert.match(gzip, /unsupported transfer-encoding/);

    const identity = await raw(svc.base, CHUNKED_IDENTITY);
    assert.equal(statusOf(identity), '501', 'identity, chunked is a 501: ' + JSON.stringify(identity.slice(0, 120)));

    // A bare coding is refused too: llhttp answers 400 on some shapes and hands
    // others to the handler, which answers the 501 net/http gives.
    const bare = await raw(svc.base, BARE_GZIP);
    assert.ok(['400', '501'].includes(statusOf(bare)), 'a bare coding is refused: ' + JSON.stringify(bare.slice(0, 120)));

    const plain = await raw(svc.base, PLAIN_CHUNKED);
    assert.equal(statusOf(plain), '201', 'chunked alone still routes: ' + JSON.stringify(plain.slice(0, 120)));
  } finally {
    await svc.stop();
  }
});

test(
  'python: a coding chain other than chunked is a 501, never a body',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pytransfercoding-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Coding');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'echo.py'), 'def echo(input, io):\n    return input["body"]\n', 'utf8');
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

      const gzip = await raw(url, CHUNKED_GZIP);
      assert.equal(statusOf(gzip), '501', 'gzip, chunked is a 501: ' + JSON.stringify(gzip.slice(0, 120)));
      assert.match(gzip, /NotImplemented/);
      assert.match(gzip, /unsupported transfer-encoding/);

      const identity = await raw(url, CHUNKED_IDENTITY);
      assert.equal(statusOf(identity), '501', 'identity, chunked is a 501: ' + JSON.stringify(identity.slice(0, 120)));

      const bare = await raw(url, BARE_GZIP);
      assert.equal(statusOf(bare), '501', 'a bare coding is a 501: ' + JSON.stringify(bare.slice(0, 120)));

      // llhttp refuses the smuggling pair with 400; net/http drops the
      // Content-Length and takes the chunked stream. Python keeps the safe
      // reading (400) - the status of B319, asserted here so it does not drift.
      const smuggling = await raw(
        url,
        'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nContent-Length: 100\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
      );
      assert.equal(statusOf(smuggling), '400', 'the smuggling pair is refused: ' + JSON.stringify(smuggling.slice(0, 120)));

      const plain = await raw(url, PLAIN_CHUNKED);
      assert.equal(statusOf(plain), '201', 'chunked alone still routes: ' + JSON.stringify(plain.slice(0, 120)));
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

function goImpl(): string {
  return 'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["body"], nil\n}\n';
}

test(
  'go: a coding chain other than chunked is a 501, never a body',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gotransfercoding-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'ops.go'), goImpl(), 'utf8');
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

      for (const [label, request] of [
        ['gzip, chunked', CHUNKED_GZIP],
        ['identity, chunked', CHUNKED_IDENTITY],
        ['gzip', BARE_GZIP],
      ] as Array<[string, string]>) {
        const reply = await raw(url, request);
        assert.equal(statusOf(reply), '501', label + ' is a 501 in net/http: ' + JSON.stringify(reply.slice(0, 120)));
      }

      const plain = await raw(url, PLAIN_CHUNKED);
      assert.equal(statusOf(plain), '201', 'chunked alone still routes: ' + JSON.stringify(plain.slice(0, 120)));
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
