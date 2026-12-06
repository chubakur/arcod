// A guessed listening port raced another file's listener under the batch
// runner twice: python-sql ended in ECONNREFUSED on CI (run 47703138572), and
// the B208 shift saw a kv test fail in batch 4 while it was green alone. The
// rule is freePort(), so a random port is refused here before it flakes a run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('no test guesses a listening port', async () => {
  const files = (await readdir(join(root, 'test'))).filter((file) => file.endsWith('.test.ts'));
  const guessed: string[] = [];
  for (const file of files) {
    const lines = (await readFile(join(root, 'test', file), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      // \bport\b does not match the cache-busting `?v=` + Math.random() in
      // the dynamic import lines; only a listener name counts.
      if (/Math\.random\(\)/.test(line) && /\bports?\b|\bPORT\b|\bport[A-Z0-9]/.test(line)) guessed.push(file + ':' + (index + 1));
    });
  }
  assert.deepEqual(guessed, [], 'a listener port is guessed; use freePort() from test/harness.ts');
});
