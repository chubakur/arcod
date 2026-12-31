// GeoJSON validation in geometryProblem/geometryShape: the WKT path is covered
// by geo-zone, but a document can also say a geometry as GeoJSON and every
// malformed shape must be named in the error, not accepted as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geometryProblem, geometryShape } from '../src/geometry.ts';

test('a geometry must be non-empty text', () => {
  assert.match(geometryProblem(42) ?? '', /must be text/);
  assert.match(geometryProblem('   ') ?? '', /cannot be empty/);
});

test('malformed GeoJSON is rejected by kind', () => {
  assert.match(geometryProblem('{') ?? '', /not valid JSON/);
  assert.match(geometryProblem('[]') ?? '', /WKT type or a GeoJSON object/);
  assert.match(geometryProblem('{"type":"Feature"}') ?? '', /unknown GeoJSON type/);
  assert.match(geometryProblem('{"type":5}') ?? '', /unknown GeoJSON type 5/);
  assert.match(geometryProblem('{"type":null}') ?? '', /unknown GeoJSON type null/);
});

test('GeometryCollection checks its geometries array and items', () => {
  assert.match(geometryProblem('{"type":"GeometryCollection"}') ?? '', /needs a geometries array/);
  assert.match(geometryProblem('{"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[0]}]}') ?? '', /GeometryCollection: a position/);
  assert.equal(geometryProblem('{"type":"GeometryCollection","geometries":[]}'), null);
});

test('Point and LineString coordinates', () => {
  assert.match(geometryProblem('{"type":"Point","coordinates":[0]}') ?? '', /a position/);
  assert.match(geometryProblem('{"type":"LineString","coordinates":5}') ?? '', /at least 2 positions/);
  assert.match(geometryProblem('{"type":"LineString","coordinates":[[0,0],[1,"x"]]}') ?? '', /a position/);
  assert.equal(geometryProblem('{"type":"LineString","coordinates":[[0,0],[1,1]]}'), null);
});

test('Polygon coordinates are rings that close', () => {
  assert.match(geometryProblem('{"type":"Polygon","coordinates":5}') ?? '', /array of rings/);
  assert.match(geometryProblem('{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1]]]}') ?? '', /at least 4 positions/);
  assert.match(geometryProblem('{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[2,2]]]}') ?? '', /must be closed/);
  assert.match(geometryProblem('{"type":"Polygon","coordinates":[[[0,0],[1,0],["a",1],[0,0]]]}') ?? '', /a position/);
  assert.equal(geometryProblem('{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}'), null);
});

test('MultiPolygon and the multi kinds check every element', () => {
  assert.match(geometryProblem('{"type":"MultiPolygon","coordinates":5}') ?? '', /array of polygons/);
  assert.match(geometryProblem('{"type":"MultiPolygon","coordinates":[5]}') ?? '', /array of polygons/);
  assert.match(geometryProblem('{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1]]]]}') ?? '', /at least 4 positions/);
  assert.match(geometryProblem('{"type":"MultiPoint","coordinates":5}') ?? '', /coordinates are an array/);
  assert.match(geometryProblem('{"type":"MultiPoint","coordinates":[[0]]}') ?? '', /a position/);
  assert.match(geometryProblem('{"type":"MultiLineString","coordinates":5}') ?? '', /coordinates are an array/);
  assert.match(geometryProblem('{"type":"MultiLineString","coordinates":[[[0,0]]]}') ?? '', /at least 2 positions/);
  assert.equal(geometryProblem('{"type":"MultiPoint","coordinates":[[0,0],[1,1]]}'), null);
});

test('WKT group errors name the group', () => {
  assert.match(geometryProblem('LINESTRING(0 0, 1)') ?? '', /odd number/);
  assert.match(geometryProblem('POLYGON((0 0, 1 0, 1))') ?? '', /odd number/);
  assert.match(geometryProblem('POINT()') ?? '', /needs a position|position/);
});

test('geometryShape returns null for text that is not a geometry', () => {
  assert.equal(geometryShape(42), null);
  assert.equal(geometryShape('{'), null);
  assert.equal(geometryShape('{"type":5,"coordinates":[0,0]}'), null);
  assert.equal(geometryShape('{"type":"GeometryCollection","geometries":[]}'), null);
  assert.equal(geometryShape('POINT(1 2)')?.kind, 'POINT');
});
