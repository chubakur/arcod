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

test('an auth.actor operation with a declared Unauthorized error guards the actor', () => {
  const spec = [
    'module m @0.1.0 {}',
    'type Item = { id: uuid, owner: string }',
    'error Unauthorized',
    'service S : http {',
    '  uses store: kv',
    '  uses auth: identity',
    '  contract {',
    '    auth op list() -> list<Item> {',
    '      route: "GET /v1/items"',
    '      effects: store.scan, auth.actor',
    '      errors: Unauthorized',
    '    }',
    '  }',
    '}',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.ok(plan.steps.includes("if (!actor) return { error: 'Unauthorized' }"), plan.steps.join(' | '));
});

test('a directory listing answers users when auth.users is allowed', () => {
  const spec = [
    'module m @0.1.0 {}',
    'type User = { id: string, name: string }',
    'service S : http {',
    '  uses auth: identity',
    '  contract {',
    '    auth op list() -> list<User> {',
    '      route: "GET /v1/users"',
    '      effects: auth.users',
    '    }',
    '  }',
    '}',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.deepEqual(plan.steps, ['users = await io.users()', 'return { result: users }']);
  assert.ok(plan.intents.includes('directory'));
});

test('blob.put without a bytes parameter is left unresolved, never invented', () => {
  const spec = [
    'module m @0.1.0 {}',
    'use capability arcod.std.blob @1',
    'service S : http {',
    '  uses files: blob',
    '  contract {',
    '    public op save(id: uuid, name: string) -> string {',
    '      route: "POST /v1/files"',
    '      effects: files.put',
    '    }',
    '  }',
    '}',
    'environment dev { bind files -> s3(host: "s3", port: 9000) }',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.ok(plan.unresolved.some((line) => /blob\.put is declared but the operation has no bytes parameter/.test(line)), plan.unresolved.join(' | '));
});

test('an operation with no effects and no result still answers an object', () => {
  const spec = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op ping() {',
    '      route: "GET /v1/ping"',
    '    }',
    '  }',
    '}',
    '',
  ].join(NL);
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0];
  const plan = planBody(mod, svc, svc.contract[0]);
  assert.deepEqual(plan.steps, ['return {}']);
});
