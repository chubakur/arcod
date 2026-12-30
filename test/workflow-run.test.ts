// B395 slice 1: the pure workflow run state machine. The runner in Node
// persists this state in kv/sql; these tests pin readiness, retries, onFail
// and dependency skipping without any IO.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkflowNode, WorkflowStepNode } from '../src/ast.ts';
import {
  beginWorkflowStep,
  createWorkflowRun,
  finishWorkflowStep,
  readyWorkflowSteps,
  workflowRetryDelay,
  type WorkflowRun,
} from '../src/workflow.ts';

const loc = { line: 1, col: 1, endLine: 1, endCol: 1, offset: 0, end: 0 };

function step(name: string, needs: string[], extra: Partial<WorkflowStepNode> = {}): WorkflowStepNode {
  return { name, params: [], returns: null, call: 'op' + name, needs, effects: [], onFail: null, retry: null, timeout: null, loc, ...extra };
}

function workflow(steps: WorkflowStepNode[]): WorkflowNode {
  return {
    kind: 'workflow', name: 'Order', trigger: null, overlap: null, catchup: null, retry: null, timeout: null, steps, loc,
  };
}

const DAG = workflow([
  step('reserve', []),
  step('charge', ['reserve']),
  step('notify', ['reserve']),
  step('ship', ['charge', 'notify']),
]);

test('workflow run starts only entry steps and advances on needs', () => {
  const run = createWorkflowRun(DAG, 'r1', 100);
  assert.deepEqual(readyWorkflowSteps(DAG, run), ['reserve']);
  assert.equal(beginWorkflowStep(run, 'reserve', 110), true);
  assert.equal(beginWorkflowStep(run, 'reserve', 111), false, 'a running step cannot start twice');
  assert.deepEqual(readyWorkflowSteps(DAG, run), []);
  finishWorkflowStep(DAG, run, 'reserve', true, 120);
  assert.deepEqual(readyWorkflowSteps(DAG, run).sort(), ['charge', 'notify']);
});

test('retry: N allows N extra attempts before onFail', () => {
  const wf = workflow([step('charge', [], { retry: 2, onFail: 'stop' })]);
  const run = createWorkflowRun(wf, 'r2', 100);
  let now = 100;
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.ok(readyWorkflowSteps(wf, run, now).includes('charge'), 'attempt ' + attempt + ' is ready');
    assert.equal(beginWorkflowStep(run, 'charge', now), true);
    now += 10;
    finishWorkflowStep(wf, run, 'charge', false, now);
    assert.equal(run.steps.charge.status, attempt < 3 ? 'pending' : 'failed');
    assert.equal(run.steps.charge.attempts, attempt);
    if (attempt < 3) {
      const dueAt = run.steps.charge.dueAt;
      assert.equal(dueAt, now + workflowRetryDelay(attempt), 'a retry waits for its backoff');
      assert.equal(readyWorkflowSteps(wf, run, dueAt! - 1).includes('charge'), false, 'not ready before dueAt');
      now = dueAt!;
    }
  }
  assert.equal(run.status, 'failed');
});

test('retry backoff doubles from 250 ms and caps at 30 s', () => {
  assert.equal(workflowRetryDelay(1), 250);
  assert.equal(workflowRetryDelay(2), 500);
  assert.equal(workflowRetryDelay(3), 1000);
  assert.equal(workflowRetryDelay(8), 30000);
  assert.equal(workflowRetryDelay(50), 30000);
});

test('onFail: skip skips dependents but lets a sibling finish', () => {
  const wf = workflow([
    step('a', [], { onFail: 'skip' }),
    step('b', ['a']),
    step('c', [], { onFail: 'skip' }),
  ]);
  const run = createWorkflowRun(wf, 'r3', 100);
  beginWorkflowStep(run, 'a', 100);
  finishWorkflowStep(wf, run, 'a', false, 101);
  assert.equal(run.steps.a.status, 'skipped');
  assert.equal(run.steps.b.status, 'skipped');
  assert.deepEqual(readyWorkflowSteps(wf, run), ['c']);
  beginWorkflowStep(run, 'c', 102);
  finishWorkflowStep(wf, run, 'c', true, 103);
  assert.equal(run.status, 'succeeded');
});

test('onFail: continue runs an independent branch then ends failed', () => {
  const wf = workflow([
    step('a', [], { onFail: 'continue' }),
    step('b', ['a']),
    step('c', []),
  ]);
  const run = createWorkflowRun(wf, 'r4', 100);
  assert.deepEqual(readyWorkflowSteps(wf, run).sort(), ['a', 'c']);
  beginWorkflowStep(run, 'a', 100);
  finishWorkflowStep(wf, run, 'a', false, 101);
  assert.equal(run.steps.a.status, 'failed');
  assert.equal(run.steps.b.status, 'skipped');
  assert.equal(run.status, 'running');
  beginWorkflowStep(run, 'c', 102);
  finishWorkflowStep(wf, run, 'c', true, 103);
  assert.equal(run.status, 'failed');
});

test('a step due in the future waits for its timer', () => {
  const wf = workflow([step('cleanup', [])]);
  const run = createWorkflowRun(wf, 'r5', 100);
  run.steps.cleanup.dueAt = 500;
  assert.deepEqual(readyWorkflowSteps(wf, run, 499), []);
  assert.deepEqual(readyWorkflowSteps(wf, run, 500), ['cleanup']);
});

