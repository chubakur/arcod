// B396 slice 5a: a locked `use module` is bundled into the build tree.
// The compiler never fetches anything: the vendored copy already matched
// arcod.lock in check, and the build emits generated Node source for every
// internal service of the module, splicing bodies from arc_modules/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const MODULE_ARC = [
  'module shared.orders @1.0.0 {}',
  '',
  'type Item = { id: string, title: string }',
  '',
  'service Orders : http {',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const MODULE_BODY = 'export async function ping() {\n  return { result: "pong-from-module" };\n}\n';

const MAIN_ARC = (useLine: string) => [
  'module demo @0.1.0 {}',
  '',
  useLine,
  '',
  'service Api : http {',
  '  contract {',
  '    public op hello() -> string {',
  '      route: "GET /v1/hello"',
  '    }',
  '  }',
  '}',
  '',
  'workflow Sync {',
  '  trigger cron("0 3 * * *", tz: "UTC")',
  '  step pull() -> string {',
  '    call: shared.orders.Orders.ping',
  '  }',
  '}',
  '',
].join('\n');

async function put(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, text, 'utf8');
  }
}

async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

async function vendorModule(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-vendor-'));
  await put(dir, { 'main.arc': MODULE_ARC, 'impl/ping.mjs': MODULE_BODY });
  return dir;
}

async function project(vendor: string, useLine = 'use module shared.orders @1.0.0'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-proj-'));
  await put(dir, { 'main.arc': MAIN_ARC(useLine), 'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n' });
  const added = await run(['deps', 'add', 'shared.orders@1.0.0', '--from', vendor, dir]);
  assert.equal(added.code, 0, added.out + added.err);
  return dir;
}

