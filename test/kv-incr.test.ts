import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

// B126: a counter that a body bumps through update() is a read-modify-write, so
// two requests that read the same value both write the same next value and one
// step is lost. incr() is one store step on every adapter: a Lua script on
// redis, the same map entry in one tick in memory, one UPDATE in sql.

const spec = [
  'module counters @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.ids @1',
  '',
  'type Counter = { id: uuid, name: string, hits: int }',
  '',
  'error Invalid',
  'error NotFound',
  'error Conflict',
  '',
  'service Counters : http {',
  '  uses store: kv',
  '  uses uuid: ids',
  '',
  '  effects { allow store.insert, store.fetch, store.incr, uuid.new }',
  '',
  '  rules {',
  '    unique Counter.name',
  '  }',
  '',
  '  contract {',
  '    public op create(name: string) -> Counter {',
  '      route: "POST /v1/counters"',
  '      effects: store.insert, uuid.new',
  '      errors: Invalid, Conflict',
  '      post: result != null',
  '    }',
  '',
  '    public op bump(id: uuid, by: int) -> { hits: int } {',
  '      route: "POST /v1/counters/:id/bump"',
  '      effects: store.incr',
  '      errors: Invalid, NotFound',
  '      post: result.hits > 0',
  '    }',
  '',
  '    public op bumpField(id: uuid, field: string, by: int) -> { hits: int } {',
  '      route: "POST /v1/counters/:id/bump-field"',
  '      effects: store.incr',
  '      errors: Invalid, NotFound',
  '      post: result != null',
  '    }',
  '',
  '    public op read(id: uuid) -> Counter {',
  '      route: "GET /v1/counters/:id"',
  '      effects: store.fetch',
  '      errors: NotFound',
  '      post: result != null',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const impl = {
  create: [
    'export async function create(input, io) {',
    '  const record = { id: io.new(), name: String(input.name), hits: 0 };',
    "  await io.insert('Counter', record);",
    '  return { result: record };',
    '}',
  ].join(String.fromCharCode(10)),
  bump: [
    'export async function bump(input, io) {',
    "  const hits = await io.incr('Counter', String(input.id), 'hits', Number(input.by));",
    '  return { result: { hits } };',
    '}',
  ].join(String.fromCharCode(10)),
  bumpField: [
    'export async function bumpField(input, io) {',
    "  const hits = await io.incr('Counter', String(input.id), String(input.field), 1);",
    '  return { result: { hits } };',
    '}',
  ].join(String.fromCharCode(10)),
  read: [
    'export async function read(input, io) {',
    "  const record = await io.fetch('Counter', String(input.id));",
    '  return { result: record };',
    '}',
  ].join(String.fromCharCode(10)),
};

test('ten racing incr calls keep every step', async () => {
  const svc = await startService(spec, { impl });
  try {
    const created = await fetch(svc.base + '/v1/counters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'shared' }),
    });
    assert.equal(created.status, 201);
    const counter = await created.json();
    const bump = () => fetch(svc.base + '/v1/counters/' + counter.id + '/bump', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ by: 1 }),
    });
    const answers = await Promise.all(Array.from({ length: 10 }, bump));
    const seen = [];
    for (const answer of answers) {
      assert.ok(answer.status === 200 || answer.status === 201, 'bump answered ' + answer.status);
      seen.push((await answer.json()).hits);
    }
    assert.deepEqual(seen.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const read = await fetch(svc.base + '/v1/counters/' + counter.id);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).hits, 10);
  } finally {
    await svc.stop();
  }
});

test('incr refuses a missing record and a field that is not a number', async () => {
  const svc = await startService(spec, { impl });
  try {
    const missing = await fetch(svc.base + '/v1/counters/7c9e6679-7425-40de-944b-e07fc1f90ae7/bump', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ by: 1 }),
    });
    assert.equal(missing.status, 404);

    const created = await fetch(svc.base + '/v1/counters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'typed' }),
    });
    const counter = await created.json();
    const wrongField = await fetch(svc.base + '/v1/counters/' + counter.id + '/bump-field', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'nope', by: 1 }),
    });
    assert.equal(wrongField.status, 400);
    const text = await fetch(svc.base + '/v1/counters/' + counter.id + '/bump-field', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ field: 'name', by: 1 }),
    });
    assert.equal(text.status, 400);
    const unchanged = await fetch(svc.base + '/v1/counters/' + counter.id);
    assert.equal((await unchanged.json()).hits, 0);
  } finally {
    await svc.stop();
  }
});

// The same contract on sql: one UPDATE of the named column, never a
// read-modify-write. The memory sql driver answers in one tick, so the race
// test is the same ten writers.
const sqlSpec = spec
  .split('arcod.std.kv').join('arcod.std.sql')
  .split('uses store: kv').join('uses store: sql');

test('ten racing incr calls keep every step on sql', async () => {
  const svc = await startService(sqlSpec, { impl });
  try {
    const created = await fetch(svc.base + '/v1/counters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'shared' }),
    });
    assert.equal(created.status, 201);
    const counter = await created.json();
    const answers = await Promise.all(Array.from({ length: 10 }, () => fetch(svc.base + '/v1/counters/' + counter.id + '/bump', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ by: 1 }),
    })));
    for (const answer of answers) assert.ok(answer.status === 200 || answer.status === 201, 'bump answered ' + answer.status);
    const read = await fetch(svc.base + '/v1/counters/' + counter.id);
    assert.equal(read.status, 200);
    assert.equal((await read.json()).hits, 10);
  } finally {
    await svc.stop();
  }
});
