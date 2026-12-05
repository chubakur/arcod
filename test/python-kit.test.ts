// B108: the Python port kit, first slice. A service with `language: python`
// builds to main.py (stdlib ThreadingHTTPServer), reads bodies from impl/*.py,
// and answers the same routes/statuses the contract IR gives Node and Go. The
// test runs the generated file with python3, so it proves the template rather
// than the emitter's return value. A feature the kit does not carry is refused
// by name at build time, not answered with a half contract.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { check } from '../src/check.ts';
import { runExamples } from '../src/test.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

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

// The CLI text is what a person reads; --json is what a pipeline reads. The
// helper keeps both off the test runner's stdout.
async function runCli(argv: string[]): Promise<{ out: string; code: number }> {
  const out: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  console.error = () => {};
  try {
    await main(argv);
    return { out: out.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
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

    // The path capture is unquoted; the declared int in the body is a JSON
    // number, checked rather than parsed from text — a string is refused the
    // way the Node service refuses it (B233).
    const echo = await fetch(base + '/v1/echo/%D0%BC%D0%B8%D1%80', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 7 }),
    });
    assert.equal(echo.status, 201);
    assert.deepEqual(await echo.json(), { hello: 'мир', count: 7 });

    const quoted = await fetch(base + '/v1/echo/%D0%BC%D0%B8%D1%80', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: '7' }),
    });
    assert.equal(quoted.status, 400, 'a JSON string is not an int: ' + (await quoted.text()));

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

// B108.3: `uses store: kv` gives a Python body the arcodio facade. The test
// speaks RESP on the other end of a fake redis, so the emitted socket client
// and the key layout ('msg:<id>', envelope { b, h }) are proven, not assumed.
interface FakeRedis {
  port: number;
  data: Map<string, string>;
  commands: string[][];
  close: () => Promise<void>;
}

