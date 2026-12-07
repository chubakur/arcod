// B272: a retried rollup appended the batch again, and ClickHouse has no
// transaction with the flag store that says "this job already ran", so the
// count doubled. The caller now names the batch: { idempotencyKey } rides
// ClickHouse's own insert_deduplication_token, and the engine drops the second
// identical insert. Without a key the old at-least-once behaviour stays.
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
import { emitService } from '../src/emit/service.ts';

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

type Options = { idempotencyKey?: string } | undefined;
type Adapter = {
  olapAppend: (entity: string, record: unknown, options?: Options) => Promise<void>;
  olapAppendMany: (entity: string, records: unknown[], options?: Options) => Promise<void>;
};

async function loadAdapter(url: string): Promise<Adapter> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-idem-'));
  const file = join(dir, 'adapter.mjs');
  const source = olapRuntime(olapTablesFromTypes(parse(SPEC, 'main.arc').types).tables as never)
    + String.fromCharCode(10) + 'export { olapAppend, olapAppendMany };' + String.fromCharCode(10);
  await writeFile(file, source, 'utf8');
  process.env.CLICKHOUSE_URL = url;
  return (await import(pathToFileURL(file).href)) as Adapter;
}

const row = (n: number) => ({ id: 'e' + n, day: '2026-12-04', bytes: n, at: '2026-12-04T10:00:00Z' });
const rows = (count: number) => Array.from({ length: count }, (_, at) => row(at + 1));

// A stand-in for the MergeTree insert path: the same token inside the window
// is answered with 200 and written nothing, exactly as the engine does.
function engine() {
  const tokens = new Set<string>();
  const stored: unknown[] = [];
  return { tokens, stored };
}

test('a retried rebuild lands once: the second insert carries the same token', async () => {
  const state = engine();
  const clickhouse = await mockHttp((request) => {
    const params = new URL(request.url, 'http://localhost').searchParams;
    const token = params.get('insert_deduplication_token');
    if (token) {
      if (state.tokens.has(token)) return { status: 200, body: '' };
      state.tokens.add(token);
    }
    for (const line of request.body.trim().split(String.fromCharCode(10))) {
      if (line) state.stored.push(JSON.parse(line));
    }
    return { status: 200, body: '' };
  });
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapAppendMany('DeliveryEvent', rows(200), { idempotencyKey: 'rollup-2026-12-04' });
    await adapter.olapAppendMany('DeliveryEvent', rows(200), { idempotencyKey: 'rollup-2026-12-04' });
    assert.equal(clickhouse.requests.length, 2, 'the retry still asks; the engine answers');
    assert.equal(state.stored.length, 200, '200 rows once, not 400');
    const settings = new URL(clickhouse.requests[0]!.url, 'http://localhost').searchParams;
    assert.equal(settings.get('insert_deduplicate'), '1');
    assert.equal(settings.get('insert_deduplication_token'), 'rollup-2026-12-04');
    const second = new URL(clickhouse.requests[1]!.url, 'http://localhost').searchParams;
    assert.equal(second.get('insert_deduplication_token'), 'rollup-2026-12-04');
  } finally {
    await clickhouse.stop();
  }
});

test('one row with a key carries the token too, and a new key writes again', async () => {
  const state = engine();
  const clickhouse = await mockHttp((request) => {
    const params = new URL(request.url, 'http://localhost').searchParams;
    const token = params.get('insert_deduplication_token');
    if (token) {
      if (state.tokens.has(token)) return { status: 200, body: '' };
      state.tokens.add(token);
    }
    state.stored.push(JSON.parse(request.body.trim()));
    return { status: 200, body: '' };
  });
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapAppend('DeliveryEvent', row(1), { idempotencyKey: 'job-1' });
    await adapter.olapAppend('DeliveryEvent', row(1), { idempotencyKey: 'job-1' });
    await adapter.olapAppend('DeliveryEvent', row(1), { idempotencyKey: 'job-2' });
    assert.equal(state.stored.length, 2, 'the same key twice is one row; a new key is a new effect');
    const params = new URL(clickhouse.requests[0]!.url, 'http://localhost').searchParams;
    assert.equal(params.get('insert_deduplication_token'), 'job-1');
  } finally {
    await clickhouse.stop();
  }
});

test('without a key nothing changes: both appends land, no dedup settings', async () => {
  const state = engine();
  const clickhouse = await mockHttp((request) => {
    for (const line of request.body.trim().split(String.fromCharCode(10))) {
      if (line) state.stored.push(JSON.parse(line));
    }
    return { status: 200, body: '' };
  });
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await adapter.olapAppendMany('DeliveryEvent', rows(2));
    await adapter.olapAppendMany('DeliveryEvent', rows(2));
    assert.equal(state.stored.length, 4, 'the old behaviour is at-least-once');
    const params = new URL(clickhouse.requests[0]!.url, 'http://localhost').searchParams;
    assert.equal(params.get('insert_deduplicate'), null);
    assert.equal(params.get('insert_deduplication_token'), null);
  } finally {
    await clickhouse.stop();
  }
});

test('an empty or unknown key is Invalid before the request', async () => {
  const clickhouse = await mockHttp(() => ({ status: 200, body: '' }));
  const adapter = await loadAdapter(clickhouse.base);
  try {
    await assert.rejects(
      () => adapter.olapAppendMany('DeliveryEvent', rows(1), { idempotencyKey: '' }),
      /idempotencyKey must be a non-empty string/,
    );
    await assert.rejects(
      () => adapter.olapAppend('DeliveryEvent', row(1), { idempotencyKey: 7 as never }),
      /idempotencyKey must be a non-empty string/,
    );
    await assert.rejects(
      () => adapter.olapAppend('DeliveryEvent', row(1), { key: 'x' } as never),
      /append option "key" does not exist; declared: idempotencyKey/,
    );
    assert.equal(clickhouse.requests.length, 0, 'a bad key writes nothing');
  } finally {
    await clickhouse.stop();
  }
});

test('the emitted io object exposes appendMany and passes the options through', () => {
  const body = 'export async function record(input, io) {'
    + ' await io.olapAppendMany("DeliveryEvent", [], { idempotencyKey: input.id });'
    + ' return { result: { ok: true } }; }';
  const source = emitService(parse(SPEC + String.fromCharCode(10) + 'service Analytics : http {' + String.fromCharCode(10)
    + '  uses events: olap(orderBy: "at")' + String.fromCharCode(10)
    + '  effects { allow events.append, events.appendMany }' + String.fromCharCode(10)
    + '  contract {' + String.fromCharCode(10)
    + '    public op record(id: string) -> { ok: bool } {' + String.fromCharCode(10)
    + '      route: "POST /v1/record"' + String.fromCharCode(10)
    + '      effects: events.append' + String.fromCharCode(10)
    + '    }' + String.fromCharCode(10)
    + '  }' + String.fromCharCode(10)
    + '}' + String.fromCharCode(10)
    + 'environment dev {' + String.fromCharCode(10) + '  bind events -> clickhouse' + String.fromCharCode(10) + '  deploy docker' + String.fromCharCode(10) + '}' + String.fromCharCode(10), 'main.arc'), { impl: { record: body } });
  assert.match(source, /async olapAppend\(entity, record, options\) \{ return olapAppend\(entity, record, options\); \}/);
  assert.match(source, /async olapAppendMany\(entity, records, options\) \{ return olapAppendMany\(entity, records, options\); \}/);
});
