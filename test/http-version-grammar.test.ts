// B347: the HTTP-version in the request line is one digit, a dot, one digit.
// Measured on 2026-12-14: "HTTP/1.10" and "HTTP/01.1" answered 400 in llhttp
// and net/http, while BaseHTTPRequestHandler compared version strings, saw a
// large enough version, and routed the request to the operation (201). The
// grammar of RFC 9112 2.3 allows exactly HTTP/DIGIT "." DIGIT, so the Python
// kit now refuses every other spelling with 400 Invalid invalid request line.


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

const specFor = (language: string): string => `module cxprobe @0.1.0 {}

service Probe : http {
  language: ${language}

  contract {
    public op echo(text: string) -> string {
      route: "POST /v1/echo"
    }
  }
}

environment dev {}
`;

const TWO_DIGIT_MINOR = 'POST /v1/echo?text=hi HTTP/1.10\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const LEADING_ZERO = 'POST /v1/echo?text=hi HTTP/01.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const ONE_ONE = 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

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

const statusOf = (reply: string): string => reply.split(' ')[1] ?? '';

async function checkKit(label: string, base: string, expected: string): Promise<void> {
  for (const [name, request] of [['two-digit-minor', TWO_DIGIT_MINOR], ['leading-zero', LEADING_ZERO]] as const) {
    const reply = await raw(base, request);
    assert.equal(statusOf(reply), expected, label + ' ' + name + ' version: ' + JSON.stringify(reply.slice(0, 200)));
    assert.ok(!reply.includes('<!DOCTYPE HTML>'), label + ': the stdlib error page leaked: ' + JSON.stringify(reply.slice(0, 200)));
  }
  const one = await raw(base, ONE_ONE);
  assert.equal(statusOf(one), '201', label + ' http/1.1: ' + JSON.stringify(one.slice(0, 200)));
  assert.match(one, /hi/, label + ' http/1.1 body: ' + JSON.stringify(one.slice(0, 200)));
}

test('node: multi-digit HTTP version is 400', async () => {
  const svc = await startService(specFor('node'), {
    impl: { echo: 'export async function echo(input) { return input.text; }' },
  });
  try {
    await checkKit('node', svc.base, '400');
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: multi-digit HTTP version is 400',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pyversion-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Probe');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'echo.py'), 'def echo(input, io):\n    return input["text"]\n', 'utf8');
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
      await checkKit('python', url, '400');
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: multi-digit HTTP version is 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gover-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(
        join(implDir, 'ops.go'),
        'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["text"], nil\n}\n',
        'utf8',
      );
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
      await checkKit('go', url, '400');
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
