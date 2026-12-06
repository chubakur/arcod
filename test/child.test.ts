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

// B242: the tail is read only when a test fails, and it must quote the child
// exactly. A chunk boundary inside a Cyrillic letter used to put U+FFFD in the
// one message that explains the failure.
test('child: a tail split inside a Cyrillic letter is still the child\u2019s words', async () => {
  const text = 'причина: счёт не сходится';
  const script = [
    "const b = Buffer.from('" + text + "', 'utf8');",
    'process.stderr.write(b.subarray(0, 9));',
    "setTimeout(() => { process.stderr.write(b.subarray(9)); process.stdout.write('done'); }, 30);",
  ].join(' ');
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const tail = drainStderr(child);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  assert.equal(tail(), text, 'no replacement character where the chunk was cut');
  assert.ok(!tail().includes('\uFFFD'));
});

// B247: the limit is counted in characters, so a cut can also land between the
// two halves of a surrogate pair; the tail starts on a whole character.
test('child: a tail starting inside a surrogate pair drops the half', async () => {
  const child = spawn(process.execPath, ['-e', "process.stderr.write('\uD83D\uDE00\uD83D\uDE00')"], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail = drainStderr(child, 3);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  assert.equal(tail(), '\uD83D\uDE00');
  assert.equal(tail().length, 2);
});
