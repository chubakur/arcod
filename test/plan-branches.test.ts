// Body plans for the shapes the model is given: a scan scoped by the actor
// and filtered by a matching query parameter, and an operation that answers
// a record literal built from the stored row and the input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { planBody } from '../src/plan-body.ts';

const NL = String.fromCharCode(10);

test('a list scans, scopes to the actor and filters by a matching parameter', () => {
  const spec = [
    'module m @0.1.0 {}',
    'type Item = { id: uuid, owner: string, title: string, tag: string }',
    'error Unauthorized',
    'service S : http {',
    '  uses store: kv',
    '  uses uuid: ids',
    '  uses auth: identity',
    '  contract {',
    '    auth op list(id: uuid, tag: string) -> list<Item> {',
    '      route: "GET /v1/items"',
    '      effects: store.scan, auth.actor',
    '    }',
    '  }',
    '}',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.deepEqual(plan.steps, [
    'actor = await io.actor()',
    'items = await io.scan()',
    'items = items.filter(item => item.b && item.b.owner === actor.id)',
    'if (tag) items = items.filter(item => item.b.tag === tag)',
    'items = items.map(item => item.b)',
    'return { result: items }',
  ]);
  assert.deepEqual(plan.intents, ['actor', 'scan']);
});

test('an operation returning a record literal names each field', () => {
  const spec = [
    'module m @0.1.0 {}',
    'type Item = { id: uuid, title: string }',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op read(id: uuid) -> { title: string, extra: string } {',
    '      route: "GET /v1/items/:id"',
    '      effects: store.get',
    '    }',
    '  }',
    '}',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.ok(plan.steps.includes('return { result: { title: rec.title, extra: rec.extra } }'), plan.steps.join(' | '));
});
