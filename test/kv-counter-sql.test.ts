// B211: io.counter is store.incrby on the raw key (B174). A service with both
// sql and kv builds one facade through kvOver, and 'incrby' was missing from
// its kvOnly set, so the call went to the sql client and died with
// 'store.incrby is not a function'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.kv @1',
  'type Item = { id: uuid, name: string }',
  'service Mixed : http {',
  '  uses db: sql',
  '  uses counters: kv',
  '  effects { allow db.insert, db.fetch, counters.counter, counters.get }',
  '  contract {',
  '    public op bump(id: string) -> int {',
  '      route: "GET /v1/bump"',
  '      effects: counters.counter',
  '    }',
  '    public op keep(id: uuid, name: string) -> Item {',
  '      route: "POST /v1/items"',
  '      effects: db.insert',
  '    }',
  '  }',
  '}',
  'environment dev { bind db -> postgres bind counters -> redis }',
].join(String.fromCharCode(10));

const bodies = {
  bump: [
    'export async function bump(input, io) {',
    '  const n = await io.counter(input.id);',
    '  return { result: n };',
    '}',
  ].join(String.fromCharCode(10)),
  keep: [
    'export async function keep(input, io) {',
    '  await io.insert("Item", { id: input.id, name: input.name });',
    '  return { result: { id: input.id, name: input.name } };',
    '}',
  ].join(String.fromCharCode(10)),
};

const get = (svc: { base: string }, path: string) => fetch(svc.base + path);

const post = (svc: { base: string }, path: string, body: unknown) =>
  fetch(svc.base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('io.counter works next to sql, and the value is the raw key', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const id = '11111111-1111-4111-8111-111111111111';
    const first = await get(svc, '/v1/bump?id=hits');
    assert.equal(first.status, 200, 'the counter answers instead of 500');
    assert.equal(await first.json(), 1);
    const second = await get(svc, '/v1/bump?id=hits');
    assert.equal(await second.json(), 2);

    // A counter is the raw key, not the msg: record envelope (B174), so a
    // second id is a counter of its own rather than a row next to it.
    const other = await get(svc, '/v1/bump?id=visits');
    assert.equal(await other.json(), 1, 'a new key starts at one');

    const kept = await post(svc, '/v1/items', { id, name: 'bolt' });
    assert.equal(kept.status, 201, 'sql writes still go to the sql store');
  } finally {
    await svc.stop();
  }
});

test('the generated facade sends incrby to the kv store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-kv-counter-'));
  try {
    const built = await buildExample(parse(spec, 'main.arc'), dir, {});
    const source = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    const line = source.split(String.fromCharCode(10)).find((row) => row.includes('const kvOnly = new Set('));
    assert.ok(line, 'the facade is emitted');
    assert.match(line as string, /'incrby'/, 'the raw-key counter stays on the kv alias');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
