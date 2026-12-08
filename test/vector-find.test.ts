// B276 slice 2: find orders by distance where the store can, and refuses the
// option where it cannot. The adapter owns the pgvector capability; this is the
// other half — an entity whose list<float> column is searched in place, so a
// small table needs no second collection.
//
// The Postgres emitter is loaded as source (the same string a generated service
// carries) with a stub query that records the statement: the sql shape, the
// topK and the validation are pinned without a server. MySQL is loaded the same
// way and must refuse the option by name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitService } from '../src/emit/service.ts';
import { PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';

const PREAMBLE = `function ArcodError(name, fields) {
  this.name = name;
  this.error = name;
  this.message = name;
  if (fields && typeof fields === 'object') {
    for (const key of Object.keys(fields)) this[key] = fields[key];
  }
}
ArcodError.prototype = Object.create(Error.prototype);
class PgConnection { constructor(url) { this.url = url; } }
function parseOrder(order) {
  const list = Array.isArray(order) ? order : String(order || 'id').split(',');
  return list.map((entry) => {
    const parts = String(entry).trim().split(/\s+/);
    return { field: parts[0], dir: (parts[1] || 'asc').toLowerCase() === 'desc' ? -1 : 1 };
  });
}
function encodeCursor() { return ''; }
function decodeCursor(cursor) { try { return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')); } catch { return null; } }function pgQuote(text) { return "'" + String(text).split("'").join("''") + "'"; }
function pgLiteral(base, value) {
  if (value === null || value === undefined) return 'NULL';
  if (base === 'bool' || base === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (['int', 'float', 'number', 'decimal'].includes(base)) { const n = Number(value); return Number.isFinite(n) ? String(n) : pgQuote(String(value)); }
  if (base === 'json' || base === 'list' || base === 'map') return pgQuote(JSON.stringify(value)) + '::jsonb';
  return pgQuote(String(value));
}
function readPgCell(base, value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (base === 'list' || base === 'json' || base === 'map') { try { return JSON.parse(text); } catch { return text; } }
  return text;
}`;

async function loadStore(source: string, name: string) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-vector-find-'));
  const file = join(dir, 'store.mjs');
  const tail = String.fromCharCode(10) + 'export { ' + name + ' };' + String.fromCharCode(10);
  await writeFile(file, PREAMBLE + String.fromCharCode(10) + source + tail, 'utf8');
  return await import(pathToFileURL(file).href);
}

const columns = [
  { name: 'id', base: 'string' },
  { name: 'text', base: 'string' },
  { name: 'vector', base: 'list' },
];

async function pgStore() {
  const { PgStore } = await loadStore(PG_SQL_STORE_SOURCE, 'PgStore');
  const statements: string[] = [];
  let rows: string[][] = [];
  const store = new PgStore('postgres://arcod:arcod@db:5432/arcod');
  store.query = async (sql: string) => {
    statements.push(sql);
    return { rows, affected: rows.length };
  };
  return { store, statements, setRows: (next: string[][]) => { rows = next; } };
}

test('find with near orders by the distance operator and returns topK rows', async () => {
  const { store, statements, setRows } = await pgStore();
  setRows([
    ['n1', 'first', '[0.1, 0.2, 0.3]'],
    ['n2', 'second', '[0.4, 0.5, 0.6]'],
  ]);
  const page = await store.entityFind('note', columns, {
    near: { vector: [0.1, 0.2, 0.3] },
    limit: 2,
  });
  assert.equal(statements.length, 1);
  const sql = statements[0]!;
  // The jsonb column reaches the vector operator through text with the spaces
  // of jsonb output removed; the query is a literal, not a bind.
  assert.match(sql, /ORDER BY replace\("vector"::text, ' ', ''\)::vector <=> '\[0\.1,0\.2,0\.3\]'::vector/);
  // near answers exactly topK rows: no limit + 1 probe, because there is no next.
  assert.match(sql, / LIMIT 2$/);
  assert.equal(page.next, null);
  assert.deepEqual(page.items.map((item: any) => item.id), ['n1', 'n2']);
  assert.deepEqual(page.items[0].vector, [0.1, 0.2, 0.3]);
});

