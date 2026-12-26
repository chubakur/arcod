// A geometry is a value the model promises to validate: WKT or GeoJSON text in
// one column, checked by the compiler (a default), by the op boundary (an
// argument) and by the store (a record a body builds). Before B277 the polygon
// was a plain string and 041-delivery-zones read it by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { geometryProblem, geometryRelation, geometryShape, GEOMETRY_RUNTIME_SOURCE } from '../src/geometry.ts';
import { baseType, migrationPlan } from '../src/migrate.ts';
import { DIALECTS } from '../src/dialects.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { emitService } from '../src/emit/service.ts';
import { adoptOpenapi } from '../src/adopt.ts';
import { startService } from './harness.ts';

const SQUARE = 'POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))';

const samples: Array<{ text: string; ok: boolean }> = [
  { text: 'POINT (30 10)', ok: true },
  { text: 'SRID=4326;POINT (30 10)', ok: true },
  { text: 'SRID = 4326; POINT (30 10)', ok: true },
  { text: 'srid=4326;point z (30 10 5)', ok: true },
  { text: 'POINT (30\t10)', ok: true },
  { text: 'POINT m (30 10 2)', ok: true },
  { text: 'polygon ((0 0, 1 0, 1 1, 0 0))', ok: true },
  { text: 'POLYGON empty', ok: true },
  { text: 'POINT Z (30 10 5)', ok: true },
  { text: 'LINESTRING (0 0, 1 1)', ok: true },
  { text: 'POLYGON EMPTY', ok: true },
  { text: SQUARE, ok: true },
  { text: 'MULTIPOLYGON (((0 0,1 0,1 1,0 0)),((2 2,3 2,3 3,2 2)))', ok: true },
  { text: 'MULTILINESTRING ((0 0,1 1),(2 2,3 3))', ok: true },
  { text: 'MULTIPOINT ((1 2),(3 4))', ok: true },
  { text: 'MULTIPOINT (1 2, 3 4)', ok: true },
  { text: 'GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1))', ok: true },
  { text: '{"type":"Point","coordinates":[1,2]}', ok: true },
  { text: '{"type":"LineString","coordinates":[[0,0],[1,1]]}', ok: true },
  { text: '{"type":"MultiPoint","coordinates":[[1,2],[3,4]]}', ok: true },
  { text: '{"type":"MultiLineString","coordinates":[[[0,0],[1,1]]]}', ok: true },
  { text: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}', ok: true },
  { text: '', ok: false },
  { text: 'not a geometry', ok: false },
  { text: 'POINT (30)', ok: false },
  { text: 'POINT (30 ten)', ok: false },
  { text: 'POLYGON ((0 0, 1 0, 1 1))', ok: false },
  { text: 'POLYGON ((0 0, 1 0, 1 1, 2 2))', ok: false },
  { text: 'LINESTRING (0 0)', ok: false },
  { text: '{"type":"Point"}', ok: false },
  { text: '{"type":"Point","coordinates":["a",2]}', ok: false },
  { text: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[2,2]]]}', ok: false },
  { text: '{"type":"Blob","coordinates":[]}', ok: false },
  { text: '{"type":"MultiPoint","coordinates":"x"}', ok: false },
  { text: '{"type":"MultiLineString","coordinates":[[0,0]]}', ok: false },
  { text: '{"type":"MultiPolygon","coordinates":[1]}', ok: false },
  { text: '{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1],[0,0]]]]}', ok: true },
  { text: '{"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[1,2]}]}', ok: true },
  { text: '{"type":"GeometryCollection","geometries":5}', ok: false },
  { text: '{not json', ok: false },
  { text: '[]', ok: false },
  { text: 'POINT (1 2', ok: false },
  { text: 'MULTILINESTRING ((0 0,1 1),(2 2))', ok: false },
  { text: 'MULTIPOINT ((1 2),(3 x))', ok: false },
  { text: 'GEOMETRYCOLLECTION (POINT (1 2), POINT (3))', ok: false },
  { text: 'SRID=x;POINT (1 2)', ok: false },
  { text: 42 as unknown as string, ok: false },
];

