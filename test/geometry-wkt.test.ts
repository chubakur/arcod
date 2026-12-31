// WKT validation, shape parsing and spatial predicate branches of geometry.ts:
// the GeoJSON paths are covered by geometry-geojson and the zone examples by
// geo-zone, so this file walks the WKT arms (SRID, Z/M, EMPTY, nested multi
// groups) and the predicate answers the those two files do not reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geometryProblem, geometryRelation, geometryShape } from '../src/geometry.ts';

const SQUARE = 'POLYGON ((0 0, 4 0, 4 4, 0 4, 0 0))';

test('WKT accepts SRID, Z/M dimensions and EMPTY', () => {
  assert.equal(geometryProblem('SRID=4326;POINT (1 2)'), null);
  assert.equal(geometryProblem('srid = 4326 ; POINT ZM (1 2 3 4)'), null);
  assert.equal(geometryProblem('LINESTRING M (0 0 1, 1 1 2)'), null);
  assert.equal(geometryProblem('POINT EMPTY'), null);
  assert.equal(geometryProblem('GEOMETRYCOLLECTION EMPTY'), null);
  assert.equal(geometryProblem('POINT 1 2'), 'POINT needs a parenthesised coordinate list');
});

test('WKT rejects unbalanced or split groups', () => {
  assert.equal(geometryProblem('POINT ((1 2)'), 'POINT needs a parenthesised coordinate list');
  assert.equal(geometryProblem('POINT (1 2))'), 'POINT needs a parenthesised coordinate list');
  assert.equal(geometryProblem('POINT ())'), 'POINT needs a parenthesised coordinate list');
  assert.equal(geometryShape('POINT ((1 2)')?.points.length ?? 0, 0);
  assert.equal(geometryProblem('MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0), 5))'), 'a ring has an odd number of coordinates');
  assert.equal(geometryProblem('MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0), x))'), 'MULTIPOLYGON: unexpected token "x"');
});

test('WKT names an unknown type and a bad POINT or LINESTRING', () => {
  assert.equal(geometryProblem('CIRCLE (0 0)'), 'unknown WKT type CIRCLE');
  assert.equal(geometryProblem('POINT (1 2 3 4 5)'), 'POINT takes one position (2 to 4 numbers)');
  assert.equal(geometryProblem('POINT (1)'), 'POINT takes one position (2 to 4 numbers)');
  assert.equal(geometryProblem('POINT (a b)'), 'POINT: unexpected token "a"');
  assert.equal(geometryProblem('LINESTRING (a b, 1 1)'), 'LINESTRING: unexpected token "a"');
  assert.equal(geometryProblem('LINESTRING (0 0)'), 'LINESTRING needs at least 2 positions');
});

test('a geometry collection prefixes the nested error', () => {
  assert.equal(geometryProblem('GEOMETRYCOLLECTION (POINT (1 2), POINT (3 4 5 6 7))'), 'GEOMETRYCOLLECTION: POINT takes one position (2 to 4 numbers)');
  assert.equal(geometryProblem('GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 1 1))'), null);
});

test('multi geometries check bare positions and every nested group', () => {
  assert.equal(geometryProblem('MULTIPOINT (0 0, 1 1)'), null);
  assert.equal(geometryProblem('MULTIPOINT (0 0, (1 1))'), null);
  assert.equal(geometryProblem('MULTIPOINT (0 x)'), 'MULTIPOINT: unexpected token "x"');
  assert.equal(geometryProblem('MULTIPOINT (0 0, 1)'), 'MULTIPOINT has an odd number of coordinates');
  assert.equal(geometryProblem('MULTIPOINT ()'), 'MULTIPOINT element needs a position');
  assert.equal(geometryProblem('MULTIPOINT ((0 0), (1 2 3))'), 'MULTIPOINT has an odd number of coordinates');
  assert.equal(geometryProblem('MULTILINESTRING ((0 0, 1 1), 5)'), 'MULTILINESTRING line has an odd number of coordinates');
  assert.equal(geometryProblem('MULTILINESTRING ((0 0, x 1), (2 2, 3 3))'), 'MULTILINESTRING: unexpected token "x"');
  assert.equal(geometryProblem('MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 7 7)))'), 'a ring is not closed (first and last position must match)');
});

