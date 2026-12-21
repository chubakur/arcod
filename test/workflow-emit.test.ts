// B395 slice 3a: the emitted Node service runs a declared workflow itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';
import { drainStderr } from './child.ts';

const SPEC = [
  'module wfdemo @0.1.0 {',
  '  meta { owner: "@test" }',
  '}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Text = string',
  '',
  'service S : http {',
  '  uses store: kv',
  '  contract {',
  '    public op first() -> Text { route: "POST /v1/first" }',
  '    public op second(x: Text) -> Text { route: "POST /v1/second" }',
  '    public op third(x: Text) -> Text { route: "POST /v1/third" }',
  '    public op state() -> Text { route: "GET /v1/state" }',
  '  }',
  '}',
  '',
  'workflow W {',
  '  trigger after 80ms',
  '  step a() -> Text { call: S.first }',
  '  step b(x: Text) -> Text {',
  '    call: S.second',
  '    needs: a',
  '    retry: 1',
  '  }',
  '  step c(x: Text) -> Text {',
  '    call: S.third',
  '    needs: b',
  '    onFail: skip',
  '  }',
  '}',
  '',
].join('\n');

test('emitted Node service runs a workflow with needs, retry, onFail and an after timer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'first.mjs'), "export async function first(input, io) { await io.set('log', 'first'); return { result: 'one' }; }\n");
  await writeFile(join(implDir, 'second.mjs'), [
    "export async function second(input, io) {",
    "  const n = await io.counter('tries');",
    "  if (n === 1) return { error: 'Transient' };",
    "  await io.set('log', (await io.get('log')) + '|second:' + String(input.x));",
    "  return { result: 'two' };",
    "}",
    "",
  ].join('\n'));
  await writeFile(join(implDir, 'third.mjs'), "export async function third(input, io) { await io.set('log', (await io.get('log')) + '|third:' + String(input.x)); return { result: 'three' }; }\n");
  await writeFile(join(implDir, 'state.mjs'), "export async function state(input, io) { return { result: String((await io.get('log')) || '') }; }\n");
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const entry = join(built.dir, 'service', 'index.mjs');
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'service answers /healthz');
    let log = '';
    for (let attempt = 0; attempt < 100 && !log.includes('third:two'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const res = await fetch(base + '/v1/state');
      assert.equal(res.status, 200);
      log = String(await res.text() || '');
    }
    assert.equal(log, 'first|second:one|third:two', 'needs order, retry and typed port value all reached the log');
  } finally {
    child.kill('SIGKILL');
  }
});

test('workflow-triage example branches after intake and publishes the verdict', async () => {
  const { cp } = await import('node:fs/promises');
  const { loadExample } = await import('./helpers/module.ts');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-example-'));
  await cp(new URL('../examples/workflow-triage', import.meta.url), dir, { recursive: true });
  const { mod } = loadExample(dir, 'main.arc');
  const built = await buildExample(mod, dir, { implDir: join(dir, 'impl') });
  const entry = join(built.dir, 'service', 'index.mjs');
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'service answers /healthz');
    let verdict = '';
    for (let attempt = 0; attempt < 120 && verdict !== 'short:2'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const res = await fetch(base + '/v1/latest');
      assert.equal(res.status, 200);
      verdict = String(await res.text());
    }
    assert.equal(verdict, 'short:2');
  } finally {
    child.kill('SIGKILL');
  }
});

test('after <Job> trigger starts the workflow when the scheduled job finishes', async () => {
  const spec = [
    'module wfafterjob @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op work() -> Text { route: "POST /v1/work" }',
    '    public op state() -> string { route: "GET /v1/state" }',
    '    job tick() {',
    '      every: 120ms',
    '    }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger after tick',
    '  step a() -> Text { call: S.work }',
    '}',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-job-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'work.mjs'), "export async function work(input, io) {\n  const n = Number((await io.get('runs')) || 0) + 1;\n  await io.set('runs', String(n));\n  return { result: 'ok' };\n}\n");
  await writeFile(join(implDir, 'tick.mjs'), "export async function tick(input, io) { return {}; }\n");
  await writeFile(join(implDir, 'state.mjs'), "export async function state(input, io) { return { result: String((await io.get('runs')) || '0') }; }\n");
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const entry = join(built.dir, 'service', 'index.mjs');
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'service answers /healthz');
    let runs = 0;
    for (let attempt = 0; attempt < 100 && runs < 1; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const res = await fetch(base + '/v1/state');
      assert.equal(res.status, 200);
      runs = Number(String(await res.text()) || 0);
    }
    assert.ok(runs >= 1, 'workflow started after the scheduled job finished');
  } finally {
    child.kill('SIGKILL');
  }
});

