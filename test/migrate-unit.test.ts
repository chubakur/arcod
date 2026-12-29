import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import {
  entitiesFromBodies,
  fieldDefault,
  isSqlUse,
  migrationsOffSqlUse,
  readOnlySqlUse,
  recordColumns,
  storesSql,
} from '../src/migrate.ts';
import { MYSQL } from '../src/dialects.ts';

const SPEC = `module m @0.1.0 {}

type Alias = string
type Row = { id: string, note: string, count: int = 3 }

service S : http {
  uses main: sql
  rules {
    store Row -> main
  }
  effects {
    allow main.find
  }
  contract {
    public op get(id: string) -> Row {
      route: "GET /v1/row/:id"
      effects: main.find
    }
  }
}
`;

const loc = { file: 'test', line: 1, col: 1, offset: 0 } as any;
const named = (name: string) => ({ kind: 'named' as const, name, args: [], loc });
const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value, raw: String(value), loc });

test('fieldDefault resolves a valid default and drops an invalid one', () => {
  const mod = parse(SPEC, 'main.arc');
  assert.equal(fieldDefault(mod, { name: 'note', type: named('string'), default: lit('x'), loc } as any), 'x');
  assert.equal(fieldDefault(mod, { name: 'note', type: named('string'), default: lit(5), loc } as any), undefined);
  assert.equal(fieldDefault(mod, { name: 'note', type: named('string'), loc } as any), undefined);
});

test('recordColumns returns no columns for a non-record declaration', () => {
  const mod = parse(SPEC, 'main.arc');
  const alias = mod.types.find((item) => item.name === 'Alias')!;
  assert.deepEqual(recordColumns(mod, alias, []), []);
});

test('recordColumns accepts string and array index entries alike', () => {
  const mod = parse(SPEC, 'main.arc');
  const decl = mod.types.find((item) => item.name === 'Row')!;
  const asString = recordColumns(mod, decl, [], MYSQL, ['note']);
  assert.equal(asString.find((column) => column.name === 'note')!.sql, 'VARCHAR(191)', 'a plain name index bounds the string');
  assert.equal(asString.find((column) => column.name === 'count')!.sql, 'BIGINT');
  assert.equal(asString.find((column) => column.name === 'count')!.default, 3);
  const asArray = recordColumns(mod, decl, [], MYSQL, [['note']]);
  assert.equal(asArray.find((column) => column.name === 'note')!.sql, 'VARCHAR(191)', 'an array index bounds the string');
  const none = recordColumns(mod, decl, [], MYSQL);
  assert.equal(none.find((column) => column.name === 'note')!.sql, 'TEXT');
});

test('entitiesFromBodies drops undeclared literal names and keeps the rest', () => {
  assert.deepEqual(entitiesFromBodies({ a: "io.insert('Row', {})" }, ['Row', 'Other']), ['Row']);
  assert.deepEqual(entitiesFromBodies({ a: "io.insert('Typo', {})" }, ['Row']), null);
  assert.deepEqual(entitiesFromBodies({ a: "io.insert('Row', {})" }), ['Row']);
  assert.equal(entitiesFromBodies(undefined, ['Row']), null);
});

test('capability predicates separate sql, readOnly and migrations off', () => {
  const sql = { capability: 'sql', params: {} } as any;
  const stdSql = { capability: 'arcod.std.sql', params: {} } as any;
  const kv = { capability: 'kv', params: {} } as any;
  assert.equal(isSqlUse(sql), true);
  assert.equal(isSqlUse(stdSql), true);
  assert.equal(isSqlUse(kv), false);
  assert.equal(storesSql({ uses: [stdSql] } as any), true);
  assert.equal(storesSql({ uses: [kv] } as any), false);
  assert.equal(readOnlySqlUse({ capability: 'sql', params: { readOnly: lit(true) } } as any), true);
  assert.equal(readOnlySqlUse({ capability: 'sql', params: { readOnly: lit(false) } } as any), false);
  assert.equal(readOnlySqlUse({ capability: 'sql', params: { readOnly: { kind: 'ident', name: 'flag', loc } } } as any), false);
  assert.equal(readOnlySqlUse({ capability: 'sql', params: {} } as any), false);
  assert.equal(migrationsOffSqlUse(kv), false);
  assert.equal(migrationsOffSqlUse({ capability: 'sql', params: { readOnly: lit(true) } } as any), true);
  assert.equal(migrationsOffSqlUse({ capability: 'sql', params: { migrations: lit(false) } } as any), true);
  assert.equal(migrationsOffSqlUse({ capability: 'sql', params: { migrations: lit(true) } } as any), false);
  assert.equal(migrationsOffSqlUse({ capability: 'sql', params: { migrations: { kind: 'ident', name: 'flag', loc } } } as any), false);
});
