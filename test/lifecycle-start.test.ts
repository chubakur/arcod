// B271: a job with `every:` is owned by the runtime. A fresh process runs it
// once on boot and then on the interval; a restart starts the chain again
// without any external HTTP call, and one timer per job means the restart does
// not double-tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';
import { drainStderr } from './child.ts';

const SPEC = [
  'module lifecycle @0.1.0 {}',
  '',
  'service Ticker : http {',
  '  contract {',
  '    public op count() -> { count: int } {',
  '      route: "GET /v1/count"',
  '    }',
  '    job tick() {',
  '      every: 500ms',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const TICK = [
  'export async function tick(input, io) {',
  '  globalThis.__ticks = Number(globalThis.__ticks || 0) + 1;',
  '  return {};',
  '}',
  '',
].join(String.fromCharCode(10));

const COUNT = [
  'export async function count(input, io) {',
  '  return { count: Number(globalThis.__ticks || 0) };',
  '}',
  '',
].join(String.fromCharCode(10));

async function startService(entry: string, port: number, interpreter: string | null = process.execPath) {
  const options = {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
  };
  const child = interpreter === null ? spawn(entry, [], options) : spawn(interpreter, [entry], options);
  const stderrTail = drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      if ((await fetch(base + '/v1/count', { signal: AbortSignal.timeout(1000) })).ok) return { child, base, stderrTail };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGKILL');
  throw new Error('the service did not start\n' + stderrTail());
}

async function ticks(base: string): Promise<number> {
  return Number((await (await fetch(base + '/v1/count')).json()).count);
}

async function waitTicks(base: string, wanted: number, child: ReturnType<typeof spawn>, stderrTail: () => string): Promise<number> {
  let value = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    value = await ticks(base);
    if (value >= wanted) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('wanted ' + wanted + ' ticks, saw ' + value + '\n' + stderrTail());
}

async function stop(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

test('a scheduled job runs on boot and after a restart without external HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-lifecycle-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'tick.mjs'), TICK, 'utf8');
  await writeFile(join(dir, 'impl', 'count.mjs'), COUNT, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), join(dir, 'out'), { implDir: join(dir, 'impl') });
  const entry = join(built.dir, 'service', 'index.mjs');
  const port = await freePort();

  const first = await startService(entry, port);
  try {
    const booted = await waitTicks(first.base, 1, first.child, first.stderrTail);
    assert.equal(booted, 1, 'the boot tick runs once, not twice');
    await new Promise((resolve) => setTimeout(resolve, 650));
    const later = await ticks(first.base);
    assert.ok(later >= 2, 'the interval runs again, saw ' + later);
    assert.ok(later <= 3, 'one timer, not a duplicate burst, saw ' + later);
  } finally {
    await stop(first.child);
  }

  const second = await startService(entry, port);
  try {
    const restarted = await waitTicks(second.base, 1, second.child, second.stderrTail);
    assert.equal(restarted, 1, 'a restarted service starts its chain with one tick');
  } finally {
    await stop(second.child);
  }
});

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const PY_SPEC = [
  'module lifecyclepy @0.1.0 {}',
  'service TickerPy : http {',
  '  language: python',
  '  contract {',
  '    public op count() -> { count: int } {',
  '      route: "GET /v1/count"',
  '    }',
  '    job tick() {',
  '      every: 500ms',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const PY_TICK = [
  'TICKS = 0',
  '',
  'def tick(input, io):',
  '    global TICKS',
  '    TICKS += 1',
  '    return {}',
  '',
].join(String.fromCharCode(10));

const PY_COUNT = [
  'def count(input, io):',
  '    return {"count": TICKS}',
  '',
].join(String.fromCharCode(10));

test('a python scheduled job runs on boot and restarts', { skip: hasPython ? false : 'no python3 on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-lifecycle-py-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), PY_SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'tick.py'), PY_TICK, 'utf8');
  await writeFile(join(dir, 'impl', 'count.py'), PY_COUNT, 'utf8');
  const built = await buildExample(parse(PY_SPEC, 'main.arc'), dir);
  const entry = join(built.dir, 'service', 'main.py');
  const port = await freePort();
  const first = await startService(entry, port, 'python3');
  try {
    const booted = await waitTicks(first.base, 1, first.child, first.stderrTail);
    assert.equal(booted, 1, 'the python boot tick runs once');
    await new Promise((resolve) => setTimeout(resolve, 650));
    const later = await ticks(first.base);
    assert.ok(later >= 2, 'the python interval runs again, saw ' + later);
  } finally {
    await stop(first.child);
  }
  const second = await startService(entry, port, 'python3');
  try {
    const restarted = await waitTicks(second.base, 1, second.child, second.stderrTail);
    assert.equal(restarted, 1, 'a restarted python service starts its chain');
  } finally {
    await stop(second.child);
  }
});

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const GO_SPEC = [
  'module lifecyclego @0.1.0 {}',
  'service TickerGo : http {',
  '  language: go',
  '  contract {',
  '    public op count() -> { count: int } {',
  '      route: "GET /v1/count"',
  '    }',
  '    job tick() {',
  '      every: 500ms',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const GO_TICK = [
  'var ticks int',
  '',
  'func opTick(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '  ticks++',
  '  return nil, nil',
  '}',
  '',
].join(String.fromCharCode(10));

const GO_COUNT = [
  'func opCount(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '  return map[string]any{"count": ticks}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

test('a go scheduled job builds and runs on boot', { skip: hasGo ? false : 'no go toolchain on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-lifecycle-go-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), GO_SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'tick.go'), GO_TICK, 'utf8');
  await writeFile(join(dir, 'impl', 'count.go'), GO_COUNT, 'utf8');
  const built = await buildExample(parse(GO_SPEC, 'main.arc'), dir, { reference: true });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'service-bin');
  const result = spawnSync('go', ['build', '-o', binary, '.'], { cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
  assert.equal(result.status, 0, 'go build failed: ' + result.stderr);
  const port = await freePort();
  const first = await startService(binary, port, null);
  try {
    const booted = await waitTicks(first.base, 1, first.child, first.stderrTail);
    assert.equal(booted, 1, 'the go boot tick runs once');
    await new Promise((resolve) => setTimeout(resolve, 650));
    const later = await ticks(first.base);
    assert.ok(later >= 2, 'the go interval runs again, saw ' + later);
  } finally {
    await stop(first.child);
  }
});
