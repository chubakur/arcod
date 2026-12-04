// B218: A126 reads the service block too. The service `effects { allow ... }`
// is the base list and the operation clause narrows it, so a transactional op
// that writes what the service already allows does not get a false "wraps
// nothing" warning. An explicit `effects: none` stays empty, and a service
// `deny` keeps its veto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const header = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Order = { id: uuid, total: int }',
];

function spec(lines: string[]) {
  return parse([...header, ...lines].join(String.fromCharCode(10)), 'a126.arc');
}

function a126(lines: string[]) {
  return check(spec(lines)).filter((diag) => diag.code === 'A126');
}

const shop = (block: string[], opEffects?: string) => [
  'service Shop : http {',
  '  uses store: sql',
  '  effects {',
  ...block.map((line) => '    ' + line),
  '  }',
  '  contract {',
  '    transactional op place(id: uuid, total: int) -> Order {',
  '      route: "POST /v1/orders"',
  ...(opEffects ? ['      ' + opEffects] : []),
  '    }',
  '  }',
  '}',
  'environment prod { bind store -> postgres }',
];

test('a write allowed by the service silences A126', () => {
  const lines = shop(['allow store.insert, uuid.new']);
  assert.deepEqual(a126(lines), [], 'the service list is the base the op inherits');
});

test('a transaction that wraps no write still warns', () => {
  const lines = shop(['allow store.get, uuid.new']);
  const diags = a126(lines);
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /wrap nothing/);
});

test('a service deny keeps its veto over an operation name', () => {
  const lines = shop(['allow store.insert, uuid.new', 'deny store.insert']);
  const diags = a126(lines);
  assert.equal(diags.length, 1, 'the denied write is not a write the gate may claim');
  assert.match(diags[0].message, /wrap nothing/);
});

test('an operation that lists its own write keeps working', () => {
  const lines = shop(['allow store.get, uuid.new'], 'effects: store.insert');
  assert.deepEqual(a126(lines), []);
});

test('effects: none is an empty list, not an inherited one', () => {
  const lines = shop(['allow store.insert, uuid.new'], 'effects: none');
  assert.equal(a126(lines).length, 1, 'an explicit empty list wraps nothing');
});