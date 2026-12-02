// B203: a Python service that declares sql (store:) and kv (counters:) used to
// be refused with "does not carry sql with kv in one service yet" and nothing
// else. The refusal stands — one io facade cannot route io.get to the kv store
// and io.fetch to the sql one — but it now names the way forward: two services
// or one table. This test pins the message on both edges (check and build) and
// proves the single-store forms stay clean.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

function spec(uses: string[]): string {
  return [
    'module pysqlkv @0.1.0 {}',
    '',
    'type Task = {',
    '  id: string,',
    '  title: string',
    '}',
    '',
    'service Auditor : http {',
    '  language: python',
    ...uses.map((line) => '  ' + line),
    '',
    '  contract {',
    '    public op record(title: string) -> { ok: boolean } {',
    '      route: "POST /v1/record"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> postgres(host: "db", port: 5432)',
    '  bind counters -> redis(host: "redis", port: 6379)',
    '  deploy docker',
    '}',
    '',
  ].join(String.fromCharCode(10));
}

async function project(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysqlkv-'));
  await writeFile(join(dir, 'main.arc'), text, 'utf8');
  return dir;
}

async function check(dir: string): Promise<{ text: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(['check', dir]);
    return { text: out.join(String.fromCharCode(10)) + err.join(String.fromCharCode(10)), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

test('python sql + kv: A115 keeps pointing at the kv clause and names the split (B203)', async () => {
  const dir = await project(spec(['uses store: sql', 'uses counters: kv']));
  const checked = await check(dir);
  assert.equal(checked.code, 1, checked.text);
  assert.match(checked.text, /A115/);
  assert.match(checked.text, /does not carry sql with kv in one service yet/);
  assert.match(checked.text, /split them into two services/);
  assert.match(checked.text, /counters in the sql table/);
  // The address is the kv clause, not the service header: that is the line to
  // remove or move.
  assert.match(checked.text, /main\.arc:11:8/);
});

test('python sql + kv: build refuses with the same alternative (B203)', async () => {
  await assert.rejects(
    async () => {
      const dir = await project(spec(['uses store: sql', 'uses counters: kv']));
      await buildExample(parse(spec(['uses store: sql', 'uses counters: kv']), 'main.arc'), dir);
    },
    /sql with kv in one service yet; split them into two services/,
  );
});

test('python sql alone and kv alone stay clean (B203)', async () => {
  for (const uses of [['uses store: sql'], ['uses counters: kv']]) {
    const dir = await project(spec(uses));
    const checked = await check(dir);
    assert.equal(checked.code, 0, checked.text);
    assert.doesNotMatch(checked.text, /A115/);
  }
});
