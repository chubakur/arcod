// B392 slice 1: publish the capability × language matrix and pin every row
// to what `arcod check` actually answers. A kit gap must be named by its
// diagnostic, and a carried feature must not be refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { goUnsupported } from '../src/emit/go.ts';

const L = (lang: string) => lang === 'node' ? '' : '  language: ' + lang + String.fromCharCode(10);
const BASE = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'use capability arcod.std.stream @1',
  'use capability arcod.std.vector @1',
  'use capability arcod.std.blob @1',
  'type Order = { id: uuid }',
];

type Row = { name: string; doc: string; body: string[]; codes: { go?: string; python?: string } };

const ROWS: Row[] = [
  {
    name: 'kv', doc: 'kv store',
    body: ['service S : http {', '__LANG__  uses store: kv', '  effects { allow store.get, store.set }',
      '  contract {', '    op get(k: string) -> string { route: "GET /v1/k/:k" effects: store.get }',
      '    op put(k: string, v: string) -> string { route: "PUT /v1/k/:k" effects: store.set }', '  }', '}',
      'environment dev { bind store -> redis }'],
    codes: {},
  },
  {
    name: 'sql-postgres', doc: 'sql store, Postgres',
    body: ['service S : http {', '__LANG__  uses store: sql', '  effects { allow store.get }',
      '  contract {', '    op get(id: uuid) -> string { route: "GET /v1/o/:id" effects: store.get }', '  }', '}',
      'environment dev { bind store -> postgres }'],
    codes: {},
  },
  {
    name: 'queue', doc: 'queue publish / job consumer',
    body: ['service Jobs : http {', '__LANG__  uses jobs: queue', '  effects { allow jobs.publish }',
      '  contract {', '    op send(x: string) -> string { route: "POST /v1/send" effects: jobs.publish }',
      '  }', '}', 'environment dev { bind jobs -> redis() }'],
    codes: {},
  },
  {
    name: 'queue-rabbitmq', doc: 'queue driver rabbitmq / kafka',
    body: ['service Jobs : http {', '__LANG__  uses jobs: queue', '  effects { allow jobs.publish }',
      '  contract {', '    op send(x: string) -> string { route: "POST /v1/send" effects: jobs.publish }',
      '  }', '}', 'environment dev { bind jobs -> rabbitmq }'],
    codes: { go: 'A160', python: 'A160' },
  },
  {
    name: 'blob', doc: 'blob store',
    body: ['service Files : http {', '__LANG__  uses files: blob',
      '  contract {', '    op put(k: string) -> string { route: "PUT /v1/f/:k" }', '  }', '}',
      'environment dev { bind files -> s3(host: "s3", port: 9000) }'],
    codes: {},
  },
  {
    name: 'transactional', doc: 'transactional op',
    body: ['service Shop : http {', '__LANG__  uses store: sql', '  effects { allow store.insert }',
      '  contract {', '    transactional op place(id: uuid) -> Order { route: "POST /v1/orders" effects: store.insert }',
      '  }', '}', 'environment dev { bind store -> postgres }'],
    codes: {},
  },
  {
    name: 'internal', doc: 'internal op',
    body: ['service Ledger : http {', '__LANG__  uses store: kv', '  effects { allow store.get, store.set }',
      '  contract {', '    internal op charge(x: string) -> string { effects: store.get, store.set }',
      '    op seen() -> string { route: "GET /v1/seen" effects: store.get }', '  }', '}',
      'environment dev { bind store -> redis }'],
    codes: {},
  },
  {
    name: 'wildcard', doc: 'wildcard / ANY route',
    body: ['service Gw : http {', '__LANG__  contract {',
      '    op catchall() -> string { route: "ANY /v1/*" }', '  }', '}'],
    codes: {},
  },
  {
    name: 'stream', doc: 'stream / websocket',
    body: ['service Quiz : http {', '__LANG__  uses stream: stream',
      '  contract {', '    op start() -> string { route: "POST /v1/start" }', '  }', '}',
      'environment dev { bind stream -> websocket }'],
    codes: {},
  },
  {
    name: 'vector', doc: 'vector capability',
    body: ['service Notes : http {', '__LANG__  uses vectors: vector', '  effects { allow vectors.upsert }',
      '  contract {', '    op add(text: string) -> string { route: "POST /v1/add" effects: vectors.upsert }',
      '  }', '}', 'environment dev { bind vectors -> pgvector(dim: 3) }'],
    codes: {},
  },
  {
    name: 'saga', doc: 'saga',
    body: ['service Ledger : http {', '__LANG__  uses store: kv', '  uses events: queue',
      '  effects { allow store.get, store.set, events.publish }',
      '  contract {', '    op start(x: string) -> string { route: "POST /v1/start" effects: events.publish }',
      '    internal op charge(x: string) -> string { effects: store.get, store.set }',
      '    job drive(x: string) { on: events.work saga: deposit }', '  }',
      '  saga deposit { step charge { call: charge } }', '}',
      'environment dev { bind store -> redis bind events -> redis }'],
    codes: {},
  },
];

