// B395: the pure workflow state helpers decide what a stored run may look
// like and which port values a ready step receives. decodeWorkflowRun is
// the boundary for records read back from the store: a malformed envelope
// or step record is refused instead of starting a run from garbage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { decodeWorkflowRun, encodeWorkflowRun, workflowStepInput, type WorkflowRun } from '../src/workflow.ts';

const NL = String.fromCharCode(10);

const SOURCE = [
  'module m @0.1.0 {}',
  '',
  'type Text = string',
  '',
  'service S : http {',
  '  contract {',
  '    public op a() -> Text { route: "POST /v1/a" }',
  '    public op b() -> int { route: "POST /v1/b" }',
  '  }',
  '}',
  '',
  'workflow W {',
  '  trigger manual',
  '  step a() -> Text { call: S.a }',
  '  step b() -> int { call: S.b }',
  '  step c(x: Text) -> Text {',
  '    call: S.a',
  '    needs: a',
  '  }',
  '  step d(x: Text) -> Text {',
  '    call: S.a',
  '    needs: b',
  '  }',
  '  step e(x: Text) -> Text {',
  '    call: S.a',
  '    needs: ghost',
  '  }',
  '}',
  '',
].join(NL);

function run(steps: WorkflowRun['steps']): WorkflowRun {
  return { id: 'r1', workflow: 'W', status: 'running', steps, createdAt: 1, updatedAt: 1 };
}

const DONE = { status: 'succeeded' as const, attempts: 1, dueAt: null, output: 'v' };

test('decodeWorkflowRun refuses malformed envelopes and step records', () => {
  const ok = { id: 'r1', workflow: 'W', status: 'running', steps: { a: { status: 'pending', attempts: 0, dueAt: null } }, createdAt: 1, updatedAt: 1 };
  const round = decodeWorkflowRun(encodeWorkflowRun(ok as WorkflowRun));
  assert.deepEqual(round, ok, 'a well-formed record round-trips');
  const withDue = decodeWorkflowRun(JSON.stringify({ v: 1, run: { ...ok, steps: { a: { status: 'pending', attempts: 1, dueAt: 123, output: 'x' } } } }));
  assert.equal(withDue?.steps.a.dueAt, 123);
  assert.equal(withDue?.steps.a.output, 'x');
  const bad: unknown[] = [
    null,
    5,
    'text',
    [],
    { v: 1 },
    { v: 1, run: null },
    { v: 1, run: { ...ok, id: 7 } },
    { v: 1, run: { ...ok, workflow: 7 } },
    { v: 1, run: { ...ok, createdAt: '1' } },
    { v: 1, run: { ...ok, updatedAt: '1' } },
    { v: 1, run: { ...ok, steps: null } },
    { v: 1, run: { ...ok, steps: { a: null } } },
    { v: 1, run: { ...ok, steps: { a: { status: 'weird', attempts: 0, dueAt: null } } } },
    { v: 1, run: { ...ok, steps: { a: { status: 'pending', attempts: 1.5, dueAt: null } } } },
    { v: 1, run: { ...ok, steps: { a: { status: 'pending', attempts: 0, dueAt: 'soon' } } } },
    { v: 1, run: { ...ok, steps: { a: { status: 'running', attempts: 1 } } } },
  ];
  for (const value of bad) {
    assert.equal(decodeWorkflowRun(JSON.stringify(value)), null, JSON.stringify(value));
  }
});

test('workflowStepInput skips incomplete producers and takes matching outputs', () => {
  const mod = parse(SOURCE, 'main.arc');
  const wf = mod.workflows[0]!;
  const step = (name: string) => wf.steps.find((item) => item.name === name)!;
  assert.deepEqual(workflowStepInput(wf, step('c'), run({ a: DONE })), { x: 'v' });
  const noOutput = { status: 'succeeded' as const, attempts: 1, dueAt: null };
  assert.deepEqual(workflowStepInput(wf, step('c'), run({ a: noOutput })), {}, 'an old record without output passes no port');
  assert.deepEqual(workflowStepInput(wf, step('c'), run({ a: { ...DONE, status: 'failed' } })), {});
  assert.deepEqual(workflowStepInput(wf, step('c'), run({})), {}, 'the producer is missing from the run record');
  assert.deepEqual(workflowStepInput(wf, step('d'), run({ b: DONE })), {}, 'a producer of another type is not the port source');
  assert.deepEqual(workflowStepInput(wf, step('e'), run({ ghost: DONE })), {}, 'a need naming no declared step is ignored');
  const untyped = { ...step('c'), params: [{ ...step('c').params[0]!, type: null }] } as unknown as typeof wf.steps[number];
  assert.deepEqual(workflowStepInput(wf, untyped, run({ a: DONE })), {}, 'a parameter without a named type is skipped');
});