test('manual trigger starts the workflow through POST /v1/workflows/<name>/run', async () => {
  const spec = [
    'module wfmanual @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op work() -> Text { route: "POST /v1/work" }',
    '    public op state() -> string { route: "GET /v1/state" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger manual',
    '  step a() -> Text { call: S.work }',
    '}',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-manual-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'work.mjs'), "export async function work(input, io) {\n  const n = Number((await io.get('runs')) || 0) + 1;\n  await io.set('runs', String(n));\n  return { result: 'ok' };\n}\n");
  await writeFile(join(implDir, 'state.mjs'), "export async function state(input, io) { return { result: String((await io.get('runs')) || '0') }; }\n");
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const entry = join(built.dir, 'service', 'index.mjs');
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'service answers /healthz');
    const idle = await fetch(base + '/v1/state');
    assert.equal(String(await idle.text()), '0', 'manual workflow does not run on boot');
    const started = await fetch(base + '/v1/workflows/W/run', { method: 'POST' });
    assert.equal(started.status, 202);
    const body = await started.json();
    assert.equal(body.workflow, 'W');
    assert.equal(typeof body.runId, 'string');
    let runs = 0;
    for (let attempt = 0; attempt < 100 && runs < 1; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const res = await fetch(base + '/v1/state');
      assert.equal(res.status, 200);
      runs = Number(String(await res.text()) || 0);
    }
    assert.equal(runs, 1, 'the manual run executed its step');
    const unknown = await fetch(base + '/v1/workflows/Nope/run', { method: 'POST' });
    assert.equal(unknown.status, 404);
  } finally {
    child.kill('SIGKILL');
  }
});

test('an event-triggered workflow rides the queue consumer table', async () => {
  const { readFile } = await import('node:fs/promises');
  const spec = [
    'module wfevent @0.1.0 {}',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  uses events: queue',
    '  contract {',
    '    public op work() -> Text { route: "POST /v1/work" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger event("orders")',
    '  step a() -> Text { call: S.work }',
    '}',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-event-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'work.mjs'), "export async function work(input, io) { return { result: 'ok' }; }\n");
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const source = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(source, /topic: "orders",/);
  assert.match(source, /fn: \(\) => wfStart\("W"\),/);
});

test('a retried step waits for its backoff and the runner sleeps on a timer instead of polling', async () => {
  const { readFile } = await import('node:fs/promises');
  const spec = [
    'module wfbackoff @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op first() -> Text { route: "POST /v1/first" }',
    '    public op second(x: Text) -> Text { route: "POST /v1/second" }',
    '    public op state() -> string { route: "GET /v1/state" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger manual',
    '  step a() -> Text {',
    '    call: S.first',
    '    retry: 1',
    '  }',
    '  step b(x: Text) -> Text {',
    '    call: S.second',
    '    needs: a',
    '  }',
    '}',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-wf-backoff-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'first.mjs'), [
    "export async function first(input, io) {",
    "  const n = await io.counter('tries');",
    "  if (n === 1) { await io.set('t1', String(Date.now())); return { error: 'Transient' }; }",
    "  await io.set('t2', String(Date.now()));",
    "  return { result: 'ok' };",
    "}",
    "",
  ].join('\n'));
  await writeFile(join(implDir, 'second.mjs'), "export async function second(input, io) { await io.set('seen', String(input.x)); return { result: 'ok' }; }\n");
  await writeFile(join(implDir, 'state.mjs'), "export async function state(input, io) { return { result: String((await io.get('t1')) || '') + '|' + String((await io.get('t2')) || '') }; }\n");
  const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  const entry = join(built.dir, 'service', 'index.mjs');
  const source = await readFile(entry, 'utf8');
  const runtime = source.slice(source.indexOf('// ---------- workflow runtime ----------'));
  assert.equal(runtime.includes('setInterval'), false, 'the workflow runner must not poll');
  assert.match(runtime, /wfReschedule/);
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'service answers /healthz');
    const started = await fetch(base + '/v1/workflows/W/run', { method: 'POST' });
    assert.equal(started.status, 202);
    let state = '';
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const res = await fetch(base + '/v1/state');
      state = String(await res.text());
      const parts = state.split('|');
      if (parts.length === 2 && parts[0] && parts[1]) break;
    }
    const [t1, t2] = state.split('|').map(Number);
    assert.ok(Number.isFinite(t1) && Number.isFinite(t2), 'both attempts recorded a time: ' + state);
    assert.ok(t2 - t1 >= 180, 'the retry waited for the 250 ms backoff, got ' + (t2 - t1) + ' ms');
  } finally {
    child.kill('SIGKILL');
  }
});
