import { test } from 'node:test';
import assert from 'node:assert/strict';

// `ttl` is the one `uses` parameter an adapter executes, and it behaves
// differently per driver: on kv it is the lifetime of every record, entity rows
// included; on sql it bounds the adapter's own rows ('msg:', 'outbox:') and
// never entity tables. B124: no declared ttl means no expiry on either driver
// (the old silent 999 s expired a kv domain store after 16 minutes), while the
// message key (`CONFIG.instant`) keeps the same value so a one-time link still
// expires when ttl is explicit. These tests pin the contract the docs state.

const spec = (store: string, ttl: string | null) => [
  'module ledger @0.1.0 {}',
  '',
  'use capability arcod.std.' + (store === 'sql' ? 'sql' : 'kv') + ' @1',
  'use capability arcod.std.ids @1',
  '',
  'type EntryId = uuid',
  'type Entry = { id: EntryId, amount: int }',
  '',
  'error Invalid',
  '',
  'service Ledger : http {',
  '  uses store: ' + store + (ttl ? '(ttl: ' + ttl + ')' : ''),
  '  uses uuid: ids',
  '',
  '  effects {',
  '    allow store.insert, store.fetch, uuid.new',
  '  }',
  '',
  '  contract {',
  '    public op add(amount: int) -> { ok: bool } {',
  '      route: "POST /v1/add"',
  '      effects: store.insert',
  '      errors: Invalid',
  '      post: result != null',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const impl = {
  add: [
    'export async function add(input, io) {',
    '  await io.insert("Entry", { id: io.new(), amount: Number(input.amount) });',
    '  return { result: { ok: true } };',
    '}',
  ].join('\\n'),
};

async function emit(store: string, ttl: string | null): Promise<string> {
  const { emitService } = await import('../src/emit/service.ts');
  const { parse } = await import('../src/parser.ts');
  return emitService(parse(spec(store, ttl), 'main.arc'), { impl });
}

function configValue(source: string, key: string): unknown {
  const start = source.indexOf('const CONFIG = ');
  assert.notEqual(start, -1, 'the bundle carries CONFIG');
  const end = source.indexOf('};', start);
  const body = source.slice(start + 'const CONFIG = '.length, end + 1);
  return (JSON.parse(body) as Record<string, unknown>)[key];
}

function ioInsertBody(source: string): string {
  const start = source.indexOf('    async insert(entity, record) {');
  assert.notEqual(start, -1, 'the io facade has an insert');
  const end = source.indexOf('    async ', start + 10);
  return source.slice(start, end < 0 ? start + 2000 : end);
}

test('kv without ttl keeps its records: 0 and no-expiry writes', async () => {
  const source = await emit('kv', null);
  assert.equal(configValue(source, 'ttlMs'), 0, 'no ttl is no expiry, not 999 s');
  assert.equal(configValue(source, 'instant'), 0, 'messages inherit the same explicit ttl');
  assert.match(ioInsertBody(source), /CONFIG\.ttlMs/, 'a kv entity row is written with the storage TTL');
  // The adapters must treat 0 as 'keep': PX 0 is a redis error and a memory
  // row stamped with now is gone before the next read.
  assert.match(source, /if \(!\(Number\(ttlMs\) > 0\)\) return this\.command\('SET', key, value\);/);
  assert.match(source, /const expires = Number\(ttlMs\) > 0 \? Date\.now\(\) \+ Number\(ttlMs\) : Infinity/);
});

test('kv takes the ttl from the uses clause, messages included', async () => {
  const source = await emit('kv', '7d');
  assert.equal(configValue(source, 'ttlMs'), 7 * 24 * 60 * 60 * 1000);
  assert.equal(configValue(source, 'instant'), 7 * 24 * 60 * 60 * 1000);
});

test('sql never puts the ttl on an entity row', async () => {
  const source = await emit('sql', '7d');
  assert.equal(configValue(source, 'ttlMs'), 7 * 24 * 60 * 60 * 1000, 'the adapter rows still get the ttl');
  const body = ioInsertBody(source);
  assert.match(body, /store\.entityInsert\(meta\.table/, 'the entity goes to its table');
  assert.equal(body.includes('ttl'), false, 'an entity table has no expiry column');
});
