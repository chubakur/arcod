// B108.7: impl writes the body in the service's own language. A Python service
// gets impl/<op>.py with a def, no imports, and py_compile before the runner
// says ok; a JS answer is refused by shape, not silently saved under a name the
// build reads as Python. The body is then spliced by buildExample, so the test
// proves the round trip and not only the file on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { runImpl, validatePythonBody } from '../src/impl.ts';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { buildPrompts } from '../src/prompts.ts';
import { main } from '../src/cli.ts';

const SPEC = `module pydemo @0.1.0 {}

error Invalid

service Py : http {
  language: python

  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }

    public op echo(name: string) -> string {
      route: "POST /v1/echo"
      errors: Invalid
      on error Invalid: result != null
    }
  }
}

environment dev {
  deploy docker
}
`;

const GO_SPEC = `module godemo @0.1.0 {}

service Go : http {
  language: go

  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}

environment dev {}
`;

const PING = 'def ping(input, io):\n    return "pong"\n';
const ECHO = [
  'def echo(input, io):',
  '    if not input.get("name"):',
  '        raise ArcError("Invalid")',
  '    return input["name"]',
  '',
].join('\n');

interface Reply { status?: number; body: unknown }

async function mockModel(replies: Reply[]): Promise<{ endpoint: string; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { requests.push(JSON.parse(raw)); } catch { requests.push({ raw }); }
      const reply = replies.shift() ?? { body: { response: '' } };
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: 'http://127.0.0.1:' + port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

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

async function project(spec = SPEC): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-py-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  return dir;
}

test('impl writes impl/<op>.py: def, provenance, py_compile, and the build splices it', async () => {
  const model = await mockModel([
    { body: { response: 'Here:\n```python\n' + PING + '```\n' } },
    { body: { response: '```python\n' + ECHO + '```\n' } },
  ]);
  try {
    const dir = await project();
    const mod = parse(SPEC, 'main.arc');
    const { results } = await runImpl(mod, dir, { endpoint: model.endpoint, cache: false });
    const byOp = new Map(results.map((item) => [item.op, item.ok]));
    assert.deepEqual([...byOp], [['ping', true], ['echo', true]]);

    const ping = await readFile(join(dir, 'impl', 'ping.py'), 'utf8');
    assert.match(ping, /^# @arcod generated: op ping · prompt [0-9a-f]{12} · model /);
    assert.match(ping, /^def ping\(input, io\):/m);

    // The runner runs py_compile before reporting ok; repeat it here so a
    // template that saves an invalid file cannot pass through the cache path.
    const syntax = spawnSync('python3', ['-m', 'py_compile', join(dir, 'impl', 'ping.py')], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    const sent = model.requests[0];
    assert.match(sent.system, /one Python function/);
    assert.match(sent.system, /raise ArcError/);
    const echoed = model.requests[1];
    assert.match(echoed.prompt, /def echo\(input, io\)/);
    assert.match(echoed.prompt, /raise ArcError\("Invalid"\)/);
    assert.doesNotMatch(echoed.prompt, /\{ result:/, 'a python prompt does not teach a JS envelope');
    assert.match(sent.system, /one python code block/);

    const built = await buildExample(mod, dir);
    const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
    assert.match(main, /def ping\(input, io\):\n    return "pong"/);
    assert.match(main, /raise ArcError\("Invalid"\)/);
    assert.doesNotMatch(main, /def ping\(input, io\):\n    raise ArcError\("NotImplemented"\)/);
  } finally {
    await model.close();
  }
});

test('arcod impl writes the python body end to end, not only inside runImpl', async () => {
  const model = await mockModel([
    { body: { response: '```python\n' + PING + '```' } },
    { body: { response: '```python\n' + ECHO + '```' } },
  ]);
  try {
    const dir = await project();
    const file = join(dir, 'main.arc');
    const out: string[] = [];
    const realLog = console.log;
    const realError = console.error;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    console.error = () => {};
    try {
      await main(['impl', file, '--endpoint', model.endpoint, '--no-cache']);
      assert.equal(Number(process.exitCode ?? 0), 0, out.join('\n'));
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exitCode = before;
    }
    assert.match(out.join('\n'), /impl: 2\/2 bodies/);
    assert.match(await readFile(join(dir, 'impl', 'echo.py'), 'utf8'), /raise ArcError\("Invalid"\)/);
  } finally {
    await model.close();
  }
});

test('a body written by impl is served by the generated python service', async () => {
  const model = await mockModel([
    { body: { response: '```python\n' + PING + '```' } },
    { body: { response: '```python\n' + ECHO + '```' } },
  ]);
  try {
    const dir = await project();
    const mod = parse(SPEC, 'main.arc');
    const { results } = await runImpl(mod, dir, { endpoint: model.endpoint, cache: false });
    assert.ok(results.every((item) => item.ok), JSON.stringify(results));
    const built = await buildExample(mod, dir);
    const port = await freePort();
    const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: { ...process.env, PORT: String(port) },
      stdio: 'ignore',
    });
    try {
      await waitFor('the generated service', async () => {
        try {
          const probe = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(1000) });
          return probe.status === 200;
        } catch {
          return false;
        }
      });
      const ping = await fetch('http://127.0.0.1:' + port + '/v1/ping');
      assert.equal(ping.status, 200);
      assert.match(await ping.text(), /pong/);
      const echo = await fetch('http://127.0.0.1:' + port + '/v1/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'ada' }),
      });
      // A create-shaped operation answers 201; the contract decides, not the body.
      assert.equal(echo.status, 201);
      assert.match(await echo.text(), /ada/);
    } finally {
      child.kill();
    }
  } finally {
    await model.close();
  }
});

