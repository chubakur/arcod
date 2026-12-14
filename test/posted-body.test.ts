// B331: a body on a write whose parameters all came from the URL. Python read
// the body and, finding no missing parameter to fill, answered 400 Invalid; Go
// did the same. Node never entered the read at all - the guard asked for a
// missing parameter first - so it answered 201 and left the bytes on a
// keep-alive socket, where llhttp read them as the next request. The rule
// pinned here: every write drains and judges its body, and a non-JSON payload
// on a route with nothing left to fill is a 400 in all three kits.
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

const specFor = (language: string): string => `module postedbody @0.1.0 {}

service Probe : http {
  language: ${language}

  contract {
    public op echo(text: string, note: string) -> string {
      route: "POST /v1/echo"
    }
  }
}

environment dev {}
`;

// Both parameters travel in the query string; the payload is raw, not JSON.
const POST_WITH_RAW_BODY =
  'POST /v1/echo?text=a&note=b HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello';
const GET_HEALTHZ = 'GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n';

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
      idle = setTimeout(finish, 300);
    });
    socket.on('end', finish);
    socket.on('error', reject);
    idle = setTimeout(finish, 3000);
  });
}

// Every status line the socket carried: a pipelined second request proves the
// refused body was drained, not left for the parser to read as a request.
const statusesOf = (reply: string): string[] => [...reply.matchAll(/^HTTP\/1\.[01] (\d{3})/gm)].map((m) => m[1]);

test('node: a raw body with no parameter left to fill is a 400 and is drained', async () => {
  const svc = await startService(specFor('node'), {
    impl: { echo: 'export async function echo(input) { return input.text + input.note; }' },
  });
  try {
    const reply = await raw(svc.base, POST_WITH_RAW_BODY + GET_HEALTHZ);
    assert.deepEqual(statusesOf(reply), ['400', '200'], 'the refusal is followed by a healthy request: ' + JSON.stringify(reply.slice(0, 200)));
    assert.match(reply, /Invalid/);
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: a raw body with no parameter left to fill is a 400',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pypostedbody-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Probe');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'echo.py'), 'def echo(input, io):\n    return input["text"] + input["note"]\n', 'utf8');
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

      const reply = await raw(url, POST_WITH_RAW_BODY);
      assert.deepEqual(statusesOf(reply), ['400'], JSON.stringify(reply.slice(0, 200)));
      assert.match(reply, /Invalid/);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

function goImpl(): string {
  return 'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["text"], nil\n}\n';
}

test(
  'go: a raw body with no parameter left to fill is a 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gopostedbody-'));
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

      const reply = await raw(url, POST_WITH_RAW_BODY);
      assert.deepEqual(statusesOf(reply), ['400'], JSON.stringify(reply.slice(0, 200)));
      assert.match(reply, /Invalid/);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
