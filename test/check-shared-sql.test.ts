// A141: a sql alias is one database for the whole module. Two sql services
// that both declare `uses store: sql` reach the same base, each with its own
// plan numbered from 0001, and every table is CREATE TABLE IF NOT EXISTS. When
// both claim a table but disagree on its shape, the second service boots and
// its rules (the unique key) never reach the database. check names the table
// and both owners; agreeing plans and separate aliases stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { migrationPlans } from '../src/migrate.ts';
import { buildExample } from '../src/build.ts';

const spec = "module shared @0.1.0 {}\n\nuse capability arcod.std.sql @1\nuse capability arcod.std.ids @1\n\ntype Assignment = { id: uuid, slot: string, at: datetime }\n\nservice Alpha : http {\n  uses store: sql\n  uses uuid: ids\n  rules {\n    unique Assignment.slot\n  }\n  effects {\n    allow store.insert, store.find, uuid.new\n  }\n  contract {\n    public op put(slot: string) -> Assignment {\n      route: \"POST /v1/alpha\"\n      effects: store.insert, uuid.new\n    }\n  }\n}\n\nservice Beta : http {\n  uses store: sql\n  uses uuid: ids\n  effects {\n    allow store.insert, uuid.new\n  }\n  contract {\n    public op put(slot: string) -> Assignment {\n      route: \"POST /v1/beta\"\n      effects: store.insert, uuid.new\n    }\n  }\n}\n\nenvironment dev {\n  bind store -> mysql\n  bind uuid -> local\n  deploy docker\n}\n";

function codes(source: string): string[] {
  return check(parse(source, 'main.arc'), { environment: 'dev' }).map((diag) => diag.code);
}

