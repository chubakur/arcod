// B332: Expect: 100-continue. RFC 9110 10.1.1 lets a client hold its body
// until the server answers the expectation with 100 (Continue) or a final
// status. Go's net/http sends 100 when the handler reads the body, and Node's
// http server sends it before the request is handed over; Python's
// BaseHTTPRequestHandler only honours the field when protocol_version is
// HTTP/1.1, and this kit answers HTTP/1.0, so it read the body without ever
// answering: a client that waits for 100 keeps the connection and the body
// never comes. The same handler also processed an expectation it does not
// understand ("Expect: magic" answered 201), where llhttp and net/http answer
// 417 before the route runs. Both rules are pinned here on three kits.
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

const specFor = (language: string): string => `module ecprobe @0.1.0 {}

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
// The body is announced but never sent: the test sends it only once the
// interim 100 arrives, so a kit that stays silent times out instead of
// passing on a body it never asked for.
const CONTINUE_HEAD =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n';
const MAGIC_POST =
  'POST /v1/echo HTTP/1.1\r\nHost: x\r\nExpect: magic\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n';
const MAGIC_GET = 'GET /healthz HTTP/1.1\r\nHost: x\r\nExpect: magic\r\n\r\n';
// B335: the expectation belongs to the body. A GET is never read for a body by
// any of the three kits, so the route answer is the first reply; a write that
// no route claims answers 404 the same way, and the body it announced stays
// unsent.
const GET_EXPECT = 'GET /healthz HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n';
const MISS_POST =
  'POST /v1/nope HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n';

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

type Exchange = { interim: string; final: string; waited: boolean };

// Sends the head only. An interim "100" is answered with the body; any other
// first reply is the final one. The exchange resolves when the server goes
// idle, and never waits for a body the server did not ask for.
function exchange(base: string, head: string, body: string | null, firstDeadline: number): Promise<Exchange> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    let interim = '';
    let final = '';
    let state: 'wait' | 'body' | 'final' = 'wait';
    let idle: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (idle !== null) clearTimeout(idle);
      socket.destroy();
      resolve({ interim, final, waited: state === 'wait' });
    };
    const socket = connect(Number(url.port), '127.0.0.1', () => socket.write(head));
    const deadline = setTimeout(() => {
      if (state === 'wait') finish();
    }, firstDeadline);
    socket.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (state === 'wait') {
        clearTimeout(deadline);
        if (text.startsWith('HTTP/1.1 100')) {
          interim = text.slice(0, text.indexOf('\r\n\r\n') + 4);
          state = 'body';
          if (body !== null) socket.write(body);
          return;
        }
        state = 'final';
        final += text;
      } else if (state === 'body') {
        if (!text.startsWith('HTTP/1.1 100')) {
          state = 'final';
          final += text;
        }
      } else {
        final += text;
      }
      if (idle !== null) clearTimeout(idle);
      idle = setTimeout(finish, 250);
    });
    socket.on('end', finish);
    socket.on('error', reject);
    idle = setTimeout(finish, 3000);
  });
}

const statusOf = (reply: string): string => reply.split(' ')[1] ?? '';

function checkKit(label: string, base: string): Promise<void> {
  return (async () => {
    const continued = await exchange(base, CONTINUE_HEAD, BODY, 1200);
    assert.equal(continued.waited, false, label + ': the server never answered the expectation');
    assert.equal(statusOf(continued.interim), '100', label + ' interim: ' + JSON.stringify(continued.interim));
    assert.equal(statusOf(continued.final), '201', label + ' final: ' + JSON.stringify(continued.final.slice(0, 160)));
    assert.ok(continued.final.includes('hi'), label + ' body: ' + JSON.stringify(continued.final.slice(0, 160)));

    // The body is announced and never sent: a kit that waits for it (or runs
    // the route) never reaches the 417.
    const magicPost = await exchange(base, MAGIC_POST, null, 1200);
    assert.equal(magicPost.waited, false, label + ': no answer to an unknown expectation');
    assert.equal(statusOf(magicPost.final), '417', label + ' POST magic: ' + JSON.stringify(magicPost.final.slice(0, 160)));

    const magicGet = await exchange(base, MAGIC_GET, null, 1200);
    assert.equal(statusOf(magicGet.final), '417', label + ' GET magic: ' + JSON.stringify(magicGet.final.slice(0, 160)));

    const getExpect = await exchange(base, GET_EXPECT, null, 1200);
    assert.equal(getExpect.interim, '', label + ' GET interim: ' + JSON.stringify(getExpect.interim));
    assert.equal(statusOf(getExpect.final), '200', label + ' GET final: ' + JSON.stringify(getExpect.final.slice(0, 160)));

    const missPost = await exchange(base, MISS_POST, null, 1200);
    assert.equal(missPost.interim, '', label + ' unrouted POST interim: ' + JSON.stringify(missPost.interim));
    assert.equal(statusOf(missPost.final), '404', label + ' unrouted POST: ' + JSON.stringify(missPost.final.slice(0, 160)));
  })();
}

test('node: an expectation is answered before the body is read', async () => {
  const svc = await startService(specFor('node'), {
    impl: { echo: 'export async function echo(input) { return input.text; }' },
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
  'python: an expectation is answered before the body is read',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pyexpect-'));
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
      await checkKit('python', url);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);

test(
  'go: an expectation is answered before the body is read',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goexpect-'));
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
      await checkKit('go', url);
    } finally {
      service?.kill('SIGKILL');
    }
  },
);
