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
`;
