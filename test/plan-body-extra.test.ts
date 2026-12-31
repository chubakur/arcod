// Plan-body branches outside the example flows: an optional field of a stored
// entity defaults to null, and a once-consumed operation with no declared
// error is reported as unresolved instead of emitting a broken guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { planBody } from '../src/plan-body.ts';
import { buildPrompts, formatPrompts } from '../src/prompts.ts';

test('an optional field of a stored entity is written as null', () => {
  const source = `module extra @0.1.0 {}
type Card = { id: uuid, title: string, note: string? }
service S : http {
  uses store: kv
  uses uuid: ids
  contract {
    public op create(title: string) -> Card {
      route: "POST /v1/cards"
      effects: store.set, uuid.new
    }
  }
}
`;
  const mod = parse(source, 'extra.arc');
  const svc = mod.services[0]!;
  const op = svc.contract[0]!;
  assert.ok(op.kind === 'op');
  const plan = planBody(mod, svc, op);
  assert.ok(
    plan.steps.some((step) => step === 'record = { id: id, title: title, note: null }'),
    plan.steps.join(' | '),
  );
});

test('a once-consumed op without an error is unresolved and printed by formatPrompts', () => {
  const source = `module extra @0.1.0 {}
type Card = { id: uuid, title: string }
service S : http {
  uses store: kv
  uses uuid: ids
  contract {
    public op read(id: uuid) -> Card {
      route: "GET /v1/cards/:id"
    }
  }
  rules {
    invariant read.once: once(read, by: id)
  }
}
`;
  const mod = parse(source, 'extra.arc');
  const svc = mod.services[0]!;
  const op = svc.contract[0]!;
  assert.ok(op.kind === 'op');
  const plan = planBody(mod, svc, op);
  assert.deepEqual(plan.unresolved, ['consume is required but the operation declares no error for an already consumed value']);
  assert.ok(!plan.steps.some((step) => step.includes('takeIf')), 'no guard is emitted without an error');
  const set = buildPrompts(mod, { format: 'compact' });
  assert.match(formatPrompts(set), /unresolved: .*consume is required/);
});

test('a blob read loads the object body through io.blobGet', () => {
  const source = `module extra @0.1.0 {}
service S : http {
  uses files: blob
  uses store: kv
  contract {
    public op download(id: uuid) -> bytes {
      route: "GET /v1/files/:id"
      effects: store.get, files.get
    }
  }
}
`;
  const mod = parse(source, 'extra.arc');
  const svc = mod.services[0]!;
  const op = svc.contract[0]!;
  assert.ok(op.kind === 'op');
  const plan = planBody(mod, svc, op);
  assert.ok(plan.steps.includes('body = await io.blobGet(id)'), plan.steps.join(' | '));
  assert.ok(plan.intents.includes('read-object'));
});
