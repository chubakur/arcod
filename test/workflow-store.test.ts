// B395 slice 2b: workflow run persistence in the service store, durable
// driving with retries/onFail/timers, crash recovery and one outbox event at
// the terminal state. The executor is injected, so no HTTP or SQL is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowNode, WorkflowStepNode } from '../src/ast.ts';
import { beginWorkflowStep, createWorkflowRun, encodeWorkflowRun, workflowRunKey } from '../src/workflow.ts';
import {
  advanceWorkflowRun,
  dueWorkflowRuns,
  listWorkflowRuns,
  loadWorkflowRun,
  nextWorkflowWakeAt,
  notifyWorkflowFinished,
  recoverWorkflowRuns,
  recoverWorkflowStep,
  saveWorkflowRun,
  workflowOutboxId,
  workflowOutboxTopic,
  workflowStepIdempotencyKey,
  type WorkflowDriveDeps,
  type WorkflowStore,
} from '../src/workflow-store.ts';

const loc = { line: 1, col: 1, endLine: 1, endCol: 1, offset: 0, end: 0 };

function step(name: string, needs: string[], extra: Partial<WorkflowStepNode> = {}): WorkflowStepNode {
  return { name, params: [], returns: null, call: 'op' + name, needs, effects: [], onFail: null, retry: null, timeout: null, loc, ...extra };
}

function workflow(name: string, steps: WorkflowStepNode[]): WorkflowNode {
  return { kind: 'workflow', name, trigger: null, overlap: null, catchup: null, retry: null, timeout: null, steps, loc };
}

