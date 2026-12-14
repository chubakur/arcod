// B349: parse-level refusals answer the JSON error envelope.
// Measured on 2026-12-14: a request line with a lowercase version
// ("http/1.1") or a fourth word answered 400 in llhttp and net/http, and the
// Python kit's BaseHTTPRequestHandler answered 400 with its HTML error page.
// Every other refusal from the Python kit is {"error","message"} JSON; the
// stdlib's send_error now writes that same envelope (status unchanged).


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

const LOWERCASE_VERSION = 'POST /v1/echo?text=hi http/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const FOUR_WORDS = 'POST /v1/echo?text=hi HTTP/1.1 extra\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const PLAIN = 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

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

async function checkKit(label: string, base: string, expected: string, json: boolean): Promise<void> {
  for (const [name, request] of [['lowercase-version', LOWERCASE_VERSION], ['four-words', FOUR_WORDS]] as const) {
    const reply = await raw(base, request);
    assert.equal(statusOf(reply), expected, label + ' ' + name + ': ' + JSON.stringify(reply.slice(0, 200)));
    assert.ok(!reply.includes('<!DOCTYPE HTML>'), label + ': the stdlib error page leaked: ' + JSON.stringify(reply.slice(0, 200)));
    if (json) {
      assert.match(reply, /content-type: application\/json/i, label + ' ' + name + ' content-type: ' + JSON.stringify(reply.slice(0, 200)));
      assert.match(reply, /"error": "Invalid"/, label + ' ' + name + ' envelope: ' + JSON.stringify(reply.slice(0, 200)));
    }
  }
  const one = await raw(base, PLAIN);
  assert.equal(statusOf(one), '201', label + ' plain: ' + JSON.stringify(one.slice(0, 200)));
  assert.match(one, /hi/, label + ' plain body: ' + JSON.stringify(one.slice(0, 200)));
}

test('node: malformed request line is 400', async () => {
  const svc = await startService(specFor('node'), {
    impl: { echo: 'export async function echo(input) { return input.text; }' },
  });
  try {
    await checkKit('node', svc.base, '400', false);
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: malformed request line is 400 JSON',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pparsejson-'));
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
      await checkKit('python', url, '400', true);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: malformed request line is 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goparsejson-'));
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
      await checkKit('go', url, '400', false);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