test('geometryShape reads WKT shapes without their outer group or with a prefix', () => {
  assert.equal(geometryShape('CIRCLE (0 0)'), null);
  assert.equal(geometryShape('123 456'), null);
  assert.equal(geometryShape('MULTIPOINT 0 0')?.points.length, 1);
  assert.equal(geometryShape('MULTILINESTRING 0 0')?.lines.length, 1);
  assert.equal(geometryShape('MULTIPOLYGON 0 0')?.rings.length, 1);
  assert.deepEqual(geometryShape('POINT 1 2')?.points, [[1, 2]]);
  assert.equal(geometryShape('SRID=4326;POINT Z (0.5 0.5 7)')?.points.length, 1);
  assert.equal(geometryShape('polygon ((0 0, 1 0, 1 1, 0 0))')?.rings.length, 1);
  assert.equal(geometryShape('POLYGON (0 0, 1 0, 1 1, 0 0)')?.rings.length, 1);
  assert.deepEqual(geometryShape('LINESTRING EMPTY')?.lines, [[]]);
  assert.equal(geometryShape('MULTIPOINT (0 0, 1 1)')?.points.length, 2);
  assert.equal(geometryShape('MULTIPOINT ((0 0), (1 1))')?.points.length, 2);
  assert.equal(geometryShape('MULTILINESTRING ((0 0, 1 1), (2 2, 3 3))')?.lines.length, 2);
  assert.equal(geometryShape('MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 5 5)))')?.rings.length, 2);
});

test('geometryShape ignores malformed GeoJSON shapes instead of throwing', () => {
  assert.equal(geometryShape('{"type":"Feature","coordinates":[1,2]}'), null);
  assert.equal(geometryShape('{"type":"Point","coordinates":5}')?.points.length, 0);
  assert.equal(geometryShape('{"type":"LineString","coordinates":[[0,0],"x"]}')?.points.length, 1);
  assert.equal(geometryShape('{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]],5]}')?.rings.length, 2);
  assert.equal(geometryShape('{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1],[0,0]]],5]}')?.rings.length, 1);
  assert.equal(geometryShape('{"type":"MultiPolygon","coordinates":5}')?.rings.length, 0);
  assert.equal(geometryShape('{"type":"MultiLineString","coordinates":[[[0,0],[1,1]],5]}')?.lines.length, 2);
  assert.equal(geometryShape('{"type":"LineString"}')?.lines.length, 1);
});

test('a spatial predicate names non-text, refuses empty polygons and empty points', () => {
  assert.equal(geometryRelation(SQUARE, 'contains', 5), 'a spatial predicate needs geometry text on both sides of the comparison');
  assert.equal(geometryRelation(SQUARE, 'contains', 'POINT EMPTY'), false);
});

test('contains rejects a shape whose points are inside but whose edge crosses the boundary', () => {
  const u = 'POLYGON ((0 0, 6 0, 6 6, 4 6, 4 2, 2 2, 2 6, 0 6, 0 0))';
  assert.equal(geometryRelation(u, 'contains', 'POLYGON ((1 5, 5 5, 5 5.5, 1 5.5, 1 5))'), false);
  assert.equal(geometryRelation(u, 'contains', 'POLYGON ((1 4, 1.5 4, 1.5 5, 1 5, 1 4))'), true);
});

test('intersects answers touching lines, boundary points and disjoint shapes', () => {
  assert.equal(geometryRelation('LINESTRING (0 0, 1 0)', 'intersects', 'LINESTRING (1 0, 2 0)'), true);
  assert.equal(geometryRelation('LINESTRING (0 0, 1 0)', 'intersects', 'LINESTRING (0.5 1, 0.5 2)'), false);
  assert.equal(geometryRelation('POINT (0 0)', 'intersects', SQUARE), true);
  assert.equal(geometryRelation('POINT (9 9)', 'intersects', SQUARE), false);
});
