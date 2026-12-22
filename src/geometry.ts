// A geometry is a value the model can validate, not a polygon the body reads
// by hand (B277). It travels as text: WKT ("POLYGON ((0 0, 1 0, 1 1, 0 0))")
// or GeoJSON (a JSON object with "type" and "coordinates"). The column is
// TEXT in every dialect — PostGIS is an option a deployment may add, not a
// requirement the generated DDL imposes.
//
// The rule lives here once and is mirrored into the generated service as plain
// code (GEOMETRY_RUNTIME_SOURCE): the compiler checks a default, the runtime
// checks a record a body builds. test/geo-zone.test.ts compares the two on the
// same samples so they cannot drift apart silently.

const WKT_KINDS = new Set([
  'POINT', 'LINESTRING', 'POLYGON',
  'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
]);

const GEOJSON_KINDS = new Set([
  'Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString',
  'MultiPolygon', 'GeometryCollection',
]);

function isNumberToken(text: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text);
}

// One ring of a polygon, as written: at least four positions, the first and
// the last the same. A ring that is not closed is a polygon a client cannot
// reason about, and every spatial predicate would treat it differently.
function ringProblem(numbers: number[]): string | null {
  if (numbers.length % 2 !== 0) return 'a ring has an odd number of coordinates';
  if (numbers.length / 2 < 4) return 'a ring needs at least 4 positions';
  if (numbers[0] !== numbers[numbers.length - 2] || numbers[1] !== numbers[numbers.length - 1]) {
    return 'a ring is not closed (first and last position must match)';
  }
  return null;
}

function lineProblem(numbers: number[], what: string, minimum: number): string | null {
  if (numbers.length % 2 !== 0) return what + ' has an odd number of coordinates';
  if (numbers.length / 2 < minimum) return what + ' needs at least ' + minimum + ' positions';
  return null;
}

