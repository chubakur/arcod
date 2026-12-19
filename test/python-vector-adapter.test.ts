// B392: adapter-level checks for the Python vector runtime. The e2e test in
// python-vector.test.ts drives the built service; this one imports the
// emitted arcodio.py directly to pin the validation errors the Node adapter
// raises before any SQL leaves the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const LINES = String.fromCharCode(10);
const SPEC = [
  'module pvec2 @0.1.0 {}',
  'use capability arcod.std.vector @1',
  'service Notes : http {',
  '  language: python',
  '  uses docs: vector(dim: 3)',
  '  effects { allow docs.upsert }',
  '  contract {',
  '    op add(id: string) -> string { route: "POST /v1/add" }',
  '  }',
  '}',
  'environment dev { bind docs -> pgvector(dim: 3) }',
].join(LINES);

const PROBE = [
  'import json, sys',
  'import arcodio',
  'out = {}',
  'def probe(name, fn):',
  '    try:',
  '        fn()',
  '        out[name] = "ok"',
  '    except arcodio.ArcodioError as error:',
  '        out[name] = error.name + ":" + str(error)',
  'probe("dim", lambda: arcodio.vectorUpsert("notes", "a", [1.0, 2.0]))',
  'probe("empty", lambda: arcodio.vectorUpsert("notes", "a", []))',
  'probe("nan", lambda: arcodio.vectorUpsert("notes", "a", [1.0, float("nan"), 0.0]))',
  'probe("meta", lambda: arcodio.vectorUpsert("notes", "a", [1.0, 0.0, 0.0], ["x"]))',
  'probe("topk", lambda: arcodio.vectorSearch("notes", [1.0, 0.0, 0.0], {"topK": 0}))',
  'probe("filter", lambda: arcodio.vectorSearch("notes", [1.0, 0.0, 0.0], {"filter": "x"}))',
  'arcodio.vectorUpsert("notes", "near", [1.0, 0.0, 0.0], {"tag": "a"})',
  'arcodio.vectorUpsert("notes", "far", [0.0, 1.0, 0.0], {"tag": "a"})',
  'arcodio.vectorUpsert("notes", "other", [1.0, 0.0, 0.0], {"tag": "b"})',
  'hits = arcodio.vectorSearch("notes", [1.0, 0.0, 0.0], {"topK": 2, "filter": {"tag": "a"}})',
  'out["order"] = [row["id"] for row in hits]',
  'out["score"] = hits[0]["score"]',
  'print(json.dumps(out))',
  '',
].join(LINES);

test('B392: the Python vector adapter validates before dialling and orders by cosine', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyvec2-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'add.py'), 'def add(input, io):' + LINES + '    return "ok"' + LINES, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const arcodio = await readFile(join(serviceDir, 'arcodio.py'), 'utf8');
  assert.match(arcodio, /class VectorIo:/);
  const result = spawnSync('python3', ['-c', PROBE], {
    env: { ...process.env, PYTHONPATH: serviceDir, VECTOR_DRIVER: 'memory', VECTOR_DIM: '3' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.match(out.dim, /^Invalid:.*dimensions/);
  assert.match(out.empty, /^Invalid:.*empty/);
  assert.match(out.nan, /^Invalid:.*not a number/);
  assert.match(out.meta, /^Invalid:.*metadata must be an object/);
  assert.match(out.topk, /^Invalid:.*topK/);
  assert.match(out.filter, /^Invalid:.*filter must be an object/);
  assert.deepEqual(out.order, ['near', 'far'], 'filter first, then cosine order');
  assert.ok(out.score > 0.99, 'cosine similarity of an identical direction is 1');
  const unbound = spawnSync('python3', ['-c', 'import arcodio\ntry:\n    arcodio.vectorProbe()\nexcept arcodio.ArcodioError as error:\n    print(error.name + ":" + str(error))\n'], {
    env: { ...process.env, PYTHONPATH: serviceDir, VECTOR_DRIVER: '', VECTOR_URL: '' },
    encoding: 'utf8',
  });
  assert.equal(unbound.status, 0, unbound.stderr);
  assert.match(unbound.stdout, /^Unavailable:.*VECTOR_URL is not set/);
});
