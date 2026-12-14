// B340: two malformed wire lines the Python kit used to route.
// Measured on 2026-12-14: a tab-separated request line
// ("GET\t/v1/read?text=hi\tHTTP/1.1") is 400 in llhttp and net/http, while
// BaseHTTPRequestHandler's str.split() accepted it and answered the route.
// A header line with no field name (": v") is 400 in node and go; the email
// parser in Python drops the line and records InvalidHeaderDefect, so the
// request reached the route. Both lines are 400 Invalid now in all three.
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
    public op read(text: string) -> string {
      route: "GET /v1/read"
    }
  }
}

environment dev {}
`;

const TAB_REQ = 'GET\t/v1/read?text=hi\tHTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
const EMPTY_HEADER = 'GET /v1/read?text=hi HTTP/1.1\r\nHost: x\r\n: v\r\nConnection: close\r\n\r\n';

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

async function checkKit(label: string, base: string): Promise<void> {
  const tab = await raw(base, TAB_REQ);
  assert.equal(statusOf(tab), '400', label + ' tab request line: ' + JSON.stringify(tab.slice(0, 200)));
  assert.ok(!tab.includes('<!DOCTYPE HTML>'), label + ': the stdlib error page leaked: ' + JSON.stringify(tab.slice(0, 200)));
  const nameless = await raw(base, EMPTY_HEADER);
  assert.equal(statusOf(nameless), '400', label + ' nameless header: ' + JSON.stringify(nameless.slice(0, 200)));
  assert.ok(!nameless.includes('<!DOCTYPE HTML>'), label + ': the stdlib error page leaked: ' + JSON.stringify(nameless.slice(0, 200)));
  const ok = await raw(base, 'GET /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.equal(statusOf(ok), '200', label + ' normal GET: ' + JSON.stringify(ok.slice(0, 160)));
  // A refused wire line leaves the service serving: the next request on
  // a new connection is a normal probe.
  const health = await raw(base, 'GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.equal(statusOf(health), '200', label + ' healthz: ' + JSON.stringify(health.slice(0, 160)));
}

test('node: tab request line and nameless header are 400', async () => {
  const svc = await startService(specFor('node'), {
    impl: { read: 'export async function read(input) { return input.text; }' },
  });
  try {
    await checkKit('node', svc.base);
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: tab request line and nameless header are 400',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pywire-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Probe');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'read.py'), 'def read(input, io):\n    return input["text"]\n', 'utf8');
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
      await checkKit('python', url);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: tab request line and nameless header are 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gowire-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(
        join(implDir, 'ops.go'),
        'func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["text"], nil\n}\n',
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
      await checkKit('go', url);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
