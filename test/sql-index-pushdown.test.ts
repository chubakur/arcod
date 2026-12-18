// B391: a composite index rule is paired with pushdown — the find query for
// the same fields filters and orders in SQL (WHERE + ORDER BY), so the
// database planner can use idx_task_tenantId_dueAt instead of filtering rows
// in the service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { PG_STORE_SOURCE, PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';

const ARC = [
  'class ArcodError extends Error { constructor(name) { super(name); this.name = name; this.error = name; } }',
  'function parseOrder(order) {',
  "  const list = Array.isArray(order) ? order : String(order || 'id').split(',');",
  '  return list.map((entry) => {',
  "    const parts = String(entry).trim().split(/\\s+/);",
  "    return { field: parts[0], dir: (parts[1] || 'asc').toLowerCase() === 'desc' ? -1 : 1 };",
  '  });',
  '}',
  "function encodeCursor(values, id) { return Buffer.from(JSON.stringify({ v: values, id })).toString('base64url'); }",
  "function decodeCursor(cursor) { try { return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')); } catch { return null; } }",
].join('\n');

async function loadStore(source: string, name: string, extra = '') {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-indexpush-'));
  const file = join(dir, 'store.mjs');
  await writeFile(file, ARC + '\n' + extra + source + '\nexport { ' + name + ' };\n', 'utf8');
  return await import(pathToFileURL(file).href);
}

const columns = [
  { name: 'id', base: 'string' },
  { name: 'tenantId', base: 'string' },
  { name: 'dueAt', base: 'datetime' },
  { name: 'title', base: 'string' },
];

const query = {
  where: { tenantId: 't-1', dueAt: { gte: '2026-12-01T00:00:00Z' } },
  order: 'dueAt asc',
  limit: 10,
};

test('postgres: find on the composite index fields filters and orders in SQL', async () => {
  const { PgStore } = await loadStore(PG_SQL_STORE_SOURCE, 'PgStore', PG_STORE_SOURCE);
  const store = new PgStore('postgres://user:pass@localhost:5432/arcod');
  const statements: string[] = [];
  store.query = async (sql: string) => {
    statements.push(sql);
    return { rows: [], affected: 0 };
  };
  await store.entityFind('task', columns, query);
  const sql = statements[0];
  assert.match(sql, /WHERE "tenantId" = 't-1' AND "dueAt" >= '2026-12-01 00:00:00'::timestamptz/, sql);
  assert.match(sql, /ORDER BY \("dueAt" IS NULL\) ASC, "dueAt" ASC, "id" ASC LIMIT 11/, sql);
  assert.equal(/tenantId/.test(sql) && /dueAt/.test(sql), true);
});

test('mysql: find on the composite index fields filters and orders in SQL', async () => {
  const { SqlStore } = await loadStore(SQL_STORE_SOURCE, 'SqlStore');
  const store = new SqlStore('mysql://localhost:3306/arcod');
  const statements: string[] = [];
  store.query = async (sql: string) => {
    statements.push(sql);
    return { rows: [], affected: 0 };
  };
  await store.entityFind('task', columns, query);
  const sql = statements[0];
  assert.match(sql, /WHERE \x60tenantId\x60 = UNHEX\('742d31'\) AND \x60dueAt\x60 >= UNHEX\('323032362d31322d30312030303a30303a3030'\)/i, sql);
  assert.match(sql, /ORDER BY \(\x60dueAt\x60 IS NULL\) ASC, \x60dueAt\x60 ASC, \x60id\x60 ASC LIMIT 11/, sql);
});
