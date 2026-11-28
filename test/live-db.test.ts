// B122 sends one example to a real MySQL and a real Postgres in CI. That run
// is only meaningful if both environments build: dev pins mysql, ci_pg pins
// postgres, and each emitted service carries exactly one wire client. The job
// also asserts that the five examples the live run claims are actually there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

const examples = fileURLToPath(new URL('../examples', import.meta.url));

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

test('tasks-sql builds for both live CI dialects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-live-db-'));
  try {
    await cp(join(examples, 'tasks-sql'), dir, { recursive: true });

    const dev = await run(['build', dir, '--impl', '--json']);
    assert.equal(dev.code, 0, dev.err);
    assert.equal((JSON.parse(dev.out) as { dialect: string }).dialect, 'mysql');
    const mysql = await readFile(join(dir, '.arcod', 'build', 'service', 'index.mjs'), 'utf8');
    assert.match(mysql, /class SqlStore/);
    assert.doesNotMatch(mysql, /class PgStore/);

    const pg = await run(['build', dir, '--impl', '--json', '--env', 'ci_pg']);
    assert.equal(pg.code, 0, pg.err);
    assert.equal((JSON.parse(pg.out) as { dialect: string }).dialect, 'postgres');
    const postgres = await readFile(join(dir, '.arcod', 'build', 'service', 'index.mjs'), 'utf8');
    assert.match(postgres, /class PgStore/);
    assert.doesNotMatch(postgres, /class SqlStore/);

    // Postgres writes a plain index as its own statement. A CREATE TABLE that
    // does not end in ; merges with it and psql rejects the whole migration —
    // the live job found this on the first run, so the build keeps them apart.
    const migration = await readFile(join(dir, '.arcod', 'build', 'migrations', '0002_task.up.sql'), 'utf8');
    assert.match(migration, /\);\nCREATE INDEX/);
    assert.doesNotMatch(migration, /\)\nCREATE INDEX/);

    const mod = parse(await readFile(join(dir, 'main.arc'), 'utf8'), 'main.arc');
    assert.equal(mod.services[0].examples.length, 5, 'the live job claims five examples on each dialect');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