test('the validator accepts WKT and GeoJSON and names why the rest is refused', () => {
  for (const sample of samples) {
    const problem = geometryProblem(sample.text);
    if (sample.ok) assert.equal(problem, null, 'expected a geometry: ' + String(sample.text) + ' -> ' + problem);
    else assert.ok(problem, 'expected a refusal: ' + String(sample.text));
  }
});

// The emitted service carries the same parser as plain code. Running the source
// string here keeps the two copies in step: a change to one is a red test.
test('the emitted runtime parser answers exactly like the compiler one', () => {
  const runtime = new Function(GEOMETRY_RUNTIME_SOURCE + '; return geometryProblem;')() as (value: unknown) => string | null;
  for (const sample of samples) {
    assert.equal(runtime(sample.text), geometryProblem(sample.text), 'runtime and compiler disagree on ' + String(sample.text));
  }
});

const source = [
  'module zones @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.ids @1',
  'type Zone = { id: uuid, name: string, boundary: geometry }',
  'error Invalid',
  'error NotFound',
  'service Zones : http {',
  '  uses store: kv',
  '  uses uuid: ids',
  '  effects { allow store.insert, store.update, store.find, uuid.new }',
  '  contract {',
  '    public op put(name: string, boundary: string) -> Zone {',
  '      route: "POST /v1/zones"',
  '      effects: store.insert, uuid.new',
  '      errors: Invalid',
  '    }',
  '    public op patch(id: uuid, boundary: string) -> Zone {',
  '      route: "PATCH /v1/zones/:id"',
  '      effects: store.update',
  '      errors: Invalid, NotFound',
  '      on error NotFound: id != null',
  '    }',
  '    public op inside(point: string) -> number {',
  '      route: "POST /v1/zones/inside"',
  '      effects: store.find',
  '      errors: Invalid',
  '    }',
  '    public op overlap(area: string) -> number {',
  '      route: "POST /v1/zones/overlap"',
  '      effects: store.find',
  '      errors: Invalid',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind uuid -> local',
  '}',
  '',
].join(String.fromCharCode(10));

// The parameters are declared string so the boundary's own format check passes
// them through: what is under test is the record check, as in record-format.
const impl = {
  put: [
    'export async function put(input, io) {',
    '  const zone = { id: io.new(), name: String(input.name), boundary: String(input.boundary) };',
    "  return { result: await io.insert('Zone', zone) };",
    '}',
    '',
  ].join(String.fromCharCode(10)),
  patch: [
    'export async function patch(input, io) {',
    "  return { result: await io.update('Zone', input.id, { boundary: String(input.boundary) }) };",
    '}',
    '',
  ].join(String.fromCharCode(10)),
  inside: [
    'export async function inside(input, io) {',
    "  const found = await io.find('Zone', { where: { boundary: { contains: String(input.point) } }, limit: 100 });",
    '  return { result: found.items.length };',
    '}',
    '',
  ].join(String.fromCharCode(10)),
  overlap: [
    'export async function overlap(input, io) {',
    "  const found = await io.find('Zone', { where: { boundary: { intersects: String(input.area) } }, limit: 100 });",
    '  return { result: found.items.length };',
    '}',
    '',
  ].join(String.fromCharCode(10)),
};

