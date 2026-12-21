// B201: `use module` parsed and then did nothing except switch W023 off, so a
// spec naming a module that does not exist checked clean and a workflow step
// calling an op that does not exist stopped warning. check now rejects the
// clause (A122) and points at the two supported reuse routes; the same file
// without the clause warns W023 again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

const LINES = [
  'service Api : http {',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'workflow Sync {',
  '  trigger cron("0 3 * * *", tz: "UTC")',
  '  step pull() -> string {',
  '    call: Shared.list',
  '  }',
  '}',
  '',
];

interface Result {
  out: string;
  err: string;
  code: number;
}

async function run(argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(argv);
    return { out: out.join(String.fromCharCode(10)), err: err.join(String.fromCharCode(10)), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

async function project(extra: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-usemodule-'));
  const spec = ['module usemod @0.1.0 {}', ''].concat(extra, ['']).concat(LINES);
  await writeFile(join(dir, 'main.arc'), spec.join(String.fromCharCode(10)), 'utf8');
  return dir;
}

test('unlocked use module is A152 and points at arcod.lock and deps add', async () => {
  const dir = await project(['use module shared.orders @1']);
  const checked = await run(['check', dir]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 1, text);
  assert.match(text, /A152/);
  assert.match(text, /use module shared\.orders/);
  assert.match(text, /arcod\.lock/);
  assert.match(text, /arcod deps add/);
});

test('the same workflow without use module warns W023 again', async () => {
  const dir = await project([]);
  const checked = await run(['check', dir]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 0, text);
  assert.doesNotMatch(text, /A122|A152/);
  assert.match(text, /W023/);
  assert.match(text, /call Shared\.list is not declared in the module/);
});
