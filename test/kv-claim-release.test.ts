// B285: claim writes a raw key (B221), while del and has read the msg: record
// space. A business refusal that held a claim therefore could not free it:
// io.del(claimKey) was a no-op and the station stayed blocked for the whole
// ttl. release deletes the same raw key claim wrote and says whether it was
// held; del still removes the msg:<id> record and never touches a claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'service Gate : http {',
  '  uses store: kv',
  '  effects { allow store.claim, store.release, store.set, store.del, store.load }',
  '  contract {',
  '    public op grab(id: string) -> bool {',
  '      route: \"POST /v1/grab\"',
  '      effects: store.claim',
  '    }',
  '    public op release(id: string) -> bool {',
  '      route: \"POST /v1/release\"',
  '      effects: store.release',
  '    }',
  '    public op drop(id: string) -> bool {',
  '      route: \"POST /v1/drop\"',
  '      effects: store.set, store.del, store.load',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> redis }',
].join(String.fromCharCode(10));

const bodies = {
  grab: 'export async function grab(input, io) { return { result: await io.claim(input.id, 60) }; }',
  release: 'export async function release(input, io) { return { result: await io.release(input.id) }; }',
  drop: [
    'export async function drop(input, io) {',
    "  await io.set(input.id, { b: 'row' });",
    '  await io.del(input.id);',
    "  return { result: (await io.load(input.id)) != null };",
    '}',
  ].join(String.fromCharCode(10)),
};

const post = (svc: { base: string }, path: string, body: unknown) =>
  fetch(svc.base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('claim -> release -> claim is true, true, true (B285)', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    assert.equal(await (await post(svc, '/v1/grab', { id: 'lock:report' })).json(), true);
    assert.equal(await (await post(svc, '/v1/grab', { id: 'lock:report' })).json(), false, 'a held claim still refuses');
    const freed = await post(svc, '/v1/release', { id: 'lock:report' });
    assert.equal(freed.status, 201, 'a POST answers the write default');
    assert.equal(await freed.json(), true, 'release frees the raw key claim wrote');
    assert.equal(await (await post(svc, '/v1/grab', { id: 'lock:report' })).json(), true, 'the station is free again, before the ttl');
    assert.equal(await (await post(svc, '/v1/release', { id: 'lock:report' })).json(), true);
    assert.equal(await (await post(svc, '/v1/release', { id: 'lock:report' })).json(), false, 'releasing a free key answers false');
  } finally {
    await svc.stop();
  }
});

test('del keeps the record space: it does not free a claim (B285)', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    assert.equal(await (await post(svc, '/v1/grab', { id: 'row:1' })).json(), true);
    assert.equal(await (await post(svc, '/v1/drop', { id: 'row:1' })).json(), false, 'the msg: record is gone');
    assert.equal(await (await post(svc, '/v1/grab', { id: 'row:1' })).json(), false, 'the claim on the raw key is still held');
  } finally {
    await svc.stop();
  }
});
