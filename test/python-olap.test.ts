// B353: the Python kit carries the olap adapter. check no longer refuses
// uses events: olap with A115, the built arcodio.py exposes olapAppend /
// olapAppendMany / olapSelect, and a record outside the declared columns is
// Invalid before any request leaves the service.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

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
  '    public op daily() -> { data: list<DayRow> } {',
  '      route: "GET /v1/daily"',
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

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const RECORD = [
  'def record(input, io):',
  '    io.olapAppend("DeliveryEvent", {"id": input["id"], "day": input["day"], "bytes": input["bytes"], "at": now()})',
  '    return {"ok": True}',
  '',
].join('\n');

const DAILY = [
  'def daily(input, io):',
  '    rows = io.olapSelect("DeliveryEvent", {"groupBy": ["day"], "metrics": [{"name": "total", "op": "sum", "field": "bytes"}], "order": "day asc"})',
  '    return {"data": rows}',
  '',
].join('\n');

test('check accepts python olap without A115', () => {
  const diags = check(parse(SPEC, 'main.arc'));
  assert.equal(diags.filter((item) => item.code === 'A115').length, 0, JSON.stringify(diags));
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0, JSON.stringify(diags));
});

test(
  'the built python service carries the olap facade and validates records',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pyolap-'));
    const implDir = join(dir, 'impl', 'Analytics');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'record.py'), RECORD, 'utf8');
    await writeFile(join(implDir, 'daily.py'), DAILY, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir: join(dir, 'impl') });
    let serviceDir: string | null = null;
    for (const entry of await readdir(built.dir)) {
      const files = await readdir(join(built.dir, entry)).catch(() => [] as string[]);
      if (files.includes('main.py')) serviceDir = join(built.dir, entry);
    }
    assert.ok(serviceDir, 'the build wrote main.py for the python service');
    const arcodio = await readFile(join(serviceDir!, 'arcodio.py'), 'utf8');
    assert.match(arcodio, /def olapAppend\(entity, record, options=None\):/);
    assert.match(arcodio, /def olapAppendMany\(entity, records, options=None\):/);
    assert.match(arcodio, /def olapSelect\(entity, query=None\):/);
    assert.match(arcodio, /def olapAppend\(self, entity, record, options=None\):/);
    assert.match(arcodio, /"DeliveryEvent": \[/);
    assert.match(arcodio, /"bytes",\s*"Int64"/);
    assert.match(arcodio, /"at",\s*"DateTime64\(3\)"/);

    // The validator runs before any network request: with no CLICKHOUSE_URL a
    // good record answers Unavailable, while a bad column, unknown table, a
    // missing non-nullable field and a bad option are Invalid.
    const script = [
      'import json, sys',
      'sys.path.insert(0, ' + JSON.stringify(serviceDir) + ')',
      'import arcodio',
      'out = {}',
      'def probe(name, fn):',
      '    try:',
      '        fn()',
      '        out[name] = "ok"',
      '    except arcodio.ArcodioError as error:',
      '        out[name] = error.name + "|" + str(error)',
      'good = {"id": "e1", "day": "2026-12-05", "bytes": 3, "at": "2026-12-05T10:00:00Z"}',
      'probe("good", lambda: arcodio.olapAppend("DeliveryEvent", good))',
      'probe("column", lambda: arcodio.olapAppend("DeliveryEvent", {"id": "e1", "day": "d", "bytes": 1, "at": "2026-12-05T10:00:00Z", "nope": 1}))',
      'probe("table", lambda: arcodio.olapAppend("Nope", good))',
      'probe("missing", lambda: arcodio.olapAppend("DeliveryEvent", {"id": "e1", "day": "d", "bytes": 1}))',
      'probe("select", lambda: arcodio.olapSelect("DeliveryEvent", {"groupBy": ["nope"]}))',
      'probe("metric", lambda: arcodio.olapSelect("DeliveryEvent", {"metrics": [{"name": "x", "op": "median", "field": "bytes"}]}))',
      'probe("operator", lambda: arcodio.olapSelect("DeliveryEvent", {"where": {"bytes": {"between": 1}}}))',
      'probe("option", lambda: arcodio.olapAppend("DeliveryEvent", good, {"nope": 1}))',
      'probe("key", lambda: arcodio.olapAppend("DeliveryEvent", good, {"idempotencyKey": ""}))',
      'probe("sql", lambda: arcodio.olapSql("DROP TABLE x"))',
      'arcodio.OLAP_TABLES["Flag"] = [["id", "String"], ["ok", "UInt8"], ["at", "DateTime64(3)"], ["note", "Nullable(String)"]]',
      'def sel(q):',
      '    return arcodio._olap_select_sql("Flag", arcodio.OLAP_TABLES["Flag"], q)',
      'out["bool"] = sel({"where": {"ok": True}})',
      'out["in"] = sel({"where": {"id": {"in": ["a", "b"]}}})',
      'out["contains"] = sel({"where": {"id": {"contains": "x"}}})',
      'out["datetime"] = sel({"where": {"at": {"gte": "2026-12-05T10:00:00Z"}}})',
      'out["null"] = sel({"where": {"note": None}})',
      'out["shape"] = sel({"metrics": [{"op": "count", "name": "n"}, {"op": "count", "field": "id", "distinct": True, "name": "d"}], "order": "at desc", "limit": 5})',
      'out["in_empty"] = sel({"where": {"id": {"in": []}}})',
      'print(json.dumps(out))',
      '',
    ].join('\n');
    const result = spawnSync('python3', ['-c', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout.trim()) as Record<string, string>;
    assert.match(out.good!, /^Unavailable\|olap: CLICKHOUSE_URL is not set/);
    assert.match(out.column!, /^Invalid\|olap: column "nope" does not exist on DeliveryEvent; declared: id, day, bytes, at/);
    assert.match(out.table!, /^Invalid\|olap: table "Nope" is not declared; declared: DeliveryEvent/);
    assert.match(out.missing!, /^Invalid\|olap: column "at" of DeliveryEvent has no value and is not nullable/);
    assert.match(out.select!, /^Invalid\|olap: unknown column "nope" on DeliveryEvent/);
    assert.match(out.metric!, /^Invalid\|olap: unknown metric "median"/);
    assert.match(out.operator!, /^Invalid\|olap: unknown operator between/);
    assert.match(out.option!, /^Invalid\|olap: append option "nope" does not exist/);
    assert.match(out.key!, /^Invalid\|olap: idempotencyKey must be a non-empty string/);
    assert.match(out.sql!, /^Invalid\|olap: raw sql accepts one read-only statement/);
    const bool = out.bool as unknown as [string, Record<string, string>];
    assert.match(bool[0], /WHERE "ok" = \{p1:UInt8\}/);
    assert.equal(bool[1].p1, '1', 'a bool filter travels as 1, the value ClickHouse parses');
    const inList = out.in as unknown as [string, Record<string, string>];
    assert.match(inList[0], /"id" IN \(\{p1:String\}, \{p2:String\}\)/);
    assert.deepEqual(inList[1], { p1: 'a', p2: 'b' });
    const contains = out.contains as unknown as [string, Record<string, string>];
    assert.match(contains[0], /position\s*\(\s*"id"\s*,\s*\{p1:String\}\s*\) > 0/);
    const datetime = out.datetime as unknown as [string, Record<string, string>];
    assert.equal(datetime[1].p1, '2026-12-05 10:00:00');
    assert.match((out.null as unknown as [string])[0], /"note" IS NULL/);
    const shape = out.shape as unknown as [string, Record<string, string>];
    assert.match(shape[0], /count\(\*\) AS "n"/);
    assert.match(shape[0], /count\(DISTINCT "id"\) AS "d"/);
    assert.match(shape[0], /ORDER BY "at" DESC/);
    assert.match(shape[0], /LIMIT 5/);
    assert.match(shape[0], /FORMAT JSON$/);
    assert.match((out.in_empty as unknown as [string])[0], /WHERE 0/);
  },
);
