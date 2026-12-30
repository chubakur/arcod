// B395: edges of the run driver that the happy-path store tests do not
// reach: ordering ties, a terminal step inside a loop of ready steps, an
// executor that resolves to nothing, recovery filtering and the outbox
// marker on a store without an outbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowNode, WorkflowStepNode } from '../src/ast.ts';
import { createWorkflowRun } from '../src/workflow.ts';
import {
  advanceWorkflowRun,
  dueWorkflowRuns,
  listWorkflowRuns,
  loadWorkflowRun,
  nextWorkflowWakeAt,
  notifyWorkflowFinished,
  recoverWorkflowRuns,
  saveWorkflowRun,
  type WorkflowStore,
} from '../src/workflow-store.ts';

const loc = { line: 1, col: 1, endLine: 1, endCol: 1, offset: 0, end: 0 };

function step(name: string, needs: string[] = [], extra: Partial<WorkflowStepNode> = {}): WorkflowStepNode {
  return { name, params: [], returns: null, call: 'op' + name, needs, effects: [], onFail: null, retry: null, timeout: null, loc, ...extra };
}

function workflow(name: string, steps: WorkflowStepNode[]): WorkflowNode {
  return { kind: 'workflow', name, trigger: null, overlap: null, catchup: null, retry: null, timeout: null, steps, loc };
}

class MemStore implements WorkflowStore {
  map = new Map<string, string>();
  async get(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  async set(key: string, value: string) { this.map.set(key, value); return 'OK'; }
  async scan(_prefix: string) { return [...this.map].map(([key, value]) => ({ key, value })); }
}

test('listWorkflowRuns skips a foreign key and breaks createdAt ties by id', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a')]);
  store.map.set('other:key', JSON.stringify({ v: 1, run: createWorkflowRun(wf, 'foreign', 1) }));
  await saveWorkflowRun(store, createWorkflowRun(wf, 'b', 100));
  await saveWorkflowRun(store, createWorkflowRun(wf, 'a', 100));
  assert.deepEqual((await listWorkflowRuns(store)).map((run) => run.id), ['a', 'b']);
});

test('advance stops issuing ready steps once the run turns terminal', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a'), step('b')]);
  const run = createWorkflowRun(wf, 'r1', 1);
  const called: string[] = [];
  const result = await advanceWorkflowRun(wf, run, {
    store,
    now: () => 10,
    execute: async (item) => { called.push(item.name); return { ok: false, error: 'boom' }; },
  });
  assert.deepEqual(called, ['a'], 'the failed run does not start its sibling');
  assert.equal(result.status, 'failed');
});

test('an executor that resolves to nothing counts as a failed attempt', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a')]);
  const run = createWorkflowRun(wf, 'r1', 1);
  const outcomes: Array<{ step: string; ok: boolean }> = [];
  const result = await advanceWorkflowRun(wf, run, {
    store,
    now: () => 10,
    execute: async () => undefined as never,
  }, outcomes as never);
  assert.equal(result.status, 'failed');
  assert.deepEqual(outcomes.map((item) => item.step + ':' + item.ok), ['a:false']);
});

test('advance without a now callback uses the clock', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a')]);
  const run = createWorkflowRun(wf, 'r1', 1);
  const result = await advanceWorkflowRun(wf, run, { store, execute: async () => ({ ok: true, output: 'x' }) });
  assert.equal(result.status, 'succeeded');
  assert.ok(result.updatedAt > 1000, 'the wall clock stamped the run');
});

test('recoverWorkflowRuns skips finished runs, unknown workflows and idle runs', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a')]);
  const done = createWorkflowRun(wf, 'done', 1);
  done.status = 'succeeded';
  const unknown = createWorkflowRun(wf, 'unknown', 2);
  unknown.workflow = 'Gone';
  unknown.steps.a.status = 'running';
  const idle = createWorkflowRun(wf, 'idle', 3);
  const crashed = createWorkflowRun(wf, 'crashed', 4);
  crashed.steps.a.status = 'running';
  crashed.steps.a.attempts = 1;
  for (const run of [done, unknown, idle, crashed]) await saveWorkflowRun(store, run);
  assert.deepEqual(await recoverWorkflowRuns(store, [wf], 50), ['crashed']);
  assert.equal((await loadWorkflowRun(store, 'crashed'))?.steps.a.status, 'pending');
  assert.equal((await loadWorkflowRun(store, 'idle'))?.steps.a.status, 'pending');
});

test('nextWorkflowWakeAt takes the earliest due step and ignores non-running runs', () => {
  const wf = workflow('W', [step('a'), step('b')]);
  const one = createWorkflowRun(wf, 'r1', 1);
  one.steps.a.dueAt = 500;
  one.steps.b.dueAt = 300;
  const finished = createWorkflowRun(wf, 'r2', 1);
  finished.status = 'succeeded';
  finished.steps.a.dueAt = 100;
  assert.equal(nextWorkflowWakeAt([one, finished]), 300);
  assert.equal(nextWorkflowWakeAt([finished]), null);
  assert.deepEqual(dueWorkflowRuns([one, finished], 100), [], 'both due steps are still in the future');
  assert.deepEqual(dueWorkflowRuns([one, finished], 500).map((run) => run.id), ['r1']);
});

test('notifyWorkflowFinished skips running runs and stores a marker without an outbox', async () => {
  const store = new MemStore();
  const wf = workflow('W', [step('a')]);
  const run = createWorkflowRun(wf, 'r1', 1);
  assert.equal(await notifyWorkflowFinished(store, run), false, 'a running run announces nothing');
  run.status = 'succeeded';
  assert.equal(await notifyWorkflowFinished(store, run), false, 'no outbox means no event was written');
  assert.equal(store.map.has('workflow:notified:r1'), true, 'the marker still stops a repeat');
  assert.equal(await notifyWorkflowFinished(store, run), false, 'a notified run is skipped');
});

test('a pending step without a timer is due now but never a wake timer', () => {
  const wf = workflow('W', [step('a'), step('b')]);
  const run = createWorkflowRun(wf, 'r1', 1);
  assert.equal(run.steps.a.dueAt, null);
  run.steps.a.status = 'succeeded';
  run.steps.a.dueAt = 50;
  assert.equal(nextWorkflowWakeAt([run]), null, 'only the pending step with null dueAt remains');
  assert.deepEqual(dueWorkflowRuns([run], 5).map((item) => item.id), ['r1'], 'null dueAt is due at any time');
  run.steps.b.dueAt = 10;
  assert.deepEqual(dueWorkflowRuns([run], 5), [], 'a future pending step is not due yet');
  assert.deepEqual(dueWorkflowRuns([run], 10).map((item) => item.id), ['r1']);
  assert.equal(nextWorkflowWakeAt([run]), 10, 'the succeeded step timer is ignored');
  run.status = 'succeeded';
  assert.deepEqual(dueWorkflowRuns([run], 10), []);
  assert.equal(nextWorkflowWakeAt([run]), null);
});
