import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

// B130: the unique claim of a kv record lived forever. A row with ttl: 1s was
// gone, its claim was not, and the same unique value could never be taken
// again — a Conflict for a name nobody held any more. The claim now carries
// the record's ttl, so expiry frees the value.

const spec = [
  'module fences @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.ids @1',
  '',
  'type Fence = { id: uuid, name: string }',
  '',
  'error Invalid',
  'error Conflict',
  '',
  'service Fences : http {',
  '  uses store: kv(ttl: 1s)',
  '  uses uuid: ids',
  '',
  '  effects { allow store.insert, uuid.new }',
  '',
  '  rules {',
  '    unique Fence.name',
  '  }',
  '',
  '  contract {',
  '    public op create(name: string) -> Fence {',
  '      route: "POST /v1/fences"',
  '      effects: store.insert, uuid.new',
  '      errors: Invalid, Conflict',
  '      post: result != null',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const impl = {
  create: [
    'export async function create(input, io) {',
    '  const record = { id: io.new(), name: String(input.name) };',
    "  await io.insert('Fence', record);",
    '  return { result: record };',
    '}',
  ].join(String.fromCharCode(10)),
};

test('an expired kv record frees its unique claim', async () => {
  const svc = await startService(spec, { impl });
  try {
    const create = (name: string) => fetch(svc.base + '/v1/fences', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.equal((await create('taken')).status, 201);
    assert.equal((await create('taken')).status, 409, 'a live record still holds its value');
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal((await create('taken')).status, 201, 'the expired record released the claim');
  } finally {
    await svc.stop();
  }
});