class MemStore implements WorkflowStore {
  map = new Map<string, string>();
  outbox: Array<{ id: string; topic: string; payload: string }> = [];
  async get(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  async set(key: string, value: string) { this.map.set(key, value); return 'OK'; }
  async scan(prefix: string) { return [...this.map].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  async outboxAppend(id: string, topic: string, payload: string) { this.outbox.push({ id, topic, payload }); return 1; }
}

test('runs are saved under workflow:run:<id>, listed oldest first and filtered by workflow', async () => {
  const store = new MemStore();
  const wf = workflow('Order', [step('a', [])]);
  const first = createWorkflowRun(wf, 'r1', 200);
  const second = createWorkflowRun(wf, 'r2', 100);
  await saveWorkflowRun(store, first);
  await saveWorkflowRun(store, second);
  assert.equal(store.map.has(workflowRunKey('r1')), true);
  assert.deepEqual(await loadWorkflowRun(store, 'r1'), first);
  assert.equal(await loadWorkflowRun(store, 'missing'), null);
  const all = await listWorkflowRuns(store);
  assert.deepEqual(all.map((run) => run.id), ['r2', 'r1']);
  // A foreign key, a corrupt record and another workflow are skipped.
  store.map.set('workflow:run:bad', '{');
  store.map.set('other:key', encodeWorkflowRun(first));
  const other = createWorkflowRun(workflow('Other', [step('x', [])]), 'r3', 300);
  await saveWorkflowRun(store, other);
  assert.deepEqual((await listWorkflowRuns(store)).map((run) => run.id), ['r2', 'r1', 'r3']);
  assert.deepEqual((await listWorkflowRuns(store, 'Order')).map((run) => run.id), ['r2', 'r1']);
});

test('advance drives needs order, retries a failed step and publishes one outbox event', async () => {
  const store = new MemStore();
  const wf = workflow('Order', [
    step('reserve', []),
    step('charge', ['reserve'], { retry: 1 }),
    step('ship', ['charge']),
  ]);
  let now = 1000;
  const calls: string[] = [];
  const run = createWorkflowRun(wf, 'r1', now);
  const outcomes = [] as Array<{ step: string; attempt: number; ok: boolean }>;
  const deps: WorkflowDriveDeps = {
    store,
    now: () => now,
    execute: async (item, ctx) => {
      calls.push(item.name + '#' + ctx.attempt + ':' + ctx.idempotencyKey);
      now += 10;
      if (item.name === 'charge' && ctx.attempt === 1) return { ok: false, error: 'declined' };
      return { ok: true };
    },
  };
  await advanceWorkflowRun(wf, run, deps, outcomes);
  // The failed attempt schedules the retry through dueAt (250 ms backoff),
  // so the driver stops here and the scheduler sleeps until that instant.
  assert.equal(run.status, 'running');
  const wake = nextWorkflowWakeAt([run]);
  assert.equal(wake, now + 250);
  now = wake!;
  await advanceWorkflowRun(wf, run, deps, outcomes);
  assert.deepEqual(calls, [
    'reserve#1:workflow:r1:reserve:1',
    'charge#1:workflow:r1:charge:1',
    'charge#2:workflow:r1:charge:2',
    'ship#1:workflow:r1:ship:1',
  ]);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(outcomes.map((item) => item.ok), [true, false, true, true]);
  assert.equal(store.outbox.length, 1);
  assert.equal(store.outbox[0].id, workflowOutboxId(run));
  assert.equal(store.outbox[0].topic, workflowOutboxTopic(run));
  assert.equal(store.outbox[0].topic, 'workflow.Order.succeeded');
  assert.deepEqual(JSON.parse(store.outbox[0].payload).steps, { reserve: 'succeeded', charge: 'succeeded', ship: 'succeeded' });
  // Re-notifying the same terminal run stays quiet and the persisted copy matches.
  assert.equal(await notifyWorkflowFinished(store, run), false);
  assert.equal(store.outbox.length, 1);
  assert.deepEqual(await loadWorkflowRun(store, 'r1'), run);
});

test('onFail skip lets a sibling finish and marks the run succeeded', async () => {
  const store = new MemStore();
  const wf = workflow('Orders', [
    step('notify', [], { onFail: 'skip' }),
    step('audit', ['notify']),
    step('settle', []),
  ]);
  const run = createWorkflowRun(wf, 'r2', 100);
  await advanceWorkflowRun(wf, run, {
    store,
    now: () => 200,
    execute: async (item) => item.name === 'notify' ? { ok: false, error: 'smtp down' } : { ok: true },
  });
  assert.equal(run.steps.notify.status, 'skipped');
  assert.equal(run.steps.audit.status, 'skipped');
  assert.equal(run.steps.settle.status, 'succeeded');
  assert.equal(run.status, 'succeeded');
  assert.equal(store.outbox.length, 1);
});

test('an executor that throws an Error records its message as the failure', async () => {
  const store = new MemStore();
  const wf = workflow('Orders', [step('charge', [])]);
  const run = createWorkflowRun(wf, 'r-throw', 100);
  const outcomes: Array<{ step: string; ok: boolean; error?: string }> = [];
  await advanceWorkflowRun(wf, run, {
    store,
    now: () => 200,
    execute: async () => { throw new Error('gateway timeout'); },
  }, outcomes);
  assert.equal(run.steps.charge.status, 'failed');
  assert.equal(run.status, 'failed');
  assert.equal(outcomes[0].ok, false);
  assert.equal(outcomes[0].error, 'gateway timeout');
});

test('an executor that throws a non-Error still runs a continue sibling and ends failed', async () => {
  const store = new MemStore();
  const wf = workflow('Orders', [
    step('notify', [], { onFail: 'continue' }),
    step('settle', []),
  ]);
  const run = createWorkflowRun(wf, 'r-throw-plain', 100);
  const outcomes: Array<{ step: string; ok: boolean; error?: string }> = [];
  await advanceWorkflowRun(wf, run, {
    store,
    now: () => 200,
    execute: async (item) => {
      if (item.name === 'notify') throw 'smtp closed';
      return { ok: true };
    },
  }, outcomes);
  assert.equal(run.steps.notify.status, 'failed');
  assert.equal(run.steps.settle.status, 'succeeded');
  // continue lets the independent branch finish but the run still reports the
  // failed step at the end (the contract pinned in workflow-run.test.ts).
  assert.equal(run.status, 'failed');
  assert.equal(outcomes.find((item) => item.step === 'notify')?.error, 'smtp closed');
});

test('a step due in the future waits, then runs when the timer fires', async () => {
  const store = new MemStore();
  const wf = workflow('Orders', [step('cleanup', [])]);
  let now = 1000;
  const run = createWorkflowRun(wf, 'r3', now);
  run.steps.cleanup.dueAt = 5000;
  let calls = 0;
  const deps = { store, now: () => now, execute: async () => { calls += 1; return { ok: true }; } };
  assert.deepEqual(await listWorkflowRuns(store), []);
  await advanceWorkflowRun(wf, run, deps);
  assert.equal(calls, 0);
  assert.equal(run.status, 'running');
  assert.equal(store.outbox.length, 0);
  const saved = await loadWorkflowRun(store, 'r3');
  assert.equal(nextWorkflowWakeAt([saved!]), 5000);
  assert.deepEqual(dueWorkflowRuns([saved!], 4999), []);
  assert.deepEqual(dueWorkflowRuns([saved!], 5000).map((item) => item.id), ['r3']);
  now = 5000;
  await advanceWorkflowRun(wf, run, deps);
  assert.equal(calls, 1);
  assert.equal(run.status, 'succeeded');
  assert.equal(nextWorkflowWakeAt([run]), null);
});

test('a crash mid-step is recovered: attempt slot returns and the retry keeps the same key', async () => {
  const store = new MemStore();
  const wf = workflow('Orders', [step('charge', [], { retry: 0 })]);
  const run = createWorkflowRun(wf, 'r4', 100);
  beginWorkflowStep(run, 'charge', 110);
  await saveWorkflowRun(store, run);
  assert.equal(run.steps.charge.status, 'running');
  assert.equal(run.steps.charge.attempts, 1);
  assert.deepEqual(await recoverWorkflowRuns(store, [wf], 120), ['r4']);
  const recovered = (await loadWorkflowRun(store, 'r4'))!;
  assert.equal(recovered.steps.charge.status, 'pending');
  assert.equal(recovered.steps.charge.attempts, 0);
  assert.equal(recovered.steps.charge.dueAt, 120);
  assert.equal(recoverWorkflowStep(wf, recovered, 125), false, 'nothing running after recovery');
  // Second sweep is a no-op: the step is no longer running.
  assert.deepEqual(await recoverWorkflowRuns(store, [wf], 140), []);
  Object.assign(run.steps.charge, recovered.steps.charge);
  run.updatedAt = recovered.updatedAt;
  // The recovered attempt is attempt 1 again with the same idempotency key.
  let seen = '';
  await advanceWorkflowRun(wf, run, {
    store,
    now: () => 150,
    execute: async (_step, ctx) => { seen = ctx.idempotencyKey; return { ok: true }; },
  });
  assert.equal(seen, workflowStepIdempotencyKey(run, 'charge', 1));
  assert.equal(run.status, 'succeeded');
});

test('a store without outboxAppend still persists terminal state', async () => {
  const store = new MemStore();
  const bare: WorkflowStore = { get: (key) => store.get(key), set: (key, value) => store.set(key, value), scan: (prefix) => store.scan(prefix) };
  const wf = workflow('Orders', [step('a', [])]);
  const run = createWorkflowRun(wf, 'r5', 100);
  await advanceWorkflowRun(wf, run, { store: bare, now: () => 200, execute: async () => ({ ok: true }) });
  assert.equal(run.status, 'succeeded');
  assert.equal(store.outbox.length, 0);
  assert.equal((await loadWorkflowRun(bare, 'r5'))?.status, 'succeeded');
  assert.equal(await notifyWorkflowFinished(bare, run), false);
});

test('typed ports carry the producer output into the dependent step input', async () => {
  const store = new MemStore();
  const named = (name: string) => ({ kind: 'named' as const, name, args: [], loc });
  const param = (name: string, type: string) => ({ name, type: named(type), loc });
  const produce = (name: string, needs: string[], from: string, to: string): WorkflowStepNode => ({
    ...step(name, needs),
    params: from ? [param(from, from)] : [],
    returns: named(to),
  });
  const wf = workflow('Pipeline', [
    produce('prepare', [], '', 'Snapshot'),
    produce('render', ['prepare'], 'Snapshot', 'Report'),
    produce('send', ['render'], 'Report', 'Receipt'),
  ]);
  const seen: Array<{ step: string; input: Record<string, unknown> }> = [];
  const run = createWorkflowRun(wf, 'r6', 100);
  await advanceWorkflowRun(wf, run, {
    store,
    now: () => 500,
    execute: async (item, ctx) => {
      seen.push({ step: item.name, input: ctx.input });
      if (item.name === 'prepare') return { ok: true, output: { rows: 3 } };
      if (item.name === 'render') return { ok: true, output: 'report-1' };
      return { ok: true, output: true };
    },
  });
  assert.deepEqual(seen, [
    { step: 'prepare', input: {} },
    { step: 'render', input: { Snapshot: { rows: 3 } } },
    { step: 'send', input: { Report: 'report-1' } },
  ]);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.steps.prepare.output, { rows: 3 });
  assert.equal(run.steps.render.output, 'report-1');
  const saved = (await loadWorkflowRun(store, 'r6'))!;
  assert.deepEqual(saved.steps.prepare.output, { rows: 3 });
  assert.equal(saved.steps.send.output, true);
});
