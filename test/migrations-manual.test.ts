// B390: a replica that starts during a rolling update must not run DDL while
// old replicas still serve. ARCod_MIGRATE=0 (or false/off/manual) skips the
// boot pass; the default keeps applying the changelog as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';

const MIGRATIONS = [{
  version: '0001', name: 'sample', checksum: 'abc',
  up: 'CREATE TABLE IF NOT EXISTS `sample` (`id` CHAR(36) NOT NULL)',
}];

async function loadStore(): Promise<{ store: any; seen: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrations-manual-'));
  const file = join(dir, 'store.mjs');
  const prelude = 'const MIGRATIONS = ' + JSON.stringify(MIGRATIONS) + ';\n'
    + 'const CONFIG = { service: "S" };\n';
  await writeFile(file, prelude + SQL_STORE_SOURCE + '\nexport { SqlStore };\n', 'utf8');
  const mod = await import(pathToFileURL(file).href);
  const store = new mod.SqlStore('mysql://localhost:3306/arcod');
  const seen: string[] = [];
  store.connection.ensure = async () => {};
  store.connection.reset = () => {};
  store.connection.run = async (sql: string) => {
    seen.push(sql);
    if (sql.includes('GET_LOCK')) return { rows: [[Buffer.from('1')]], affected: 0 };
    if (sql.includes('SELECT service, checksum')) return { rows: [], affected: 0 };
    return { rows: [], affected: 1 };
  };
  return { store, seen };
}

test('ARCod_MIGRATE=0 skips the boot migration pass', async () => {
  const previous = process.env.ARCod_MIGRATE;
  process.env.ARCod_MIGRATE = '0';
  try {
    const { store, seen } = await loadStore();
    await store.prepare();
    assert.ok(!seen.some((sql) => sql.includes('arcod_migrations')), 'no DDL or ledger query runs');
    assert.ok(!seen.some((sql) => sql.includes('sample')), 'the migration is not applied');
  } finally {
    if (previous === undefined) delete process.env.ARCod_MIGRATE; else process.env.ARCod_MIGRATE = previous;
  }
});

test('the default still applies the changelog on boot', async () => {
  const previous = process.env.ARCod_MIGRATE;
  delete process.env.ARCod_MIGRATE;
  try {
    const { store, seen } = await loadStore();
    await store.prepare();
    assert.ok(seen.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS arcod_migrations')), 'ledger table created');
    assert.ok(seen.includes(MIGRATIONS[0]!.up), 'migration applied');
  } finally {
    if (previous !== undefined) process.env.ARCod_MIGRATE = previous;
  }
});

test('both emitted stores read the manual-mode flag', () => {
  for (const source of [SQL_STORE_SOURCE, PG_SQL_STORE_SOURCE]) {
    assert.match(source, /function migrationsEnabled\(\)/);
    assert.match(source, /ARCod_MIGRATE/);
    assert.match(source, /if \(migrationsEnabled\(\)\) await applyMigrations\(/);
  }
});