const post = (base: string, body: unknown) =>
  fetch(base + '/v1/zones', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const patch = (base: string, path: string, body: unknown) =>
  fetch(base + path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a zone stores WKT and refuses text that is not a geometry', async () => {
  const mod = parse(source, 'main.arc');
  const svc = await startService(source, { impl });
  try {
    const good = await post(svc.base, { name: 'north', boundary: SQUARE });
    const goodText = await good.text();
    assert.ok(good.status === 200 || good.status === 201, 'WKT is accepted: ' + good.status + ' ' + goodText);
    const created = JSON.parse(goodText) as { id: string; boundary: string };
    assert.equal(created.boundary, SQUARE);

    const bad = await post(svc.base, { name: 'south', boundary: 'POLYGON ((0 0, 1 0, 1 1))' });
    assert.equal(bad.status, 400, 'a ring of three positions is not a polygon');
    const text = await bad.text();
    assert.match(text, /boundary is not a geometry/);
    assert.match(text, /at least 4 positions/);

    const open = await patch(svc.base, '/v1/zones/' + created.id, { boundary: 'POLYGON ((0 0, 2 0, 2 2, 3 3))' });
    assert.equal(open.status, 400, 'an unclosed ring is refused on update');
    assert.match(await open.text(), /not closed/);

    const moved = await patch(svc.base, '/v1/zones/' + created.id, { boundary: '{"type":"Point","coordinates":[0.5,0.5]}' });
    assert.ok(moved.status === 200 || moved.status === 201, 'GeoJSON is accepted on update: ' + moved.status);
    const zone = parse(source, 'main.arc');
    assert.ok(mod.services.length === zone.services.length);
  } finally {
    await svc.stop();
  }
});

test('the column is TEXT in both dialects and the schema names the spellings', () => {
  const mod = parse(source, 'main.arc');
  const zone = mod.types.find((item) => item.name === 'Zone');
  assert.ok(zone && zone.type.kind === 'record');
  const boundary = zone.type.kind === 'record' ? zone.type.fields.find((field) => field.name === 'boundary') : undefined;
  assert.ok(boundary);
  assert.equal(baseType(mod, boundary!.type), 'geometry');
  assert.equal(DIALECTS.mysql.type('geometry', false, null), 'TEXT');
  assert.equal(DIALECTS.postgres.type('geometry', false, null), 'TEXT');

  const spec = mod.services.find((item) => !item.external)!;
  const plan = migrationPlan(mod, spec);
  const table = plan.migrations.find((m) => m.name === 'zone');
  assert.ok(table, 'the zone table is migrated');
  assert.match(table!.up, /boundary. TEXT NOT NULL/);

  const doc = emitOpenapi(mod);
  const schemas = (doc.components as { schemas: Record<string, any> }).schemas;
  assert.deepEqual(schemas.Zone.properties.boundary, { type: 'string', 'x-arcod-geometry': 'wkt-or-geojson' });
});

test('a default that is not a geometry is a model error, not a row the runtime refuses', () => {
  const bad = [
    'module m @0.1.0 {}',
    'type Zone = { id: uuid, boundary: geometry = "POLYGON ((0 0, 1 0, 1 1))" }',
    'service S : http {',
    '  contract { public op create(id: uuid) -> Zone { route: "POST /v1/z" } }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const diags = check(parse(bad, 'main.arc'));
  const a060 = diags.filter((item) => item.code === 'A060');
  assert.equal(a060.length, 1, 'one A060 for the default: ' + diags.map((item) => item.code + ' ' + item.message).join('; '));
  assert.match(a060[0]!.message, /must be a geometry/);
  assert.match(a060[0]!.message, /at least 4 positions/);

  const good = bad.replace('POLYGON ((0 0, 1 0, 1 1))', SQUARE.replace(/"/g, '\\"'));
  assert.deepEqual(check(parse(good, 'main.arc')).filter((item) => item.severity === 'error'), []);
});
const boundarySource = [
  'module areas @0.1.0 {}',
  'service Areas : http {',
  '  contract {',
  '    public op area(boundary: geometry) -> number {',
  '      route: "POST /v1/area"',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

// An argument declared geometry is checked at the boundary, before the body
// runs: the body only ever sees text that parsed.
test('an op argument declared geometry is refused at the boundary with the reason', async () => {
  const svc = await startService(boundarySource, { impl: { area: 'export async function area(input) { return { result: String(input.boundary).length }; }' } });
  try {
    const good = await fetch(svc.base + '/v1/area', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boundary: SQUARE }) });
    assert.ok(good.status === 200 || good.status === 201, 'a valid polygon reaches the body: ' + good.status);
    const bad = await fetch(svc.base + '/v1/area', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boundary: 'POINT (1)' }) });
    assert.equal(bad.status, 400);
    const text = await bad.text();
    assert.match(text, /boundary is not a geometry/);
    assert.match(text, /one position/);
  } finally {
    await svc.stop();
  }
});

