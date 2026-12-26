import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import {
  aliasEntities,
  baseType,
  defaultValue,
  formatMigrations,
  literalValue,
  migrationPlan,
  migrationPlans,
  type MigrationPlan,
} from '../src/migrate.ts';

const SPEC = `module m @0.1.0 {}

type Alias = string
type Deep = Alias
type Row = { id: string, note: string? }
type Both = Row | string
enum Color { red, blue }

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

service Reader : http {
  uses pool: sql(readOnly: true)
  effects {
    allow pool.find
  }
  contract {
    public op get(id: string) -> Row {
      route: "GET /v1/reader/:id"
      effects: pool.find
    }
  }
}
`;

const loc = { file: 'test', line: 1, col: 1, offset: 0 } as any;
const named = (name: string) => ({ kind: 'named' as const, name, args: [], loc });
const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value, raw: String(value), loc });

function mod() {
  return parse(SPEC, 'main.arc');
}

test('baseType: alias chain, enum, unresolved name, record/union and depth cap', () => {
  const m = mod();
  assert.equal(baseType(m, named('string')), 'string');
  assert.equal(baseType(m, named('Alias')), 'string');
  assert.equal(baseType(m, named('Deep')), 'string');
  assert.equal(baseType(m, named('Color')), 'enum');
  assert.equal(baseType(m, named('Missing')), 'json', 'an unknown named type falls back to json');
  assert.equal(baseType(m, named('Row')), 'json', 'an inline record is not a scalar column');
  assert.equal(baseType(m, named('Both')), 'json', 'a union is not a scalar column');
  assert.equal(baseType(m, { kind: 'record', fields: [], loc }), 'json');
  assert.equal(baseType(m, named('Alias'), 9), 'json', 'a cycle deeper than 8 resolves to json');
});

test('literalValue: negated number is static, other expressions are not', () => {
  assert.equal(literalValue(lit(3)), 3);
  assert.equal(literalValue({ kind: 'unary', op: '-', operand: lit(3), loc }), -3);
  assert.equal(literalValue({ kind: 'unary', op: '-', operand: lit('3'), loc }), undefined);
  assert.equal(literalValue({ kind: 'ident', name: 'x', loc }), undefined);
  assert.equal(literalValue({ kind: 'unary', op: '!', operand: lit(true), loc }), undefined);
});

test('defaultValue: null, numeric, bool, geometry and non-scalar rejections', () => {
  const m = mod();
  const optStr = { kind: 'optional' as const, inner: named('string'), loc };
  assert.deepEqual(defaultValue(m, optStr, lit(null)), { ok: true, value: null });
  assert.deepEqual(defaultValue(m, named('string'), lit(null)), { ok: false, reason: 'default null needs an optional field' });
  assert.deepEqual(defaultValue(m, named('float'), lit(1.5)), { ok: true, value: 1.5 });
  assert.deepEqual(defaultValue(m, named('float'), lit('1.5')), { ok: false, reason: 'float field needs a numeric default' });
  assert.deepEqual(defaultValue(m, named('bool'), lit(true)), { ok: true, value: true });
  assert.deepEqual(defaultValue(m, named('bool'), lit(1)), { ok: false, reason: 'bool field needs a true/false default' });
  assert.deepEqual(defaultValue(m, named('geometry'), lit('POINT(0 0)')), { ok: true, value: 'POINT(0 0)' });
  assert.deepEqual(defaultValue(m, named('geometry'), lit(1)), { ok: false, reason: 'geometry field needs a string default' });
  assert.deepEqual(defaultValue(m, named('Row'), lit('x')), { ok: false, reason: 'json field cannot carry a default' });
  assert.deepEqual(defaultValue(m, named('Color'), lit('red')), { ok: true, value: 'red' });
  assert.deepEqual(defaultValue(m, named('Color'), lit(1)), { ok: false, reason: 'enum field needs a string default' });
});

test('migrationPlan: a read-only sql service has no changelog unless ignoreReadOnly', () => {
  const m = mod();
  const reader = m.services.find((svc) => svc.name === 'Reader')!;
  assert.equal(migrationPlan(m, reader).migrations.length, 0);
  assert.ok(migrationPlan(m, reader, { ignoreReadOnly: true }).migrations.length > 0);
});

test('formatMigrations lists each migration with its checksum and statements', () => {
  const plan: MigrationPlan = {
    service: 'S',
    migrations: [{
      version: '0001',
      name: 'row',
      checksum: '0123456789abcdef',
      up: 'CREATE TABLE r (\n  id TEXT\n);',
      down: 'DROP TABLE r',
    }],
  };
  assert.equal(formatMigrations(plan), [
    'migrations for S (1):',
    '  0001 row  checksum 0123456789ab',
    '    up:   CREATE TABLE r (',
    '    down: DROP TABLE r',
  ].join('\n'));
});

test('aliasEntities: only records bound to that alias, filtered by the entity set', () => {
  const m = mod();
  const svc = m.services.find((item) => item.name === 'S')!;
  assert.deepEqual(aliasEntities(m, svc, 'main', null), ['Row']);
  assert.deepEqual(aliasEntities(m, svc, 'main', ['Row', 'Other']), ['Row']);
  assert.deepEqual(aliasEntities(m, svc, 'other', null), [], 'no store rule binds this alias');
});

test('migrationPlans: two sql aliases get one plan each', () => {
  const source = `module two @0.1.0 {}

use capability arcod.std.sql @1

type Doc = { id: string }
type Note = { id: string }

service S : http {
  uses main: sql
  uses archive: sql
  rules {
    store Doc -> main
    store Note -> archive
  }
  effects {
    allow main.find, archive.find
  }
  contract {
    public op read(id: string) -> Doc {
      route: "GET /v1/docs/:id"
      effects: main.find
    }
  }
}
`;
  const m = parse(source, 'main.arc');
  const svc = m.services[0]!;
  const plans = migrationPlans(m, svc);
  assert.deepEqual(plans.map((entry) => entry.alias), ['main', 'archive']);
  const tables = (alias: string) => plans.find((entry) => entry.alias === alias)!.plan.migrations
    .map((migration) => migration.name);
  assert.ok(tables('main').includes('doc'));
  assert.ok(!tables('main').includes('note'));
  assert.ok(tables('archive').includes('note'));
  assert.ok(!tables('archive').includes('doc'));
});
