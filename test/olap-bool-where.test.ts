// B295 (issue #137): a bool filter has to travel as the text ClickHouse parses
// into UInt8. The adapter used to send String(true) — "true" — and ClickHouse
// answered 457 CANNOT_PARSE, so a read of a row the same service had just
// appended failed with 503 while the write path was fine. A boolean now spells
// itself the way a JSONEachRow row does, "1" or "0", including inside an `in`
// list, and a raw olapSql parameter follows the same rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mockHttp } from './harness.ts';
import { olapRuntime } from '../src/emit/olap-runtime.ts';

// The DDL half spells bool as UInt8 (src/emit/olap.ts), so this is the type the
// parameter carries. The table is hand-written to keep the shape under test
// independent of the record builder.
const TABLES = [
  {
    name: 'Incident',
    columns: [
      { name: 'id', type: 'String' },
      { name: 'serious', type: 'UInt8' },
      { name: 'at', type: 'DateTime64(3)' },
    ],
    orderBy: ['at'],
  },
];

type Adapter = {
  olapSelect: (entity: string, query: unknown) => Promise<Array<Record<string, unknown>>>;
  olapSql: (sql: string, params?: unknown) => Promise<Array<Record<string, unknown>>>;
};

async function loadAdapter(url: string): Promise<Adapter> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-bool-'));
  const file = join(dir, 'adapter.mjs');
  const source = olapRuntime(TABLES as never) + '\nexport { olapSelect, olapSql };\n';
  await writeFile(file, source, 'utf8');
  process.env.CLICKHOUSE_URL = url;
  return (await import(pathToFileURL(file).href)) as Adapter;
}

function sent(adapter: Adapter, call: () => Promise<unknown>, clickhouse: { requests: Array<{ url: string }> }) {
  return call().then(() => new URL(clickhouse.requests[clickhouse.requests.length - 1].url, 'http://localhost'));
}

test('a true filter is the UInt8 text "1", not "true"', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: { data: [] } }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    const url = await sent(adapter, () => adapter.olapSelect('Incident', { where: { serious: true } }), clickhouse);
    assert.equal(url.searchParams.get('param_p1'), '1');
    assert.match(url.searchParams.get('query') ?? '', /WHERE "serious" = \{p1:UInt8\}/);
  } finally {
    await clickhouse.stop();
  }
});

test('a false filter is "0" and the same query as gte: 1 selects rows with 1', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: { data: [] } }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    const no = await sent(adapter, () => adapter.olapSelect('Incident', { where: { serious: false } }), clickhouse);
    assert.equal(no.searchParams.get('param_p1'), '0');
    // The writer lands true as 1, so the numeric spelling has to match it:
    // a filter that agrees with { gte: 1 } is the acceptance criterion.
    const yes = await sent(adapter, () => adapter.olapSelect('Incident', { where: { serious: { gte: 1 } } }), clickhouse);
    const bool = await sent(adapter, () => adapter.olapSelect('Incident', { where: { serious: true } }), clickhouse);
    // The operator differs (= against >=), the value text does not: whatever
    // the writer landed as 1, the bool filter asks for as 1.
    assert.equal(bool.searchParams.get('param_p1'), yes.searchParams.get('param_p1'));
    assert.equal(bool.searchParams.get('param_p1'), '1');
  } finally {
    await clickhouse.stop();
  }
});

test('an in list of booleans spells every item as UInt8 text', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: { data: [] } }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    const url = await sent(adapter, () => adapter.olapSelect('Incident', { where: { serious: { in: [true, false] } } }), clickhouse);
    assert.equal(url.searchParams.get('param_p1'), '1');
    assert.equal(url.searchParams.get('param_p2'), '0');
    assert.match(url.searchParams.get('query') ?? '', /WHERE "serious" IN \(\{p1:UInt8\}, \{p2:UInt8\}\)/);
  } finally {
    await clickhouse.stop();
  }
});

test('a DateTime parameter keeps its own spelling', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: { data: [] } }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    const url = await sent(adapter, () => adapter.olapSelect('Incident', { where: { at: { gte: '2026-11-01T00:00:00.000Z' } } }), clickhouse);
    assert.equal(url.searchParams.get('param_p1'), '2026-11-01 00:00:00.000');
    assert.match(url.searchParams.get('query') ?? '', /WHERE "at" >= \{p1:DateTime64\(3\)\}/);
  } finally {
    await clickhouse.stop();
  }
});

test('a raw olapSql parameter follows the same boolean rule', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: { data: [] } }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapSql('SELECT count() AS total FROM "Incident" WHERE "serious" = {flag:UInt8} FORMAT JSON', { flag: true });
    const url = new URL(clickhouse.requests[0].url, 'http://localhost');
    assert.equal(url.searchParams.get('param_flag'), '1');
    assert.equal(url.searchParams.get('query'), 'SELECT count() AS total FROM "Incident" WHERE "serious" = {flag:UInt8} FORMAT JSON');
  } finally {
    await clickhouse.stop();
  }
});
