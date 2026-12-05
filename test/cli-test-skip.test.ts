// arcod test on a go service without a toolchain has to say so. The harness
// reports every go example as `skipped` (src/test.ts), and that is honest only
// if the command prints it: a bare "ok" for a run that never happened is the
// same lie as a hidden failing test. B231 turned the skip into a CI failure in
// the live-go job; this locks the wording a user sees on a laptop without Go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';

const example = fileURLToPath(new URL('../examples/counter-go', import.meta.url));

test('a go service without a toolchain says skip, not ok', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-skip-'));
  const savedPath = process.env.PATH;
  const savedExit = process.exitCode;
  const savedLog = console.log;
  const out: string[] = [];
  let code = 0;
  try {
    await cp(example, dir, { recursive: true });
    // A PATH with no go binary: the harness asks `go version` and stops there.
    process.env.PATH = '/nonexistent';
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((item) => String(item)).join(' ')); };
    await main(['test', dir]);
    code = Number(process.exitCode ?? 0);
  } finally {
    console.log = savedLog;
    process.env.PATH = savedPath;
    process.exitCode = savedExit;
  }
  const printed = out.join('\n');
  assert.equal(code, 0, printed);
  assert.match(printed, /skip {2}roundtrip/, printed);
  assert.match(printed, /0 passed, 0 failed, 1 skipped/, printed);
  assert.doesNotMatch(printed, /1 passed/, 'a skipped example is not a passed one: ' + printed);
});
