// B390: schema compatibility and pre-deploy safety. A new replica must boot
// beside old ones (only-forward), an edited applied migration must be reported
// with both checksums, and destructive DDL is named before deploy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';
import { destructiveMigrations, type MigrationPlan } from '../src/migrate.ts';
import { pythonSqlModule } from '../src/emit/python-sql.ts';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

const OLD = 'CREATE TABLE IF NOT EXISTS `item` (`id` CHAR(36) NOT NULL)';
const NEW = 'CREATE TABLE IF NOT EXISTS `item` (`id` CHAR(36) NOT NULL, `note` TEXT NULL)';
const ADD = 'CREATE TABLE IF NOT EXISTS `note` (`id` CHAR(36) NOT NULL)';

async function loadStore(migrations: unknown[], ledger: Array<[string, string, string]>, config: Record<string, unknown> = { service: 'S' }) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-compat-'));
  const file = join(dir, 'store.mjs');
  const prelude = 'const MIGRATIONS = ' + JSON.stringify(migrations) + ';\n'
    + 'const CONFIG = ' + JSON.stringify(config) + ';\n';
  await writeFile(file, prelude + SQL_STORE_SOURCE + '\nexport { SqlStore };\n', 'utf8');
  const mod = await import(pathToFileURL(file).href);
  const store = new mod.SqlStore('mysql://localhost:3306/arcod');
  const seen: string[] = [];
  store.connection.ensure = async () => {};
  store.connection.reset = () => {};
  store.connection.run = async (sql: string) => {
    seen.push(sql);
    if (sql.includes('GET_LOCK')) return { rows: [[Buffer.from('1')]], affected: 0 };
    if (sql.includes('SELECT service, checksum')) {
      const hex = /UNHEX\('([0-9a-f]+)'\)/.exec(sql)?.[1] ?? '';
      const version = Buffer.from(hex, 'hex').toString('utf8');
      return { rows: ledger.filter(([ver]) => ver === version).map(([, service, checksum]) => [Buffer.from(service), Buffer.from(checksum)]), affected: 0 };
    }
    return { rows: [], affected: 1 };
  };
  return { store, seen };
}

async function withMigrateEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.ARCod_MIGRATE;
  if (value === undefined) delete process.env.ARCod_MIGRATE; else process.env.ARCod_MIGRATE = value;
  try { await fn(); } finally {
    if (previous === undefined) delete process.env.ARCod_MIGRATE; else process.env.ARCod_MIGRATE = previous;
  }
}

test('schema vN boots beside v(N-1) in only-forward mode and applies the new table', async () => {
  const migrations = [
    { version: '0001', name: 'item', checksum: 'new-checksum', up: NEW },
    { version: '0002', name: 'note', checksum: 'note-checksum', up: ADD },
  ];
  await withMigrateEnv('only-forward', async () => {
    const { store, seen } = await loadStore(migrations, [['0001', 'S', 'old-checksum']]);
    await store.prepare();
    assert.ok(!seen.includes(NEW), 'an applied migration is not rerun');
    assert.ok(seen.includes(ADD), 'the new version is applied forward');
  });
});

test('strict mode reports both checksums and points at expand/contract', async () => {
  const migrations = [{ version: '0001', name: 'item', checksum: 'new-checksum', up: NEW }];
  await withMigrateEnv(undefined, async () => {
    const { store } = await loadStore(migrations, [['0001', 'S', 'old-checksum']]);
    await assert.rejects(() => store.prepare(), (error: Error) => {
      assert.match(error.message, /was edited after it was applied/);
      assert.match(error.message, /applied old-checksum, current new-checksum/);
      assert.match(error.message, /expand\/contract/);
      return true;
    });
  });
});

test('postgres and python and go stores carry only-forward and the checksum report', () => {
  assert.match(PG_SQL_STORE_SOURCE, /flag === 'only-forward'/);
  assert.match(PG_SQL_STORE_SOURCE, /applied ' \+ String\(mine\[1\]\) \+ ', current '/);
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Item = { id: uuid, label: string }',
    'service S : http { uses store: sql contract { public op list() -> Item { route: "GET /i" } } }',
    'environment dev { bind store -> mysql }',
  ].join('\n');
  const mod = parse(source, 'main.arc');
  const svc = mod.services.find((item) => !item.external)!;
  const py = pythonSqlModule(mod, svc, 'mysql');
  assert.match(py, /def _migration_mode\(\):/);
  assert.match(py, /applied " \+ str\(mine\["checksum"\]\)/);
  const go = arcodioPgSource([], 'S');
  assert.match(go, /func migrationMode\(\) string/);
  assert.match(go, /checksum mismatch \(applied %s, current %s\)/);
});

test('destructive DDL is named with an expand/contract hint', () => {
  const plan: MigrationPlan = {
    service: 'S',
    migrations: [
      { version: '0002', name: 'item', checksum: 'a', up: 'ALTER TABLE "item" DROP COLUMN "note";', down: '' },
      { version: '0003', name: 'item', checksum: 'b', up: 'TRUNCATE TABLE "item";', down: '' },
      { version: '0004', name: 'item', checksum: 'c', up: 'ALTER TABLE "item" RENAME COLUMN "a" TO "b";', down: '' },
      { version: '0005', name: 'item', checksum: 'd', up: 'ALTER TABLE "item" ALTER COLUMN "note" TYPE TEXT;', down: '' },
      { version: '0006', name: 'ok', checksum: 'e', up: 'CREATE TABLE IF NOT EXISTS "ok" ("id" TEXT);', down: '' },
    ],
  };
  const hits = destructiveMigrations(plan);
  assert.deepEqual(hits.map((hit) => hit.kind), ['DROP', 'TRUNCATE', 'RENAME', 'TYPE-CHANGE']);
  assert.ok(hits.every((hit) => /expand\/contract/.test(hit.hint)));
});

test('arcod migrate --check prints full checksums and ok as JSON', async () => {
  const out: string[] = [];
  const realLog = console.log;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => out.push(args.map((a) => String(a)).join(' '));
  try {
    await main(['migrate', 'examples/tasks-sql/main.arc', '--check', '--json']);
  } finally {
    console.log = realLog;
  }
  const code = Number(process.exitCode ?? 0);
  process.exitCode = before;
  assert.equal(code, 0);
  const report = JSON.parse(out.join('\n'));
  assert.equal(report.ok, true);
  assert.ok(report.migrations.length > 0);
  assert.match(report.migrations[0].checksum, /^[0-9a-f]{64}$/);
  assert.deepEqual(report.destructive, []);
});
