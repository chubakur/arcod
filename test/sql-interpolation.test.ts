// A130 (B213): io.olapSql(sql, params) keeps the statement in its first
// argument and the values in its second. A statement built out of untrusted
// text — a declared parameter, a request header, the actor claim — is an
// injection the binding never sees, so check names the line and points at the
// second argument. A literal statement, a constant fragment and the same value
// passed in params stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check, sqlCallFirstArgument, sqlInterpolatesUntrusted } from '../src/check.ts';

const SPEC = [
  'module analytics @0.1.0 {}',
  '',
  'type DeliveryEvent = { id: string, day: string, bytes: int }',
  '',
  'service Analytics : http {',
  '  uses events: olap(orderBy: "day")',
  '',
  '  effects {',
  '    allow events.append, events.select, events.sql',
  '  }',
  '',
  '  contract {',
  '    public op byId(id: string) -> list<DeliveryEvent> {',
  '      route: "GET /v1/events/:id"',
  '      effects: events.sql',
  '    }',
  '',
  '    public op byHeader() -> list<DeliveryEvent> {',
  '      route: "GET /v1/header"',
  '      effects: events.sql',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind events -> clickhouse',
  '  deploy docker',
  '}',
  '',
].join('\n');

function a130(impl: Record<string, string>) {
  return check(parse(SPEC, 'main.arc'), { impl }).filter((item) => item.code === 'A130');
}

const FROM = 'SELECT * FROM "DeliveryEvent"';
const BT = String.fromCharCode(96);
const D = String.fromCharCode(36);

test('A130 names a statement built from a declared parameter', () => {
  const body = 'export async function byId(input, io) { const rows = await io.olapSql(' + BT +
    FROM + ' WHERE id = ' + D + '{input.id}' + BT + '); return { result: rows }; }';
  const found = a130({ byId: body });
  assert.deepEqual(found.map((item) => [item.severity, item.file, item.path, item.range.line]), [
    ['error', 'impl/byId.mjs', 'impl.byId.olapSql', 1],
  ]);
  assert.equal(found[0].message, 'io.olapSql builds its statement from untrusted input; the value becomes SQL');
  assert.ok((found[0].hint ?? '').includes('{id:String}'));
});

test('A130 names a concatenation of a literal and a request header', () => {
  const body = 'export async function byHeader(input, io) { const rows = await io.olapSql(' +
    "'" + FROM + " WHERE tenant = ' + request().headers['x-tenant']" + '); return { result: rows }; }';
  const found = a130({ byHeader: body });
  assert.equal(found.length, 1);
  assert.equal(found[0].file, 'impl/byHeader.mjs');
});
test('A130 names the actor claim inside a template literal', () => {
  const body = 'export async function byId(input, io) { const rows = await io.olapSql(' + BT +
    FROM + " WHERE owner = '" + D + '{io.actor().id}' + BT + '); return { result: rows }; }';
  assert.equal(a130({ byId: body }).length, 1);
});

test('a literal statement with values in params stays clean', () => {
  const body = "export async function byId(input, io) { const rows = await io.olapSql('" +
    FROM + " WHERE id = {id:String}', { id: input.id }); return { result: rows }; }";
  assert.deepEqual(a130({ byId: body }), []);
});

test('a constant fragment inside the statement stays clean', () => {
  const body = 'const TABLE = "DeliveryEvent"; export async function byId(input, io) { const rows = await io.olapSql(' +
    BT + 'SELECT * FROM ' + D + '{TABLE}' + BT + '); return { result: rows }; }';
  assert.deepEqual(a130({ byId: body }), []);
});

test('a dollar-brace inside a plain string is not an interpolation', () => {
  // The adapter sends this text as text; only a template literal interpolates.
  const sql = "'" + FROM + " WHERE note = 'a " + D + "{b}'";
  const body = 'export async function byId(input, io) { const rows = await io.olapSql(' + sql + '); return { result: rows }; }';
  assert.deepEqual(a130({ byId: body }), []);
});
test('a comma inside the statement does not cut the argument', () => {
  const body = "export async function byId(input, io) { const rows = await io.olapSql('SELECT id, day FROM \"DeliveryEvent\" WHERE id = {id:String}', { id: input.id }); return { result: rows }; }";
  assert.deepEqual(a130({ byId: body }), []);
  assert.equal(sqlCallFirstArgument("io.olapSql('a, b', 2)", 'io.olapSql('.length), "'a, b'");
});

test('the scanner reads an argument with nested calls', () => {
  assert.equal(sqlCallFirstArgument('io.olapSql(build(1, 2), 3)', 'io.olapSql('.length), 'build(1, 2)');
  assert.equal(sqlInterpolatesUntrusted('"SELECT 1"'), false);
  assert.equal(sqlInterpolatesUntrusted('"SELECT " + input.id'), true);
});