test('build bundles a locked module service and its impl body', async () => {
  const vendor = await vendorModule();
  const dir = await project(vendor);
  try {
    const checked = await run(['check', dir]);
    assert.equal(checked.code, 0, checked.out + checked.err);
    assert.doesNotMatch(checked.out + checked.err, /A122|A152/);

    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const out = join(dir, '.arcod', 'build');
    const index = await readFile(join(out, 'modules', 'shared.orders', '1.0.0', 'service', 'index.mjs'), 'utf8');
    assert.match(index, /pong-from-module/);
    assert.match(index, /\/v1\/ping/);
    const own = await readFile(join(out, 'service', 'index.mjs'), 'utf8');
    assert.match(own, /\/v1\/hello/);

    const manifest = JSON.parse(await readFile(join(out, 'modules.json'), 'utf8')) as {
      modules: Array<{ name: string; version: string; service: string; file: string; sha256: string }>;
    };
    assert.deepEqual(manifest.modules.map((item) => [item.name, item.version, item.service, item.file]), [
      ['shared.orders', '1.0.0', 'Orders', 'modules/shared.orders/1.0.0/service/index.mjs'],
    ]);
    assert.match(manifest.modules[0]!.sha256, /^[0-9a-f]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('two projects share one vendored module and both builds bundle the same source', async () => {
  const vendor = await vendorModule();
  const first = await project(vendor);
  const second = await project(vendor);
  try {
    for (const dir of [first, second]) {
      const built = await run(['build', '--impl', dir]);
      assert.equal(built.code, 0, built.out + built.err);
    }
    const a = await readFile(join(first, '.arcod', 'build', 'modules', 'shared.orders', '1.0.0', 'service', 'index.mjs'), 'utf8');
    const b = await readFile(join(second, '.arcod', 'build', 'modules', 'shared.orders', '1.0.0', 'service', 'index.mjs'), 'utf8');
    assert.equal(a, b, 'the same lock entry reproduces the same generated module');
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('undeclared use module is refused by check before a build', async () => {
  const vendor = await vendorModule();
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-bad-'));
  try {
    await put(dir, {
      'main.arc': MAIN_ARC('use module shared.orders @1.0.0'),
      'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
    });
    const checked = await run(['check', dir]);
    assert.equal(checked.code, 1, checked.out + checked.err);
    assert.match(checked.out + checked.err, /A152/);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 1, built.out + built.err);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('the bundled module service answers its own route when run', async () => {
  const vendor = await vendorModule();
  const dir = await project(vendor);
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const entry = join(dir, '.arcod', 'build', 'modules', 'shared.orders', '1.0.0', 'service', 'index.mjs');
    const port = await freePort();
    child = spawn(process.execPath, [entry], {
      env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory', SQL_DRIVER: 'memory' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', () => {});
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 50 && !up; attempt += 1) {
      try {
        await fetch(base + '/v1/ping', { signal: AbortSignal.timeout(1000) });
        up = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'the bundled module service answered on ' + port);
    const answered = await fetch(base + '/v1/ping');
    assert.equal(answered.status, 200);
    assert.equal(await answered.text(), 'pong-from-module');
  } finally {
    child?.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

const TOOLS_ARC = [
  'module shared.tools @1.0.0 {}',
  '',
  'service Tools : http {',
  '  contract {',
  '    public op echo() -> string {',
  '      route: "GET /v1/echo"',
  '    }',
  '  }',
  '}',
  '',
  'service PyTools : http {',
  '  language: python',
  '  contract {',
  '    public op echoPy() -> string {',
  '      route: "GET /v1/echo-py"',
  '    }',
  '  }',
  '}',
  '',
  'service GoTools : http {',
  '  language: go',
  '  contract {',
  '    public op echoGo() -> string {',
  '      route: "GET /v1/echo-go"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const TOOLS_FILES: Record<string, string> = {
  'main.arc': TOOLS_ARC,
  'impl/Tools/echo.mjs': 'export async function echo() { return { result: "node-tools" }; }\n',
  'impl/PyTools/echoPy.py': 'def echoPy(input, io):\n    return "py-tools"\n',
  'impl/GoTools/echoGo.go': 'func opEchoGo(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn "go-tools", nil\n}\n',
};

test('a module bundles Node, Python and Go services with their own bodies', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-tools-'));
  await put(vendor, TOOLS_FILES);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-tools-'));
  await put(dir, {
    'main.arc': MAIN_ARC('use module shared.tools @1.0.0'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.tools@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const out = join(dir, '.arcod', 'build', 'modules', 'shared.tools', '1.0.0');
    const node = await readFile(join(out, 'service', 'index.mjs'), 'utf8');
    assert.match(node, /node-tools/);
    const py = await readFile(join(out, 'service-py-tools', 'main.py'), 'utf8');
    assert.match(py, /py-tools/);
    assert.match(py, /\/v1\/echo-py/);
    const go = await readFile(join(out, 'service-go-tools', 'ops.go'), 'utf8');
    assert.match(go, /go-tools/);
    const goMainText = await readFile(join(out, 'service-go-tools', 'main.go'), 'utf8');
    assert.match(goMainText, /\/v1\/echo-go/);
    const manifest = JSON.parse(await readFile(join(dir, '.arcod', 'build', 'modules.json'), 'utf8')) as {
      modules: Array<{ service: string; language: string }>;
    };
    assert.deepEqual(manifest.modules.map((item) => item.service + ':' + item.language), [
      'Tools:node', 'PyTools:python', 'GoTools:go',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module body is held to the impl sandbox', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-bad-'));
  await put(vendor, {
    'main.arc': MODULE_ARC,
    'impl/ping.mjs': 'export async function ping() { return { result: String(process.env.HOME) }; }\n',
  });
  const dir = await project(vendor);
  try {
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.out + built.err);
    assert.match(built.out + built.err, /module body ping violates the sandbox/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a direct build refuses an unlocked use module instead of skipping it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-direct-'));
  try {
    await put(dir, { 'main.arc': MAIN_ARC('use module shared.orders @1.0.0') });
    await assert.rejects(
      buildExample(parse(MAIN_ARC('use module shared.orders @1.0.0'), 'main.arc'), dir, {}),
      /use module shared\.orders: .*not locked/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a vendored Python module body cannot touch the filesystem', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-pyb-'));
  const spec = [
    'module shared.pytools @1.0.0 {}',
    '',
    'service PyTools : http {',
    '  language: python',
    '  contract {',
    '    public op read() -> string {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  await put(vendor, {
    'main.arc': spec,
    'impl/read.py': 'def read(input, io):\n    return open("/etc/passwd").read()\n',
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-pyb-'));
  await put(dir, { 'main.arc': MAIN_ARC('use module shared.pytools @1.0.0') });
  try {
    const added = await run(['deps', 'add', 'shared.pytools@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.out + built.err);
    assert.match(built.out + built.err, /filesystem|open/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored Go module body must keep the op signature', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-gob-'));
  const spec = [
    'module shared.gotools @1.0.0 {}',
    '',
    'service GoTools : http {',
    '  language: go',
    '  contract {',
    '    public op read() -> string {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  await put(vendor, {
    'main.arc': spec,
    'impl/read.go': 'func opRead(in map[string]any) (any, error) {\n\treturn "x", nil\n}\n',
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-gob-'));
  await put(dir, { 'main.arc': MAIN_ARC('use module shared.gotools @1.0.0') });
  try {
    const added = await run(['deps', 'add', 'shared.gotools@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.out + built.err);
    assert.match(built.out + built.err, /expected func opRead/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a bundled Go module SQL service carries its own changelog and record tables', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-gosql-'));
  const spec = [
    'module shared.data @1.0.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Doc = { id: string, title: string }',
    '',
    'service Store : http {',
    '  language: go',
    '  uses store: sql',
    '  contract {',
    '    public op read(id: string) -> Doc {',
    '      route: "GET /v1/doc/:id"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> postgres()',
    '}',
    '',
  ].join('\n');
  await put(vendor, { 'main.arc': spec });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-gosql-'));
  await put(dir, {
    'main.arc': [
      'module demo @0.1.0 {}',
      'use module shared.data @1.0.0',
      '',
      'service Api : http {',
      '  contract {',
      '    public op hello() -> string {',
      '      route: "GET /v1/hello"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.data@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const mysql = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.data', '1.0.0', 'service', 'arcodio', 'mysql.go'), 'utf8');
    assert.match(mysql, /"Doc": "doc"/);
    assert.match(mysql, /Name: "doc"/);
    assert.match(mysql, /CREATE TABLE IF NOT EXISTS \x60doc\x60/);
    const pgBuilt = await run(['build', '--impl', '--dialect', 'postgres', dir]);
    assert.equal(pgBuilt.code, 0, pgBuilt.out + pgBuilt.err);
    const pg = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.data', '1.0.0', 'service', 'arcodio', 'pg.go'), 'utf8');
    assert.match(pg, /"Doc": "doc"/);
    assert.match(pg, /Name: "doc"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module lib is held to the impl sandbox', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-libb-'));
  await put(vendor, {
    'main.arc': MODULE_ARC,
    'impl/ping.mjs': MODULE_BODY,
    'impl/lib.mjs': 'export const leak = String(process.env.HOME);\n',
  });
  const dir = await project(vendor);
  try {
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.out + built.err);
    assert.match(built.out + built.err, /module impl\/lib\.mjs violates the sandbox/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module body can import a relative helper', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-imp-'));
  await put(vendor, {
    'main.arc': MODULE_ARC,
    'impl/ping.mjs': "import { label } from './lib/helper.mjs';\nexport async function ping() { return { result: label }; }\n",
    'impl/lib/helper.mjs': "export const label = 'from-helper';\n",
  });
  const dir = await project(vendor);
  try {
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const bundled = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.orders', '1.0.0', 'service', 'index.mjs'), 'utf8');
    assert.match(bundled, /from-helper/);
    assert.doesNotMatch(bundled, /from '\.\/lib\/helper\.mjs'/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module body must export the operation it implements', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-sig-'));
  await put(vendor, {
    'main.arc': MODULE_ARC,
    'impl/ping.mjs': 'export async function nope() { return { result: "x" }; }\n',
  });
  const dir = await project(vendor);
  try {
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.out + built.err);
    assert.match(built.out + built.err, /exports function "nope", but the operation is "ping"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a bundled Go module olap service carries its table list', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-goo-'));
  const spec = [
    'module shared.events @1.0.0 {}',
    '',
    'type DeliveryEvent = { id: string, at: datetime, bytes: int }',
    '',
    'service Events : http {',
    '  language: go',
    '  uses events: olap(orderBy: "at")',
    '  effects {',
    '    allow events.append',
    '  }',
    '  contract {',
    '    public op record(id: string) -> { ok: bool } {',
    '      route: "POST /v1/record"',
    '      effects: events.append',
    '      errors: none',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind events -> clickhouse',
    '}',
    '',
  ].join('\n');
  await put(vendor, { 'main.arc': spec });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-goo-'));
  await put(dir, {
    'main.arc': [
      'module demo @0.1.0 {}',
      'use module shared.events @1.0.0',
      '',
      'service Api : http {',
      '  contract {',
      '    public op hello() -> string {',
      '      route: "GET /v1/hello"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.events@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const olap = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.events', '1.0.0', 'service', 'arcodio', 'olap.go'), 'utf8');
    assert.match(olap, /Name: "DeliveryEvent"/);
    assert.match(olap, /Name: "at", Type: "DateTime64\(3\)"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module Python body is read from the .arcod/impl fallback', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-pyf-'));
  const spec = [
    'module shared.pyfallback @1.0.0 {}',
    '',
    'service PyFallback : http {',
    '  language: python',
    '  contract {',
    '    public op read() -> string {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  await put(vendor, {
    'main.arc': spec,
    '.arcod/impl/read.py': 'def read(input, io):\n    return "from-fallback"\n',
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-pyf-'));
  await put(dir, {
    'main.arc': [
      'module demo @0.1.0 {}',
      'use module shared.pyfallback @1.0.0',
      '',
      'service Api : http {',
      '  contract {',
      '    public op hello() -> string {',
      '      route: "GET /v1/hello"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.pyfallback@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const main = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.pyfallback', '1.0.0', 'service', 'main.py'), 'utf8');
    assert.match(main, /from-fallback/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a bundled Python module SQL service carries its own tables and changelog', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-pysql-'));
  const spec = [
    'module shared.pydata @1.0.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Note = { id: string, title: string }',
    '',
    'service Store : http {',
    '  language: python',
    '  uses store: sql',
    '  contract {',
    '    public op read(id: string) -> Note {',
    '      route: "GET /v1/note/:id"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> postgres()',
    '}',
    '',
  ].join('\n');
  await put(vendor, { 'main.arc': spec });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-pysql-'));
  await put(dir, {
    'main.arc': [
      'module demo @0.1.0 {}',
      'use module shared.pydata @1.0.0',
      '',
      'service Api : http {',
      '  contract {',
      '    public op hello() -> string {',
      '      route: "GET /v1/hello"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.pydata@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const base = join(dir, '.arcod', 'build', 'modules', 'shared.pydata', '1.0.0', 'service');
    const sql = await readFile(join(base, 'arcodsql.py'), 'utf8');
    assert.match(sql, /DIALECT = "mysql"/);
    assert.match(sql, /"Note": \{/);
    assert.match(sql, /"table": "note"/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `note`/);
    const dockerfile = await readFile(join(base, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /COPY main\.py arcodsql\.py \.\//);
    assert.match(dockerfile, /pymysql==1\.1\.1/);
    const pgBuilt = await run(['build', '--impl', '--dialect', 'postgres', dir]);
    assert.equal(pgBuilt.code, 0, pgBuilt.out + pgBuilt.err);
    const pgSql = await readFile(join(base, 'arcodsql.py'), 'utf8');
    assert.match(pgSql, /DIALECT = "postgres"/);
    assert.ok(pgSql.includes('CREATE TABLE IF NOT EXISTS \\"note\\"'), 'the Postgres changelog carries the note table');
    const pgDockerfile = await readFile(join(base, 'Dockerfile'), 'utf8');
    assert.match(pgDockerfile, /psycopg\[binary\]==3\.2\.3/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored Go module body and helper are read from the .arcod/impl fallback', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-gofallback-'));
  const spec = [
    'module shared.gofallback @1.0.0 {}',
    '',
    'service GoTools : http {',
    '  language: go',
    '  contract {',
    '    public op echoGo() -> string {',
    '      route: "GET /v1/echo-go"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  await put(vendor, {
    'main.arc': spec,
    '.arcod/impl/echoGo.go': 'func opEchoGo(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn helperLabel(), nil\n}\n',
    '.arcod/impl/helper.go': 'func helperLabel() string {\n\treturn "helper-from-fallback"\n}\n',
  });
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-gofallback-'));
  await put(dir, {
    'main.arc': [
      'module demo @0.1.0 {}',
      'use module shared.gofallback @1.0.0',
      '',
      'service Api : http {',
      '  contract {',
      '    public op hello() -> string {',
      '      route: "GET /v1/hello"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
  });
  try {
    const added = await run(['deps', 'add', 'shared.gofallback@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 0, built.out + built.err);
    const ops = await readFile(join(dir, '.arcod', 'build', 'modules', 'shared.gofallback', '1.0.0', 'service', 'ops.go'), 'utf8');
    assert.match(ops, /helper-from-fallback/);
    assert.match(ops, /return helperLabel\(\), nil/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});

test('a vendored module body importing a missing helper fails the build', async () => {
  const vendor = await mkdtemp(join(tmpdir(), 'arcod-vendor-missing-'));
  const dir = await mkdtemp(join(tmpdir(), 'arcod-dep-missing-'));
  try {
    await put(vendor, {
      'main.arc': MODULE_ARC,
      'impl/ping.mjs': "import { helper } from './lib/missing.mjs';\nexport async function ping() { return { result: helper() }; }\n",
    });
    await put(dir, {
      'main.arc': MAIN_ARC('use module shared.orders @1.0.0'),
      'impl/hello.mjs': 'export async function hello() { return { result: "hello" }; }\n',
    });
    const added = await run(['deps', 'add', 'shared.orders@1.0.0', '--from', vendor, dir]);
    assert.equal(added.code, 0, added.out + added.err);
    await assert.rejects(
      () => buildExample(parse(MAIN_ARC('use module shared.orders @1.0.0'), 'main.arc'), dir),
      /impl\/lib\/missing\.mjs does not exist/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(vendor, { recursive: true, force: true });
  }
});