// Our own document must come back as the same model: a generated service
// adopted from its OpenAPI keeps the geometry field instead of widening it to
// string (adopt is the reverse direction of this emitter).
test('adopting our own document turns the geometry marker back into the type', () => {
  const mod = parse(source, 'main.arc');
  const doc = emitOpenapi(mod);
  const adopted = parse(adoptOpenapi(doc), 'adopted.arc');
  const zone = adopted.types.find((item) => item.name === 'Zone');
  assert.ok(zone && zone.type.kind === 'record', 'the adopted module declares Zone');
  const boundary = zone!.type.kind === 'record' ? zone!.type.fields.find((field) => field.name === 'boundary') : undefined;
  assert.ok(boundary, 'boundary survives the round trip');
  assert.equal(baseType(adopted, boundary!.type), 'geometry');
});

// The column is TEXT, not a blob: a store round trip must keep the WKT
// verbatim on the SQL driver too, and refuse the same values the kv path does.
const sqlSource = source
  .replace('use capability arcod.std.kv @1', 'use capability arcod.std.sql @1')
  .replace('  uses store: kv', '  uses store: sql(ttl: 604800s)')
  .replace('bind store -> redis(host: "kv", port: 6379)', 'bind store -> mysql');

test('the SQL driver stores the same WKT and refuses the same values', async () => {
  const svc = await startService(sqlSource, { impl });
  try {
    const good = await post(svc.base, { name: 'west', boundary: SQUARE });
    const text = await good.text();
    assert.ok(good.status === 200 || good.status === 201, 'WKT reaches the sql store: ' + good.status + ' ' + text);
    assert.equal((JSON.parse(text) as { boundary: string }).boundary, SQUARE);
    const bad = await post(svc.base, { name: 'east', boundary: 'LINESTRING (0 0)' });
    assert.equal(bad.status, 400, 'a one-position line is refused before the driver');
    assert.match(await bad.text(), /not a geometry/);
  } finally {
    await svc.stop();
  }
});

// The predicate reads shapes, not text: the same samples run through the
// compiler copy and the copy the service carries, so the two cannot drift.
const relations: Array<[string, string, string, boolean]> = [
  [SQUARE, 'contains', 'POINT (0.5 0.5)', true],
  [SQUARE, 'contains', 'POINT (1.5 0.5)', false],
  [SQUARE, 'contains', 'POINT (1 0.5)', false],
  [SQUARE, 'contains', '{"type":"Point","coordinates":[0.25,0.25]}', true],
  [SQUARE, 'intersects', 'POLYGON ((0.5 0.5, 2 0.5, 2 2, 0.5 2, 0.5 0.5))', true],
  [SQUARE, 'intersects', 'POLYGON ((2 2, 3 2, 3 3, 2 2))', false],
  [SQUARE, 'intersects', 'LINESTRING (-1 0.5, 3 0.5)', true],
  ['MULTIPOLYGON (((0 0,1 0,1 1,0 1,0 0)),((5 5,6 5,6 6,5 6,5 5)))', 'contains', 'POINT (5.5 5.5)', true],
  [SQUARE, 'contains', 'POLYGON ((0.2 0.2, 0.8 0.2, 0.8 0.8, 0.2 0.8, 0.2 0.2))', true],
  [SQUARE, 'contains', 'POLYGON ((0.5 0.5, 2 0.5, 2 2, 0.5 2, 0.5 0.5))', false],
  ['POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))', 'contains', 'SRID = 4326; POINT (0.5 0.5)', true],
  ['POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))', 'contains', 'srid=4326;point z (0.5 0.5 7)', true],
  ['POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))', 'contains', 'POINT (0.5\t0.5)', true],
  [SQUARE, 'intersects', 'SRID=4326;LINESTRING (0.25 0.25, 0.75 0.75)', true],
  [SQUARE, 'intersects', 'POLYGON empty', false],
  // GeoJSON shapes beyond Point: every kind has a shape the predicate reads.
  ['{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,1],[0,0]]]}', 'contains', 'POINT (0.5 0.5)', true],
  ['{"type":"LineString","coordinates":[[0,0],[1,0]]}', 'intersects', 'POINT (0.5 0)', true],
  ['{"type":"MultiPoint","coordinates":[[0.5,0.5],[9,9]]}', 'intersects', SQUARE, true],
  ['{"type":"MultiLineString","coordinates":[[[0,0],[0,1]],[[5,5],[6,6]]]}', 'intersects', SQUARE, true],
  ['{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1],[0,1],[0,0]]]]}', 'contains', 'POINT (0.5 0.5)', true],
  // Multi-geometries in WKT, with and without a nested position group.
  ['MULTIPOINT (0.5 0.5, 9 9)', 'intersects', SQUARE, true],
  ['MULTIPOINT ((0.5 0.5), (9 9))', 'intersects', SQUARE, true],
  ['MULTILINESTRING ((0 0, 1 0), (5 5, 6 6))', 'intersects', 'POINT (0.5 0)', true],
];

