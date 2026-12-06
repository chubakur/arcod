// B243: B238/B239 fixed nine spawns one by one, but five more test services
// still had a piped stderr and no reader: arcod (files example),
// job-consumer-layout, saga-failure-hook, python-hash and emit-async. A pipe
// nobody reads is a 64 KiB trap — the child blocks in write() and the test
// fails as "the service never answered", with no cause. This audit keeps the
// next spawn from slipping in the same way.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const PIPED = "stdio: ['ignore', 'pipe', 'pipe']";
const READER = /\.stderr\??\.on\(|drainStderr\(/;

test('every test spawn with a piped stderr has a reader', async () => {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.ts')).sort();
  const offenders: string[] = [];
  for (const file of files) {
    // This audit names the pattern it looks for; skip its own source.
    if (file === 'stdio-audit.test.ts') continue;
    const code = await readFile(join(dir, file), 'utf8');
    if (!code.includes(PIPED)) continue;
    if (!READER.test(code)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], 'stderr is piped and never read in: ' + offenders.join(', '));
});
