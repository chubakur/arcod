// B222: olap append took one record, so a 200-row loader opened 200 round
// trips. appendMany sends one INSERT with every row and checks all of them
// first: an invalid column names itself and nothing is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mockHttp } from './harness.ts';
import { parse } from '../src/parser.ts';
import { olapTablesFromTypes } from '../src/emit/olap.ts';
import { olapRuntime } from '../src/emit/olap-runtime.ts';

const SPEC = [
  'module demo @0.1.0 {}',
  '',
  'type DeliveryEvent = {',
  '  id: string,',
  '  day: string,',
  '  bytes: int,',
  '  at: datetime,',
  '}',
].join(String.fromCharCode(10));

type Adapter = {
  olapAppend: (entity: string, record: unknown) => Promise<void>;
  olapAppendMany: (entity: string, records: unknown[]) => Promise<void>;
};

async function loadAdapter(url: string): Promise<Adapter> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-many-'));
  const file = join(dir, 'adapter.mjs');
  const source = olapRuntime(olapTablesFromTypes(parse(SPEC, 'main.arc').types).tables as never)
    + String.fromCharCode(10) + 'export { olapAppend, olapAppendMany };' + String.fromCharCode(10);
  await writeFile(file, source, 'utf8');
  process.env.CLICKHOUSE_URL = url;
  return (await import(pathToFileURL(file).href)) as Adapter;
}

const row = (n: number) => ({ id: 'e' + n, day: '2026-12-04', bytes: n, at: '2026-12-04T10:00:00Z' });

test('200 records are one INSERT with 200 JSON lines', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: {} }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapAppendMany('DeliveryEvent', Array.from({ length: 200 }, (_, at) => row(at + 1)));
    assert.equal(clickhouse.requests.length, 1, 'one round trip, not 200');
    const insert = clickhouse.requests[0]!;
    const query = new URL(insert.url, 'http://localhost').searchParams.get('query') ?? '';
    assert.match(query, /INSERT INTO "DeliveryEvent" FORMAT JSONEachRow/);
    const lines = insert.body.trim().split(String.fromCharCode(10));
    assert.equal(lines.length, 200);
    const first = JSON.parse(lines[0]!);
    assert.equal(first.id, 'e1');
    assert.equal(first.at, '2026-12-04 10:00:00', 'DateTime keeps the ClickHouse spelling');
    const last = JSON.parse(lines[199]!);
    assert.equal(last.bytes, 200);
  } finally {
    await clickhouse.stop();
  }
});

test('an invalid column refuses the whole batch before the request', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: {} }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await assert.rejects(
      () => adapter.olapAppendMany('DeliveryEvent', [row(1), { ...row(2), extra: 1 }]),
      /column "extra" does not exist on DeliveryEvent/,
    );
    assert.equal(clickhouse.requests.length, 0, 'a refused batch writes nothing');
    await assert.rejects(() => adapter.olapAppendMany('Ghost', [row(1)]), /table "Ghost" is not declared/);
  } finally {
    await clickhouse.stop();
  }
});

test('an empty list is a no-op and append stays one row', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: {} }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapAppendMany('DeliveryEvent', []);
    assert.equal(clickhouse.requests.length, 0);
    await adapter.olapAppend('DeliveryEvent', row(7));
    assert.equal(clickhouse.requests.length, 1);
    const lines = clickhouse.requests[0]!.body.trim().split(String.fromCharCode(10));
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]!).bytes, 7);
  } finally {
    await clickhouse.stop();
  }
});