// Split a WKT body on the commas that sit at depth 0: the ring separator of a
// polygon, the element separator of a multi-geometry.
function splitTop(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    const ch = body[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function numbersOf(text: string): number[] | string {
  const numbers: number[] = [];
  for (const piece of text.split(/[\s,]+/)) {
    if (piece === '') continue;
    if (!isNumberToken(piece)) return 'unexpected token ' + JSON.stringify(piece);
    numbers.push(Number(piece));
  }
  return numbers;
}

// The content of one parenthesised group, when the whole text is one group.
function stripGroup(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  let depth = 0;
  for (let index = 0; index < trimmed.length; index++) {
    if (trimmed[index] === '(') depth += 1;
    else if (trimmed[index] === ')') {
      depth -= 1;
      if (depth < 0) return null;
      if (depth === 0 && index !== trimmed.length - 1) return null;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1) : null;
}

function checkCoordinates(kind: string, numbers: number[]): string | null {
  if (kind === 'POLYGON' || kind === 'MULTIPOLYGON') return ringProblem(numbers);
  if (kind === 'LINESTRING') return lineProblem(numbers, 'LINESTRING', 2);
  if (kind === 'MULTILINESTRING') return lineProblem(numbers, 'MULTILINESTRING line', 2);
  if (numbers.length % 2 !== 0) return kind + ' has an odd number of coordinates';
  if (numbers.length < 2) return kind + ' element needs a position';
  return null;
}

// One group at depth 1: a ring of a polygon, a line of a multi-line, a single
// position of a multi-point, or one element written as "(x y)". A multi-geometry
// may nest one more level, where the group itself holds several such groups.
function groupProblem(kind: string, group: string): string | null {
  const inner = stripGroup(group);
  if (inner === null) {
    const numbers = numbersOf(group.trim());
    return typeof numbers === 'string' ? kind + ': ' + numbers : checkCoordinates(kind, numbers);
  }
  if (inner.includes('(')) {
    for (const part of splitTop(inner)) {
      const nested = stripGroup(part);
      const numbers = numbersOf(nested === null ? part.trim() : nested);
      if (typeof numbers === 'string') return kind + ': ' + numbers;
      const problem = checkCoordinates(kind, numbers);
      if (problem) return problem;
    }
    return null;
  }
  const numbers = numbersOf(inner);
  return typeof numbers === 'string' ? kind + ': ' + numbers : checkCoordinates(kind, numbers);
}

function wktProblem(text: string): string | null {
  let body = text.trim();
  const srid = /^SRID\s*=\s*\d+\s*;/i.exec(body);
  if (srid) body = body.slice(srid[0].length).trim();
  const keyword = /^([A-Za-z]+)/.exec(body);
  if (!keyword) return 'a geometry needs a WKT type or a GeoJSON object';
  const kind = keyword[1].toUpperCase();
  if (!WKT_KINDS.has(kind)) return 'unknown WKT type ' + keyword[1];
  body = body.slice(keyword[1].length).trim();
  const dimension = /^(ZM|Z|M)(?=\s|\()/i.exec(body);
  if (dimension) body = body.slice(dimension[0].length).trim();
  if (body.toUpperCase() === 'EMPTY') return null;
  const inner = stripGroup(body);
  if (inner === null) return kind + ' needs a parenthesised coordinate list';

  if (kind === 'POINT') {
    const numbers = numbersOf(inner);
    if (typeof numbers === 'string') return 'POINT: ' + numbers;
    if (numbers.length < 2 || numbers.length > 4) return 'POINT takes one position (2 to 4 numbers)';
    return null;
  }
  if (kind === 'LINESTRING') {
    const numbers = numbersOf(inner);
    if (typeof numbers === 'string') return 'LINESTRING: ' + numbers;
    return lineProblem(numbers, 'LINESTRING', 2);
  }
  if (kind === 'GEOMETRYCOLLECTION') {
    for (const part of splitTop(inner)) {
      const nested = wktProblem(part.trim());
      if (nested) return 'GEOMETRYCOLLECTION: ' + nested;
    }
    return null;
  }
  for (const group of splitTop(inner)) {
    const problem = groupProblem(kind, group);
    if (problem) return problem;
  }
  return null;
}

function positionProblem(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 2) return 'a position is an array of numbers';
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return 'a position is an array of numbers';
  }
  return null;
}

function ringOf(value: unknown): string | null {
  if (!Array.isArray(value) || value.length < 4) return 'a polygon ring needs at least 4 positions';
  for (const position of value) {
    const problem = positionProblem(position);
    if (problem) return problem;
  }
  const first = value[0] as number[];
  const last = value[value.length - 1] as number[];
  if (first[0] !== last[0] || first[1] !== last[1]) return 'a polygon ring must be closed (first and last position match)';
  return null;
}

function geoJsonCoordinatesProblem(kind: string, coordinates: unknown): string | null {
  if (kind === 'Point') return positionProblem(coordinates);
  if (kind === 'LineString') {
    if (!Array.isArray(coordinates) || coordinates.length < 2) return 'LineString needs at least 2 positions';
    for (const position of coordinates) {
      const problem = positionProblem(position);
      if (problem) return problem;
    }
    return null;
  }
  if (kind === 'Polygon') {
    if (!Array.isArray(coordinates)) return 'Polygon coordinates are an array of rings';
    for (const item of coordinates) {
      const problem = ringOf(item);
      if (problem) return problem;
    }
    return null;
  }
  if (kind === 'MultiPolygon') {
    if (!Array.isArray(coordinates)) return 'MultiPolygon coordinates are an array of polygons';
    for (const polygon of coordinates) {
      if (!Array.isArray(polygon)) return 'MultiPolygon coordinates are an array of polygons';
      for (const item of polygon) {
        const problem = ringOf(item);
        if (problem) return problem;
      }
    }
    return null;
  }
  if (kind === 'MultiPoint' || kind === 'MultiLineString') {
    if (!Array.isArray(coordinates)) return kind + ' coordinates are an array';
    for (const item of coordinates) {
      const problem = kind === 'MultiPoint' ? positionProblem(item) : geoJsonCoordinatesProblem('LineString', item);
      if (problem) return problem;
    }
    return null;
  }
  return null;
}

// The one rule: null means the text is a geometry, a string says why not.
export function geometryProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'a geometry must be text (WKT or GeoJSON)';
  const text = value.trim();
  if (text === '') return 'a geometry cannot be empty';
  if (text.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return 'GeoJSON is not valid JSON';
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'GeoJSON must be an object';
    const object = parsed as Record<string, unknown>;
    const kind = typeof object.type === 'string' ? object.type : '';
    if (!GEOJSON_KINDS.has(kind)) return 'unknown GeoJSON type ' + JSON.stringify(object.type ?? null);
    if (kind === 'GeometryCollection') {
      if (!Array.isArray(object.geometries)) return 'GeometryCollection needs a geometries array';
      for (const item of object.geometries) {
        const problem = geometryProblem(JSON.stringify(item));
        if (problem) return 'GeometryCollection: ' + problem;
      }
      return null;
    }
    return geoJsonCoordinatesProblem(kind, object.coordinates);
  }
  return wktProblem(text);
}

// A spatial predicate reads the same text the validator just accepted: kv has
// no PostGIS, so the shape is parsed once here and compared in memory. A
// polygon contains a position when the even-odd test puts it strictly inside
// (the boundary itself is not "inside", as in PostGIS), and two geometries
// intersect when a position lies in the other or two edges touch. A
// collection has no single shape, so kv refuses it by name instead of
// answering "no rows".

export interface GeoShape {
  kind: string;
  // Every position the value names, in order: the vertices of a line, the
  // corners of a ring. A predicate tests each of them against the other side.
  points: number[][];
  // The edges of the lines (not joined across separate lines of a multi-line).
  lines: number[][][];
  rings: number[][][];
  segments: Array<[number[], number[]]>;
}

function shapeSegments(points: number[][], lines: number[][][], rings: number[][][]): Array<[number[], number[]]> {
  const segments: Array<[number[], number[]]> = [];
  for (const line of lines) {
    for (let index = 1; index < line.length; index++) segments.push([line[index - 1]!, line[index]!]);
  }
  for (const ring of rings) {
    for (let index = 1; index < ring.length; index++) segments.push([ring[index - 1]!, ring[index]!]);
  }
  return segments;
}

// A position as WKT writes it: numbers separated by spaces, an optional Z/M
// third and fourth coordinate that a planar predicate does not use.
function wktPosition(text: string): number[] | null {
  const numbers: number[] = [];
  for (const piece of text.split(/[\s,]+/)) {
    if (piece === '') continue;
    if (!isNumberToken(piece)) return null;
    numbers.push(Number(piece));
  }
  return numbers.length >= 2 ? [numbers[0]!, numbers[1]!] : null;
}

function ringOfText(text: string): number[][] {
  const inner = stripGroup(text);
  const body = inner === null ? text.trim() : inner;
  const positions: number[][] = [];
  for (const part of splitTop(body)) {
    const point = wktPosition(part);
    if (point) positions.push(point);
  }
  return positions;
}

function ringsOfText(group: string): number[][][] {
  const inner = stripGroup(group);
  const body = inner === null ? group.trim() : inner;
  const rings: number[][][] = [];
  const positions: number[][] = [];
  for (const part of splitTop(body)) {
    const point = wktPosition(part);
    if (point) positions.push(point);
  }
  // A ring written without its own parentheses: its positions are the
  // comma-separated parts of this body.
  if (positions.length > 0) return [positions];
  for (const part of splitTop(body)) rings.push(ringOfText(part));
  return rings;
}

function geoJsonShape(kind: string, coordinates: unknown): GeoShape | null {
  const points: number[][] = [];
  const lines: number[][][] = [];
  const rings: number[][][] = [];
  const position = (value: unknown): number[] | null => {
    if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number') return [value[0], value[1]];
    return null;
  };
  const line = (value: unknown): number[][] => {
    const out: number[][] = [];
    if (Array.isArray(value)) for (const item of value) { const point = position(item); if (point) out.push(point); }
    return out;
  };
  const polygon = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const item of value) rings.push(line(item));
  };
  if (kind === 'Point') { const point = position(coordinates); if (point) points.push(point); }
  else if (kind === 'LineString') { const one = line(coordinates); lines.push(one); for (const point of one) points.push(point); }
  else if (kind === 'MultiPoint') { const one = line(coordinates); for (const point of one) points.push(point); }
  else if (kind === 'Polygon') { polygon(coordinates); for (const one of rings) for (const point of one) points.push(point); }
  else if (kind === 'MultiLineString') {
    if (Array.isArray(coordinates)) for (const item of coordinates) { const one = line(item); lines.push(one); for (const point of one) points.push(point); }
  } else if (kind === 'MultiPolygon') {
    if (Array.isArray(coordinates)) for (const item of coordinates) polygon(item);
    for (const one of rings) for (const point of one) points.push(point);
  } else return null;
  return { kind, points, lines, rings, segments: shapeSegments(points, lines, rings) };
}

