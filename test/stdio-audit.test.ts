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
// B247: the first version only recognised the array it had seen; lsp-server
// (['pipe','pipe','pipe']) and test-url (['ignore','ignore','pipe']) piped
// stderr in other shapes. Parse every stdio spec and look at the third entry.
const SPEC = /stdio:\s*(\[[^\]]*\]|'[^']*')/g;
const READER = /\.stderr\??\.(on|pipe)\(|drainStderr\(/;

function pipesStderr(code: string): boolean {
  for (const match of code.matchAll(SPEC)) {
    const raw = match[1];
    const value = (part: string) => part.trim().replace(/^['\"]|['\"]$/g, '');
    const third = raw.startsWith('[') ? value(raw.slice(1, -1).split(',')[2] ?? '') : value(raw);
    if (third === 'pipe') return true;
  }
  return false;
}

test('every test spawn with a piped stderr has a reader', async () => {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.ts')).sort();
  const offenders: string[] = [];
  for (const file of files) {
    // This audit names the pattern it looks for; skip its own source.
    if (file === 'stdio-audit.test.ts') continue;
    const code = await readFile(join(dir, file), 'utf8');
    if (!pipesStderr(code)) continue;
    if (!READER.test(code)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], 'stderr is piped and never read in: ' + offenders.join(', '));
});