test('the shape predicate answers the same in the compiler and the service', () => {
  const runtime = new Function(GEOMETRY_RUNTIME_SOURCE + '; return geometryRelation;')() as (
    actual: unknown,
    op: string,
    expected: unknown,
  ) => boolean | string;
  for (const [left, op, right, expected] of relations) {
    const mine = geometryRelation(left, op, right);
    assert.equal(mine, expected, 'compiler copy on ' + op + ' ' + right);
    assert.equal(runtime(left, op, right), mine, 'runtime copy on ' + op + ' ' + right);
  }
  // A collection has no single shape: both copies refuse it by name, and a
  // point or line never "contains" a shape.
  for (const [left, right] of [
    ['GEOMETRYCOLLECTION (POINT (1 2))', 'POINT (1 2)'],
    ['POINT (1 2)', 'POINT (1 2)'],
  ] as Array<[string, string]>) {
    const mine = geometryRelation(left, 'contains', right);
    assert.equal(typeof mine, 'string', 'refused: ' + left);
    assert.equal(typeof runtime(left, 'contains', right), 'string', 'runtime refuses: ' + left);
  }
});

test('the shape predicate refuses non-text and unknown operators, and a bad shape is null', () => {
  assert.match(String(geometryRelation(1, 'contains', 'POINT (0 0)')), /geometry text on both sides/);
  assert.match(String(geometryRelation(SQUARE, 'within', 'POINT (0.5 0.5)')), /unknown spatial operator "within"/);
  assert.equal(geometryShape('{not json'), null, 'invalid JSON has no shape');
  assert.equal(geometryShape(''), null, 'empty text has no shape');
  // geometryShape reads only validated text in a service; a malformed
  // coordinates value still answers an empty shape instead of throwing.
  const line = geometryShape('{"type":"LineString","coordinates":5}');
  assert.deepEqual(line?.points, []);
  const polygon = geometryShape('{"type":"Polygon","coordinates":5}');
  assert.deepEqual(polygon?.rings, []);
  const point = geometryShape('{"type":"Point","coordinates":["a",2]}');
  assert.deepEqual(point?.points, []);
});

// The backlog's own criterion (B277): a point inside and outside a polygon and
// two overlapping zones answered through the model, not by hand in a body.
const inside = (base: string, point: string) =>
  fetch(base + '/v1/zones/inside', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ point }) });
