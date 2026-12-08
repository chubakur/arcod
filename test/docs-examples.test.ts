// docs/examples.md is the public index of demos: "Every directory under
// examples/". A demo that exists but is not in the table is invisible to a
// reader; a row that names a directory that is gone is a dead link. The list
// is written by hand, so it is checked against the tree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function demos(): Promise<string[]> {
  const entries = await readdir(join(root, 'examples'), { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await readFile(join(root, 'examples', entry.name, 'main.arc'));
      out.push(entry.name);
    } catch {
      // A directory without a spec is not a demo; the examples test owns that
      // rule, this one only indexes what is there.
    }
  }
  return out.sort();
}

async function indexed(): Promise<string[]> {
  const text = await readFile(join(root, 'docs', 'examples.md'), 'utf8');
  return text
    .split('\n')
    .map((line) => /^\| \`([^\`]+)\` \|/.exec(line)?.[1])
    .filter((name): name is string => Boolean(name))
    .sort();
}

test('docs/examples.md lists every demo exactly once', async () => {
  const onDisk = await demos();
  const inDocs = await indexed();
  assert.deepEqual(inDocs, onDisk,
    'examples.md and examples/ disagree: ' + JSON.stringify({ onlyOnDisk: onDisk.filter((d) => !inDocs.includes(d)), onlyInDocs: inDocs.filter((d) => !onDisk.includes(d)) }));
  assert.equal(new Set(inDocs).size, inDocs.length, 'a demo is listed twice');
  assert.ok(onDisk.length >= 17, 'expected the index to have substance, got ' + onDisk.length);
});

test('the README points a reader at the index', async () => {
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('docs/examples.md'), 'README no longer links the demo index');
});


async function rows(): Promise<Array<{ name: string; ops: string[]; store: string }>> {
  const text = await readFile(join(root, 'docs', 'examples.md'), 'utf8');
  return text
    .split('\n')
    .map((line) => /^\| \`([^\`]+)\` \| ([^|]+) \| ([^|]+) \|/.exec(line))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => ({ name: match[1], ops: match[2].split(',').map((op) => op.trim()).filter(Boolean), store: match[3].trim() }));
}

test('the Ops column names exactly the callable operations of the spec', async () => {
  for (const row of await rows()) {
    const source = await readFile(join(root, 'examples', row.name, 'main.arc'), 'utf8');
    const mod = parse(source, `examples/${row.name}/main.arc`);
    // A module with two services that share an operation name (crew-rotation
    // has create/read/list in both) lists the name once: the column is an
    // index of callable operations, not a per-service count.
    const actual = [...new Set(mod.services
      .flatMap((service) => service.contract
        .filter((op) => op.kind === 'op' && (op.isPublic || op.auth))
        .map((op) => op.name)))].sort();
    assert.deepEqual([...row.ops].sort(), actual, `docs/examples.md lists the wrong Ops for ${row.name}`);
  }
});


test('the Store column starts with the kind the service uses', async () => {
  for (const row of await rows()) {
    const source = await readFile(join(root, 'examples', row.name, 'main.arc'), 'utf8');
    const mod = parse(source, `examples/${row.name}/main.arc`);
    const kinds = mod.services.flatMap((service) => service.uses
      .filter((use) => use.alias === 'store')
      .map((use) => use.capability));
    const documented = row.store.split(/ \+ | \(/)[0];
    if (kinds.length === 0) {
      // Not every demo is about storage: relay demonstrates outbound HTTP and
      // declares no `store`. The cell then names the capability the demo is
      // for, and the spec has to declare exactly that.
      const declared = mod.services.flatMap((service) => service.uses.map((use) => use.capability));
      assert.ok(declared.includes(documented), `docs/examples.md says ${row.name} demonstrates "${row.store}"`);
      continue;
    }
    assert.equal(documented, kinds[0], `docs/examples.md says ${row.name} stores in "${row.store}"`);
  }
});