export function geometryShape(value: unknown): GeoShape | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (text.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const object = parsed as Record<string, unknown>;
    if (typeof object.type !== 'string') return null;
    if (object.type === 'GeometryCollection') return null;
    return geoJsonShape(object.type, object.coordinates);
  }
  let body = text;
  // The validator accepts SRID with spaces or in lower case; the shape must
  // read the same prefix or a valid geometry would look like a collection.
  const srid = /^SRID\s*=\s*\d+\s*;/i.exec(body);
  if (srid) body = body.slice(srid[0].length).trim();
  const kind = (body.match(/^[A-Za-z]+/) ?? [''])[0].toUpperCase();
  body = body.slice(kind.length).trim();
  // Z/M sit between the kind and the group; the predicate compares x and y.
  body = body.replace(/^(ZM|Z|M)(?=\s|\()\s*/i, '');
  if (body.toUpperCase() === 'EMPTY') body = '';
  const points: number[][] = [];
  const lines: number[][][] = [];
  const rings: number[][][] = [];
  if (kind === 'POINT') { const inner = stripGroup(body); const point = wktPosition(inner === null ? body : inner); if (point) points.push(point); }
  else if (kind === 'LINESTRING') { const one = ringOfText(body); lines.push(one); for (const point of one) points.push(point); }
  else if (kind === 'POLYGON') { for (const one of ringsOfText(body)) rings.push(one); for (const one of rings) for (const point of one) points.push(point); }
  else if (kind === 'MULTIPOINT') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    for (const part of splitTop(source)) {
      const point = wktPosition(part);
      if (point) points.push(point);
      else for (const one of ringOfText(part)) points.push(one);
    }
  } else if (kind === 'MULTILINESTRING') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    for (const part of splitTop(source)) {
      const one = ringOfText(part);
      lines.push(one);
      for (const point of one) points.push(point);
    }
  } else if (kind === 'MULTIPOLYGON') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    for (const part of splitTop(source)) for (const one of ringsOfText(part)) rings.push(one);
    for (const one of rings) for (const point of one) points.push(point);
  } else return null;
  return { kind, points, lines, rings, segments: shapeSegments(points, lines, rings) };
}

