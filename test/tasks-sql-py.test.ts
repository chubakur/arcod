// B108.8o.3: the Python twin of examples/tasks-sql. The example is the live
// proof, but a live job only runs on CI; this test keeps the twin honest on
// every local run: the contract must still match the Node example op for op,
// the bodies must reach main.py, and each build must pin its own dialect.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import type { OpNode } from '../src/ast.ts';
import { contractOps } from '../src/emit/contract.ts';
import { main } from '../src/cli.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const examples = join(repo, 'examples');

async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

type Shape = { ops: string[]; examples: string[] };

async function shapeOf(dir: string): Promise<Shape> {
  const spec = await readFile(join(dir, 'main.arc'), 'utf8');
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0]!;
  const ops = contractOps(mod, svc.contract as OpNode[])
    .map((op) => op.name + ' ' + (op.route?.method ?? '?') + ' ' + (op.route?.path ?? '?'))
    .sort();
  const examplesInSpec = svc.examples.map((item) => item.name).sort();
  return { ops, examples: examplesInSpec };
}

// Two files, one promise: if either example grows an op or an example, the
// other must follow in the same commit instead of drifting into a fork.
test('tasks-sql-py promises the same contract as tasks-sql', async () => {
  const node = await shapeOf(join(examples, 'tasks-sql'));
  const python = await shapeOf(join(examples, 'tasks-sql-py'));
  assert.deepEqual(python.ops, node.ops);
  assert.deepEqual(python.examples, node.examples);
});

test('tasks-sql-py builds the same service for both live dialects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-tasks-py-'));
  await cp(join(examples, 'tasks-sql-py'), dir, { recursive: true });

  const dev = await run(['build', dir, '--impl', '--json']);
  assert.equal(dev.code, 0, dev.err);
  assert.equal((JSON.parse(dev.out) as { dialect: string }).dialect, 'mysql');
  const service = join(dir, '.arcod', 'build', 'service');
  const mysqlMain = await readFile(join(service, 'main.py'), 'utf8');
  // The bodies are spliced, not stubbed: all three ops are the example's own.
  for (const op of ['create', 'list', 'move']) {
    assert.ok(mysqlMain.includes('def ' + op + '(input, io):'), 'main.py has the ' + op + ' body');
  }
  // A stub raises NotImplemented; the spliced bodies never do.
  assert.ok(!mysqlMain.includes('raise ArcError("NotImplemented")'));
  assert.ok(mysqlMain.includes('IO = IdsIo(arcodsql.connect())'));
  const mysqlSql = await readFile(join(service, 'arcodsql.py'), 'utf8');
  assert.ok(mysqlSql.includes('DIALECT = "mysql"'));
  const mysqlDocker = await readFile(join(service, 'Dockerfile'), 'utf8');
  assert.ok(mysqlDocker.includes('pymysql'));

  // A body writes a datetime as the ISO text now() returns; mysql rejects the
  // T and the Z in a DATETIME column, so the kit converts at the column edge
  // and leaves a text column alone (the live job found the 500 this fixes).
  assert.ok(mysqlSql.includes('def _column_value(base, value):'));
  const convert = spawnSync('python3', ['-c',
    'import sys; sys.path.insert(0, ' + JSON.stringify(service) + '); import arcodsql; ' +
    'print(arcodsql._column_value("datetime", "2026-11-29T23:05:35.123456Z")); ' +
    'print(arcodsql._column_value("string", "2026-11-29T23:05:35Z"))',
  ], { encoding: 'utf8' });
  assert.equal(convert.status, 0, convert.stderr);
  assert.deepEqual(convert.stdout.trim().split('\n'), ['2026-11-29 23:05:35.123', '2026-11-29T23:05:35Z']);

  // A uuid column is CHAR(36) on mysql and uuid on postgres; psycopg hands
  // back a uuid.UUID, so the kit stringifies it and the wire shape stays the
  // one the Node kit returns (the live job caught the json.dumps failure).
  const uuid = spawnSync('python3', ['-c',
    'import sys, uuid; sys.path.insert(0, ' + JSON.stringify(service) + '); import arcodsql; ' +
    'print(arcodsql._json(uuid.UUID("00000000-0000-0000-0000-000000000001")))',
  ], { encoding: 'utf8' });
  assert.equal(uuid.status, 0, uuid.stderr);
  assert.equal(uuid.stdout.trim(), '00000000-0000-0000-0000-000000000001');

  // The DDL the live job applies is the one the schema describes.
  const migration = await readFile(join(dir, '.arcod', 'build', 'migrations', '0002_task.up.sql'), 'utf8');
  assert.ok(migration.includes('UNIQUE KEY `uq_task_title`'));
  assert.ok(migration.includes('KEY `idx_task_dueAt`'));

  // py_compile, not import: the bodies run against a facade only at runtime.
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(service, 'main.py')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);

  const pg = await run(['build', dir, '--impl', '--json', '--env', 'ci_pg']);
  assert.equal(pg.code, 0, pg.err);
  assert.equal((JSON.parse(pg.out) as { dialect: string }).dialect, 'postgres');
  const pgSql = await readFile(join(service, 'arcodsql.py'), 'utf8');
  assert.ok(pgSql.includes('DIALECT = "postgres"'));
  const pgDocker = await readFile(join(service, 'Dockerfile'), 'utf8');
  assert.ok(pgDocker.includes('psycopg'));
  const pgMain = await readFile(join(service, 'main.py'), 'utf8');
  assert.ok(pgMain.includes('def move(input, io):'));
});
