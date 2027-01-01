// B353 live: the generated Python service speaks to ClickHouse the way Node
// does. append/appendMany/select run against a fake ClickHouse over HTTP 8123:
// an idempotency key rides insert_deduplication_token, a column outside the
// record is 400 Invalid, and a store that goes away answers 503 Unavailable.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { mockHttp } from './harness.ts';

const SPEC = [
  'module pyolap @0.1.0 {}',
  '',
  'type DeliveryEvent = { id: string, day: string, bytes: int, at: datetime }',
  'type DayRow = { day: string, total: int }',
  '',
  'service Analytics : http {',
  '  language: python',
  '  uses events: olap(orderBy: "at")',
  '  effects {',
  '    allow events.append, events.appendMany, events.select',
  '  }',
  '  contract {',
  '    public op record(id: string, day: string, bytes: int) -> { ok: bool } {',
  '      route: "POST /v1/record"',
  '      effects: events.append',
  '    }',
  '    public op bulk(key: string, day: string, bytes: int) -> { ok: bool } {',
  '      route: "POST /v1/bulk"',
  '      effects: events.appendMany',
  '    }',
  '    public op daily() -> { data: list<DayRow> } {',
  '      route: "GET /v1/daily"',
  '      effects: events.select',
  '    }',
  '    public op recent(minBytes: int) -> { data: list<DayRow> } {',
  '      route: "GET /v1/recent"',
  '      effects: events.select',
  '    }',
  '    public op broken() -> { data: list<DayRow> } {',
  '      route: "GET /v1/broken"',
  '      effects: events.select',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind events -> clickhouse',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  record: [
    'def record(input, io):',
    '    io.olapAppend("DeliveryEvent", {"id": input["id"], "day": input["day"], "bytes": input["bytes"], "at": now()})',
    '    return {"ok": True}',
    '',
  ].join('\n'),
  bulk: [
    'def bulk(input, io):',
    '    io.olapAppendMany("DeliveryEvent", [',
    '        {"id": "b1", "day": input["day"], "bytes": input["bytes"], "at": now()},',
    '        {"id": "b2", "day": input["day"], "bytes": input["bytes"], "at": now()},',
    '    ], {"idempotencyKey": input["key"]})',
    '    return {"ok": True}',
    '',
  ].join('\n'),
  daily: [
    'def daily(input, io):',
    '    rows = io.olapSelect("DeliveryEvent", {"groupBy": ["day"], "metrics": [{"name": "total", "op": "sum", "field": "bytes"}], "order": "day asc"})',
    '    return {"data": rows}',
    '',
  ].join('\n'),
  recent: [
    'def recent(input, io):',
    '    rows = io.olapSelect("DeliveryEvent", {"where": {"bytes": {"gte": input["minBytes"]}}, "groupBy": ["day"], "metrics": [{"name": "total", "op": "sum", "field": "bytes"}]})',
    '    return {"data": rows}',
    '',
  ].join('\n'),
  broken: [
    'def broken(input, io):',
    '    rows = io.olapSelect("DeliveryEvent", {"groupBy": ["nope"]})',
    '    return {"data": rows}',
    '',
  ].join('\n'),
};

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

function fakeClickhouse() {
  const rows: Array<{ day: string; bytes: number }> = [];
  const tokens = new Set<string>();
  return mockHttp((req) => {
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const query = params.get('query') ?? '';
    if (query.startsWith('INSERT')) {
      const token = params.get('insert_deduplication_token');
      if (token && tokens.has(token)) return { status: 200, body: {} };
      if (token) tokens.add(token);
      for (const line of req.body.split('\n')) {
        if (!line.trim()) continue;
        rows.push(JSON.parse(line));
      }
      return { status: 200, body: {} };
    }
    if (query.startsWith('SELECT 1')) return { status: 200, body: { data: [{ 1: 1 }], rows: 1 } };
    if (query.includes('"bytes" >=')) {
      const match = query.match(/\{p1:Int64\}/);
      const bound = params.get('param_p1');
      if (!match || bound === null) return { status: 400, body: { error: 'missing parameter' } };
      const threshold = Number(bound);
      const totals = new Map<string, number>();
      for (const row of rows) {
        if (row.bytes < threshold) continue;
        totals.set(row.day, (totals.get(row.day) ?? 0) + row.bytes);
      }
      return { status: 200, body: { data: [...totals.entries()].sort().map(([day, total]) => ({ day, total })) } };
    }
    const totals = new Map<string, number>();
    for (const row of rows) totals.set(row.day, (totals.get(row.day) ?? 0) + row.bytes);
    return { status: 200, body: { data: [...totals.entries()].sort().map(([day, total]) => ({ day, total })), rows: totals.size } };
  });
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the python service never answered /healthz at ' + url);
}