function fakeRedis(): Promise<FakeRedis> {
  const data = new Map<string, string>();
  const commands: string[][] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    // The client is killed with SIGTERM at cleanup; its socket can reset while
    // this broker is still writing, and an unhandled 'error' would fail the
    // file with ECONNRESET (the same artifact CI hit on python-job.test.ts).
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const args = readCommand();
        if (args === null) return;
        commands.push(args);
        socket.write(answer(args));
      }
    });
    const readCommand = (): string[] | null => {
      const end = buffer.indexOf('\r\n');
      if (end === -1) return null;
      if (!buffer.startsWith('*')) throw new Error('fake redis: expected an array');
      const count = Number(buffer.slice(1, end));
      let offset = end + 2;
      const args: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const head = buffer.indexOf('\r\n', offset);
        if (head === -1) return null;
        const size = Number(buffer.slice(offset + 1, head));
        const start = head + 2;
        if (buffer.length < start + size + 2) return null;
        args.push(buffer.slice(start, start + size));
        offset = start + size + 2;
      }
      buffer = buffer.slice(offset);
      return args;
    };
    const answer = (args: string[]): string => {
      const [verb, key, value] = args;
      if (verb === 'PING') return '+PONG\r\n';
      if (verb === 'SET' && key !== undefined && value !== undefined) {
        data.set(key, value);
        return '+OK\r\n';
      }
      if (verb === 'GET' && key !== undefined) {
        const found = data.get(key);
        if (found === undefined) return '$-1\r\n';
        return '$' + Buffer.byteLength(found) + '\r\n' + found + '\r\n';
      }
      if (verb === 'DEL' && key !== undefined) return ':' + (data.delete(key) ? 1 : 0) + '\r\n';
      if (verb === 'EXISTS' && key !== undefined) return ':' + (data.has(key) ? 1 : 0) + '\r\n';
      return '-' + 'ERR unknown command ' + String(verb) + '\r\n';
    };
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        data,
        commands,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const STORE_SPEC = [
  'module pykv @0.1.0 {}',
  '',
  'service Vault : http {',
  '  language: python',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op put(key: string, value: string) -> { ok: boolean } {',
  '      route: "POST /v1/kv/:key"',
  '    }',
  '',
  '    public op read(key: string) -> { found: boolean, value: string } {',
  '      route: "GET /v1/kv/:key"',
  '    }',
  '',
  '    public op drop(key: string) -> { removed: boolean } {',
  '      route: "DELETE /v1/kv/:key"',
  '    }',
  '',
  '    public op peek(key: string) -> { found: boolean, raw: string } {',
  '      route: "GET /v1/raw/:key"',
  '    }',
  '  }',
  '',
  '  examples {',
  '    example stores_a_value {',
  '      when {',
  '        let w = put("answer", "42")',
  '      }',
  '      then {',
  '        w.ok == true',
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

const STORE_BODIES: Record<string, string> = {
  put: [
    'def put(input, io):',
    '    io.set(input["key"], input["value"])',
    '    return {"ok": True}',
    '',
  ].join('\n'),
  read: [
    'def read(input, io):',
    '    value = io.get(input["key"])',
    '    if value is None:',
    '        return {"found": False, "value": ""}',
    '    return {"found": io.has(input["key"]), "value": value}',
    '',
  ].join('\n'),
  drop: [
    'def drop(input, io):',
    '    return {"removed": io.delete(input["key"])}',
    '',
  ].join('\n'),
  peek: [
    'def peek(input, io):',
    '    value = io.get(input["key"])',
    '    if value is None:',
    '        return {"found": False, "raw": ""}',
    '    return {"found": True, "raw": value}',
    '',
  ].join('\n'),
};

// B108: `arcod test --url` holds a running Python service to the examples in
// its spec, the same way it already did for a Go binary; the language only
// changes who runs the process.
test('arcod test --url holds a running python service to its examples', async () => {
  const dir = await project();
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    });
    const result = await runCli(['test', dir, '--url', base, '--json']);
    assert.equal(result.code, 0);
    const report = JSON.parse(result.out.slice(result.out.indexOf('{')));
    assert.equal(report.target, 'url');
    assert.equal(report.examples.length, 1);
    assert.ok(report.examples[0].ok, String(report.examples[0].error ?? ''));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

test('language: python + uses store: kv gives bodies an arcodio facade over redis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-kv-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), STORE_SPEC, 'utf8');
  for (const [name, body] of Object.entries(STORE_BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(STORE_SPEC, 'main.arc'), dir);
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  // `del` is a Python keyword, so the effect is spelled io.delete; the key
  // layout and envelope are the Node/Go ones, not a second format.
  assert.match(facade, /def delete\(self, key\)/);
  assert.match(facade, /"msg:" \+ key/);
  assert.match(facade, /\{"b": value, "h": None\}/);
  // B124: no declared ttl is no expiry, not a silent 999 s.
  assert.match(facade, /TTL_MS = 0/);
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY main\.py arcodio\.py \.\//);

  const redis = await fakeRedis();
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), REDIS_URL: 'redis://127.0.0.1:' + redis.port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    });

    const put = await fetch(base + '/v1/kv/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: '42' }),
    });
    assert.equal(put.status, 201);
    assert.deepEqual(await put.json(), { ok: true });
    // The record the Node and Go runtimes write: the whole value in b, no hash.
    assert.equal(redis.data.get('msg:answer'), JSON.stringify({ b: '42', h: null }));
    const set = redis.commands.find((args) => args[0] === 'SET');
    assert.deepEqual(set?.slice(0, 3), ['SET', 'msg:answer', JSON.stringify({ b: '42', h: null })]);
    assert.equal(set?.length, 3, 'no ttl means the write carries no PX, not PX 0');

    const read = await fetch(base + '/v1/kv/answer');
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { found: true, value: '42' });

    const missing = await fetch(base + '/v1/kv/absent');
    assert.deepEqual(await missing.json(), { found: false, value: '' });

    // A legacy record that is not the envelope comes back as the raw string,
    // the same fallback the Node runtime makes.
    redis.data.set('msg:legacy', 'plain text');
    const legacy = await fetch(base + '/v1/raw/legacy');
    assert.deepEqual(await legacy.json(), { found: true, raw: 'plain text' });

    const drop = await fetch(base + '/v1/kv/answer', { method: 'DELETE' });
    assert.deepEqual(await drop.json(), { removed: true });
    const again = await fetch(base + '/v1/kv/answer', { method: 'DELETE' });
    assert.deepEqual(await again.json(), { removed: false });
    assert.equal(redis.data.has('msg:answer'), false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await redis.close();
  }
});

