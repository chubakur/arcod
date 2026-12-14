// B167: a required parameter absent from the path, the query and the body is a
// caller mistake. Before this test Node answered 200 null from a GET that never
// sent it (the contract promised string), Python did the same, and Go answered
// 400 — including for a '?param', which is meant to be null. One rule now:
// a 400 Invalid naming the parameter, the same three answers from every runtime.
//
// The test drives a generated service of each language, so the boundary is
// proven where it runs, not only in the emitter's text. Python and Go are
// skipped when their toolchain is not on PATH, like the other live suites.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

function spec(language: string): string {
  return [
    'module reqparam @0.1.0 {}',
    '',
    'error Invalid',
    '',
    'service Api : http {',
    '  language: ' + language,
    '',
    '  contract {',
    '    public op echo(q: string) -> string {',
    '      route: "GET /v1/echo"',
    '    }',
    '',
    '    public op maybe(q: string?) -> string {',
    '      route: "GET /v1/maybe"',
    '    }',
    '',
    '    public op set(q: string) -> string {',
    '      route: "POST /v1/set"',
    '    }',
    '',
    '    public op remove(q: string) -> string {',
    '      route: "DELETE /v1/remove"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

const bodies = {
  python: {
    'echo.py': 'def echo(input, io):\n    return input.get("q")\n',
    'maybe.py': 'def maybe(input, io):\n    return "null" if input.get("q") is None else str(input.get("q"))\n',
    'set.py': 'def set(input, io):\n    return input.get("q")\n',
    'remove.py': 'def remove(input, io):\n    return input.get("q")\n',
  },
  go: {
    'echo.go': 'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tv, _ := in["q"].(string)\n\treturn v, nil\n}\n',
    'maybe.go': 'func opMaybe(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tif in["q"] == nil {\n\t\treturn "null", nil\n\t}\n\treturn in["q"], nil\n}\n',
    'set.go': 'func opSet(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tv, _ := in["q"].(string)\n\treturn v, nil\n}\n',
    'remove.go': 'func opRemove(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tv, _ := in["q"].(string)\n\treturn v, nil\n}\n',
  },
  node: {
    'echo.mjs': 'export async function echo(input, io) {\n  return { result: input.q };\n}\n',
    'maybe.mjs': 'export async function maybe(input, io) {\n  return { result: input.q === null ? "null" : String(input.q) };\n}\n',
    'set.mjs': 'export async function set(input, io) {\n  return { result: input.q };\n}\n',
    'remove.mjs': 'export async function remove(input, io) {\n  return { result: input.q };\n}\n',
  },
};

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // the socket is not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + base);
}

async function start(language: keyof typeof bodies): Promise<{ base: string; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-req-' + language + '-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  for (const [name, body] of Object.entries(bodies[language])) {
    await writeFile(join(implDir, name), body);
  }
  const mod = parse(spec(language), 'main.arc');
  await buildExample(mod, dir, { implDir });
  const serviceDir = join(dir, '.arcod', 'build', 'service');
  let command: string;
  let args: string[];
  if (language === 'go') {
    command = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', command, '.'], { cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
    args = [];
  } else if (language === 'python') {
    command = 'python3';
    args = [join(serviceDir, 'main.py')];
  } else {
    command = process.execPath;
    args = [join(serviceDir, 'index.mjs')];
  }
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(command, args, { env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory', SQL_DRIVER: 'memory' }, stdio: 'ignore' });
  await waitForHealth(base);
  return {
    base,
    stop: async () => {
      child.kill('SIGTERM');
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function answer(base: string, path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const response = await fetch(base + path, init);
  return { status: response.status, body: await response.text() };
}

// A string result is raw text in the Node runtime and a JSON string in the
// Python and Go kits (both are the declared string). Decode only a quoted
// form, so the literal 'null' the optional body returns stays a string.
function value(text: string): unknown {
  return text.startsWith('"') ? JSON.parse(text) : text;
}

for (const language of ['node', 'python', 'go'] as const) {
  const skip = language === 'go' ? (hasGo ? false : 'no go toolchain on PATH')
    : language === 'python' ? (hasPython ? false : 'no python3 on PATH')
      : false;
  test('a required parameter is Invalid by name and an optional one is null (' + language + ')', { skip }, async () => {
    const service = await start(language);
    try {
      const missing = await answer(service.base, '/v1/echo');
      assert.equal(missing.status, 400, 'a GET without the required q is not a 200 null');
      assert.match(missing.body, /missing parameter q/, 'the answer names the parameter');

      const empty = await answer(service.base, '/v1/echo?q=');
      assert.equal(empty.status, 200, 'an empty value is still a value');
      assert.equal(value(empty.body), '', 'q= answers the empty string');

      const sent = await answer(service.base, '/v1/echo?q=hi');
      assert.equal(sent.status, 200);
      assert.equal(value(sent.body), 'hi');

      const optional = await answer(service.base, '/v1/maybe');
      assert.equal(optional.status, 200, 'a ? param may be absent');
      assert.equal(value(optional.body), 'null');

      // HEAD is a GET without a response body: it must not read an empty body
      // as the one missing parameter and answer 200 ''.
      const head = await answer(service.base, '/v1/echo', { method: 'HEAD' });
      assert.equal(head.status, 400, 'HEAD follows GET, not a body read');
      const headSent = await answer(service.base, '/v1/echo?q=hi', { method: 'HEAD' });
      assert.equal(headSent.status, 200, 'HEAD answers the GET route');

      const emptyBody = await answer(service.base, '/v1/set', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(emptyBody.status, 400, 'a body without the required q is Invalid too');
      assert.match(emptyBody.body, /missing parameter q/);

      const body = await answer(service.base, '/v1/set', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'hi' }),
      });
      assert.equal(body.status, 201);
      assert.equal(value(body.body), 'hi');

      // DELETE is a URL method too: a body does not stand in for the query.
      const deleteBody = await answer(service.base, '/v1/remove', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'hi' }),
      });
      assert.equal(deleteBody.status, 400, 'a DELETE body is not a query parameter');
      assert.match(deleteBody.body, /missing parameter q/);
      const deleted = await answer(service.base, '/v1/remove?q=hi', { method: 'DELETE' });
      assert.equal(deleted.status, 201, 'a DELETE defaults to 201, the contract rule');
      assert.equal(value(deleted.body), 'hi');
    } finally {
      await service.stop();
    }
  });
}
