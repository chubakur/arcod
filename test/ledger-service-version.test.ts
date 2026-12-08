// B279 (issue #130): the ledger is one table on one database, but the
// changelog is written per service. Keyed by version alone, two services of a
// module both numbered from 0001, and the second startup read the other
// service's 0002 and died on a checksum mismatch. These tests drive the
// emitted MySQL store against an in-memory ledger shared by two services, so
// the collision is exercised without a live database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';
import { pythonSqlModule } from '../src/emit/python-sql.ts';
import { parse } from '../src/parser.ts';

type Row = { service: string; version: string; checksum: string };

function hexOf(value: string): string {
  return Buffer.from(value, 'utf8').toString('hex');
}

function unhex(sql: string): string[] {
  const found = [...sql.matchAll(/UNHEX\('([0-9a-f]*)'\)/g)].map((match) => match[1]);
  return found.map((hex) => Buffer.from(hex, 'hex').toString('utf8'));
}

// One database: both "connections" see the same rows, which is exactly the
// situation the bug needed.
class Database {
  rows: Row[] = [];
  ddl: string[] = [];
  upgradeThrows = true;
  failDDL: RegExp | null = null;

  connection(): any {
    const db = this;
    return {
      async run(sql: string) {
        if (sql.startsWith('SELECT GET_LOCK')) return { rows: [[Buffer.from('1')]] };
        if (sql.startsWith('CREATE TABLE IF NOT EXISTS arcod_migrations')) return { rows: [] };
        if (sql.startsWith('ALTER TABLE arcod_migrations')) {
          // The first ALTER already ran on a previous boot: duplicate column.
          if (db.upgradeThrows) throw new Error('ER_DUP_FIELDNAME: Duplicate column name service');
          return { rows: [] };
        }
        if (sql.startsWith('SELECT service, checksum')) {
          const [version] = unhex(sql);
          return {
            rows: db.rows
              .filter((row) => row.version === version)
              .map((row) => [Buffer.from(row.service, 'utf8'), Buffer.from(row.checksum, 'utf8')]),
          };
        }
        if (sql.startsWith('INSERT INTO arcod_migrations')) {
          const [service, version, checksum] = unhex(sql);
          db.rows.push({ service, version, checksum });
          return { rows: [] };
        }
        if (sql.startsWith('UPDATE arcod_migrations')) {
          const [service, from, version] = unhex(sql);
          for (const row of db.rows) {
            if (row.service === from && row.version === version) row.service = service;
          }
          return { rows: [] };
        }
        if (sql.startsWith('SELECT RELEASE_LOCK')) return { rows: [] };
        if (db.failDDL && db.failDDL.test(sql)) throw new Error('boom: relation already exists');
        db.ddl.push(sql);
        return { rows: [] };
      },
    };
  }
}

function loader(source: string, migrations: Array<{ version: string; name: string; checksum: string; up: string }>) {
  const body = source + '\nreturn { applyMigrations };\n';
  return new Function('MIGRATIONS', body)(migrations) as { applyMigrations: (connection: unknown, service: string) => Promise<void> };
}

const KV = 'CREATE TABLE IF NOT EXISTS arcod_kv (k VARCHAR(255) NOT NULL PRIMARY KEY)';
const ASSIGNMENT = 'CREATE TABLE assignment (id VARCHAR(36) NOT NULL PRIMARY KEY)';
const ROTATION = 'CREATE TABLE rotation (id VARCHAR(36) NOT NULL PRIMARY KEY)';

const NODE_A = [
  { version: '0001', name: 'arcod_kv', checksum: 'c1', up: KV },
  { version: '0002', name: 'assignment', checksum: 'c2', up: ASSIGNMENT },
];
const NODE_B = [
  { version: '0001', name: 'arcod_kv', checksum: 'c1', up: KV },
  { version: '0002', name: 'rotation', checksum: 'c3', up: ROTATION },
];

test('two services number their own plans on one database', async () => {
  const db = new Database();
  await loader(SQL_STORE_SOURCE, NODE_A).applyMigrations(db.connection(), 'node-service');
  await loader(SQL_STORE_SOURCE, NODE_B).applyMigrations(db.connection(), 'python-service');
  assert.equal(db.rows.length, 4);
  assert.deepEqual(
    db.rows.map((row) => row.service + ':' + row.version).sort(),
    ['node-service:0001', 'node-service:0002', 'python-service:0001', 'python-service:0002'],
  );
  // 0002 is a different table in each plan, and neither run saw the other's
  // checksum as a mismatch.
  assert.ok(db.ddl.includes(ASSIGNMENT));
  assert.ok(db.ddl.includes(ROTATION));
});

test('a row written before the ledger carried its service is adopted', async () => {
  const db = new Database();
  db.rows.push({ service: '', version: '0001', checksum: 'c1' });
  await loader(SQL_STORE_SOURCE, NODE_A).applyMigrations(db.connection(), 'node-service');
  assert.deepEqual(
    db.rows.map((row) => row.service + ':' + row.version).sort(),
    ['node-service:0001', 'node-service:0002'],
  );
  // The legacy row says 0001 was applied with the same SQL: re-running it is
  // unnecessary, and skipping it is what keeps a live database booting.
  assert.equal(db.ddl.includes(KV), false);
});

test('a legacy row with a different checksum is a collision, not silence', async () => {
  const db = new Database();
  db.rows.push({ service: '', version: '0002', checksum: 'other' });
  await assert.rejects(
    () => loader(SQL_STORE_SOURCE, NODE_A).applyMigrations(db.connection(), 'node-service'),
    /collides with another service/,
  );
});

test('edited migration of the same service still refuses to start', async () => {
  const db = new Database();
  await loader(SQL_STORE_SOURCE, NODE_A).applyMigrations(db.connection(), 'node-service');
  const edited = NODE_A.map((item) => (item.version === '0002' ? { ...item, checksum: 'c9' } : item));
  await assert.rejects(
    () => loader(SQL_STORE_SOURCE, edited).applyMigrations(db.connection(), 'node-service'),
    /was edited after it was applied/,
  );
});


test('a failed DDL names the migration, the service and the driver reason', async () => {
  const db = new Database();
  db.failDDL = /CREATE TABLE assignment/;
  await assert.rejects(
    () => loader(SQL_STORE_SOURCE, NODE_A).applyMigrations(db.connection(), 'node-service'),
    /migration 0002 \(assignment\) failed on service node-service: .*boom/,
  );
});
test('every kit spells the ledger with the service in its key', () => {
  for (const source of [SQL_STORE_SOURCE, PG_SQL_STORE_SOURCE]) {
    assert.match(source, /arcod_migrations \(service VARCHAR\(64\) NOT NULL, version VARCHAR\(16\) NOT NULL/);
    assert.match(source, /PRIMARY KEY \(service, version\)/);
  }
  const text = [
    'module desk @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Row = { id: string }',
    'service Desk : http {',
    '  language: python',
    '  uses store: sql',
    '  effects { allow store.insert }',
    '  contract {',
    '    public op create(title: string) -> Row {',
    '      route: "POST /v1/rows"',
    '    }',
    '  }',
    '}',
    'environment dev {',
    '  bind store -> postgres',
    '  deploy docker',
    '}',
  ].join('\n');
  const mod = parse(text, 'desk.arc');
  const python = pythonSqlModule(mod, mod.services[0], 'postgres');
  assert.match(python, /^SERVICE = "Desk"$/m);
  assert.match(python, /PRIMARY KEY \(service, version\)/);
  assert.match(python, /client = Sql\(url, SERVICE\)/);
});