test('a Python service refuses a capability the kit does not carry', async () => {
  const spec = SPEC.replace('  language: python', '  language: python\n  uses mail: mail');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-unsupported-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await assert.rejects(
    () => buildExample(parse(spec, 'main.arc'), dir),
    (error: Error) => /language: python.*does not carry.*mail/s.test(error.message),
  );
  // B143: check names the same feature with the same words, before a build.
  const found = check(parse(spec, 'main.arc')).filter((item) => item.code === 'A115');
  assert.equal(found.length, 1);
  assert.match(found[0].message, /is language: python, but the Python kit does not carry uses mail: mail yet/);
  // The address is the clause that asks for the feature, not the header.
  const mailLine = spec.split('\n').findIndex((line) => line.includes('uses mail: mail')) + 1;
  assert.equal(found[0].range.line, mailLine);
});

// B108.6c: /healthz pings the kv store, the Node and Go contract. A service
// whose redis is gone answers 503 degraded instead of 200 ok, so a probe does
// not report a healthy service that cannot store anything.
test('python /healthz names the kv store it pinged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-health-'));
  await writeFile(join(dir, 'main.arc'), STORE_SPEC, 'utf8');
  const built = await buildExample(parse(STORE_SPEC, 'main.arc'), dir);
  const redis = await fakeRedis();
  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), REDIS_URL: 'redis://127.0.0.1:' + redis.port },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    });
    const healthy = await fetch(base + '/healthz');
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { status: 'ok', service: 'Vault', kv: 'up' });
    assert.ok(redis.commands.some((args) => args[0] === 'PING'), 'the probe really pings');

    await redis.close();
    const down = await fetch(base + '/healthz');
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { status: 'degraded', kv: 'down' });
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

// B143: a Python job is carried now: the check is clean and the build writes
// the consumer loop beside the stub body (B143.2 proves the loop live).
const JOB_SPEC = [
  'module pyjob @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  '',
  'service Py : http {',
  '  language: python',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    job fulfil(id: string) {',
  '      on: events.orders',
  '      retry: 2',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis',
  '  bind events -> redis',
  '  deploy docker',
  '}',
  '',
].join('\n');

test('a Python job is carried by check and build (B143)', async () => {
  const mod = parse(JOB_SPEC, 'main.arc');
  const found = check(mod).filter((item) => item.code === 'A115');
  assert.deepEqual(found.map((item) => item.message), []);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-job-'));
  await writeFile(join(dir, 'main.arc'), JOB_SPEC, 'utf8');
  const built = await buildExample(parse(JOB_SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.match(main, /def consume_fulfil\(\):/);
  assert.match(main, /retry = 2/);
  // No impl body: the job is stubbed by name, not dropped from the service.
  assert.match(main, /def fulfil\(input, io\):\n {4}raise ArcError\("NotImplemented"\)/);
});

test('a Python job that drives a saga is still refused by name (B143)', async () => {
  const spec = [
    'module pyjob @0.1.0 {}',
    '',
    'use capability arcod.std.queue @1',
    '',
    'service Py : http {',
    '  language: python',
    '  uses events: queue',
    '',
    '  contract {',
    '    job fulfil(id: string) {',
    '      on: events.orders',
    '      saga: checkout',
    '    }',
    '  }',
    '',
    '  saga checkout {',
    '    step mark { call: fulfil }',
    '  }',
    '}',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-job-saga-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await assert.rejects(
    () => buildExample(parse(spec, 'main.arc'), dir),
    /language: python, but the Python kit does not carry saga yet/,
  );
  const found = check(parse(spec, 'main.arc')).filter((item) => item.code === 'A115');
  assert.equal(found.length, 1);
  assert.match(found[0].message, /does not carry saga yet/);
});
