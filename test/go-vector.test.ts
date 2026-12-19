// B392 slice: a Go service carries the vector capability (pgvector) with the
// same table, validation, score and order as the Node and Python adapters.
// The e2e runs the built binary with VECTOR_DRIVER=memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { goUnsupported } from '../src/emit/go.ts';
import { freePort } from './harness.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const LINES = String.fromCharCode(10);

const SPEC = [
  'module gvec @0.1.0 {}',
  'use capability arcod.std.vector @1',
  'type Hit = { id: string, score: float, tag: string }',
  'service Notes : http {',
  '  language: go',
  '  uses docs: vector(dim: 3)',
  '  effects { allow docs.upsert, docs.search }',
  '  contract {',
  '    op add(id: string, tag: string, e0: float, e1: float, e2: float) -> string { route: "POST /v1/add" }',
  '    op search(e0: float, e1: float, e2: float, tag: string?) -> list<Hit> { route: "POST /v1/search" }',
  '  }',
  '}',
  'environment dev { bind docs -> pgvector(dim: 3) }',
].join(LINES);

const OPS = [
  'func opAdd(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tid, _ := in["id"].(string)',
  '\ttag, _ := in["tag"].(string)',
  '\te0, _ := in["e0"].(float64)',
  '\te1, _ := in["e1"].(float64)',
  '\te2, _ := in["e2"].(float64)',
  '\tif err := io.VectorUpsert("notes", id, []float64{e0, e1, e2}, map[string]any{"tag": tag}); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn "ok", nil',
  '}',
  '',
  'func opSearch(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\te0, _ := in["e0"].(float64)',
  '\te1, _ := in["e1"].(float64)',
  '\te2, _ := in["e2"].(float64)',
  '\topts := map[string]any{"topK": 2}',
  '\tif tag, ok := in["tag"].(string); ok {',
  '\t\topts["filter"] = map[string]any{"tag": tag}',
  '\t}',
  '\trows, err := io.VectorSearch("notes", []float64{e0, e1, e2}, opts)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tout := make([]map[string]any, 0, len(rows))',
  '\tfor _, row := range rows {',
  '\t\tmeta, _ := row["metadata"].(map[string]any)',
  '\t\ttag, _ := meta["tag"].(string)',
  '\t\tout = append(out, map[string]any{"id": row["id"], "score": row["score"], "tag": tag})',
  '\t}',
  '\treturn out, nil',
  '}',
  '',
].join(LINES);

test('B392: Go carries vector; check is quiet and the source is emitted', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error').map((d) => d.code + ' ' + d.message), []);
  assert.deepEqual(goUnsupported(mod, mod.services[0]!), []);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-govec-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const vector = await readFile(join(serviceDir, 'arcodio', 'vector.go'), 'utf8');
  assert.match(vector, /func \(s \*IO\) VectorUpsert\(collection, id string, embedding \[\]float64, metadata \.\.\.any\) error/);
  assert.match(vector, /func \(s \*IO\) VectorSearch\(collection string, embedding \[\]float64, options \.\.\.map\[string\]any\) /);
  assert.match(vector, /USING hnsw \(embedding vector_cosine_ops\)/);
  const binary = join(dir, 'service');
  const build = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(build.status, 0, 'go build failed: ' + build.stderr);
  const port = await freePort();
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn(binary, [], {
      env: { ...process.env, PORT: String(port), VECTOR_DRIVER: 'memory', VECTOR_DIM: '3' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try { if ((await fetch(base + '/healthz')).ok) { up = true; break; } } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + stderr);
    const post = async (path: string, body: unknown) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      let value: any = text;
      try { value = JSON.parse(text); } catch (ignored) {}
      return { status: response.status, body: value };
    };
    assert.deepEqual(await post('/v1/add', { id: 'a', tag: 'alpha', e0: 1, e1: 0, e2: 0 }), { status: 201, body: 'ok' });
    assert.deepEqual(await post('/v1/add', { id: 'b', tag: 'alpha', e0: 0.9, e1: 0.1, e2: 0 }), { status: 201, body: 'ok' });
    assert.deepEqual(await post('/v1/add', { id: 'c', tag: 'beta', e0: 0, e1: 1, e2: 0 }), { status: 201, body: 'ok' });
    const nearest = await post('/v1/search', { e0: 1, e1: 0, e2: 0 });
    assert.equal(nearest.status, 201);
    assert.deepEqual(nearest.body.map((hit: any) => hit.id), ['a', 'b'], 'nearest first, topK 2');
    assert.ok(nearest.body[0].score > nearest.body[1].score, 'score is cosine similarity');
    const filtered = await post('/v1/search', { e0: 1, e1: 0, e2: 0, tag: 'beta' });
    assert.deepEqual(filtered.body.map((hit: any) => hit.id), ['c'], 'filter narrows before the order');
  } finally {
    if (child) child.kill('SIGTERM');
  }
});