test(
  'python olap append, select and idempotency against ClickHouse',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const clickhouse = await fakeClickhouse();
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pyolap-live-'));
    let child: ChildProcess | null = null;
    try {
      const implDir = join(dir, 'impl', 'Analytics');
      await mkdir(implDir, { recursive: true });
      for (const [name, body] of Object.entries(BODIES)) {
        await writeFile(join(implDir, name + '.py'), body, 'utf8');
      }
      const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir: join(dir, 'impl') });
      let serviceDir: string | null = null;
      for (const entry of await readdir(built.dir)) {
        const files = await readdir(join(built.dir, entry)).catch(() => [] as string[]);
        if (files.includes('main.py')) serviceDir = join(built.dir, entry);
      }
      assert.ok(serviceDir, 'the build wrote main.py for the python service');
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      child = spawn('python3', [join(serviceDir!, 'main.py')], {
        cwd: serviceDir!,
        env: { ...process.env, PORT: String(port), CLICKHOUSE_URL: clickhouse.base },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr: string[] = [];
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
      await waitForHealth(url);

      const health = await fetch(url + '/healthz');
      const healthBody = await health.json();
      assert.equal(health.status, 200, JSON.stringify(healthBody));
      assert.equal(healthBody.olap, 'up');
      assert.ok(clickhouse.requests.some((req) => (new URL(req.url, 'http://localhost').searchParams.get('query') ?? '') === 'SELECT 1'));

      for (const entry of [['e1', 3], ['e2', 4]] as Array<[string, number]>) {
        const res = await fetch(url + '/v1/record', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: entry[0], day: '2026-11-27', bytes: entry[1] }),
        });
        const body = await res.json();
        assert.equal(res.status, 201, JSON.stringify(body));
        assert.equal(body.ok, true);
      }
      const inserts = clickhouse.requests.filter((req) => (new URL(req.url, 'http://localhost').searchParams.get('query') ?? '').startsWith('INSERT'));
      assert.equal(inserts.length, 2);
      const first = JSON.parse(inserts[0]!.body.trim());
      assert.equal(first.id, 'e1');
      assert.match(first.at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/, 'ISO T/Z is normalized to the ClickHouse DateTime text');

      let res = await fetch(url + '/v1/daily');
      let body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual(body.data, [{ day: '2026-11-27', total: 7 }]);
      const select = clickhouse.requests.find((req) => (new URL(req.url, 'http://localhost').searchParams.get('query') ?? '').includes('GROUP BY'));
      const sql = new URL(select!.url, 'http://localhost').searchParams.get('query') ?? '';
      assert.match(sql, /sum\("bytes"\) AS "total"/);
      assert.match(sql, /FORMAT JSON$/);

      // The same idempotency key twice: ClickHouse drops the second insert,
      // so the table keeps two rows and the sum is not doubled.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const bulk = await fetch(url + '/v1/bulk', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'rollup-2026-12-05', day: '2026-12-05', bytes: 5 }),
        });
        assert.equal(bulk.status, 201, JSON.stringify(await bulk.json()));
      }
      res = await fetch(url + '/v1/daily');
      body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual(body.data, [{ day: '2026-11-27', total: 7 }, { day: '2026-12-05', total: 10 }]);
      const bulkInserts = clickhouse.requests.filter((req) => (new URL(req.url, 'http://localhost').searchParams.get('query') ?? '').startsWith('INSERT'));
      const tokenParams = new URL(bulkInserts[bulkInserts.length - 1]!.url, 'http://localhost').searchParams;
      assert.equal(tokenParams.get('insert_deduplicate'), '1');
      assert.equal(tokenParams.get('insert_deduplication_token'), 'rollup-2026-12-05');

      res = await fetch(url + '/v1/recent?minBytes=4');
      body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual(body.data, [{ day: '2026-11-27', total: 4 }, { day: '2026-12-05', total: 10 }]);

      res = await fetch(url + '/v1/broken');
      body = await res.json();
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(String(body.message ?? ''), /unknown column "nope"/);

      await clickhouse.stop();
      res = await fetch(url + '/v1/daily');
      body = await res.json();
      assert.equal(res.status, 503, JSON.stringify(body));
      assert.equal(body.error, 'Unavailable');
      const degraded = await fetch(url + '/healthz');
      const degradedBody = await degraded.json();
      assert.equal(degraded.status, 503, JSON.stringify(degradedBody));
      assert.equal(degradedBody.olap, 'down');
      assert.ok(stderr.join('').length >= 0);
    } finally {
      if (child) {
        child.kill('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await clickhouse.stop().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('check reports no errors on the python olap spec', () => {
  const diags = check(parse(SPEC, 'main.arc'));
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0, JSON.stringify(diags));
});
