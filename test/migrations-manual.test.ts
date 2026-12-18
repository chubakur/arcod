// B390: a replica that starts during a rolling update must not run DDL while
// old replicas still serve. ARCod_MIGRATE=0 (or false/off/manual) skips the
// boot pass; the default keeps applying the changelog as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';
import { PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';
import { parse } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';
import { buildExample } from '../src/build.ts';
import { pythonSqlModule } from '../src/emit/python-sql.ts';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';

const MIGRATIONS = [{
  version: '0001', name: 'sample', checksum: 'abc',
  up: 'CREATE TABLE IF NOT EXISTS `sample` (`id` CHAR(36) NOT NULL)',
}];

async function loadStore(config: Record<string, unknown> = { service: 'S' }): Promise<{ store: any; seen: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrations-manual-'));
  const file = join(dir, 'store.mjs');
  const prelude = 'const MIGRATIONS = ' + JSON.stringify(MIGRATIONS) + ';\n'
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

test('migrations: manual sets migrateOnBoot false and skips the boot pass', async () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Item = { id: uuid, label: string }',
    'service S : http {',
    '  migrations: manual',
    '  uses store: sql',
    '  contract {',
    '    public op create(label: string) -> Item { route: "POST /v1/i" }',
    '  }',
    '}',
    'environment dev { bind store -> mysql }',
  ].join('\n');
  const mod = parse(source, 'main.arc');
  const svc = mod.services.find((item) => !item.external)!;
  assert.equal(svc.migrations, 'manual');
  assert.ok(formatSource(source, 'main.arc').includes('  migrations: manual'), 'fmt keeps the clause');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrations-clause-'));
  await writeFile(join(dir, 'main.arc'), source, 'utf8');
  const built = await buildExample(mod, dir, {});
  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(code, /"migrateOnBoot": false/);
  // Without the env override, the embedded config alone skips the pass.
  const previous = process.env.ARCod_MIGRATE;
  delete process.env.ARCod_MIGRATE;
  try {
    const { store, seen } = await loadStore({ service: 'S', migrateOnBoot: false });
    await store.prepare();
    assert.deepEqual(seen, [], 'no migration SQL runs when the spec says manual');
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

test('python and go runtimes honor manual mode and the env flag', async () => {
  const manual = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Item = { id: uuid, label: string }',
    'service S : http {',
    '  migrations: manual',
    '  uses store: sql',
    '  contract {',
    '    public op create(label: string) -> Item { route: "POST /v1/i" }',
    '  }',
    '}',
    'environment dev { bind store -> mysql }',
  ].join('\n');
  const auto = manual.replace('  migrations: manual\n', '');
  const manualSvc = parse(manual, 'main.arc').services.find((item) => !item.external)!;
  const autoSvc = parse(auto, 'main.arc').services.find((item) => !item.external)!;
  const manualPy = pythonSqlModule(parse(manual, 'main.arc'), manualSvc, 'mysql');
  assert.match(manualPy, /MIGRATE_ON_BOOT = False/);
  assert.match(manualPy, /if force_migrate or \(MIGRATE_ON_BOOT and flag not in \("0", "false", "off", "manual"\)\):/);
  const autoPy = pythonSqlModule(parse(auto, 'main.arc'), autoSvc, 'mysql');
  assert.match(autoPy, /MIGRATE_ON_BOOT = True/);
  const goManual = arcodioPgSource([], 'S', {}, false);
  assert.match(goManual, /var kitMigrateOnBoot = false/);
  assert.match(goManual, /if !kitMigrateOnBoot/);
  assert.match(goManual, /case "0", "false", "off", "manual":/);
  assert.match(goManual, /os.Getenv\("ARCod_MIGRATE"\)/);
  assert.match(arcodioPgSource([], 'S'), /var kitMigrateOnBoot = true/);

  // The build threads migrations: manual into the emitted Go kit.
  const goSpec = [
    'module g @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Item = { id: uuid, label: string }',
    'service G : http {',
    '  language: go',
    '  migrations: manual',
    '  uses store: sql',
    '  contract {',
    '    public op create(label: string) -> Item { route: "POST /v1/i" }',
    '  }',
    '}',
    'environment dev { bind store -> postgres }',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrations-go-'));
  await writeFile(join(dir, 'main.arc'), goSpec, 'utf8');
  const built = await buildExample(parse(goSpec, 'main.arc'), dir, {});
  const pg = await readFile(join(built.dir, 'service', 'arcodio', 'pg.go'), 'utf8');
  assert.match(pg, /var kitMigrateOnBoot = false/);
});

test('the service image can run migrations and exit for a pre-deploy Job', async () => {
  const base = [
    'module jobrun @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Item = { id: uuid, label: string }',
    'service S : http {',
    '  %LANG%',
    '  migrations: manual',
    '  uses store: sql',
    '  contract {',
    '    public op create(label: string) -> Item { route: "POST /v1/i" }',
    '  }',
    '}',
    'environment dev { bind store -> mysql }',
  ];
  const build = async (lang: string, file: string): Promise<string> => {
    const spec = base.map((line) => line
      .replace('%LANG%', lang ? '  language: ' + lang : '')
      .replace('bind store -> mysql', lang === 'go' ? 'bind store -> postgres' : 'bind store -> mysql')).join('\n');
    const dir = await mkdtemp(join(tmpdir(), 'arcod-migrate-job-'));
    await writeFile(join(dir, 'main.arc'), spec, 'utf8');
    const built = await buildExample(parse(spec, 'main.arc'), dir, {});
    return await readFile(join(built.dir, 'service', file), 'utf8');
  };
  const node = await build('', 'index.mjs');
  assert.match(node, /process\.argv\[2\] === 'migrate'/);
  assert.match(node, /MIGRATE_STORES\.push\(store\)/);
  assert.match(node, /await target\.query\('SELECT 1'\)/);
  const py = await build('python', 'main.py');
  assert.match(py, /sys\.argv\[1\] == "migrate"/);
  assert.match(py, /arcodsql\.connect\(force_migrate=True\)/);
  assert.match(await build('python', 'arcodsql.py'), /def connect\(force_migrate=False\)/);
  const go = await build('go', 'main.go');
  assert.match(go, /os\.Args\[1\] == "migrate"/);
  assert.match(go, /arc\.MigrateForce\(\)/);
});
