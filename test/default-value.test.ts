import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { baseType, defaultValue } from '../src/migrate.ts';

const mod = parse(`module m @0.1.0 {}
enum Kind { a, b }
type Row = {
  maybe: string? = null,
  never: string = null,
  shape: geometry = "POINT(0 0)",
  shapeBad: geometry = 1,
  kind: Kind = "a",
  real: decimal = 2.5,
  realBad: decimal = "2.5",
  odd: Missing = "x"
}
service S : http { contract { public op one() -> string { route: "GET /x" } } }
environment dev { deploy docker }
`, 'm.arc');

const record = mod.types.find((item) => item.name === 'Row')!;
assert.equal(record.type.kind, 'record');
const fields = record.type.kind === 'record' ? record.type.fields : [];
const byName = new Map(fields.map((field) => [field.name, field]));

function resolve(name: string) {
  const field = byName.get(name);
  assert.ok(field, 'field ' + name);
  return defaultValue(mod, field!.type, field!.default!);
}

test('a default may be null only on an optional field', () => {
  assert.deepEqual(resolve('maybe'), { ok: true, value: null });
  assert.equal(resolve('never').ok, false);
});

test('a geometry default is a string and a decimal default is a number', () => {
  assert.deepEqual(resolve('shape'), { ok: true, value: 'POINT(0 0)' });
  assert.equal(resolve('shapeBad').ok, false);
  assert.deepEqual(resolve('real'), { ok: true, value: 2.5 });
  assert.equal(resolve('realBad').ok, false);
});

test('an enum resolves to enum, an unknown type is json and cannot carry a default', () => {
  assert.deepEqual(resolve('kind'), { ok: true, value: 'a' });
  assert.equal(baseType(mod, byName.get('odd')!.type), 'json');
  assert.equal(baseType(mod, record.type), 'json', 'a record/union type is not a column kind');
  assert.equal(resolve('odd').ok, false);
});
