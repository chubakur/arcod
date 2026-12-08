// B200: two services on one database used to race the changelog: both saw no
// row for a version, both ran its DDL, and the loser died on a duplicate
// object. These tests load the emitted sources the way a generated service
// sees them and drive them against a fake server that enforces the database
// lock, so the race is exercised without a live database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { parse } from '../src/parser.ts';
import { PG_STORE_SOURCE, PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { pythonSqlModule } from '../src/emit/python-sql.ts';

const MIGRATIONS = [
  { version: '0001', name: 'kv', checksum: 'c1', up: 'CREATE TABLE kv (k TEXT)' },
  { version: '0002', name: 'outbox', checksum: 'c2', up: 'CREATE TABLE outbox (id TEXT)' },
];

const STUBS = [
  'const MIGRATIONS = ' + JSON.stringify(MIGRATIONS) + ';',
  'function parseOrder(order) { return Array.isArray(order) ? order : []; }',
  'function encodeCursor() { return null; }',
  'function decodeCursor() { return { v: [false], id: "a" }; }',
  'class ArcodError extends Error {}',
  '',
].join('\n');

async function load(source: string): Promise<any> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrate-'));
  const file = join(dir, 'mod.mjs');
  await writeFile(file, STUBS + source + '\nexport { applyMigrations };\n', 'utf8');
  return import(pathToFileURL(file).href);
}

// The fake server knows only what the changelog asks of it. A lock is held by
// one client; a second client waits for the release instead of running the
// same CREATE TABLE, and a repeated migration DDL is the real duplicate error.
class FakePg {
  applied = new Map<string, string>();
  ddl: string[] = [];
  inserts: string[] = [];
  holder: string | null = null;
  waiters: Array<() => void> = [];
  fail: string | null = null;

  async run(id: string, sql: string): Promise<{ rows: string[][] }> {
    if (sql.includes('pg_advisory_lock')) {
      if (this.holder !== null && this.holder !== id) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
      this.holder = id;
      return { rows: [['']] };
    }
    if (sql.includes('pg_advisory_unlock')) {
      this.holder = null;
      const next = this.waiters.shift();
      if (next) next();
      return { rows: [['']] };
    }
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS arcod_migrations')) return { rows: [] };
    if (sql.startsWith('ALTER TABLE arcod_migrations')) return { rows: [] };
    const found = /^SELECT service, checksum FROM arcod_migrations WHERE version = '([^']+)'/.exec(sql);
    if (found) {
      const version = found[1];
      return { rows: this.applied.has(version) ? [['', this.applied.get(version)!]] : [] };
    }
    const insert = /^INSERT INTO arcod_migrations /.exec(sql);
    if (insert) {
      const quoted = [...sql.matchAll(/'([^']*)'/g)].map((match) => match[1]);
      const version = quoted.find((value) => MIGRATIONS.some((m) => m.version === value))!;
      if (this.applied.has(version)) throw new Error('duplicate key value violates unique constraint');
      this.inserts.push(version);
      this.applied.set(version, MIGRATIONS.find((m) => m.version === version)!.checksum);
      return { rows: [] };
    }
    if (sql === this.fail) throw new Error('boom');
    if (this.ddl.includes(sql)) throw new Error('duplicate table: ' + sql);
    this.ddl.push(sql);
    return { rows: [] };
  }

  connection(id: string) {
    return { run: (sql: string) => this.run(id, sql) };
  }
}

test('postgres: two runners serialize the changelog on the database', async () => {
  const mod = await load(PG_STORE_SOURCE + '\n' + PG_SQL_STORE_SOURCE);
  const db = new FakePg();
  await Promise.all([mod.applyMigrations(db.connection('a')), mod.applyMigrations(db.connection('b'))]);
  assert.deepEqual(db.inserts, ['0001', '0002']);
  assert.deepEqual(db.ddl, ['CREATE TABLE kv (k TEXT)', 'CREATE TABLE outbox (id TEXT)']);
  assert.equal(db.holder, null);
});

