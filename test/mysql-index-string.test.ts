// B389: a plain `index` on a string field is a key. MySQL answered 1170
// ("used in key specification without a key length") on TEXT + KEY because
// only `unique` and `id` bounded the column. Now an indexed string is bounded
// like a unique one, a wider declared bound keeps its VARCHAR and the index
// takes a 191-char prefix, and Postgres (where TEXT indexes directly) stays
// TEXT + CREATE INDEX.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '../src/parser.ts';
import { migrationPlan, recordColumns } from '../src/migrate.ts';
import { MYSQL, POSTGRES } from '../src/dialects.ts';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { startService } from './harness.ts';

const SOURCE = [
  'module m @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Slug = string(max: 40)',
  'type Wide = string(max: 400)',
  'type Order = { id: uuid, state: string, slug: Slug, wide: Wide }',
  'error Conflict',
  'service S : http {',
  '  uses store: sql(ttl: 1h)',
  '  effects { allow store.insert }',
  '  rules {',
  '    index Order.state',
  '    index Order.slug',
  '    index Order.wide',
  '  }',
  '  contract {',
  '    public op create(id: uuid) -> Order { route: "POST /v1/o" }',
  '  }',
  '}',
  'environment dev { bind store -> mysql() }',
].join('\n');

const mod = parse(SOURCE, 'main.arc');
const svc = mod.services.find((item) => !item.external)!;

function table(dialect: typeof MYSQL) {
  const plan = migrationPlan(mod, svc, { dialect });
  return plan.migrations.find((m) => m.name === 'order')!;
}

test('B389: an indexed string without max is VARCHAR(191) and the KEY has no prefix', () => {
  const order = table(MYSQL);
  assert.match(order.up, /`state` VARCHAR\(191\) NOT NULL/);
  assert.match(order.up, /KEY `idx_order_state` \(`state`\)/);
});

test('B389: a narrower declared max is the column width', () => {
  const order = table(MYSQL);
  assert.match(order.up, /`slug` VARCHAR\(40\) NOT NULL/);
  assert.match(order.up, /KEY `idx_order_slug` \(`slug`\)/);
});

test('B389: a max wider than the key width keeps VARCHAR and indexes a prefix', () => {
  const order = table(MYSQL);
  assert.match(order.up, /`wide` VARCHAR\(400\) NOT NULL/);
  assert.match(order.up, /KEY `idx_order_wide` \(`wide`\(191\)\)/);
});

test('B389: postgres keeps TEXT and a separate CREATE INDEX', () => {
  const order = table(POSTGRES);
  assert.match(order.up, /"state" TEXT NOT NULL/);
  assert.match(order.up, /CREATE INDEX IF NOT EXISTS "idx_order_state" ON "order" \("state"\)/);
  assert.doesNotMatch(order.up, /VARCHAR\(191\)/, 'postgres indexes TEXT directly');
  assert.match(order.up, /CREATE INDEX IF NOT EXISTS "idx_order_wide" ON "order" \("wide"\)/);
});

test('B389: unique is unchanged on both dialects', () => {
  const source = SOURCE.replace('index Order.state', 'unique Order.state');
  const uniqueMod = parse(source, 'main.arc');
  const uniqueSvc = uniqueMod.services.find((item) => !item.external)!;
  const mysql = migrationPlan(uniqueMod, uniqueSvc, { dialect: MYSQL }).migrations.find((m) => m.name === 'order')!;
  assert.match(mysql.up, /`state` VARCHAR\(191\) NOT NULL/);
  assert.match(mysql.up, /UNIQUE KEY `uq_order_state` \(`state`\)/);
  const pg = migrationPlan(uniqueMod, uniqueSvc, { dialect: POSTGRES }).migrations.find((m) => m.name === 'order')!;
  assert.match(pg.up, /"state" VARCHAR\(191\) NOT NULL/);
});

test('B389: recordColumns agrees with the DDL for an indexed field', () => {
  const decl = mod.types.find((item) => item.name === 'Order')!;
  const columns = recordColumns(mod, decl, [], MYSQL, ['state', 'slug', 'wide']);
  const byName = Object.fromEntries(columns.map((column) => [column.name, column]));
  assert.equal(byName.state!.sql, 'VARCHAR(191)');
  assert.equal(byName.slug!.sql, 'VARCHAR(40)');
  assert.equal(byName.wide!.sql, 'VARCHAR(400)');
  assert.equal(byName.id!.sql, 'CHAR(36)');
  // Postgres still returns TEXT for a plain indexed string.
  const pg = recordColumns(mod, decl, [], POSTGRES, ['state']);
  assert.equal(pg.find((column) => column.name === 'state')!.sql, 'TEXT');
});

test('B389: the indexed migration applies on a real MySQL', { skip: (process.env.ARCOD_LIVE_DB ?? '').startsWith('mysql://') ? false : 'ARCOD_LIVE_DB must be mysql://' }, async () => {
  const url = process.env.ARCOD_LIVE_DB!;
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mysql-index-'));
  const file = join(dir, 'store.mjs');
  const migrations = migrationPlan(mod, svc, { dialect: MYSQL }).migrations.map((item) => ({
    version: item.version, name: item.name, checksum: item.checksum, up: item.up,
  }));
  const prelude = "import net from 'node:net';\nimport { createHash } from 'node:crypto';\n"
    + 'const MIGRATIONS = ' + JSON.stringify(migrations) + ';\n'
    + 'const CONFIG = { service: ' + JSON.stringify(svc.name) + ' };\n';
  await writeFile(file, prelude + SQL_STORE_SOURCE + '\nexport { SqlStore };\n', 'utf8');
  const { SqlStore } = await import(pathToFileURL(file).href);
  const store = new SqlStore(url);
  await store.query('SELECT 1');
  const cols = await store.query(
    "SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order' ORDER BY ORDINAL_POSITION"
  );
  const types = Object.fromEntries(cols.rows.map((row: any[]) => [row[0].toString(), row[1].toString()]));
  assert.equal(types.state, 'varchar(191)');
  assert.equal(types.slug, 'varchar(40)');
  assert.equal(types.wide, 'varchar(400)');
  // The same plan already recorded in the ledger: a second runner (the built
  // service) starts on it and answers the create op with a row.
  const service = await startService(SOURCE, {
    impl: {
      create: "export async function create(input, io) { const row = await io.insert('Order', { id: input.id, state: 'new', slug: 'demo', wide: 'x' }); return { result: row }; }",
    },
    env: { SQL_DRIVER: 'mysql', DATABASE_URL: url },
  });
  try {
    const response = await fetch(service.base + '/v1/o', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: randomUUID() }),
    });
    assert.equal(response.status, 201, await response.text());
  } finally {
    await service.stop();
    try {
      await store.query('DROP TABLE `order`');
      await store.query("DELETE FROM arcod_migrations WHERE version = UNHEX('30303032')");
    } finally {
      // The live connection keeps a socket in the event loop; without this the
      // node --test process reports pass and then hangs the CI step forever.
      store.connection.reset();
    }
  }
});