function spec(row: Row, lang: string): string {
  return [...BASE, row.body.join(String.fromCharCode(10)).split('__LANG__').join(L(lang))].join(String.fromCharCode(10));
}

function codes(row: Row, lang: string): string[] {
  return check(parse(spec(row, lang), 'matrix.arc')).filter((d) => d.severity === 'error').map((d) => d.code);
}

test('B392: every matrix row matches what check reports for each language', () => {
  for (const row of ROWS) {
    assert.deepEqual(codes(row, 'node'), [], row.name + ' is carried by node');
    for (const lang of ['go', 'python'] as const) {
      const expected = row.codes[lang];
      const found = codes(row, lang);
      if (!expected) assert.deepEqual(found, [], row.name + ' is carried by ' + lang);
      else assert.ok(found.includes(expected), row.name + ' ' + lang + ' names ' + expected + ', got ' + found.join(','));
    }
  }
});

test('B392: Go carries both SQL dialects at build while check defers the dialect', () => {
  const mod = parse([
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Order = { id: uuid }',
    'service Shop : http {',
    '  language: go',
    '  uses store: sql',
    '  contract {',
    '    op get(id: uuid) -> Order { route: "GET /v1/o/:id" }',
    '  }',
    '}',
    'environment dev { bind store -> mysql }',
  ].join(String.fromCharCode(10)), 'go-mysql.arc');
  const errors = check(mod).filter((d) => d.severity === 'error');
  assert.deepEqual(errors.map((d) => d.code), [], 'check leaves the dialect to build');
  const svc = mod.services.find((item) => !item.external)!;
  assert.deepEqual(goUnsupported(mod, svc, 'mysql'), [], 'the Go kit carries mysql');
  assert.deepEqual(goUnsupported(mod, svc, 'postgres'), [], 'the Go kit carries postgres');
});

test('B392: docs/parity-matrix.md publishes every tested row', async () => {
  const text = await readFile(new URL('../docs/parity-matrix.md', import.meta.url), 'utf8');
  for (const row of ROWS) {
    const line = text.split(String.fromCharCode(10)).find((item) => item.startsWith('| ' + row.doc + ' |'));
    assert.ok(line, 'matrix row for ' + row.doc);
    const cells = line!.split('|').map((cell) => cell.trim());
    assert.equal(cells[2], 'yes', row.doc + ' node cell');
    assert.ok(row.codes.go ? cells[3].includes(row.codes.go) || cells[3].startsWith('no') : cells[3] === 'yes', row.doc + ' go cell');
    assert.ok(row.codes.python ? cells[4].includes(row.codes.python) : cells[4] === 'yes', row.doc + ' python cell');
  }
  assert.match(text, /\| sql store, MySQL \| yes \| yes \| yes \|/);
});

test('B392: every refused row points at the parity matrix in its hint', () => {
  for (const row of ROWS) {
    for (const lang of ['go', 'python'] as const) {
      const expected = row.codes[lang];
      if (!expected) continue;
      const diags = check(parse(spec(row, lang), 'matrix.arc')).filter((d) => d.severity === 'error' && d.code === expected);
      assert.ok(diags.length > 0, row.name + ' ' + lang + ' reports ' + expected);
      for (const item of diags) {
        assert.match(String(item.hint), /docs\/parity-matrix\.md/, row.name + ' ' + lang + ' hint names the matrix');
      }
    }
  }
});
