// B391: composite index rules — index Task (tenantId, dueAt) is parsed, kept by
// fmt, validated by check and rendered into both dialects' DDL. A single-field
// index rule stays byte-identical to the old plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { formatSource } from '../src/fmt.ts';
import { migrationPlan, recordColumns } from '../src/migrate.ts';
import { MYSQL, POSTGRES } from '../src/dialects.ts';

const SPEC = [
  'module compidx @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Task = { id: uuid, tenantId: string, dueAt: datetime, title: string }',
  'service S : http {',
  '  uses store: sql',
  '  effects { allow store.insert, store.set }',
  '  rules {',
  '    index Task (tenantId, dueAt)',
  '  }',
  '  contract {',
  '    public op create(title: string) -> Task { route: "POST /v1/t" }',
  '  }',
  '}',
  'environment dev { bind store -> postgres() }',
].join('\n');

function service(mod: ReturnType<typeof parse>) {
  return mod.services.find((item) => !item.external)!;
}

test('composite index parses, checks clean and formats idempotently', () => {
  const mod = parse(SPEC, 'main.arc');
  const rule = service(mod).rules.find((item) => item.kind === 'index')!;
  assert.equal(rule.kind, 'index');
  assert.deepEqual(rule.fields, ['tenantId', 'dueAt']);
  const errors = check(mod).filter((diag) => diag.severity === 'error');
  assert.deepEqual(errors, []);
  const formatted = formatSource(SPEC, 'main.arc');
  assert.match(formatted, /^ {4}index Task \(tenantId, dueAt\)$/m);
  assert.equal(formatSource(formatted, 'main.arc'), formatted, 'fmt is idempotent');
  assert.equal(check(parse(formatted, 'main.arc')).filter((diag) => diag.severity === 'error').length, 0);
});

test('composite index is in the MySQL and Postgres DDL', () => {
  const mod = parse(SPEC, 'main.arc');
  const svc = service(mod);
  const mysql = migrationPlan(mod, svc, { dialect: MYSQL }).migrations.find((m) => m.name === 'task')!;
  assert.match(mysql.up, /KEY `idx_task_tenantId_dueAt` \(`tenantId`, `dueAt`\)/);
  const pg = migrationPlan(mod, svc, { dialect: POSTGRES }).migrations.find((m) => m.name === 'task')!;
  assert.match(pg.up, /CREATE INDEX IF NOT EXISTS "idx_task_tenantId_dueAt" ON "task" \("tenantId", "dueAt"\)/);
});

test('a field in a composite index is a bounded key in the runtime codec', () => {
  const mod = parse(SPEC, 'main.arc');
  const decl = mod.types.find((item) => item.name === 'Task')!;
  const columns = recordColumns(mod, decl, [], MYSQL, [['tenantId', 'dueAt']]);
  const tenant = columns.find((column) => column.name === 'tenantId')!;
  assert.equal(tenant.sql, 'VARCHAR(191)', 'string in a composite index is keyed');
});

test('a missing field in a composite index is A062', () => {
  const bad = SPEC.replace('index Task (tenantId, dueAt)', 'index Task (tenantId, missing)');
  const diags = check(parse(bad, 'main.arc')).filter((diag) => diag.code === 'A062');
  assert.equal(diags.length, 1);
});
