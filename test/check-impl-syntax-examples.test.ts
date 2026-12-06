// A136 parses a body as a script after the emitter's export rewrite. The
// rewrite is the emitter's, so a body the build accepts must never be blamed;
// the 24 demos are the corpus of real bodies, and a shape the scan refuses here
// would have refused a valid project before its first build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function bodies(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.arcod' || entry.name === 'node_modules') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, await bodies(path, prefix + entry.name + '/'));
    else if (entry.name.endsWith('.mjs')) out[prefix + entry.name.slice(0, -4)] = await readFile(path, 'utf8');
  }
  return out;
}

test('A136 stays quiet on every demo body', async () => {
  const demos = (await readdir(join(root, 'examples'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  let seen = 0;
  const blamed: string[] = [];
  for (const demo of demos.sort()) {
    let spec;
    try {
      spec = await readFile(join(root, 'examples', demo, 'main.arc'), 'utf8');
    } catch {
      continue;
    }
    const impl = await bodies(join(root, 'examples', demo, 'impl'));
    if (Object.keys(impl).length === 0) continue;
    seen += Object.keys(impl).length;
    for (const diag of check(parse(spec, join('examples', demo, 'main.arc')), { impl })) {
      if (diag.code === 'A136') blamed.push(diag.file + ': ' + diag.message);
    }
  }
  assert.ok(seen >= 20, 'the scan read ' + seen + ' demo bodies');
  assert.deepEqual(blamed, [], 'A136 blamed a demo body the build accepts');
});
