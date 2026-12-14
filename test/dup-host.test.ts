// B334: a repeated Host field. RFC 9112 3.2 makes one request carry one Host;
// net/http answers 400 and the Python kit has refused the repeat since B324,
// while llhttp kept the first value and handed the request to the route. A
// client that splices a second Host reached a route the other two kits refused.
// The repeat is a 400 "multiple Host headers" in all three now, before the host
// value itself is judged.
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

const specFor = (language: string): string => `module dhprobe @0.1.0 {}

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

const TWO_HOSTS =
  'GET /v1/read?text=hi HTTP/1.1\r\nHost: a.example\r\nHost: b.example\r\nConnection: close\r\n\r\n';
const ONE_HOST = 'GET /v1/read?text=hi HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n';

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

// net/http refuses the repeat before the kit's code and answers a bare
// "400 Bad Request"; llhttp hands the handler the request, so the two kits that
// decide it themselves name the reason. The status is the contract; the message
// is pinned where the kit writes it.
async function checkKit(label: string, base: string, namesReason: boolean): Promise<void> {
  const repeated = await raw(base, TWO_HOSTS);
  assert.equal(statusOf(repeated), '400', label + ' two Hosts: ' + JSON.stringify(repeated.slice(0, 200)));
  if (namesReason) {
    assert.match(repeated, /multiple Host headers/, label + ' message: ' + JSON.stringify(repeated.slice(0, 200)));
  }
  // One Host still reaches the route, so the rule refuses the repeat and not
  // the field itself.
  const single = await raw(base, ONE_HOST);
  assert.equal(statusOf(single), '200', label + ' one Host: ' + JSON.stringify(single.slice(0, 160)));
}

test('node: a repeated Host header is a 400', async () => {
  const svc = await startService(specFor('node'), {
    impl: { read: 'export async function read(input) { return input.text; }' },
  });
  try {
    await checkKit('node', svc.base, true);
  } finally {
    await svc.stop();
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test(
  'python: a repeated Host header is a 400',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pydhost-'));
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
      await checkKit('python', url, true);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: a repeated Host header is a 400',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-godhost-'));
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
      await checkKit('go', url, false);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
