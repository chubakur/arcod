// B108: the Python port kit, first slice. A service with `language: python`
// builds to main.py (stdlib ThreadingHTTPServer), reads bodies from impl/*.py,
// and answers the same routes/statuses the contract IR gives Node and Go. The
// test runs the generated file with python3, so it proves the template rather
// than the emitter's return value. A feature the kit does not carry is refused
// by name at build time, not answered with a half contract.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { runExamples } from '../src/test.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pykit @0.1.0 {}',
  '',
  'service Py : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op ping() -> { ok: boolean } {',
  '      route: "GET /v1/ping"',
  '    }',
  '',
  '    public op echo(name: string, count: int) -> { hello: string, count: int } {',
  '      route: "POST /v1/echo/:name"',
  '    }',
  '',
  '    public op missing() -> { ok: boolean } {',
  '      route: "GET /v1/missing"',
  '    }',
  '  }',
  '',
  '  examples {',
  '    example ping_answers {',
  '      when {',
  '        let p = ping()',
  '      }',
  '      then {',
  '        p.ok == true',
  '      }',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

const PING = 'def ping(input, io):\n    return {"ok": True}\n';
const ECHO = [
  'def echo(input, io):',
  '    if not input.get("name"):',
  '        raise ArcError("Invalid")',
  '    return {"hello": input["name"], "count": input["count"]}',
  '',
].join('\n');

async function freePort(): Promise<number> {
  const probe = http.createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for ' + what);
}

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'ping.py'), PING, 'utf8');
  await writeFile(join(dir, 'impl', 'echo.py'), ECHO, 'utf8');
  return dir;
}

test('language: python builds a stdlib service that answers the contract', async () => {
  const dir = await project();
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.match(main, /ThreadingHTTPServer/);
  assert.match(main, /def ping\(input, io\):/);
  assert.match(main, /def echo\(input, io\):/);
  assert.match(main, /ArcError\(name\)/);
  assert.match(main, /"POST", re\.compile\("\^\/v1\/echo\/\(\?P<name>\[\^\/\]\+\)\$"\)/);
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /FROM python:3\.12-slim/);

  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('healthz', async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    });
    const health = await (await fetch(base + '/healthz')).json();
    assert.deepEqual(health, { status: 'ok', service: 'Py' });

    const ping = await fetch(base + '/v1/ping');
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { ok: true });

    // The path capture is unquoted and the declared int is coerced from the
    // JSON string, exactly as the URL boundary does in the Node service.
    const echo = await fetch(base + '/v1/echo/%D0%BC%D0%B8%D1%80', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: '7' }),
    });
    assert.equal(echo.status, 201);
    assert.deepEqual(await echo.json(), { hello: 'мир', count: 7 });

    // A declared op with no body is a 501 that names the stub, not a 404 that
    // pretends the route does not exist.
    const missing = await fetch(base + '/v1/missing');
    assert.equal(missing.status, 501);
    assert.equal((await missing.json()).error, 'NotImplemented');

    // The shipped example runs through the same harness as a Node service:
    // runExamples starts main.py with python3, not index.mjs.
    const report = await runExamples(parse(SPEC, 'main.arc'), built.dir);
    assert.equal(report.examples.length, 1);
    assert.ok(report.examples[0].ok, String(report.examples[0].error ?? ''));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

test('a Python service refuses a capability the kit does not carry', async () => {
  const spec = SPEC
    .replace('  language: python', '  language: python\n  uses store: kv')
    .replace('  }\n}\n\nenvironment', '  }\n}\n\nenvironment');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-unsupported-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await assert.rejects(
    () => buildExample(parse(spec, 'main.arc'), dir),
    (error: Error) => /language: python.*does not carry.*store: kv/s.test(error.message),
  );
});