const overlap = (base: string, area: string) =>
  fetch(base + '/v1/zones/overlap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ area }) });

const farZone = 'POLYGON ((10 10, 11 10, 11 11, 10 11, 10 10))';
const edgeZone = 'POLYGON ((0.5 0.5, 2 0.5, 2 2, 0.5 2, 0.5 0.5))';

test('contains selects the zone around a point, and refuses a non-geometry operand', async () => {
  const svc = await startService(source, { impl });
  try {
    for (const zone of [{ name: 'north', boundary: SQUARE }, { name: 'far', boundary: farZone }, { name: 'edge', boundary: edgeZone }]) {
      const made = await post(svc.base, zone);
      assert.ok(made.status === 200 || made.status === 201, 'zone ' + zone.name + ': ' + made.status);
    }
    const held = await inside(svc.base, 'POINT (0.25 0.25)');
    assert.ok(held.status === 200 || held.status === 201, await held.clone().text());
    assert.equal(JSON.parse(await held.text()), 1, 'only the zone whose area holds the point');
    const outsideAnswer = await inside(svc.base, 'POINT (3 3)');
    assert.equal(JSON.parse(await outsideAnswer.text()), 0, 'a point in no zone matches no row');
    const geoJsonAnswer = await inside(svc.base, '{"type":"Point","coordinates":[0.3,0.3]}');
    assert.equal(JSON.parse(await geoJsonAnswer.text()), 1, 'a GeoJSON point reads the same');

    const bad = await inside(svc.base, 'POINT (1)');
    assert.equal(bad.status, 400, 'a one-number point is not a geometry');
    const badBody = JSON.parse(await bad.text()) as { message: string };
    assert.match(badBody.message, /where "contains" on "boundary" needs a geometry/);
  } finally {
    await svc.stop();
  }
});

test('intersects finds every zone the area touches, through the same model', async () => {
  const svc = await startService(source, { impl });
  try {
    for (const zone of [{ name: 'north', boundary: SQUARE }, { name: 'far', boundary: farZone }, { name: 'edge', boundary: edgeZone }]) {
      await post(svc.base, zone);
    }
    const crossed = await overlap(svc.base, 'POLYGON ((0.6 0.6, 3 0.6, 3 3, 0.6 3, 0.6 0.6))');
    assert.ok(crossed.status === 200 || crossed.status === 201, await crossed.clone().text());
    assert.equal(JSON.parse(await crossed.text()), 2, 'two zones overlap the area, the far one does not');
    const point = await overlap(svc.base, 'POINT (10.5 10.5)');
    assert.equal(JSON.parse(await point.text()), 1, 'a point intersects the zone it falls in');
    const nothing = await overlap(svc.base, 'LINESTRING (-5 -5, -4 -4)');
    assert.equal(JSON.parse(await nothing.text()), 0, 'a line outside every zone touches none');
  } finally {
    await svc.stop();
  }
});

// The emitted SQL store carries the translation itself: a reviewer reads the
// clause before a database does, and Postgres without PostGIS must answer with
// the extension's name rather than a page of zero rows.
test('the SQL drivers translate the predicate into ST_* and name PostGIS', () => {
  const mysql = emitService(parse(sqlSource, 'main.arc'), { impl });
  assert.match(mysql, /ST_Contains\(/);
  assert.match(mysql, /ST_Intersects\(/);
  assert.match(mysql, /ST_GeomFromText\(/);
  assert.match(mysql, /ST_GeomFromGeoJSON\(/);
  assert.ok(mysql.includes("UPPER(LEFT(LTRIM("), 'mysql column lookup ignores SRID case and spacing');
  assert.ok(mysql.includes("LOCATE(';'"), 'mysql strips the SRID label up to its semicolon');
  assert.match(mysql, /WHEN LEFT\(LTRIM\(.*\)\)?.*'\{'/, 'mysql finds GeoJSON after leading whitespace');
  assert.ok(mysql.includes("/^SRID\\s*=\\s*\\d+\\s*;/i"), 'mysql operand drops a case-insensitive SRID label');
  const pgSource = sqlSource.replace('bind store -> mysql', 'bind store -> postgres');
  const pg = emitService(parse(pgSource, 'main.arc'), { impl, dialect: 'postgres' });
  assert.match(pg, /ST_Contains\(/);
  assert.match(pg, /PostGIS/);
  assert.match(pg, /42883/);
  assert.ok(pg.includes("UPPER(LEFT(LTRIM("), 'postgres column lookup ignores SRID case and spacing');
  assert.ok(pg.includes("strpos("), 'postgres strips the SRID label up to its semicolon');
  assert.match(pg, /WHEN LEFT\(LTRIM\(.*\)\)?.*'\{'/, 'postgres finds GeoJSON after leading whitespace');
  assert.ok(pg.includes("/^SRID\\s*=\\s*\\d+\\s*;/i"), 'postgres operand drops a case-insensitive SRID label');
});
