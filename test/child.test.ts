// B238: the helper exists because a piped stderr that nobody reads fills at
// 64 KiB and the child blocks in write(). This test writes 200 KiB to stderr
// before its last line, so a missing drain would hang it, then checks that the
// tail is kept (capped) rather than dropped.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { drainStderr } from './child.ts';

test('child: draining a noisy stderr keeps the child moving and the tail', async () => {
  const child = spawn(
    process.execPath,
    ['-e', "process.stderr.write('x'.repeat(200000)); process.stdout.write('done');"],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const tail = drainStderr(child);
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  assert.equal(code, 0, 'the child was not blocked by its own stderr');
  assert.equal(stdout, 'done');
  assert.equal(tail().length, 4000, 'the tail is capped, not unbounded');
  assert.match(tail(), /^x+$/);
});
