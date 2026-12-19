// B392 slice: a Python service carries the vector capability (pgvector) with
// the same table, validation, score and order as the Node adapter. The e2e
// runs the generated service with VECTOR_DRIVER=memory, as `arcod test` does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { goUnsupported } from '../src/emit/go.ts';
import { freePort } from './harness.ts';

const LINES = String.fromCharCode(10);

const SPEC = [
  'module pvec @0.1.0 {}',
  'use capability arcod.std.vector @1',
  'type Hit = { id: string, score: float, tag: string }',
  'service Notes : http {',
  '  language: python',
  '  uses docs: vector(dim: 3)',
  '  effects { allow docs.upsert, docs.search }',
  '  contract {',
  '    op add(id: string, tag: string, e0: float, e1: float, e2: float) -> string {',
  '      route: "POST /v1/add"',
  '      effects: docs.upsert',
  '    }',
  '    op search(e0: float, e1: float, e2: float, tag: string?) -> list<Hit> {',
  '      route: "POST /v1/search"',
  '      effects: docs.search',
  '    }',
  '  }',
  '}',
  'environment dev { bind docs -> pgvector(dim: 3) }',
].join(LINES);

const ADD = [
  'def add(input, io):',
  '    io.vectorUpsert("notes", input["id"], [input["e0"], input["e1"], input["e2"]], {"tag": input["tag"]})',
  '    return "ok"',
  '',
].join(LINES);

const SEARCH = [
  'def search(input, io):',
  '    wanted = {"tag": input["tag"]} if input.get("tag") is not None else None',
  '    rows = io.vectorSearch("notes", [input["e0"], input["e1"], input["e2"]], {"topK": 2, "filter": wanted})',
  '    return [{"id": row["id"], "score": row["score"], "tag": row["metadata"].get("tag", "")} for row in rows]',
  '',
].join(LINES);

test('B392: Python carries vector, Go still refuses it by name', () => {
  const mod = parse(SPEC, 'main.arc');
  const errors = check(mod).filter((d) => d.severity === 'error');
  assert.equal(errors.length, 0, JSON.stringify(errors));
  const svc = mod.services[0]!;
  assert.deepEqual(goUnsupported(mod, svc), ['vector'], 'Go vector is the next slice');
});

test('B392: the built Python vector service upserts and searches like Node', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyvec-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'add.py'), ADD, 'utf8');
  await writeFile(join(implDir, 'search.py'), SEARCH, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const arcodio = await readFile(join(serviceDir, 'arcodio.py'), 'utf8');
  assert.match(arcodio, /CREATE TABLE IF NOT EXISTS arcod_vectors/);
  assert.match(arcodio, /USING hnsw \(embedding vector_cosine_ops\)/);
  assert.match(arcodio, /def vectorUpsert\(collection, id, embedding, metadata=None\):/);
  assert.match(arcodio, /def vectorSearch\(collection, embedding, options=None\):/);
  const dockerfile = await readFile(join(serviceDir, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /psycopg\[binary\]/);
  const port = await freePort();
  let child: ChildProcess | null = null;
  try {
    child = spawn('python3', [join(serviceDir, 'main.py')], {
      env: { ...process.env, PORT: String(port), VECTOR_DRIVER: 'memory', VECTOR_DIM: '3' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'python service started: ' + stderr);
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
