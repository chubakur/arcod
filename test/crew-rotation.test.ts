// examples/crew-rotation is the live shape of B279: one mysql, two services,
// each with its own plan numbered from 0001. The ledger is keyed
// (service, version), so the second service to start does not read the first
// one's 0001 as its own and refuse it as a checksum mismatch. The rules live in
// both services because the plan belongs to the database: declaring a rule in
// one and not the other is A141, not a silent difference.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { migrationPlans } from '../src/migrate.ts';
import { buildExample, implBodiesFor, pythonBodiesFor } from '../src/build.ts';
import { loadRegistry } from '../src/registry.ts';

const dir = fileURLToPath(new URL('../examples/crew-rotation', import.meta.url));
const specPath = join(dir, 'main.arc');
const source = await readFile(specPath, 'utf8');
const mod = parse(source, 'examples/crew-rotation/main.arc');

test('the demo checks clean, bodies included', async () => {
  const python = mod.services.filter((svc) => svc.language === 'python').map((svc) => svc.name);
  // Keyed by service: a multi-service module files bodies under
  // impl/<Service>/<op>, and a flat read would warn W018 on both services.
  const diags = check(mod, {
    registry: loadRegistry(dir),
    impl: await implBodiesFor(dir, ['Assignment']),
    implPython: await pythonBodiesFor(dir, python),
  });
  assert.deepEqual(diags.map((d) => d.code + ' ' + d.message), []);
});

test('each service numbers its plan from 0001 on the one shared base', () => {
  const plans = mod.services.map((svc) => ({ name: svc.name, plans: migrationPlans(mod, svc) }));
  assert.equal(plans.length, 2);
  for (const service of plans) {
    assert.equal(service.plans.length, 1, service.name + ' plans one base, not an alias map');
    const plan = service.plans[0]?.plan;
    assert.ok(plan && plan.migrations.length > 0, service.name + ' has a plan');
    assert.equal(plan.migrations[0]?.version, '0001', service.name + ' starts at 0001');
  }
  // Two services, one database: the tables are the database's, so each plan
  // carries both of them and the rules must agree (A141 checks that).
  const text = JSON.stringify(plans.map((p) => p.plans[0]?.plan.migrations.map((m) => m.up)));
  assert.match(text, /create table .*crew/i, 'the crew table is in the plan');
  assert.match(text, /create table .*rotation/i, 'the rotation table is in the plan');
});

test('a rule in one service and not the other is A141, not a silent plan', () => {
  const lopsided = source.replace(
    '  rules {\n    unique Crew.name\n    index Rotation.startsAt\n  }\n\n  contract {\n    public op create(crew: string, vessel: string) -> Rotation',
    '  rules {\n    index Rotation.startsAt\n  }\n\n  contract {\n    public op create(crew: string, vessel: string) -> Rotation',
  );
  assert.notEqual(lopsided, source, 'the second rules block was found');
  const codes = check(parse(lopsided, 'main.arc'), { environment: 'dev' }).map((d) => d.code);
  assert.ok(codes.includes('A141'), 'the shared table with two shapes is refused');
});

test('the build ships one changelog per service and a ledger keyed by service', async () => {
  const work = await mkdtemp(join(tmpdir(), 'arcod-crew-'));
  try {
    await cp(dir, work, { recursive: true });
    await rm(join(work, '.arcod'), { recursive: true, force: true });
    const built = await buildExample(mod, work, {});
    const dirs = await readdir(built.dir);
    const migrationDirs = dirs.filter((name) => name.startsWith('migrations'));
    assert.equal(migrationDirs.length, 2, 'one migration directory per service: ' + migrationDirs.join(', '));
    let firstVersions: string[] = [];
    for (const name of migrationDirs) {
      const rows = JSON.parse(await readFile(join(built.dir, name, 'changelog.json'), 'utf8')) as Array<{ version: string }>;
      assert.ok(rows.length > 0, name + ' has a changelog');
      firstVersions.push(rows[0]!.version);
    }
    assert.deepEqual(firstVersions, ['0001', '0001'], 'both plans are numbered from 0001');
    const node = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.match(node, /PRIMARY KEY \(service, version\)/, 'the node kit keys the ledger by service');
    const python = await readFile(join(built.dir, 'service-rotation', 'arcodsql.py'), 'utf8');
    assert.match(python, /PRIMARY KEY \(service, version\)/, 'the python kit keys the same ledger');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