test('two sql services claiming one table with different DDL are named (A141)', () => {
  const diags = check(parse(spec, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A141');
  assert.equal(diags.length, 1);
  const first = diags[0];
  assert.ok(first);
  assert.match(first.message, /table assignment/);
  assert.match(first.message, /Alpha and Beta/);
  assert.match(first.path ?? '', /services\.Beta\.uses\.store/);
  assert.match(first.hint ?? '', /separate sql alias/);
});

test('identical plans on the shared base stay clean', () => {
  const same = spec.replace('  rules {\n    unique Assignment.slot\n  }\n', '');
  assert.equal(codes(same).includes('A141'), false);
});

test('two services on separate sql aliases stay clean', () => {
  const apart = spec
    .replace('service Alpha : http {\n  uses store: sql', 'service Alpha : http {\n  uses store_a: sql')
    .replace('service Beta : http {\n  uses store: sql', 'service Beta : http {\n  uses store_b: sql')
    .replace('  bind store -> mysql', '  bind store_a -> mysql\n  bind store_b -> mysql');
  assert.equal(codes(apart).includes('A141'), false);
});

// The plan is per alias: a service with two sql stores plans each base from the
// records `store <Record> -> <alias>` binds to it. Two services share `main`,
// both put Doc there and Log elsewhere; only Doc is compared in main.
const multi = (unique: string): string => [
  'module multi @0.1.0 {}',
  '',
  'use capability arcod.std.sql @1',
  '',
  'type Doc = { id: string, body: string }',
  'type Log = { id: string, line: string }',
  '',
  'service One : http {',
  '  uses main: sql',
  '  uses archive: sql',
  '  rules {',
  '    store Doc -> main',
  '    store Log -> archive',
  '  }',
  '  effects {',
  '    allow main.find, archive.find',
  '  }',
  '  contract {',
  '    public op read(id: string) -> Doc {',
  '      route: "GET /v1/one/:id"',
  '      effects: main.find',
  '    }',
  '  }',
  '}',
  '',
  'service Two : http {',
  '  uses main: sql',
  '  uses archive: sql',
  '  rules {',
  '    store Doc -> main',
  '    store Log -> archive',
  unique,
  '  }',
  '  effects {',
  '    allow main.find, archive.find',
  '  }',
  '  contract {',
  '    public op read(id: string) -> Doc {',
  '      route: "GET /v1/two/:id"',
  '      effects: main.find',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind main -> mysql',
  '  bind archive -> mysql',
  '}',
].join('\n');

test('per-alias: a table in another base is not compared', () => {
  assert.equal(codes(multi('')).includes('A141'), false);
});

test('per-alias: the conflict is named in the alias that owns the table', () => {
  const diags = check(parse(multi('    unique Doc.body'), 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A141');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]?.message ?? '', /table doc/);
  assert.match(diags[0]?.message ?? '', /database main/);
  assert.match(diags[0]?.path ?? '', /services\.Two\.uses\.main/);
});

// B287: `uses store: sql(readOnly: true)` is the honest shape of a second
// service on one database. It owns no DDL, so its plan is empty, and every
// table it names must exist in the writer's plan with the same shape — the
// reader's bodies were written against its own declarations, and a column the
// writer never creates fails at the first query, not at build.
const reader = (flag: string, extraRules: string, opName: string, table: string): string => [
  'module shared @0.1.0 {}',
  '',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.ids @1',
  '',
  'type Assignment = { id: uuid, slot: string, at: datetime }',
  '',
  'service Alpha : http {',
  '  uses store: sql',
  '  uses uuid: ids',
  '  rules {',
  extraRules,
  '  }',
  '  effects {',
  '    allow store.insert, store.find, uuid.new',
  '  }',
  '  contract {',
  '    public op put(slot: string) -> Assignment {',
  '      route: "POST /v1/alpha"',
  '      effects: store.insert, uuid.new',
  '    }',
  '  }',
  '}',
  '',
  'service Beta : http {',
  '  language: python',
  '  uses store: sql(' + flag + ')',
  '  effects {',
  '    allow store.find',
  '  }',
  '  contract {',
  '    public op ' + opName + '(id: uuid) -> ' + table + ' {',
  '      route: "GET /v1/beta/:id"',
  '      effects: store.find',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> mysql',
  '  bind uuid -> local',
  '  deploy docker',
  '}',
].join('\n');

test('readOnly: a reader on the writer table is clean and carries no plan', () => {
  const source = reader('readOnly: true', '    unique Assignment.slot', 'read', 'Assignment');
  const mod = parse(source, 'main.arc');
  const beta = mod.services.find((svc) => svc.name === 'Beta')!;
  const found = check(mod, { environment: 'dev' }).map((diag) => diag.code);
  assert.deepEqual(found.filter((code) => code === 'A141' || code === 'A142' || code === 'A143'), []);
  // The writer's plan travels; the reader's does not.
  assert.ok(migrationPlans(mod, mod.services[0]!)[0]!.plan.migrations.length > 0);
  assert.equal(migrationPlans(mod, beta)[0]!.plan.migrations.length, 0);
  // Its declarations still describe the schema it reads, so the subset check
  // has something to compare.
  assert.ok(migrationPlans(mod, beta, { ignoreReadOnly: true })[0]!.plan.migrations.length > 0);
});

test('A143 refuses a read-only service whose database nobody writes', () => {
  const orphan = [
    'module alone @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Assignment = { id: uuid, slot: string, at: datetime }',
    '',
    'service Beta : http {',
    '  uses store: sql(readOnly: true)',
    '  effects {',
    '    allow store.find',
    '  }',
    '  contract {',
    '    public op read(id: uuid) -> Assignment {',
    '      route: "GET /v1/beta/:id"',
    '      effects: store.find',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> mysql',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(orphan, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A143');
  assert.equal(diags.length, 1);
  assert.match(diags[0]!.message, /no service in this module writes it/);
});

test('A143 names a table the reader uses that the writer plan lacks', () => {
  // The writer keeps Assignment in `archive`; on `store` its plan carries only
  // the kv blob, so the reader's table has no creator in that base.
  const source = [
    'module shared @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.ids @1',
    '',
    'type Assignment = { id: uuid, slot: string, at: datetime }',
    '',
    'service Alpha : http {',
    '  uses store: sql',
    '  uses archive: sql',
    '  uses uuid: ids',
    '  rules {',
    '    store Assignment -> archive',
    '  }',
    '  effects {',
    '    allow archive.insert, store.find',
    '  }',
    '  contract {',
    '    public op put(slot: string) -> Assignment {',
    '      route: "POST /v1/alpha"',
    '      effects: archive.insert, uuid.new',
    '    }',
    '  }',
    '}',
    '',
    'service Beta : http {',
    '  uses store: sql(readOnly: true)',
    '  effects {',
    '    allow store.find',
    '  }',
    '  contract {',
    '    public op read(id: uuid) -> Assignment {',
    '      route: "GET /v1/beta/:id"',
    '      effects: store.find',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> mysql',
    '  bind archive -> mysql',
    '  bind uuid -> local',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A143');
  assert.equal(diags.length, 1);
  assert.match(diags[0]!.message, /table assignment is read by Beta but no writer on store creates it/);
});

test('A142 refuses a readOnly flag that is not a boolean literal', () => {
  const source = reader('readOnly: 1', '    unique Assignment.slot', 'read', 'Assignment');
  const diags = check(parse(source, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A142');
  assert.equal(diags.length, 1);
  assert.match(diags[0]!.message, /true or false/);
});

test('A142 keeps readOnly on the sql store it describes', () => {
  const source = reader('readOnly: true', '    unique Assignment.slot', 'read', 'Assignment')
    .replace('  uses store: sql(readOnly: true)', '  uses store: sql(readOnly: true)\n  uses cache: kv(readOnly: true)');

  const diags = check(parse(source, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A142');
  assert.equal(diags.length, 1);
  assert.match(diags[0]!.message, /sql store option/);
});

// The build agrees with the checker: a read-only service carries no changelog
// and no migrations directory, while the writer beside it keeps both. The
// database is one; only its owner may describe it.
test('build writes a changelog for the writer and none for the reader', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-readonly-'));
  const source = reader('readOnly: true', '    unique Assignment.slot', 'read', 'Assignment');
  await writeFile(join(dir, 'main.arc'), source);
  await mkdir(join(dir, 'impl', 'Alpha'), { recursive: true });
  await mkdir(join(dir, 'impl', 'Beta'), { recursive: true });
  await writeFile(join(dir, 'impl', 'Alpha', 'put.mjs'), [
    'export async function put(input, io) {',
    '  return io.sql.insert("Assignment", { ...input, id: io.uuid.new(), at: io.now() });',
    '}',
  ].join(String.fromCharCode(10)));
  await writeFile(join(dir, 'impl', 'Beta', 'read.py'), [
    'def read(input, io):',
    '    row = io.find("Assignment", input["id"])',
    '    if row is None:',
    '        raise NotFound("assignment")',
    '    return row',
  ].join(String.fromCharCode(10)));
  const built = await buildExample(parse(source, 'main.arc'), dir, { implDir: join(dir, 'impl') });
  const migrations = await readdir(join(built.dir, 'migrations'));
  assert.ok(migrations.some((file) => file.startsWith('0002_assignment')), migrations.join(','));
  await assert.rejects(readdir(join(built.dir, 'migrations-service-beta')));
  // The sql layer of the Python runtime carries the changelog: an empty list
  // is the compiler saying this service applies nothing.
  const sqlFile = built.files.find((file) => file.endsWith('arcodsql.py'));
  assert.ok(sqlFile, built.files.join(','));
  const py = await readFile(sqlFile, 'utf8');
  assert.match(py, /MIGRATIONS = \[\]/);
});

// A144: the flag empties the plan, not the verb. A read-only service that
// still lists a write on the alias it reads is named at check time, whether the
// name sits in its service block or in one operation's effects clause.
test('A144 names a write declared on a read-only service block', () => {
  const source = reader('readOnly: true', '    unique Assignment.slot', 'read', 'Assignment')
    .replace('    allow store.find\n', '    allow store.insert, store.find\n');
  const mod = parse(source, 'main.arc');
  const diags = check(mod, { environment: 'dev' }).filter((diag) => diag.code === 'A144');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  const first = diags[0]!;
  assert.match(first.message, /Beta reads database store read-only but declares the write store\.insert/);
  assert.match(first.path ?? '', /services\.Beta\.uses\.store/);
  assert.match(first.hint ?? '', /make this service a writer/);
});

test('A144 names a write in one operation and does not repeat it', () => {
  const source = reader('readOnly: true', '    unique Assignment.slot', 'drop', 'Assignment')
    // Both the op and the service block spell the write; the reader hears it
    // once, because it is one declaration of one effect.
    .replace('      effects: store.find', '      effects: store.remove')
    .replace('    allow store.find\n', '    allow store.remove, store.find\n');
  const diags = check(parse(source, 'main.arc'), { environment: 'dev' })
    .filter((diag) => diag.code === 'A144');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]!.message, /store\.remove/);
  assert.match(diags[0]!.path ?? '', /services\.Beta\.uses\.store/);
});

test('A144 leaves writers and reads alone', () => {
  // The writer's insert is the point of the module; readOnly: false is a
  // writer too, and a read-only service that only reads stays clean.
  const readerOnly = reader('readOnly: true', '    unique Assignment.slot', 'read', 'Assignment');
  assert.equal(codes(readerOnly).includes('A144'), false);
  const writer = reader('readOnly: false', '    unique Assignment.slot', 'read', 'Assignment')
    .replace('    allow store.find\n', '    allow store.insert, store.find\n');
  const found = codes(writer);
  assert.equal(found.includes('A144'), false);
  assert.equal(found.includes('A142'), false);
});

// B354: `migrations: false` is the writer-side sibling of readOnly. The service
// shares the writer's tables and may insert/update them, but it owns no DDL:
// its plan is empty and every table it names must already exist in the
// writer's plan. `readOnly: true` still forbids writes (A144).
function writerOnSharedPlan(flag: string): string {
  return reader(flag, '    unique Assignment.slot', 'put', 'Assignment')
    .replace('    allow store.find\n', '    allow store.insert, store.update, store.find\n')
    .replace('      effects: store.find', '      effects: store.insert, store.update');
}

test('migrations: false lets a second service write the writer tables without DDL', () => {
  const source = writerOnSharedPlan('migrations: false');
  const mod = parse(source, 'main.arc');
  const found = check(mod, { environment: 'dev' }).map((diag) => diag.code);
  assert.deepEqual(found.filter((code) => code === 'A141' || code === 'A142' || code === 'A143' || code === 'A144'), []);
  assert.equal(found.includes('W033'), false, 'migrations is read by check and the planner, not declarative');
  const beta = mod.services.find((svc) => svc.name === 'Beta')!;
  assert.equal(migrationPlans(mod, beta)[0]!.plan.migrations.length, 0);
  assert.ok(migrationPlans(mod, beta, { ignoreReadOnly: true })[0]!.plan.migrations.length > 0);
});

test('migrations: false with no writer on the alias is A143', () => {
  const source = writerOnSharedPlan('migrations: false').replace(
    /service Alpha : http \{[\s\S]*?\n\}\n\nservice Beta/,
    'service Beta',
  );
  // Rename the only remaining service back to Beta so the fixture reads plainly.
  const diags = check(parse(source, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A143');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]!.message, /uses database store with migrations: false, but no service in this module writes it/);
});

test('A143 names a table a migrations: false service uses that the writer plan lacks', () => {
  const source = [
    'module shared @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Assignment = { id: uuid, slot: string, at: datetime }',
    '',
    'service Alpha : http {',
    '  uses store: sql',
    '  uses archive: sql',
    '  rules {',
    '    store Assignment -> archive',
    '  }',
    '  effects {',
    '    allow archive.insert, store.find',
    '  }',
    '  contract {',
    '    public op put(slot: string) -> Assignment {',
    '      route: "POST /v1/alpha"',
    '      effects: archive.insert',
    '    }',
    '  }',
    '}',
    '',
    'service Beta : http {',
    '  uses store: sql(migrations: false)',
    '  effects {',
    '    allow store.insert, store.find',
    '  }',
    '  contract {',
    '    public op put(id: uuid) -> Assignment {',
    '      route: "POST /v1/beta"',
    '      effects: store.insert',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> mysql',
    '  bind archive -> mysql',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A143');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]!.message, /table assignment is used by Beta with migrations: false but no writer on store creates it/);
});

test('A142 refuses migrations on a non-sql store and non-literal or contradictory flags', () => {
  const nonSql = writerOnSharedPlan('migrations: false')
    .replace('  uses store: sql(migrations: false)', '  uses store: sql(migrations: false)\n  uses cache: kv(migrations: false)');
  const nonSqlDiags = check(parse(nonSql, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A142');
  assert.equal(nonSqlDiags.length, 1, JSON.stringify(nonSqlDiags));
  assert.match(nonSqlDiags[0]!.message, /migrations is a sql store option/);

  const computed = writerOnSharedPlan('migrations: 1');
  const computedDiags = check(parse(computed, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A142');
  assert.equal(computedDiags.length, 1, JSON.stringify(computedDiags));
  assert.match(computedDiags[0]!.message, /migrations needs true or false/);

  const both = writerOnSharedPlan('readOnly: true, migrations: false');
  const bothDiags = check(parse(both, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A142');
  assert.equal(bothDiags.length, 1, JSON.stringify(bothDiags));
  assert.match(bothDiags[0]!.message, /two different promises/);
});

test('build writes no changelog for migrations: false while the writer keeps its own', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-nomigr-'));
  const source = writerOnSharedPlan('migrations: false');
  await writeFile(join(dir, 'main.arc'), source);
  await mkdir(join(dir, 'impl', 'Alpha'), { recursive: true });
  await mkdir(join(dir, 'impl', 'Beta'), { recursive: true });
  await writeFile(join(dir, 'impl', 'Alpha', 'put.mjs'), [
    'export async function put(input, io) {',
    '  return io.sql.insert("Assignment", { ...input, id: io.uuid.new(), at: io.now() });',
    '}',
  ].join(String.fromCharCode(10)));
  await writeFile(join(dir, 'impl', 'Beta', 'put.py'), [
    'def put(input, io):',
    '    io.sql.update("Assignment", input["id"], {"slot": input["slot"]})',
    '    return io.sql.fetch("Assignment", input["id"])',
  ].join(String.fromCharCode(10)));
  const built = await buildExample(parse(source, 'main.arc'), dir, { implDir: join(dir, 'impl') });
  const migrations = await readdir(join(built.dir, 'migrations'));
  assert.ok(migrations.some((file) => file.startsWith('0002_assignment')), migrations.join(','));
  await assert.rejects(readdir(join(built.dir, 'migrations-service-beta')));
  const sqlFile = built.files.find((file) => file.endsWith('arcodsql.py'));
  assert.ok(sqlFile, built.files.join(','));
  const py = await readFile(sqlFile, 'utf8');
  assert.match(py, /MIGRATIONS = \[\]/);
});
