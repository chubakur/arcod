// B329: absolute-form request targets. RFC 9112 3.2.2 lets a client send
// "GET http://host/path HTTP/1.1" to a proxy; every kit routes on the path, and
// all three accept it. The authority is a URL host, so a byte outside the host
// grammar makes the target malformed and net/http answers 400. Probed
// 2026-12-13 on all three kits before this test was written: absolute-form with
// a good authority routes (200), with a space in the authority every kit
// answers 400 (llhttp refuses at parse, Node's new URL() throws into the
// invalid-target branch, urlparse() finds no route). Nothing had to change;
// the test pins the agreement so a refactor of the target parsing keeps it.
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

const specFor = (language: string): string => `module targetform @0.1.0 {}

service Target : http {
  language: ${language}

  contract {
    public op read(text: string) -> string {
      route: "GET /v1/read"
    }
  }
}

environment dev {}
`;

const spec = specFor('node');

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const ABSOLUTE_OK = 'GET http://example.com/v1/read?text=hi HTTP/1.1\r\nHost: example.com\r\n\r\n';
const ABSOLUTE_BAD = 'GET http://exa mple.com/v1/read?text=hi HTTP/1.1\r\nHost: example.com\r\n\r\n';
const ORIGIN_FORM = 'GET /v1/read?text=hi HTTP/1.1\r\nHost: example.com\r\n\r\n';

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

function statusOf(reply: string): string {
  return reply.split(' ')[1] ?? '';
}

test('node: absolute-form routes on its path, a malformed authority is 400', async () => {
  const svc = await startService(spec, {
    impl: { read: 'export async function read(input) { return input.text; }' },
  });
  try {
    const ok = await raw(svc.base, ABSOLUTE_OK);
    assert.equal(statusOf(ok), '200', 'absolute-form reaches the route: ' + JSON.stringify(ok.slice(0, 120)));
    const origin = await raw(svc.base, ORIGIN_FORM);
    assert.equal(statusOf(origin), '200', 'origin-form still routes: ' + JSON.stringify(origin.slice(0, 120)));
    const bad = await raw(svc.base, ABSOLUTE_BAD);
    assert.equal(statusOf(bad), '400', 'a space in the authority is a 400: ' + JSON.stringify(bad.slice(0, 120)));
  } finally {
    await svc.stop();
  }
});

test(
  'python: absolute-form routes on its path, a malformed authority is 400',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pytargetform-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Target');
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

      const ok = await raw(url, ABSOLUTE_OK);
      assert.equal(statusOf(ok), '200', 'absolute-form reaches the route: ' + JSON.stringify(ok.slice(0, 120)));
      const bad = await raw(url, ABSOLUTE_BAD);
      assert.equal(statusOf(bad), '400', 'a space in the authority is a 400: ' + JSON.stringify(bad.slice(0, 120)));
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: absolute-form routes on its path, a malformed authority is 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gotargetform-'));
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

      const ok = await raw(url, ABSOLUTE_OK);
      assert.equal(statusOf(ok), '200', 'absolute-form reaches the route: ' + JSON.stringify(ok.slice(0, 120)));
      const bad = await raw(url, ABSOLUTE_BAD);
      assert.equal(statusOf(bad), '400', 'a space in the authority is a 400: ' + JSON.stringify(bad.slice(0, 120)));
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