test('the full prompt for a python service asks for a def and a python fence', () => {
  const set = buildPrompts(parse(SPEC, 'main.arc'), { format: 'full' });
  const ping = set.tasks.find((task) => task.op === 'ping')!;
  assert.equal(ping.file, 'impl/ping.py');
  assert.match(ping.prompt, /def ping\(input, io\):/);
  assert.match(ping.prompt, /No imports: main\.py already imports json, os, re and sys/);
  assert.match(ping.prompt, /Reply with exactly one ```python block/);
  assert.doesNotMatch(ping.prompt, /export async function/);
  const echo = set.tasks.find((task) => task.op === 'echo')!;
  assert.match(echo.prompt, /raise ArcError\("Invalid"\)/);
});

test('a python prompt speaks arcodio names (get/set/delete), not the Node io', () => {
  const KV = `module pykv @0.1.0 {}

type KeyId = uuid

service Vault : http {
  language: python
  uses store: kv

  contract {
    public op read(id: KeyId) -> { found: boolean, value: string } {
      route: "GET /v1/kv/:id"
      effects: store.get, store.has
    }

    public op drop(id: KeyId) -> { removed: boolean } {
      route: "DELETE /v1/kv/:id"
      effects: store.del
    }
  }
}

environment dev {
  deploy docker
}
`;
  const tasks = buildPrompts(parse(KV, 'main.arc')).tasks;
  const read = tasks.find((task) => task.op === 'read')!;
  assert.match(read.prompt, /io \(arcodio facade, sync methods\): get\(id\) -> record \| null; has\(id\) -> bool/);
  const drop = tasks.find((task) => task.op === 'drop')!;
  assert.match(drop.prompt, /delete\(id\) -> bool/);
  const all = tasks.map((task) => task.prompt).join('\n');
  assert.doesNotMatch(all, /\bload\(|\bsave\(|\bdel\(id/);
  assert.doesNotMatch(all, /await them/);
});

test('a JS body is refused for a Python service instead of saved as .py', async () => {
  const model = await mockModel([
    { body: { response: '```js\nexport async function ping(input, io) {\n  return "pong";\n}\n```\n' } },
    { body: { response: '```python\n' + ECHO + '```\n' } },
  ]);
  try {
    const dir = await project();
    const { results } = await runImpl(parse(SPEC, 'main.arc'), dir, { endpoint: model.endpoint, cache: false });
    const ping = results.find((item) => item.op === 'ping');
    assert.equal(ping?.ok, false);
    assert.match(ping?.error ?? '', /js block, not python/);
    await assert.rejects(readFile(join(dir, 'impl', 'ping.py'), 'utf8'));
  } finally {
    await model.close();
  }
});

test('validatePythonBody names the escape it refuses', () => {
  // B202: os is outside the stdlib allow-list; a listed module is spliced by
  // the build and accepted here.
  assert.match(validatePythonBody('import os\ndef ping(input, io):\n    return 1\n', 'ping') ?? '', /may not import os \(line 1\)/);
  assert.equal(validatePythonBody('import hashlib\ndef ping(input, io):\n    return hashlib.sha256(b"x").hexdigest()\n', 'ping'), null);
  assert.match(validatePythonBody('def ping(input, io):\n    return os.environ["X"]\n', 'ping') ?? '', /environment/);
  assert.match(validatePythonBody('def ping(input, io):\n    return socket.gethostname()\n', 'ping') ?? '', /raw network/);
  assert.match(validatePythonBody('def ping(input, io):\n    open("/etc/passwd").read()\n', 'ping') ?? '', /filesystem/);
  assert.equal(validatePythonBody('def ping(input, io):\n    return "pong"\n', 'ping'), null);
});

test('a go body is skipped by name: impl has no Go body template', async () => {
  // B306: a go service no longer stops the run; its tasks are reported as
  // skipped and no .mjs is written under a go label.
  const dir = await project(GO_SPEC);
  const { results } = await runImpl(parse(GO_SPEC, 'main.arc'), dir, { endpoint: 'http://127.0.0.1:1', cache: false });
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].skipped, 'go body is hand-written');
  assert.equal(results[0].file, '', 'a skipped go op names no file');
  assert.deepEqual(await readdir(join(dir, 'impl')), [], 'nothing is written for a go op');
});

// B108.8: a Python service whose store is sql is told about the arcodsql
// client, not the kv facade. Saying "io.set wraps the payload as { b, h }"
// would teach the model a method this build does not emit.
test('a python sql prompt names the record surface, not the kv facade', () => {
  const SQL = [
    'module pysql @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Task = {',
    '  id: string,',
    '  title: string',
    '}',
    '',
    'service Board : http {',
    '  language: python',
    '  uses store: sql',
    '',
    '  contract {',
    '    public op create(title: string) -> { id: string } {',
    '      route: "POST /v1/tasks"',
    '      effects: store.insert',
    '    }',
    '',
    '    public op read(id: string) -> { title: string } {',
    '      route: "GET /v1/tasks/:id"',
    '      effects: store.fetch',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  deploy docker',
    '}',
    '',
  ].join('\n');
  const tasks = buildPrompts(parse(SQL, 'main.arc')).tasks;
  const create = tasks.find((task) => task.op === 'create')!;
  assert.ok(create.prompt.includes('io (arcodsql client, sync methods): insert(entity, record)'));
  const read = tasks.find((task) => task.op === 'read')!;
  assert.ok(read.prompt.includes('fetch(entity, id)'));
  const all = tasks.map((task) => task.prompt).join('\n');
  assert.ok(!/arcodio|stored value = the payload|await them/.test(all));
});
