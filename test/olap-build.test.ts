// B95.2 (build slice): the ClickHouse schema travels with the build the same
// way SQL migrations do, from the same table map the adapter carries. A table
// the schema never created is a store the body cannot reach, so the two are
// generated from one list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module analytics @0.1.0 {}',
  '',
  'type DeliveryEvent = { id: string, day: string, bytes: int, at: datetime, note: optional<string> }',
  '',
  'service Analytics : http {',
  '  uses events: olap(orderBy: "at", ttl: 30d)',
  '',
  '  effects {',
  '    allow events.append',
  '  }',
  '',
  '  contract {',
  '    public op record(id: string, day: string, bytes: int) -> { ok: bool } {',
  '      route: "POST /v1/record"',
  '      effects: events.append',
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

test('the build writes a ClickHouse schema from the declared records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-build-'));
  await buildExample(parse(SPEC, 'main.arc'), dir);
  const sql = await readFile(join(dir, '.arcod', 'build', 'clickhouse', 'schema.sql'), 'utf8');
  // B135: the DDL sits beside the compose file and rides the image's init
  // hook, so an empty volume gets the tables on the first start.
  const compose = await readFile(join(dir, '.arcod', 'build', 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('- ./clickhouse/initdb:/docker-entrypoint-initdb.d:ro'));
  // B137: every olap service's DDL lands in one file the hook can execute.
  const initdb = await readFile(join(dir, '.arcod', 'build', 'clickhouse', 'initdb', 'schema.sql'), 'utf8');
  assert.match(initdb, /CREATE TABLE IF NOT EXISTS \"DeliveryEvent\"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "DeliveryEvent" \(/);
  assert.match(sql, /"bytes" Int64/);
  assert.match(sql, /"at" DateTime64\(3\)/);
  assert.match(sql, /"note" Nullable\(String\)/);
  assert.match(sql, /ENGINE = MergeTree/);
  assert.match(sql, /ORDER BY \("at"\)/);
  assert.match(sql, /TTL toDateTime\("at"\)/);
});

test('a service without the capability writes no ClickHouse schema', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-none-'));
  const spec = SPEC.replace('uses events: olap(orderBy: "at", ttl: 30d)', 'uses store: kv')
    .replace('allow events.append, ', '')
    .replace('allow events.append', 'allow store.get, store.set')
    .replace('effects: events.append', 'effects: store.get, store.set')
    .replace('bind events -> clickhouse', 'bind store -> redis');
  await buildExample(parse(spec, 'main.arc'), dir);
  await assert.rejects(() => readFile(join(dir, '.arcod', 'build', 'clickhouse', 'schema.sql'), 'utf8'), /ENOENT/);
});

const TWO_SPEC = [
  'module analytics2 @0.1.0 {}',
  '',
  'type EventA = { id: string, at: datetime }',
  'type EventB = { id: string, at: datetime }',
  '',
  'service First : http {',
  '  uses events: olap(orderBy: "at")',
  '  effects { allow events.append }',
  '  contract {',
  '    public op add(id: string) -> { ok: bool } {',
  '      route: "POST /v1/a"',
  '      effects: events.append',
  '    }',
  '  }',
  '}',
  '',
  'service Second : http {',
  '  uses events: olap(orderBy: "at")',
  '  effects { allow events.append }',
  '  contract {',
  '    public op put(id: string) -> { ok: bool } {',
  '      route: "POST /v1/b"',
  '      effects: events.append',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind events -> clickhouse',
  '  deploy docker',
  '}',
].join('\n');

test('two olap services share one init file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-two-'));
  await buildExample(parse(TWO_SPEC, 'main.arc'), dir);
  const initdb = await readFile(join(dir, '.arcod', 'build', 'clickhouse', 'initdb', 'schema.sql'), 'utf8');
  assert.match(initdb, /EventA/);
  assert.match(initdb, /EventB/);
  // Both services see the module's records; the same DDL is not repeated.
  assert.equal(initdb.split('CREATE TABLE').length - 1, 2);
  await readFile(join(dir, '.arcod', 'build', 'clickhouse-service-second', 'schema.sql'), 'utf8');
});

// B142: a host that runs `arcod migrate --olap-url http://host:8123` needs the
// port on the host, and compose publishes a provider port only when the bind
// says `expose: true`. The default stays closed: the service reaches the
// container by its compose name, not through the host.
test('expose: true publishes the ClickHouse HTTP port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-expose-'));
  await buildExample(parse(SPEC.replace('bind events -> clickhouse', 'bind events -> clickhouse(expose: true)'), 'main.arc'), dir);
  const compose = await readFile(join(dir, '.arcod', 'build', 'docker-compose.yml'), 'utf8');
  assert.match(compose, /clickhouse:\n    image: clickhouse\/clickhouse-server:24\.8-alpine[\s\S]*?    ports:\n      - "8123:8123"\n      - "9000:9000"/);
});

test('without expose the ClickHouse port stays private', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-olap-private-'));
  await buildExample(parse(SPEC, 'main.arc'), dir);
  const compose = await readFile(join(dir, '.arcod', 'build', 'docker-compose.yml'), 'utf8');
  const block = compose.slice(compose.indexOf('  clickhouse:'), compose.indexOf('  service:'));
  assert.ok(!block.includes('ports:'), 'a private ClickHouse must not publish a host port');
});
