import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const SPEC = [
  'module guards @0.1.0 {',
  '}',
  '',
  'type Receipt = { id: string }',
  'error Invalid',
  '',
  'service Guarded : http {',
  '  uses store: kv(ttl: 60s)',
  '',
  '  contract {',
  '    public op reserve(amount: int, id: string) -> Receipt {',
  '      route: "POST /v1/reserve"',
  '      errors: Invalid',
  '      pre: amount > 0',
  '      pre: amount <= 1000',
  '      post: result != null',
  '    }',
  '',
  '    public op consume(id: string) -> Receipt {',
  '      route: "POST /v1/consume"',
  '      post: !store.has(id)',
  '    }',
  '',
  '    public op leak(id: string) -> Receipt {',
  '      route: "POST /v1/leak"',
  '      post: !store.has(id)',
  '    }',
  '',
  '    public op broken(id: string) -> Receipt {',
  '      route: "POST /v1/broken"',
  '      post: result != null',
  '    }',
  '  }',
  '',
  '  effects {',
  '    allow store.has, store.set, store.del, store.get',
  '  }',
  '}',
].join('\n');

const IMPL = {
  reserve: [
    'export async function reserve(input, io) {',
    '  await io.set(input.id, { id: input.id });',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  consume: [
    'export async function consume(input, io) {',
    '  await io.del(input.id);',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  leak: [
    'export async function leak(input, io) {',
    '  await io.set(input.id, { id: input.id });',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  broken: [
    'export async function broken(input, io) {',
    '  return { result: null };',
    '}',
  ].join('\n'),
};

async function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('pre: violation answers 422 before the body runs', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const denied = await post(svc.base, '/v1/reserve', { amount: 0, id: 'a' });
    assert.equal(denied.status, 422);
    const body = await denied.json();
    assert.equal(body.error, 'PreconditionFailed');
    assert.match(body.message, /precondition failed: reserve/);

    const tooMuch = await post(svc.base, '/v1/reserve', { amount: 1001, id: 'b' });
    assert.equal(tooMuch.status, 422);

    const ok = await post(svc.base, '/v1/reserve', { amount: 5, id: 'c' });
    assert.equal(ok.status, 201);
    assert.deepEqual(await ok.json(), { id: 'c' });
  } finally {
    await svc.stop();
  }
});

test('post: on result passes, a false post: is a 500 and never the result', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const consumed = await post(svc.base, '/v1/consume', { id: 'x' });
    assert.equal(consumed.status, 201);
    assert.deepEqual(await consumed.json(), { id: 'x' });

    const leaked = await post(svc.base, '/v1/leak', { id: 'y' });
    assert.equal(leaked.status, 500);
    assert.equal((await leaked.json()).error, 'Internal');

    const broken = await post(svc.base, '/v1/broken', { id: 'z' });
    assert.equal(broken.status, 500);
    const body = await broken.json();
    assert.equal(body.error, 'Internal');
    assert.match(body.message, /postcondition failed: broken/);
  } finally {
    await svc.stop();
  }
});

test('guards off: pre: stays declarative and the body answers', async () => {
  const svc = await startService(SPEC, { impl: IMPL, guards: 'off' });
  try {
    const res = await post(svc.base, '/v1/reserve', { amount: 0, id: 'a' });
    assert.equal(res.status, 201);
  } finally {
    await svc.stop();
  }
});

function diagnosticsFor(extraClause: string): string[] {
  const spec = [
    'module predicate @0.1.0 {',
    '}',
    'type Receipt = { id: string }',
    'error Invalid',
    'service Guarded : http {',
    '  contract {',
    '    public op run(amount: int) -> Receipt {',
    '      route: "POST /v1/run"',
    '      errors: Invalid',
    '      ' + extraClause,
    '    }',
    '  }',
    '}',
  ].join('\n');
  return check(parse(spec, 'main.arc')).filter((d) => d.code === 'A150').map((d) => d.code);
}

test('check rejects predicates the runtime cannot evaluate (A150)', () => {
  assert.deepEqual(diagnosticsFor('pre: amount > 0'), []);
  assert.deepEqual(diagnosticsFor('pre: result != null'), ['A150']);
  assert.deepEqual(diagnosticsFor('pre: missing > 0'), ['A150']);
  assert.deepEqual(diagnosticsFor('pre: len(amount) > 0'), ['A150']);
  assert.deepEqual(diagnosticsFor('post: result is NotFound'), ['A150']);
});
