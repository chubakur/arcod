// The diagnostic list in both READMEs is the only public catalogue of codes.
// A code that is emitted but not listed is invisible; a code that is listed
// but no longer emitted is a promise the compiler does not keep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITIES } from '../src/capabilities.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function emitted(): Promise<Set<string>> {
  const codes = new Set<string>();
  for (const dir of ['src', 'src/emit']) {
    for (const file of await readdir(join(root, dir))) {
      if (!file.endsWith('.ts')) continue;
      const text = await readFile(join(root, dir, file), 'utf8');
      for (const match of text.matchAll(/diag\('([AW][0-9]{3})'/g)) codes.add(match[1]);
    }
  }
  return codes;
}

async function documented(file: string): Promise<Set<string>> {
  const text = await readFile(join(root, file), 'utf8');
  return new Set([...text.matchAll(/\b([AW][0-9]{3})\b/g)].map((match) => match[1]));
}

// A catalogue entry is a list item, not any word in the prose: several codes
// share one bullet (`- `A023` unknown provider; `A024` ...`), and a code named
// in a paragraph is not listed anywhere a reader can find it. Collecting codes
// per list item keeps a grouped bullet counted while a bare mention in prose
// no longer silences a missing entry. This is how `W030` stayed out of the
// Russian catalogue: the paragraph above the list named it, so the old scan
// saw it documented.
async function catalogued(file: string): Promise<Set<string>> {
  const lines = (await readFile(join(root, file), 'utf8')).split('\n');
  const codes = new Set<string>();
  let item: string | null = null;
  const flush = () => {
    if (item === null) return;
    for (const match of item.matchAll(/`([AW][0-9]{3})`/g)) codes.add(match[1]);
    item = null;
  };
  for (const line of lines) {
    if (/^[-*] /.test(line)) {
      flush();
      item = line;
      continue;
    }
    // A wrapped bullet continues on an indented line; a blank line or a new
    // heading ends the item.
    if (item !== null && /^\s+\S/.test(line) && !/^\s*#/.test(line)) {
      item += '\n' + line;
      continue;
    }
    flush();
  }
  flush();
  return codes;
}

// The landing page states the size of the surface ("112 diagnostics", "1200+
// tests"). The diagnostic number is checkable against the compiler, so it is
// checked: a code added without the site says something the compiler does not.
// The test count is a floor on purpose: an exact number rots on the next test
// (the site said 1202 while the suite ran 1205) and nothing in-process can
// count a run that includes this file, so the site claims a lower bound that
// stays true instead of a number that needs a manual edit per commit.
test('the site counts the diagnostic codes the compiler emits', async () => {
  const html = await readFile(join(root, 'docs', 'index.html'), 'utf8');
  const shown = html.match(/>([0-9]+)<\/b><br>diagnostics</);
  assert.ok(shown, 'docs/index.html states a diagnostic count');
  assert.equal(Number(shown[1]), (await emitted()).size, 'the site and the checker agree on the count');
});

// Same contract for the capability counter: it is a fact about the compiler,
// and a capability added without the site would claim a surface that is not
// there. "0 runtime deps" is not checked — package.json dependencies is the
// definition and it has stayed empty.
// The page states the diagnostic count twice: the badge and a sentence in the
// weekly notes ("carries N codes"). The badge was checked and the sentence was
// not, so the page said 112 and 111 at the same time. Every stated count is now
// read and compared.
test('no sentence on the site contradicts the diagnostic count', async () => {
  const html = await readFile(join(root, 'docs', 'index.html'), 'utf8');
  const size = (await emitted()).size;
  const stated = [...html.matchAll(/([0-9]+) codes\b/g)].map((match) => Number(match[1]));
  assert.ok(stated.length > 0, 'the page states the count in a sentence');
  assert.deepEqual(stated.filter((n) => n !== size), [], 'the page states ' + size + ' codes everywhere');
});

test('the site counts the capabilities the compiler binds', async () => {
  const html = await readFile(join(root, 'docs', 'index.html'), 'utf8');
  const shown = html.match(/>([0-9]+)<\/b><br>capabilities</);
  assert.ok(shown, 'docs/index.html states a capability count');
  assert.equal(Number(shown[1]), Object.keys(CAPABILITIES).length, 'the site and the registry agree on the count');
});

test('every emitted diagnostic is documented in both READMEs', async () => {
  const codes = await emitted();
  assert.ok(codes.size > 60, 'the source scan found ' + codes.size + ' codes');
  for (const file of ['README.md', 'README_rus.md']) {
    const doc = await documented(file);
    const listed = await catalogued(file);
    const missing = [...codes].filter((code) => !listed.has(code)).sort();
    const stale = [...doc].filter((code) => !codes.has(code)).sort();
    assert.deepEqual(missing, [], file + ' does not list: ' + missing.join(', '));
    assert.deepEqual(stale, [], file + ' lists codes nothing emits: ' + stale.join(', '));
  }
});
