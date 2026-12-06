import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { printModule } from '../src/fmt.ts';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { freePort } from './harness.ts';

const specUrl = new URL('../examples/saga/main.arc', import.meta.url);
const implDir = fileURLToPath(new URL('../examples/saga/impl', import.meta.url));
const source = await readFile(specUrl, 'utf8');

// A job that consumes a topic, drives a saga and names the hook its failure
// reports to. B149: without the clause a compensated saga is visible only in
// the logs, which is not somewhere an on-call engineer can query.
const HOOK_SPEC = [
  'module m @0.1.0 { }',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'error Invalid',
  'service S : http {',
  '  uses store: kv',
  '  uses events: queue',
  '  contract {',
  '    op a(x: string) -> string { effects: store.insert }',
  '    op last(x: string) -> string { errors: Invalid }',
  '    op undo(x: string) -> string { effects: store.remove }',
  '    op report(step: string, error: string) -> string { effects: store.insert }',
  '    job drive(x: string) { on: events.t saga: checkout on failure: report }',
  '  }',
  '  saga checkout {',
  '    step a { call: a compensate: undo }',
  '    step last { call: last }',
  '  }',
  '}',
].join('\n');

test('on failure parses, formats and checks', () => {
  const ast = parse(HOOK_SPEC, 'main.arc');
  const svc = ast.services[0];
  const job = svc.contract.find((op) => op.name === 'drive');
  const clause = job?.clauses.find((c) => c.kind === 'failure');
  assert.ok(clause && clause.kind === 'failure', 'the job carries a failure clause');
  assert.equal(clause.op, 'report');

  const printed = printModule(ast);
  assert.match(printed, /on failure: report/, 'the formatter keeps the clause');
  const again = parse(printed, 'main.arc');
  const back = again.services[0].contract.find((op) => op.name === 'drive')?.clauses.find((c) => c.kind === 'failure');
  assert.ok(back && back.kind === 'failure' && back.op === 'report', 'fmt round-trips the hook');

  const diags = check(ast);
  assert.equal(diags.filter((d) => d.code === 'A116' || d.code === 'A117').length, 0, 'a well-formed hook is clean');
});

test('a hook with no saga, or naming nothing, is refused', () => {
  const noSaga = HOOK_SPEC.replace(' saga: checkout on failure: report', ' on failure: report');
  const d1 = check(parse(noSaga, 'main.arc')).filter((d) => d.code === 'A116');
  assert.ok(d1.length > 0, 'on failure without a saga is A116');
  assert.match(d1[0].message, /only for a job that runs a saga/);

  const unknown = HOOK_SPEC.replace('on failure: report', 'on failure: nope');
  const d2 = check(parse(unknown, 'main.arc')).filter((d) => d.code === 'A117');
  assert.ok(d2.length > 0, 'a hook naming an unknown operation is A117');
  assert.match(d2[0].message, /unknown operation nope/);

  const qualified = HOOK_SPEC.replace('on failure: report', 'on failure: Other.report');
  assert.throws(() => parse(qualified, 'main.arc'), /own operation/, 'a qualified hook is a parse error');
});

