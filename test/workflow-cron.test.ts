// B395: a cron workflow is armed by the service's job table; the cron
// expression must reach it through workflowCronSchedules. The other trigger
// kinds (manual, after, at, event) and a workflow without a trigger do not
// belong in that table, and workflowsForService decides which workflows a
// service owns by the calls in its steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { workflowCronSchedules, workflowSource, workflowsForService } from '../src/emit/workflow.ts';

const NL = String.fromCharCode(10);

function spec(trigger: string | null, call = 'S.a'): string {
  const rows = [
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
  ];
  if (trigger) rows.push('  ' + trigger);
  rows.push('  step a() -> Text { call: ' + call + ' }', '}');
  return rows.join(NL) + NL;
}

test('a cron workflow is scheduled with its expression and no other trigger is', () => {
  const cron = parse(spec('trigger cron("0 3 * * *")'), 'main.arc');
  assert.deepEqual(workflowCronSchedules(cron.workflows), [
    { name: 'workflow:W', handler: '() => wfStart("W")', everyMs: 0, cron: '0 3 * * *' },
  ]);
  for (const trigger of ['trigger manual', 'trigger after 5s', 'trigger at(2026-12-31T00:00:00Z)', 'trigger event("orders")', null]) {
    const mod = parse(spec(trigger), 'main.arc');
    assert.deepEqual(workflowCronSchedules(mod.workflows), [], 'not a cron schedule: ' + String(trigger));
  }
});

test('workflowsForService matches qualified and bare calls and skips foreign services', () => {
  const own = parse(spec('trigger manual', 'S.a'), 'main.arc');
  assert.equal(workflowsForService(own.workflows, own.services[0]!).length, 1);
  const bare = parse(spec('trigger manual', 'a'), 'main.arc');
  assert.equal(workflowsForService(bare.workflows, bare.services[0]!).length, 1, 'a bare call has no prefix to compare');
  const foreign = parse(spec('trigger manual', 'Other.a'), 'main.arc');
  assert.equal(workflowsForService(foreign.workflows, foreign.services[0]!).length, 0);
});

test('workflowSource describes every trigger form the runtime keeps or skips', () => {
  const cases: Array<[string | null, string]> = [
    ['trigger after S.a', '"trigger":{"kind":"after-job","job":"a"}'],
    ['trigger after 5s', '"trigger":{"kind":"after","delayMs":5000}'],
    ['trigger after 5w', '"trigger":{"kind":"after"}'],
    ['trigger at(2026-12-31T00:00:00Z)', '"trigger":{"kind":"at","atMs":'],
    ['trigger at(not-a-date)', '"trigger":{"kind":"at"}'],
    ['trigger event("orders")', '"trigger":{"kind":"event","topic":"orders"}'],
    ['trigger event(x)', '"trigger":{"kind":"event"}'],
    ['trigger cron("0 3 * * *")', '"trigger":{"kind":"cron","cron":"0 3 * * *"}'],
    ['trigger cron', '"trigger":{"kind":"cron"}'],
    [null, '"trigger":{"kind":"none"}'],
  ];
  for (const [trigger, fragment] of cases) {
    const mod = parse(spec(trigger), 'main.arc');
    const source = workflowSource(mod.services[0]!, mod.workflows, []);
    assert.ok(source.includes(fragment), String(trigger) + ' -> ' + fragment);
  }
});

test('workflow descriptors tolerate missing calls, returns, param types and trigger args', () => {
  const mod = parse(spec('trigger manual'), 'main.arc');
  const svc = mod.services[0]!;
  assert.equal(workflowSource(svc, [], []), '', 'a service without workflows emits no runtime');
  const bare = structuredClone(mod.workflows[0]!);
  bare.trigger = { kind: 'after', args: [], loc: bare.loc };
  const step = bare.steps[0]!;
  step.call = null;
  step.returns = null;
  step.params = [{ name: 'x', type: { kind: 'list' } as never, loc: bare.loc }];
  assert.equal(workflowsForService([bare], svc).length, 0, 'a step without a call is not owned');
  const source = workflowSource(svc, [bare], []);
  assert.ok(source.includes('"trigger":{"kind":"after"}'), 'an after trigger without args falls back to after');
  assert.ok(source.includes('"call":null'));
  assert.ok(source.includes('"returns":null'));
  assert.ok(source.includes('"params":[{"name":"x","type":null}]'));
});