test('postgres: a failed migration releases the advisory lock', async () => {
  const mod = await load(PG_STORE_SOURCE + '\n' + PG_SQL_STORE_SOURCE);
  const db = new FakePg();
  db.fail = 'CREATE TABLE kv (k TEXT)';
  await assert.rejects(() => mod.applyMigrations(db.connection('a')), /boom/);
  assert.equal(db.holder, null);
  db.fail = null;
  await mod.applyMigrations(db.connection('b'));
  assert.deepEqual(db.inserts, ['0001', '0002']);
  assert.deepEqual(db.ddl, ['CREATE TABLE kv (k TEXT)', 'CREATE TABLE outbox (id TEXT)']);
});

class FakeMysql {
  applied = new Map<string, string>();
  ddl: string[] = [];
  inserts: string[] = [];
  holder: string | null = null;
  waiters: Array<() => void> = [];
  fail: string | null = null;

  async run(id: string, sql: string): Promise<{ rows: any[][] }> {
    const hex = (value: string) => Buffer.from(value, 'utf8').toString('hex');
    if (sql.includes('GET_LOCK')) {
      if (this.holder !== null && this.holder !== id) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
      this.holder = id;
      return { rows: [[Buffer.from(hex('1'), 'hex')]] };
    }
    if (sql.includes('RELEASE_LOCK')) {
      this.holder = null;
      const next = this.waiters.shift();
      if (next) next();
      return { rows: [[Buffer.from(hex('1'), 'hex')]] };
    }
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS arcod_migrations')) return { rows: [] };
    if (sql.startsWith('ALTER TABLE arcod_migrations')) return { rows: [] };
    const found = /^SELECT service, checksum FROM arcod_migrations WHERE version = UNHEX\('([0-9a-f]+)'\)/.exec(sql);
    if (found) {
      const version = Buffer.from(found[1], 'hex').toString('utf8');
      return { rows: this.applied.has(version) ? [[Buffer.alloc(0), Buffer.from(hex(this.applied.get(version)!), 'hex')]] : [] };
    }
    const insert = /^INSERT INTO arcod_migrations /.exec(sql);
    if (insert) {
      const decoded = [...sql.matchAll(/UNHEX\('([0-9a-f]*)'\)/g)].map((match) => Buffer.from(match[1], 'hex').toString('utf8'));
      const version = decoded.find((value) => MIGRATIONS.some((m) => m.version === value))!;
      if (this.applied.has(version)) throw new Error('duplicate entry for key PRIMARY');
      this.inserts.push(version);
      this.applied.set(version, MIGRATIONS.find((m) => m.version === version)!.checksum);
      return { rows: [] };
    }
    if (this.ddl.includes(sql)) throw new Error('duplicate table: ' + sql);
    this.ddl.push(sql);
    return { rows: [] };
  }

  connection(id: string) {
    return { run: (sql: string) => this.run(id, sql) };
  }
}

test('mysql: two runners serialize the changelog with GET_LOCK', async () => {
  const mod = await load(SQL_STORE_SOURCE);
  const db = new FakeMysql();
  await Promise.all([mod.applyMigrations(db.connection('a')), mod.applyMigrations(db.connection('b'))]);
  assert.deepEqual(db.inserts, ['0001', '0002']);
  assert.deepEqual(db.ddl, ['CREATE TABLE kv (k TEXT)', 'CREATE TABLE outbox (id TEXT)']);
  assert.equal(db.holder, null);
});

const example = fileURLToPath(new URL('../examples/tasks-sql/main.arc', import.meta.url));

test('python: the changelog locks and unlocks around MIGRATIONS_TABLE', async () => {
  const mod = parse(await readFile(example, 'utf8'), 'main.arc');
  const svc = mod.services.find((item) => !item.external);
  assert.ok(svc);
  for (const dialect of ['postgres', 'mysql'] as const) {
    const src = pythonSqlModule(mod, svc!, dialect);
    const lock = dialect === 'mysql' ? 'GET_LOCK' : 'pg_advisory_lock';
    const unlock = dialect === 'mysql' ? 'RELEASE_LOCK' : 'pg_advisory_unlock';
    assert.ok(src.includes(lock), dialect + ' acquires ' + lock);
    assert.ok(src.includes(unlock), dialect + ' releases ' + unlock);
    assert.ok(src.indexOf(lock) < src.indexOf('self.execute(MIGRATIONS_TABLE)'), dialect + ' locks before the changelog table');
    assert.ok(src.indexOf('self.query(unlock, unlock_args)') > src.indexOf('finally:'), dialect + ' unlocks in finally');
  }
});
