// B392 slice: a Go service carries wildcard and ANY routes, matching the
// Node and Python semantics: exact routes win, /prefix/* covers the prefix and
// any deeper path, and ANY answers every method (ServeMux patterns). A body
// reads the request and the wildcard suffix through io.Request().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module gwild @0.1.0 {}',
  'service Gw : http {',
  '  language: go',
  '  contract {',
  '    public op exact() -> string { route: "GET /v1/exact" }',
  '    public op catchall() -> string { route: "ANY /v1/*" }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const OPS = [
  'func opExact(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treturn "exact", nil',
  '}',
  '',
  'func opCatchall(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treq := io.Request()',
  '\tif req == nil {',
  '\t\treturn "no-request", nil',
  '\t}',
  '\treturn map[string]any{',
  '\t\t"method": req.Method,',
  '\t\t"path": req.Path,',
  '\t\t"suffix": req.Suffix,',
  '\t\t"key": req.Headers["x-key"],',
  '\t\t"q": req.Query["q"],',
  '\t}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

test('B392: Go wildcard/ANY routes pass check and route like Node', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A129'), [], 'go carries wildcard/ANY');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gowild-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'gwild');
  const compile = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(compile.status, 0, compile.stderr + compile.stdout);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child: ReturnType<typeof spawn> | null = null;
  let log = '';
  try {
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + log);
    const ask = async (method: string, path: string, headers: Record<string, string> = {}) => {
      const response = await fetch(base + path, { method, headers });
      const text = await response.text();
      let body: any = text;
      try { body = JSON.parse(text); } catch (ignored) {}
      return { status: response.status, body };
    };
    assert.deepEqual(await ask('GET', '/v1/exact'), { status: 200, body: 'exact' }, 'exact route wins');
    assert.deepEqual(await ask('GET', '/v1/deep/more?q=1', { 'x-key': 'k' }), {
      status: 200,
      body: { method: 'GET', path: '/v1/deep/more', suffix: '/deep/more', key: 'k', q: '1' },
    }, 'wildcard covers deeper path and exposes suffix, query and headers');
    assert.deepEqual(await ask('POST', '/v1/deep'), {
      status: 200,
      body: { method: 'POST', path: '/v1/deep', suffix: '/deep', key: '', q: '' },
    }, 'ANY accepts POST');
    assert.deepEqual(await ask('DELETE', '/v1/deep'), {
      status: 200,
      body: { method: 'DELETE', path: '/v1/deep', suffix: '/deep', key: '', q: '' },
    }, 'ANY accepts DELETE');
    assert.deepEqual(await ask('GET', '/v1'), {
      status: 200,
      body: { method: 'GET', path: '/v1', suffix: '/', key: '', q: '' },
    }, 'wildcard covers its prefix');
    assert.deepEqual(await ask('POST', '/v1/exact'), {
      status: 200,
      body: { method: 'POST', path: '/v1/exact', suffix: '/exact', key: '', q: '' },
    }, 'a method mismatch falls to ANY wildcard');
    assert.equal((await ask('GET', '/v1x')).status, 404, 'the prefix is matched on a segment boundary');
  } finally {
    if (child) child.kill('SIGTERM');
  }
});

test('B392: a root Go wildcard captures the suffix and leaves healthz exact', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const spec = [
    'module groot @0.1.0 {}',
    'service Root : http {',
    '  language: go',
    '  contract {',
    '    public op catchall() -> string { route: "ANY /*" }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const ops = [
    'func opCatchall(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\treq := io.Request()',
    '\treturn map[string]any{"path": req.Path, "suffix": req.Suffix}, nil',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await mkdtemp(join(tmpdir(), 'arcod-goroot-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), ops, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'groot');
  const compile = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(compile.status, 0, compile.stderr + compile.stdout);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child: ReturnType<typeof spawn> | null = null;
  let log = '';
  try {
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + log);
    const deep = await fetch(base + '/a/b');
    assert.deepEqual(await deep.json(), { path: '/a/b', suffix: '/a/b' }, 'root wildcard keeps the whole path as suffix');
    const root = await fetch(base + '/');
    assert.deepEqual(await root.json(), { path: '/', suffix: '/' }, 'the root itself keeps the slash');
    const health = await fetch(base + '/healthz');
    assert.deepEqual(await health.json(), { status: 'ok', service: 'Root' }, 'healthz stays the exact probe');
  } finally {
    if (child) child.kill('SIGTERM');
  }
});

test('B392: an exact base route wins over the wildcard subtree and a param route keeps its capture', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const spec = [
    'module gbase @0.1.0 {}',
    'service Base : http {',
    '  language: go',
    '  contract {',
    '    public op base() -> string { route: "ANY /v1" }',
    '    public op catchall() -> string { route: "ANY /v1/*" }',
    '    public op item(id: string) -> string { route: "GET /v1/items/:id" }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const ops = [
    'func opBase(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\treturn "base", nil',
    '}',
    'func opCatchall(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\treturn "catch:" + io.Request().Suffix, nil',
    '}',
    'func opItem(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\treturn "item:" + fmt.Sprint(in["id"]), nil',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gobase-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), ops, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'gbase');
  const compile = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(compile.status, 0, compile.stderr + compile.stdout);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child: ReturnType<typeof spawn> | null = null;
  let log = '';
  try {
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + log);
    const ask = async (method: string, path: string) => {
      const response = await fetch(base + path, { method });
      return { status: response.status, text: (await response.text()).trim() };
    };
    assert.deepEqual(await ask('GET', '/v1'), { status: 200, text: '"base"' }, 'exact base route wins');
    assert.deepEqual(await ask('POST', '/v1'), { status: 200, text: '"base"' }, 'ANY exact base is still exact');
    assert.deepEqual(await ask('POST', '/v1/x'), { status: 200, text: '"catch:/x"' }, 'wildcard subtree is separate');
    assert.deepEqual(await ask('GET', '/v1/items/7'), { status: 200, text: '"item:7"' }, 'param route beats the wildcard');
    assert.deepEqual(await ask('GET', '/v1/items'), { status: 200, text: '"catch:/items"' }, 'the wildcard still answers a shorter path');
  } finally {
    if (child) child.kill('SIGTERM');
  }
});
