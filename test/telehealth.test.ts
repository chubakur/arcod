// examples/telehealth is the live shape of B280: two internal services (Node
// and Python) on one vendor. The endpoint is bound once in the environment and
// it never appears in `uses` — that list carries capabilities. Filtering the
// bind by alias dropped INSURER_URL from every service but the front one, so
// the second caller started with an empty address and answered "is not bound".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { composeYaml } from '../src/emit/compose.ts';
import { buildExample, implBodiesFor, pythonBodiesFor } from '../src/build.ts';
import { loadRegistry } from '../src/registry.ts';

const dir = fileURLToPath(new URL('../examples/telehealth', import.meta.url));
const source = await readFile(join(dir, 'main.arc'), 'utf8');
const mod = parse(source, 'examples/telehealth/main.arc');

test('the demo checks clean, bodies included', async () => {
  const python = mod.services.filter((svc) => svc.language === 'python').map((svc) => svc.name);
  const diags = check(mod, {
    registry: loadRegistry(dir),
    impl: await implBodiesFor(dir, ['Coverage']),
    implPython: await pythonBodiesFor(dir, python),
  });
  assert.deepEqual(diags.map((d) => d.code + ' ' + d.message), []);
});

test('both callers get the vendor URL, not just the front service', () => {
  const yaml = composeYaml(mod, 8080, false);
  const blocks = yaml.split(String.fromCharCode(10) + '  service').slice(1);
  assert.equal(blocks.length, 2, yaml);
  for (const block of blocks) {
    assert.ok(block.includes('INSURER_URL: "http://host.docker.internal:9100"'), block);
  }
});

test('the build writes the address into both kits and no voter for the vendor', async () => {
  const work = await mkdtemp(join(tmpdir(), 'arcod-telehealth-'));
  try {
    await cp(dir, work, { recursive: true });
    await rm(join(work, '.arcod'), { recursive: true, force: true });
    const built = await buildExample(mod, work, {});
    const dirs = await readdir(built.dir);
    assert.ok(dirs.includes('service'), 'the node service is built');
    assert.ok(dirs.includes('service-claims'), 'the python service is built');
    assert.ok(!dirs.some((name) => name.includes('insurer')), 'the vendor is not generated');

    const node = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.match(node, /"env": "INSURER_URL"/, 'the node kit reads INSURER_URL');
    const python = await readFile(join(built.dir, 'service-claims', 'arcodio.py'), 'utf8');
    assert.match(python, /"env": "INSURER_URL"/, 'the python kit reads the same variable');

    const yaml = await readFile(join(built.dir, 'docker-compose.yml'), 'utf8');
    assert.equal(yaml.split('INSURER_URL').length - 1, 2, 'one entry per internal service');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
