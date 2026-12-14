// B330: a Content-Type parameter without a value. The media type is the token
// before the first semicolon (RFC 9110); the Node and Python kits read it that
// way, but the Go kit handed the whole field to mime.ParseMediaType and a
// broken parameter ("application/json; charset") made it return an error. The
// Go runtime then read a JSON body as a raw file and answered 201 with the
// JSON text as the parameter, where Node and Python parsed the object. The
// rule pinned here: a malformed parameter never changes the media type, and a
// repeated field is read by its first value in all three kits.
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

const specFor = (language: string): string => `module ctprobe @0.1.0 {}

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

const BODY = '{"text":"hi"}';

const BROKEN_PARAM =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json; charset\r\nContent-Length: 13\r\n\r\n' +
  BODY;
const BROKEN_SUFFIX =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/vnd.api+json; charset\r\nContent-Length: 13\r\n\r\n' +
  BODY;
const GOOD_PARAM =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 13\r\n\r\n' +
  BODY;
// The first value of a repeated field is the one every kit reads: Node drops
// the second content-type, Python's get() returns the first, Go's Header.Get
// returns the first.
const DUP_JSON_FIRST =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Type: text/plain\r\nContent-Length: 13\r\n\r\n' +
  BODY;
const DUP_PLAIN_FIRST =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n' +
  BODY;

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
const bodyOf = (reply: string): string => reply.slice(reply.indexOf('\r\n\r\n') + 4);
// A parsed JSON body leaves the value "hi"; a raw body leaves the whole JSON
// text, whose key is the marker. Node's chunked reply and Go's quoted string
// both carry it, so the marker decodes the two readings without a parser.
const sawRawBody = (reply: string): boolean => bodyOf(reply).includes('text');

function checkReply(label: string, reply: string, raw: boolean): void {
  assert.equal(statusOf(reply), '201', label + ': ' + JSON.stringify(reply.slice(0, 160)));
  assert.equal(sawRawBody(reply), raw, label + ' body: ' + JSON.stringify(reply.slice(0, 160)));
}

test('node: a malformed Content-Type parameter does not change the media type', async () => {
  const svc = await startService(specFor('node'), {
    impl: { echo: 'export async function echo(input) { return input.text; }' },
  });
  try {
    checkReply('broken parameter', await raw(svc.base, BROKEN_PARAM), false);
    checkReply('broken +json parameter', await raw(svc.base, BROKEN_SUFFIX), false);
    checkReply('good parameter', await raw(svc.base, GOOD_PARAM), false);
    checkReply('repeated, JSON first', await raw(svc.base, DUP_JSON_FIRST), false);
    checkReply('repeated, plain first', await raw(svc.base, DUP_PLAIN_FIRST), true);
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: a malformed Content-Type parameter does not change the media type',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pycontenttype-'));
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

      checkReply('broken parameter', await raw(url, BROKEN_PARAM), false);
      checkReply('broken +json parameter', await raw(url, BROKEN_SUFFIX), false);
      checkReply('good parameter', await raw(url, GOOD_PARAM), false);
      checkReply('repeated, JSON first', await raw(url, DUP_JSON_FIRST), false);
      checkReply('repeated, plain first', await raw(url, DUP_PLAIN_FIRST), true);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

function goImpl(): string {
  return 'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["text"], nil\n}\n';
}

test(
  'go: a malformed Content-Type parameter does not change the media type',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gocontenttype-'));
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

      checkReply('broken parameter', await raw(url, BROKEN_PARAM), false);
      checkReply('broken +json parameter', await raw(url, BROKEN_SUFFIX), false);
      checkReply('good parameter', await raw(url, GOOD_PARAM), false);
      checkReply('repeated, JSON first', await raw(url, DUP_JSON_FIRST), false);
      checkReply('repeated, plain first', await raw(url, DUP_PLAIN_FIRST), true);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
