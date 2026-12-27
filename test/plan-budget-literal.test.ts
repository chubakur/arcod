// A `budget { time: 30 }` literal (not a duration like 30s) still reaches the
// plan as text, rather than being dropped as an unknown expression.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { buildPlan } from '../src/plan.ts';

test('a literal budget time reaches the plan task', () => {
  const mod = parse([
    'module pb @0.1.0 {}',
    'service S : http {',
    '  budget { time: 30 }',
    '  contract {',
    '    public op p() -> string { route: "GET /v1/p" }',
    '  }',
    '}',
  ].join('\n'), 'p.arc');
  const task = buildPlan(mod).tasks.find((item) => item.kind === 'implement');
  assert.deepEqual(task?.budget, { tokens: null, time: '30' });
});