test('terminal runs have no ready steps and stale finishes are ignored', () => {
  const wf = workflow([step('a', []), step('b', [])]);
  const run = createWorkflowRun(wf, 'r7', 100);
  assert.equal(beginWorkflowStep(run, 'ghost', 101), false, 'an unknown step cannot start');
  assert.equal(beginWorkflowStep(run, 'a', 101), true);
  assert.equal(beginWorkflowStep(run, 'a', 102), false, 'a running step cannot start twice');
  finishWorkflowStep(wf, run, 'ghost', true, 103);
  finishWorkflowStep(wf, run, 'b', true, 104);
  assert.equal(run.steps.a.status, 'running', 'an unknown step name changes nothing');
  assert.equal(run.steps.b.status, 'pending', 'a pending step cannot be finished');
  assert.equal(run.updatedAt, 101);
  const partial = {
    id: 'r8', workflow: 'Order', status: 'running', steps: { a: { status: 'running', attempts: 1, dueAt: null } }, createdAt: 1, updatedAt: 1,
  } as WorkflowRun;
  finishWorkflowStep(wf, partial, 'b', true, 105);
  assert.deepEqual(Object.keys(partial.steps), ['a'], 'a step missing from the run stays missing');
  assert.equal(partial.updatedAt, 1);
  run.status = 'succeeded';
  assert.deepEqual(readyWorkflowSteps(wf, run), [], 'a finished run has no ready steps');
});

test('run persists as versioned JSON and rejects malformed records', async () => {
  const { decodeWorkflowRun, encodeWorkflowRun, workflowRunKey } = await import('../src/workflow.ts');
  const run = createWorkflowRun(DAG, 'r6', 100);
  beginWorkflowStep(run, 'reserve', 101);
  finishWorkflowStep(DAG, run, 'reserve', true, 102);
  assert.equal(workflowRunKey('r6'), 'workflow:run:r6');
  const round = decodeWorkflowRun(encodeWorkflowRun(run));
  assert.deepEqual(round, run);
  assert.equal(decodeWorkflowRun('{'), null);
  assert.equal(decodeWorkflowRun(JSON.stringify({ v: 99, run })), null);
  assert.equal(decodeWorkflowRun(JSON.stringify({ v: 1, run: { ...run, status: 'weird' } })), null);
  assert.equal(decodeWorkflowRun(JSON.stringify({ v: 1, run: { ...run, steps: { a: { status: 'running', attempts: -1, dueAt: null } } } })), null);
});

test('W022 stays only for triggers the emitted runner cannot drive', async () => {
  const { check } = await import('../src/check.ts');
  const { parse } = await import('../src/parser.ts');
  const impl = { a: 'export async function a(input, io) { return { result: "x" }; }' };
  const NL = String.fromCharCode(10);
  const diagnostics = (trigger: string) => check(parse([
    'module m @0.1.0 {}',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  contract {',
    '    public op a() -> Text { route: "POST /v1/a" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  ' + trigger,
    '  step a() -> Text { call: S.a }',
    '}',
    '',
  ].join(NL), 'main.arc'), { impl }).filter((item) => item.code === 'W022');
  assert.equal(diagnostics('trigger after 30s').length, 0, 'a timer workflow with bodies is executable');
  assert.equal(diagnostics('trigger manual').length, 0, 'a manual workflow with bodies is executable');
  assert.equal(diagnostics('trigger event("topic")').length, 1, 'event trigger still warns');
});

test('A151 refuses a workflow targeting a Go/Python service instead of W022', async () => {
  const { check } = await import('../src/check.ts');
  const { parse } = await import('../src/parser.ts');
  const NL = String.fromCharCode(10);
  const source = [
    'module m @0.1.0 {}',
    '',
    'type Text = string',
    '',
    'service Py : http {',
    '  language: python',
    '  contract {',
    '    public op a() -> Text { route: "POST /v1/a" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger cron("0 3 * * *")',
    '  step a() -> Text { call: Py.a }',
    '}',
    '',
  ].join(NL);
  const all = check(parse(source, 'main.arc'));
  const refused = all.filter((item) => item.code === 'A151');
  assert.equal(refused.length, 1);
  assert.match(refused[0]!.message, /python service Py/);
  assert.equal(all.filter((item) => item.code === 'W022').length, 0, 'no generic warning next to the refusal');
});

test('an event workflow is executable when its service uses queue', async () => {
  const { check } = await import('../src/check.ts');
  const { parse } = await import('../src/parser.ts');
  const impl = { a: 'export async function a(input, io) { return { result: "x" }; }' };
  const NL = String.fromCharCode(10);
  const source = [
    'module m @0.1.0 {}',
    '',
    'type Text = string',
    '',
    'service S : http {',
    '  uses events: queue',
    '  contract {',
    '    public op a() -> Text { route: "POST /v1/a" }',
    '  }',
    '}',
    '',
    'workflow W {',
    '  trigger event("orders")',
    '  step a() -> Text { call: S.a }',
    '}',
    '',
  ].join(NL);
  const warnings = check(parse(source, 'main.arc'), { impl }).filter((item) => item.code === 'W022');
  assert.equal(warnings.length, 0);
});