function orientationOf(a: number[], b: number[], c: number[]): number {
  return (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
}

function pointOnSegment(a: number[], b: number[], point: number[]): boolean {
  if (orientationOf(a, b, point) !== 0) return false;
  return Math.min(a[0]!, b[0]!) <= point[0]! && point[0]! <= Math.max(a[0]!, b[0]!)
    && Math.min(a[1]!, b[1]!) <= point[1]! && point[1]! <= Math.max(a[1]!, b[1]!);
}

function properCross(one: [number[], number[]], other: [number[], number[]]): boolean {
  const d1 = orientationOf(one[0], one[1], other[0]);
  const d2 = orientationOf(one[0], one[1], other[1]);
  const d3 = orientationOf(other[0], other[1], one[0]);
  const d4 = orientationOf(other[0], other[1], one[1]);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function segmentsTouch(one: [number[], number[]], other: [number[], number[]]): boolean {
  if (properCross(one, other)) return true;
  return pointOnSegment(one[0], one[1], other[0]) || pointOnSegment(one[0], one[1], other[1])
    || pointOnSegment(other[0], other[1], one[0]) || pointOnSegment(other[0], other[1], one[1]);
}

function pointPlacement(shape: GeoShape, point: number[]): 'in' | 'out' | 'boundary' {
  for (const segment of shape.segments) if (pointOnSegment(segment[0], segment[1], point)) return 'boundary';
  let inside = false;
  for (const ring of shape.rings) {
    for (let index = 1; index < ring.length; index++) {
      const a = ring[index - 1]!;
      const b = ring[index]!;
      if ((a[1]! > point[1]!) !== (b[1]! > point[1]!)) {
        const crossing = a[0]! + (point[1]! - a[1]!) * (b[0]! - a[0]!) / (b[1]! - a[1]!);
        if (crossing > point[0]!) inside = !inside;
      }
    }
  }
  return inside ? 'in' : 'out';
}

// true/false is the answer; a string is the reason kv cannot answer and the
// caller turns into an Invalid naming the field. PostGIS answers every case,
// so the message says what to ask for instead of returning a quiet "no rows".
export function geometryRelation(actual: unknown, op: string, expected: unknown): boolean | string {
  if (typeof actual !== 'string' || typeof expected !== 'string') {
    return 'a spatial predicate needs geometry text on both sides of the comparison';
  }
  const left = geometryShape(actual);
  const right = geometryShape(expected);
  if (!left || !right) {
    return 'kv compares geometries in memory, and a collection has no single shape; name a polygon, line or point, or ask a PostGIS store';
  }
  if (op === 'contains') {
    if (left.rings.length === 0) return 'contains needs a polygon column: kv has no PostGIS, and a point or line contains nothing';
    if (right.points.length === 0) return false;
    for (const point of right.points) if (pointPlacement(left, point) !== 'in') return false;
    for (const inner of right.segments) for (const outer of left.segments) if (properCross(inner, outer)) return false;
    return true;
  }
  if (op === 'intersects') {
    for (const point of left.points) if (pointPlacement(right, point) !== 'out') return true;
    for (const point of right.points) if (pointPlacement(left, point) !== 'out') return true;
    for (const one of left.segments) for (const other of right.segments) if (segmentsTouch(one, other)) return true;
    return false;
  }
  return 'unknown spatial operator ' + JSON.stringify(op);
}

// The same rule as plain code for the generated service, exactly as the email
// shape is mirrored: a regex inside an emitted template needs its backslashes
// doubled at every level, so the parser is written in code instead of in one.
export const GEOMETRY_RUNTIME_SOURCE = `
function geometryProblem(value) {
  const WKT = ['POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION'];
  const GEO = ['Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon', 'GeometryCollection'];
  function numberText(text) { return /^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(text); }
  function splitTop(body) {
    const parts = []; let depth = 0; let start = 0;
    for (let index = 0; index < body.length; index++) {
      const ch = body[index];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === ',' && depth === 0) { parts.push(body.slice(start, index)); start = index + 1; }
    }
    parts.push(body.slice(start));
    return parts;
  }
  function numbersOf(text) {
    const numbers = [];
    for (const piece of text.split(/[\\s,]+/)) {
      if (piece === '') continue;
      if (!numberText(piece)) return 'unexpected token ' + JSON.stringify(piece);
      numbers.push(Number(piece));
    }
    return numbers;
  }
  function stripGroup(text) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
    let depth = 0;
    for (let index = 0; index < trimmed.length; index++) {
      if (trimmed[index] === '(') depth += 1;
      else if (trimmed[index] === ')') { depth -= 1; if (depth < 0) return null; if (depth === 0 && index !== trimmed.length - 1) return null; }
    }
    return depth === 0 ? trimmed.slice(1, -1) : null;
  }
  function ringProblem(numbers) {
    if (numbers.length % 2 !== 0) return 'a ring has an odd number of coordinates';
    if (numbers.length / 2 < 4) return 'a ring needs at least 4 positions';
    if (numbers[0] !== numbers[numbers.length - 2] || numbers[1] !== numbers[numbers.length - 1]) return 'a ring is not closed (first and last position must match)';
    return null;
  }
  function lineProblem(numbers, what, minimum) {
    if (numbers.length % 2 !== 0) return what + ' has an odd number of coordinates';
    if (numbers.length / 2 < minimum) return what + ' needs at least ' + minimum + ' positions';
    return null;
  }
  function checkCoordinates(kind, numbers) {
    if (kind === 'POLYGON' || kind === 'MULTIPOLYGON') return ringProblem(numbers);
    if (kind === 'LINESTRING') return lineProblem(numbers, 'LINESTRING', 2);
    if (kind === 'MULTILINESTRING') return lineProblem(numbers, 'MULTILINESTRING line', 2);
    if (numbers.length % 2 !== 0) return kind + ' has an odd number of coordinates';
    if (numbers.length < 2) return kind + ' element needs a position';
    return null;
  }
  function groupProblem(kind, group) {
    const inner = stripGroup(group);
    if (inner === null) {
      const numbers = numbersOf(group.trim());
      return typeof numbers === 'string' ? kind + ': ' + numbers : checkCoordinates(kind, numbers);
    }
    if (inner.indexOf('(') !== -1) {
      for (const part of splitTop(inner)) {
        const nested = stripGroup(part);
        const numbers = numbersOf(nested === null ? part.trim() : nested);
        if (typeof numbers === 'string') return kind + ': ' + numbers;
        const problem = checkCoordinates(kind, numbers);
        if (problem) return problem;
      }
      return null;
    }
    const numbers = numbersOf(inner);
    return typeof numbers === 'string' ? kind + ': ' + numbers : checkCoordinates(kind, numbers);
  }
  function wkt(text) {
    let body = text.trim();
    const srid = /^SRID\\s*=\\s*\\d+\\s*;/i.exec(body);
    if (srid) body = body.slice(srid[0].length).trim();
    const keyword = /^([A-Za-z]+)/.exec(body);
    if (!keyword) return 'a geometry needs a WKT type or a GeoJSON object';
    const kind = keyword[1].toUpperCase();
    if (WKT.indexOf(kind) === -1) return 'unknown WKT type ' + keyword[1];
    body = body.slice(keyword[1].length).trim();
    const dimension = /^(ZM|Z|M)(?=\\s|\\()/i.exec(body);
    if (dimension) body = body.slice(dimension[0].length).trim();
    if (body.toUpperCase() === 'EMPTY') return null;
    const inner = stripGroup(body);
    if (inner === null) return kind + ' needs a parenthesised coordinate list';
    if (kind === 'POINT') {
      const numbers = numbersOf(inner);
      if (typeof numbers === 'string') return 'POINT: ' + numbers;
      if (numbers.length < 2 || numbers.length > 4) return 'POINT takes one position (2 to 4 numbers)';
      return null;
    }
    if (kind === 'LINESTRING') {
      const numbers = numbersOf(inner);
      if (typeof numbers === 'string') return 'LINESTRING: ' + numbers;
      return lineProblem(numbers, 'LINESTRING', 2);
    }
    if (kind === 'GEOMETRYCOLLECTION') {
      for (const part of splitTop(inner)) { const nested = wkt(part.trim()); if (nested) return 'GEOMETRYCOLLECTION: ' + nested; }
      return null;
    }
    for (const group of splitTop(inner)) {
      const problem = groupProblem(kind, group);
      if (problem) return problem;
    }
    return null;
  }
  function positionProblem(value) {
    if (!Array.isArray(value) || value.length < 2) return 'a position is an array of numbers';
    for (const item of value) { if (typeof item !== 'number' || !Number.isFinite(item)) return 'a position is an array of numbers'; }
    return null;
  }
  function ringOf(value) {
    if (!Array.isArray(value) || value.length < 4) return 'a polygon ring needs at least 4 positions';
    for (const position of value) { const problem = positionProblem(position); if (problem) return problem; }
    const first = value[0]; const last = value[value.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) return 'a polygon ring must be closed (first and last position match)';
    return null;
  }
  function geoProblem(kind, coordinates) {
    if (kind === 'Point') return positionProblem(coordinates);
    if (kind === 'LineString') {
      if (!Array.isArray(coordinates) || coordinates.length < 2) return 'LineString needs at least 2 positions';
      for (const position of coordinates) { const problem = positionProblem(position); if (problem) return problem; }
      return null;
    }
    if (kind === 'Polygon') {
      if (!Array.isArray(coordinates)) return 'Polygon coordinates are an array of rings';
      for (const item of coordinates) { const problem = ringOf(item); if (problem) return problem; }
      return null;
    }
    if (kind === 'MultiPolygon') {
      if (!Array.isArray(coordinates)) return 'MultiPolygon coordinates are an array of polygons';
      for (const polygon of coordinates) {
        if (!Array.isArray(polygon)) return 'MultiPolygon coordinates are an array of polygons';
        for (const item of polygon) { const problem = ringOf(item); if (problem) return problem; }
      }
      return null;
    }
    if (kind === 'MultiPoint' || kind === 'MultiLineString') {
      if (!Array.isArray(coordinates)) return kind + ' coordinates are an array';
      for (const item of coordinates) {
        const problem = kind === 'MultiPoint' ? positionProblem(item) : geoProblem('LineString', item);
        if (problem) return problem;
      }
      return null;
    }
    return null;
  }
  if (typeof value !== 'string') return 'a geometry must be text (WKT or GeoJSON)';
  const text = value.trim();
  if (text === '') return 'a geometry cannot be empty';
  if (text.charAt(0) === '{') {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return 'GeoJSON is not valid JSON'; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'GeoJSON must be an object';
    const kind = typeof parsed.type === 'string' ? parsed.type : '';
    if (GEO.indexOf(kind) === -1) return 'unknown GeoJSON type ' + JSON.stringify(parsed.type === undefined ? null : parsed.type);
    if (kind === 'GeometryCollection') {
      if (!Array.isArray(parsed.geometries)) return 'GeometryCollection needs a geometries array';
      for (const item of parsed.geometries) { const problem = geometryProblem(JSON.stringify(item)); if (problem) return 'GeometryCollection: ' + problem; }
      return null;
    }
    return geoProblem(kind, parsed.coordinates);
  }
  return wkt(text);
}
function geometryShape(value) {
  function splitTop(body) {
    const parts = []; let depth = 0; let start = 0;
    for (let index = 0; index < body.length; index++) {
      const ch = body[index];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === ',' && depth === 0) { parts.push(body.slice(start, index)); start = index + 1; }
    }
    parts.push(body.slice(start));
    return parts;
  }
  function stripGroup(text) {
    const trimmed = text.trim();
    if (trimmed.charAt(0) !== '(' || trimmed.charAt(trimmed.length - 1) !== ')') return null;
    let depth = 0;
    for (let index = 0; index < trimmed.length; index++) {
      if (trimmed.charAt(index) === '(') depth += 1;
      else if (trimmed.charAt(index) === ')') {
        depth -= 1;
        if (depth < 0) return null;
        if (depth === 0 && index !== trimmed.length - 1) return null;
      }
    }
    return depth === 0 ? trimmed.slice(1, -1) : null;
  }
  function positionOf(text) {
    const numbers = [];
    const pieces = text.replace(/,/g, ' ').split(/\\s+/);
    for (let index = 0; index < pieces.length; index++) {
      if (pieces[index] === '') continue;
      if (!/^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(pieces[index])) return null;
      numbers.push(Number(pieces[index]));
    }
    return numbers.length >= 2 ? [numbers[0], numbers[1]] : null;
  }
  function ringOf(text) {
    const inner = stripGroup(text);
    const body = inner === null ? text.trim() : inner;
    const positions = [];
    const parts = splitTop(body);
    for (let index = 0; index < parts.length; index++) {
      const point = positionOf(parts[index]);
      if (point) positions.push(point);
    }
    return positions;
  }
  function ringsOf(group) {
    const inner = stripGroup(group);
    const body = inner === null ? group.trim() : inner;
    const parts = splitTop(body);
    const positions = [];
    for (let index = 0; index < parts.length; index++) {
      const point = positionOf(parts[index]);
      if (point) positions.push(point);
    }
    if (positions.length > 0) return [positions];
    const rings = [];
    for (let index = 0; index < parts.length; index++) rings.push(ringOf(parts[index]));
    return rings;
  }
  function segmentsOf(lines, rings) {
    const segments = [];
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      for (let inner = 1; inner < line.length; inner++) segments.push([line[inner - 1], line[inner]]);
    }
    for (let index = 0; index < rings.length; index++) {
      const ring = rings[index];
      for (let inner = 1; inner < ring.length; inner++) segments.push([ring[inner - 1], ring[inner]]);
    }
    return segments;
  }
  function fromGeoJson(kind, coordinates) {
    const points = []; const lines = []; const rings = [];
    function position(value) {
      if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number') return [value[0], value[1]];
      return null;
    }
    function line(value) {
      const out = [];
      if (Array.isArray(value)) for (let index = 0; index < value.length; index++) { const point = position(value[index]); if (point) out.push(point); }
      return out;
    }
    function polygon(value) {
      if (!Array.isArray(value)) return;
      for (let index = 0; index < value.length; index++) rings.push(line(value[index]));
    }
    if (kind === 'Point') { const point = position(coordinates); if (point) points.push(point); }
    else if (kind === 'LineString') { const one = line(coordinates); lines.push(one); for (let index = 0; index < one.length; index++) points.push(one[index]); }
    else if (kind === 'MultiPoint') { const one = line(coordinates); for (let index = 0; index < one.length; index++) points.push(one[index]); }
    else if (kind === 'Polygon') { polygon(coordinates); for (let index = 0; index < rings.length; index++) for (let inner = 0; inner < rings[index].length; inner++) points.push(rings[index][inner]); }
    else if (kind === 'MultiLineString') {
      if (Array.isArray(coordinates)) for (let index = 0; index < coordinates.length; index++) { const one = line(coordinates[index]); lines.push(one); for (let inner = 0; inner < one.length; inner++) points.push(one[inner]); }
    } else if (kind === 'MultiPolygon') {
      if (Array.isArray(coordinates)) for (let index = 0; index < coordinates.length; index++) polygon(coordinates[index]);
      for (let index = 0; index < rings.length; index++) for (let inner = 0; inner < rings[index].length; inner++) points.push(rings[index][inner]);
    } else return null;
    return { points: points, lines: lines, rings: rings, segments: segmentsOf(lines, rings) };
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (text.charAt(0) === '{') {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return null; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.type !== 'string' || parsed.type === 'GeometryCollection') return null;
    return fromGeoJson(parsed.type, parsed.coordinates);
  }
  let body = text;
  const srid = /^SRID\\s*=\\s*\\d+\\s*;/i.exec(body);
  if (srid) body = body.slice(srid[0].length).trim();
  let kind = '';
  for (let index = 0; index < body.length; index++) {
    const ch = body.charAt(index);
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) kind += ch; else break;
  }
  body = body.slice(kind.length).trim();
  kind = kind.toUpperCase();
  const dimension = /^(ZM|Z|M)(?=\\s|\\()/i.exec(body);
  if (dimension) body = body.slice(dimension[0].length).trim();
  if (body.toUpperCase() === 'EMPTY') body = '';
  const points = []; const lines = []; const rings = [];
  if (kind === 'POINT') { const inner = stripGroup(body); const point = positionOf(inner === null ? body : inner); if (point) points.push(point); }
  else if (kind === 'LINESTRING') { const one = ringOf(body); lines.push(one); for (let index = 0; index < one.length; index++) points.push(one[index]); }
  else if (kind === 'POLYGON') { const all = ringsOf(body); for (let index = 0; index < all.length; index++) { rings.push(all[index]); for (let inner = 0; inner < all[index].length; inner++) points.push(all[index][inner]); } }
  else if (kind === 'MULTIPOINT') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    const parts = splitTop(source);
    for (let index = 0; index < parts.length; index++) {
      const point = positionOf(parts[index]);
      if (point) points.push(point);
      else { const one = ringOf(parts[index]); for (let j = 0; j < one.length; j++) points.push(one[j]); }
    }
  } else if (kind === 'MULTILINESTRING') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    const parts = splitTop(source);
    for (let index = 0; index < parts.length; index++) { const one = ringOf(parts[index]); lines.push(one); for (let j = 0; j < one.length; j++) points.push(one[j]); }
  } else if (kind === 'MULTIPOLYGON') {
    const inner = stripGroup(body);
    const source = inner === null ? body : inner;
    const parts = splitTop(source);
    for (let index = 0; index < parts.length; index++) { const one = ringsOf(parts[index]); for (let j = 0; j < one.length; j++) { rings.push(one[j]); for (let k = 0; k < one[j].length; k++) points.push(one[j][k]); } }
  } else return null;
  return { points: points, lines: lines, rings: rings, segments: segmentsOf(lines, rings) };
}
function geometryOrientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
function geometryOnSegment(a, b, point) {
  if (geometryOrientation(a, b, point) !== 0) return false;
  return Math.min(a[0], b[0]) <= point[0] && point[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= point[1] && point[1] <= Math.max(a[1], b[1]);
}
function geometryCross(one, other) {
  const d1 = geometryOrientation(one[0], one[1], other[0]);
  const d2 = geometryOrientation(one[0], one[1], other[1]);
  const d3 = geometryOrientation(other[0], other[1], one[0]);
  const d4 = geometryOrientation(other[0], other[1], one[1]);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
function geometryTouch(one, other) {
  if (geometryCross(one, other)) return true;
  return geometryOnSegment(one[0], one[1], other[0]) || geometryOnSegment(one[0], one[1], other[1]) || geometryOnSegment(other[0], other[1], one[0]) || geometryOnSegment(other[0], other[1], one[1]);
}
function geometryPlacement(shape, point) {
  for (let index = 0; index < shape.segments.length; index++) { const segment = shape.segments[index]; if (geometryOnSegment(segment[0], segment[1], point)) return 'boundary'; }
  let inside = false;
  for (let index = 0; index < shape.rings.length; index++) {
    const ring = shape.rings[index];
    for (let inner = 1; inner < ring.length; inner++) {
      const a = ring[inner - 1]; const b = ring[inner];
      if ((a[1] > point[1]) !== (b[1] > point[1])) {
        const crossing = a[0] + (point[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
        if (crossing > point[0]) inside = !inside;
      }
    }
  }
  return inside ? 'in' : 'out';
}
function geometryRelation(actual, op, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return 'a spatial predicate needs geometry text on both sides of the comparison';
  const left = geometryShape(actual);
  const right = geometryShape(expected);
  if (!left || !right) return 'kv compares geometries in memory, and a collection has no single shape; name a polygon, line or point, or ask a PostGIS store';
  if (op === 'contains') {
    if (left.rings.length === 0) return 'contains needs a polygon column: kv has no PostGIS, and a point or line contains nothing';
    if (right.points.length === 0) return false;
    for (let index = 0; index < right.points.length; index++) if (geometryPlacement(left, right.points[index]) !== 'in') return false;
    for (let index = 0; index < right.segments.length; index++) for (let inner = 0; inner < left.segments.length; inner++) if (geometryCross(right.segments[index], left.segments[inner])) return false;
    return true;
  }
  if (op === 'intersects') {
    for (let index = 0; index < left.points.length; index++) if (geometryPlacement(right, left.points[index]) !== 'out') return true;
    for (let index = 0; index < right.points.length; index++) if (geometryPlacement(left, right.points[index]) !== 'out') return true;
    for (let index = 0; index < left.segments.length; index++) for (let inner = 0; inner < right.segments.length; inner++) if (geometryTouch(left.segments[index], right.segments[inner])) return true;
    return false;
  }
  return 'unknown spatial operator ' + JSON.stringify(op);
}
`;