test('near names the only list column and keeps where in front of the order', async () => {
  const { store, statements } = await pgStore();
  await store.entityFind('note', columns, { near: { vector: [1, 2] }, where: { text: 'x' } });
  const sql = statements[0]!;
  assert.match(sql, /WHERE "text" = 'x'/);
  assert.ok(sql.indexOf('WHERE') < sql.indexOf('ORDER BY'));
  assert.match(sql, / LIMIT 50$/);
});

test('two list columns need a field; a named field picks the order column', async () => {
  const { store, statements } = await pgStore();
  const two = [...columns, { name: 'other', base: 'list' }];
  await assert.rejects(
    () => store.entityFind('note', two, { near: { vector: [1] } }),
    /name the vector field; the entity declares vector, other/,
  );
  await store.entityFind('note', two, { near: { vector: [1], field: 'other' } });
  assert.match(statements[0]!, /ORDER BY replace\("other"::text/);
});

test('near is refused before any statement when the query is ambiguous', async () => {
  const { store, statements } = await pgStore();
  await assert.rejects(() => store.entityFind('note', columns, { near: { vector: [] } }), /non-empty list/);
  await assert.rejects(() => store.entityFind('note', columns, { near: { vector: [1, 'a'] } }), /not a number/);
  await assert.rejects(() => store.entityFind('note', columns, { near: { vector: Number.NaN } }), /non-empty list/);
  await assert.rejects(
    () => store.entityFind('note', columns, { near: { vector: [1] }, order: 'id desc' }),
    /distance is the order/,
  );
  await assert.rejects(
    () => store.entityFind('note', columns, { near: { vector: [1] }, cursor: 'abc' }),
    /no next page/,
  );
  await assert.rejects(
    () => store.entityFind('note', columns, { near: { vector: [1], field: 'text' } }),
    /is not a list/,
  );
  await assert.rejects(
    () => store.entityFind('note', columns, { near: { vector: [1], field: 'missing' } }),
    /unknown field "missing"/,
  );
  for (const item of statements) assert.equal(item.includes('<=>'), false, 'no distance statement ran');
  assert.equal(statements.length, 0);
});

test('the MySQL store refuses near by name instead of ignoring the order', async () => {
  const { SqlStore } = await loadStore(SQL_STORE_SOURCE, 'SqlStore');
  const store = new SqlStore('mysql://arcod:arcod@db:3306/arcod');
  store.query = async () => ({ rows: [], affected: 0 });
  await assert.rejects(
    () => store.entityFind('note', columns, { near: { vector: [1, 2] } }),
    /MySQL has no distance order; bind postgres with pgvector/,
  );
});

test('a postgres service splices the near order into the emitted store', () => {
  const spec = [
    'module note @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Note = { id: string, text: string, vector: list<float> }',
    'error Invalid',
    'service Notes : http {',
    '  uses store: sql',
    '  effects {',
    '    allow store.find',
    '  }',
    '  contract {',
    '    public op search(q: string, limit: int?) -> { items: list<Note> } {',
    '      route: "POST /v1/search"',
    '      errors: Invalid',
    '      on error Invalid: q != null',
    '    }',
    '  }',
    '}',
    'environment dev {',
    '  bind store -> postgres(host: "db", port: 5432)',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
  const body = "export async function search(input, io) { const page = await io.find('Note', { near: { vector: [1, 0], field: 'vector' }, limit: 2 }); return { result: { items: page.items } }; }";
  const mod = parse(spec, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const code = emitService(mod, { impl: { search: body }, dialect: 'postgres' });
  assert.match(code, /near: \{ vector: \[1, 0\], field: 'vector' \}/);
  assert.ok(code.includes('<=>'), 'the distance operator is spliced into the store');
  assert.ok(code.includes("::text, '"), 'the jsonb column reaches the operator through text');
  assert.match(code, /meta\.columns, query\)/);
});