async function spawnService(builtDir: string, port: number) {
  const child = spawn(process.execPath, [join(builtDir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrTail = drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const res = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (res.ok) return { child, base };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  child.kill('SIGTERM');
  throw new Error('service did not start on ' + port + '\n' + stderrTail());
}

async function waitFor<T>(probe: () => Promise<T | null>, attempts = 80): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await probe();
    if (value != null) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('condition was not met in time');
}

async function startSaga(base: string, label: string): Promise<void> {
  const res = await fetch(base + '/v1/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  assert.equal(res.status, 201, 'the edge accepted the message');
}

const countOf = async (base: string, path: string): Promise<number> => {
  const res = await fetch(base + path);
  assert.equal(res.status, 200, path + ' answered');
  return Number(await res.json());
};

test('a compensated saga calls its failure hook exactly once, and the row stays', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-saga-hook-'));
  const ast = parse(source, 'main.arc');
  assert.equal(check(ast).filter((d) => d.severity === 'error').length, 0, 'the example is clean');
  const built = await buildExample(ast, dir, { implDir });
  const port = 19900 + Math.floor(Math.random() * 60);
  const { child, base } = await spawnService(built.dir, port);
  try {
    await startSaga(base, 'hook-1');
    const rows = await waitFor(async () => {
      const n = await countOf(base, '/v1/failures');
      return n > 0 ? n : null;
    });
    assert.equal(rows, 1, 'the hook ran once');
    // Compensation really happened: the marker the first step wrote is gone.
    const marker = await countOf(base, '/v1/mark?label=hook-1');
    assert.equal(marker, 0, 'the completed step was compensated');
    // A second message fails the same way and adds exactly one more row.
    await startSaga(base, 'hook-2');
    const more = await waitFor(async () => {
      const n = await countOf(base, '/v1/failures');
      return n > 1 ? n : null;
    });
    assert.equal(more, 2, 'one row per compensated run, not per retry');
    const metrics = await (await fetch(base + '/metrics')).text();
    assert.ok(metrics.includes('saga.checkout.compensated'), 'the saga reported compensation');
  } finally {
    child.kill('SIGTERM');
  }
});

// B189. The docs promise the hook runs once per failed run, "never per retry",
// but no test made a step retry. Here the failing step is tried three times
// (retry: 2) and leaves a marker per attempt: the marker count proves the
// attempts happened, and the failure rows stay at one.
test('a retried step calls the hook once, after its last attempt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-saga-retry-'));
  const implDir = await mkdtemp(join(tmpdir(), 'arcod-saga-retry-impl-'));
  await cp(fileURLToPath(new URL('../examples/saga/impl', import.meta.url)), implDir, { recursive: true });
  await writeFile(join(implDir, 'boom.mjs'), [
    '// One marker per attempt, so the test can count the tries.',
    'export async function boom(input, io) {',
    "  await io.insert('Marker', { id: io.new(), label: 'attempt' });",
    "  return { error: 'Invalid' };",
    '}',
    '',
  ].join('\n'));
  const retried = source.replace('step boom { call: boom }', 'step boom { call: boom retry: 2 }');
  assert.notEqual(retried, source, 'the step carries a retry budget');
  const ast = parse(retried, 'main.arc');
  assert.equal(check(ast).filter((d) => d.severity === 'error').length, 0, 'the retried spec is clean');
  const built = await buildExample(ast, dir, { implDir });
  const port = 20100 + Math.floor(Math.random() * 60);
  const { child, base } = await spawnService(built.dir, port);
  try {
    await startSaga(base, 'retry-1');
    const rows = await waitFor(async () => {
      const n = await countOf(base, '/v1/failures');
      return n > 0 ? n : null;
    });
    assert.equal(await countOf(base, '/v1/mark?label=attempt'), 3, 'the step was tried three times');
    assert.equal(rows, 1, 'one failure row for the run, not one per attempt');
  } finally {
    child.kill('SIGTERM');
  }
});

test('without the clause a compensated saga leaves no row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-saga-nohook-'));
  const ast = parse(source.replace('\n      on failure: recordFailure', ''), 'main.arc');
  const job = ast.services[0].contract.find((op) => op.name === 'run_checkout');
  assert.ok(job && !job.clauses.some((c) => c.kind === 'failure'), 'the clause is gone');
  const built = await buildExample(ast, dir, { implDir });
  // A 60-port window collided with another file's listener under the batch
  // runner; ask the kernel for a free port instead.
  const port = await freePort();
  const { child, base } = await spawnService(built.dir, port);
  try {
    await startSaga(base, 'nohook-1');
    const metrics = await waitFor(async () => {
      const text = await (await fetch(base + '/metrics')).text();
      return text.includes('saga.checkout.compensated') ? text : null;
    });
    assert.ok(metrics.includes('saga.checkout.compensated'), 'the saga still compensates');
    assert.equal(await countOf(base, '/v1/failures'), 0, 'no hook, no row');
  } finally {
    child.kill('SIGTERM');
  }
});
