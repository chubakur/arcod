// B206: a transactional op is explicit. The runtime wraps the whole body in
// one SQL transaction (the store gate stays exclusive), refuses the clause on a
// service without a sql store (A125) and warns when the body declares no write
// (A126), so the word never means "maybe atomic".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { formatSource } from '../src/fmt.ts';

const header = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.kv @1',
  'type Order = { id: uuid, total: int }',
];

const sqlService = [
  'service Shop : http {',
  '  uses store: sql',
  '  contract {',
  '    transactional op place(id: uuid, total: int) -> Order {',
  '      route: "POST /v1/orders"',
  '      effects: store.insert, store.updateWhere',
  '    }',
  '  }',
  '}',
  'environment prod { bind store -> postgres }',
];

const spec = (lines: string[]) => parse([...header, ...lines].join(String.fromCharCode(10)), 'tx.arc');
const codes = (lines: string[]) => check(spec(lines)).map((d) => d.code);

test('a transactional op on a sql store is clean and keeps the keyword', () => {
  const mod = spec(sqlService);
  const found = codes(sqlService);
  assert.deepEqual(found.filter((code) => code === 'A125' || code === 'A126'), []);
  assert.equal(mod.services[0].contract[0].transactional, true);
  assert.match(formatSource([...header, ...sqlService].join(String.fromCharCode(10)), 'tx.arc'), /transactional op place\(/);
});

test('A125 names a transactional op without a sql store', () => {
  const lines = [
    'service Shop : http {',
    '  uses counters: kv',
    '  contract {',
    '    transactional op place(id: uuid) -> int {',
    '      route: "POST /v1/orders"',
    '      effects: counters.set',
    '    }',
    '  }',
    '}',
    'environment prod { bind counters -> redis }',
  ];
  const diags = check(spec(lines)).filter((d) => d.code === 'A125');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /needs a sql store/);
  assert.match(diags[0].message, /Shop/);
});

test('A126 warns when the transaction would wrap no write', () => {
  const lines = [
    'service Shop : http {',
    '  uses store: sql',
    '  contract {',
    '    transactional op peek(id: uuid) -> Order {',
    '      route: "GET /v1/orders"',
    '      effects: store.get',
    '    }',
    '  }',
    '}',
    'environment prod { bind store -> postgres }',
  ];
  const diags = check(spec(lines)).filter((d) => d.code === 'A126');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].severity, 'warning');
  assert.match(diags[0].message, /wrap nothing/);
});

test('the emitted service routes a transactional op through the gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-tx-op-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir);
  await writeFile(join(implDir, 'place.mjs'), 'export async function place(input, io) { return { id: input.id, total: input.total }; }' + String.fromCharCode(10));
  const ast = spec(sqlService);
  const built = await buildExample(ast, dir, { implDir });
  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(code.includes('const TX_OPS = new Set(["place"])'), 'the op is marked transactional');
  assert.ok(code.includes('const tx = TX_OPS.has(opName);'), 'the request reads the set');
  assert.ok(code.includes('out = await STORE_GATE.hold(async () => {'), 'the store is held exclusively');
  assert.ok(code.includes('await store.begin();') && code.includes('await store.rollback();'), 'begin and rollback are emitted');
});

test('a public transactional op keeps both words in fmt', () => {
  const lines = [
    'service Shop : http {',
    '  uses store: sql',
    '  contract {',
    '    public transactional op place(id: uuid) -> Order {',
    '      route: "POST /v1/orders"',
    '      effects: store.insert',
    '    }',
    '  }',
    '}',
    'environment prod { bind store -> postgres }',
  ];
  const printed = formatSource([...header, ...lines].join(String.fromCharCode(10)), 'tx.arc');
  assert.match(printed, /public transactional op place\(/);
  const mod = spec(lines);
  assert.equal(mod.services[0].contract[0].isPublic, true);
  assert.equal(mod.services[0].contract[0].transactional, true);
});

test('A127 names a runtime kit that does not open the transaction', () => {
  const lines = [
    'service Shop : http {',
    '  language: python',
    '  uses store: sql',
    '  contract {',
    '    transactional op place(id: uuid) -> Order {',
    '      route: "POST /v1/orders"',
    '      effects: store.insert',
    '    }',
    '  }',
    '}',
    'environment prod { bind store -> postgres }',
  ];
  const diags = check(spec(lines)).filter((d) => d.code === 'A127');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /python kit/);
  assert.match(diags[0].message, /without a transaction/);
});

test('transactional is refused on a job', () => {
  const lines = [
    'service Shop : http {',
    '  uses store: sql',
    '  contract {',
    '    transactional job sweep() {',
    '      on: store.items',
    '    }',
    '  }',
    '}',
    'environment prod { bind store -> postgres }',
  ];
  assert.throws(() => spec(lines), /transactional/);
});

// A128: the saga runner and the failure hook call an own body directly
// (OWN_OPS), not through the request path that opens the transaction. A
// transactional op named there would run outside one, so the model is refused
// instead of quietly losing atomicity. A qualified name goes over http and
// keeps the transaction.
const sagaSpec = (call: string, hook = '') => [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.queue @1',
  'type Order = { id: uuid, total: int }',
  'service Shop : http {',
  '  uses store: sql',
  '  uses events: queue',
  '  contract {',
  '    transactional op place(id: uuid, total: int) -> Order {',
  '      route: "POST /v1/orders"',
  '      effects: store.insert',
  '    }',
  '    transactional op report(step: string, error: string) -> Order {',
  '      route: "POST /v1/report"',
  '      effects: store.insert',
  '    }',
  '    op undo(id: uuid) -> Order {',
  '      route: "POST /v1/undo"',
  '      effects: store.remove',
  '    }',
  '    op peek(id: uuid) -> Order {',
  '      route: "GET /v1/peek/:id"',
  '      effects: store.fetch',
  '    }',
  '    job drive(id: uuid) { on: events.t saga: checkout' + hook + ' }',
  '  }',
  '  saga checkout {',
  '    step place { call: ' + call + ' compensate: undo }',
  '  }',
  '}',
  'environment prod { bind store -> postgres }',
].join(String.fromCharCode(10));

test('A128 refuses a transactional op as a saga step', () => {
  const diags = check(parse(sagaSpec('place'), 'tx.arc')).filter((d) => d.code === 'A128');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /transactional op place/);
  assert.match(diags[0].message, /step checkout\.place/);
  assert.match(diags[0].message, /no transaction opens/);
  assert.match(diags[0].hint || '', /call it over http/);
});

test('A128 keeps a qualified saga call that goes over http', () => {
  const diags = check(parse(sagaSpec('Shop.place'), 'tx.arc')).filter((d) => d.code === 'A128');
  assert.deepEqual(diags, [], 'a qualified name is a remote call, so the step opens its own transaction');
});

test('A128 refuses a transactional op as a failure hook', () => {
  const diags = check(parse(sagaSpec('undo', ' on failure: report'), 'tx.arc')).filter((d) => d.code === 'A128');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /transactional op report/);
  assert.match(diags[0].message, /failure hook of drive/);
});
