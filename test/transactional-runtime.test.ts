// B206 runtime: a transaction that rolls back leaves no first row behind.
// The memory sql driver now keeps a snapshot, so this runs in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Account = { id: uuid, owner: string }',
  'service Bank : http {',
  '  uses store: sql',
  '  rules { unique Account.id }',
  '  contract {',
  '    transactional op open(id: uuid, owner: string, boom: string) -> Account {',
  '      route: "POST /v1/accounts"',
  '      effects: store.insert, store.get',
  '      errors: Conflict',
  '    }',
  '    public op get(id: uuid) -> Account {',
  '      route: "GET /v1/accounts/:id"',
  '      effects: store.get',
  '      errors: NotFound',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> postgres }',
].join(String.fromCharCode(10));

const bodies = {
  open: [
    'export async function open(input, io) {',
    "  await io.insert('Account', { id: input.id, owner: input.owner });",
    "  if (input.boom === 'yes') throw Object.assign(new Error('boom'), { error: 'Conflict' });",
    '  return { result: { id: input.id, owner: input.owner } };',
    '}',
  ].join(String.fromCharCode(10)),
  get: [
    'export async function get(input, io) {',
    "  const rec = await io.fetch('Account', input.id);",
    "  if (!rec) return { error: 'NotFound' };",
    "  return { result: rec };",
    '}',
  ].join(String.fromCharCode(10)),
};

test('a rolled-back transactional body leaves no row behind', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const id = '11111111-1111-4111-8111-111111111111';
    const failed = await fetch(svc.base + '/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, owner: 'ann', boom: 'yes' }),
    });
    assert.equal(failed.status, 409, 'the declared Conflict is the answer');
    const after = await fetch(svc.base + '/v1/accounts/' + id);
    assert.equal(after.status, 404, 'the first insert was rolled back');

    const ok = await fetch(svc.base + '/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, owner: 'ann', boom: 'no' }),
    });
    assert.equal(ok.status, 201);
    const read = await fetch(svc.base + '/v1/accounts/' + id);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).owner, 'ann');
  } finally {
    await svc.stop();
  }
});
