// A body reaches kv through one door and every kit opens one kv client, so a
// second kv alias used to pass check while its bind and env vars were ignored
// and both aliases shared the first store. A156 names the second alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const twoKv = [
  'module shop @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'service Api : http {',
  '  uses store: kv',
  '  uses cache: kv(ttl: 60s)',
  '  contract { public op get(id: string) -> string { route: "GET /v1/i/:id" } }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind cache -> redis(host: "cache", port: 6380)',
  '}',
].join(String.fromCharCode(10));

test('A156: a second kv alias is refused and names both stores', () => {
  const diags = check(parse(twoKv, 'kv.arc'), {}).filter((item) => item.code === 'A156');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.cache');
  assert.equal(diags[0]?.message, 'service Api declares 2 kv stores (store, cache): the runtime opens one kv store per service, so cache would share store');
  assert.match(diags[0]?.hint ?? '', /keep one kv alias/);
});

test('A156: a single kv alias stays valid', () => {
  const source = twoKv.replace('  uses cache: kv(ttl: 60s)', '').replace('  bind cache -> redis(host: "cache", port: 6380)', '');
  const diags = check(parse(source, 'kv.arc'), {}).filter((item) => item.code === 'A156');
  assert.deepEqual(diags, []);
});

test('A156: a kv alias beside the sql store is the one kv store and stays valid', () => {
  const source = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.kv @1',
    'type Doc = { id: string, body: string }',
    'service Archive : http {',
    '  uses store: sql',
    '  uses cache: kv(ttl: 900s)',
    '  rules { store Doc -> store }',
    '  contract { public op read(id: string) -> Doc { route: "GET /v1/docs/:id" } }',
    '}',
    'environment dev {',
    '  bind store -> mysql',
    '  bind cache -> redis',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'kv.arc'), {}).filter((item) => item.code === 'A156');
  assert.deepEqual(diags, []);
});
