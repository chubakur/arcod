// B276: the vector capability. Two halves are tested apart on purpose.
//
// The adapter is emitted source, so it runs here the way a generated service
// sees it: a stub PgConnection records the SQL and answers rows. That pins the
// shape a real pgvector answers — the <=> distance operator, the ORDER BY and
// the LIMIT topK — without a container in the test matrix.
//
// The compiler half proves the capability is a capability: parse, check with
// no diagnostics, emit a service whose makeIo reaches vectorUpsert/search, and
// refuse the name for a Go service the kit cannot carry yet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitService } from '../src/emit/service.ts';
import { goUnsupported } from '../src/emit/go.ts';
import { PROVIDERS, providersForCapability } from '../src/providers.ts';
import { vectorRuntime } from '../src/emit/vector-runtime.ts';

const VECTOR_SOURCE = vectorRuntime();

function loadDriver(env: Record<string, string>) {
  const queries: string[] = [];
  let rows: string[][] = [];
  class PgConnection {
    url: string;
    constructor(url: string) { this.url = url; }
    async connect() {}
    async query(sql: string) {
      queries.push(sql);
      if (sql.startsWith('SELECT id, metadata')) return { rows, fields: [], affected: rows.length };
      return { rows: [], fields: [], affected: 1 };
    }
  }
  function ArcodError(this: any, name: string, fields?: Record<string, unknown>) {
    this.name = name;
    this.error = name;
    if (fields) Object.assign(this, fields);
  }
  ArcodError.prototype = Object.create(Error.prototype);
  const factory = new Function(
    'PgConnection',
    'ArcodError',
    'process',
    'let vectorProbe = null;\n' + VECTOR_SOURCE + '\nreturn { vectorUpsert, vectorSearch, vectorProbe };',
  ) as (...args: unknown[]) => {
    vectorUpsert: (collection: string, id: string, embedding: number[], metadata?: unknown) => Promise<void>;
    vectorSearch: (collection: string, embedding: number[], options?: { topK?: number; filter?: unknown }) => Promise<Array<{ id: string; score: number; metadata: unknown }>>;
    vectorProbe: () => Promise<void>;
  };
  return { driver: factory(PgConnection, ArcodError, { env }), queries, setRows: (next: string[][]) => { rows = next; } };
}

const env = { VECTOR_URL: 'postgres://arcod:arcod@vectors:5432/arcod', VECTOR_DIM: '3' };

test('upsert writes one row with the pgvector literal and replaces on conflict', async () => {
  const { driver, queries } = loadDriver(env);
  await driver.vectorUpsert('notes', 'n1', [0.1, 0.2, 0.3], { tenant: "o'brien" });
  const insert = queries.find((sql) => sql.startsWith('INSERT INTO arcod_vectors'));
  assert.ok(insert, 'the adapter inserts a row');
  assert.match(insert!, /ON CONFLICT \(collection, id\) DO UPDATE SET embedding = EXCLUDED.embedding/);
  assert.match(insert!, /'\[0\.1,0\.2,0\.3\]'::vector/);
  // A quote in metadata is doubled, so the JSON literal cannot end the string.
  assert.match(insert!, /o''brien/);
  assert.match(insert!, /::jsonb/);
});

test('search asks the store for distance order, topK and a metadata filter', async () => {
  const { driver, queries, setRows } = loadDriver(env);
  setRows([
    ['n2', '{"tenant":"a"}', '0.98'],
    ['n3', '{"tenant":"a"}', '0.71'],
  ]);
  const hits = await driver.vectorSearch('notes', [1, 0, 0], { topK: 2, filter: { tenant: 'a' } });
  const select = queries.find((sql) => sql.startsWith('SELECT id, metadata'));
  assert.ok(select);
  assert.match(select!, /ORDER BY embedding <=> '\[1,0,0\]'::vector LIMIT 2/);
  assert.match(select!, /WHERE collection = 'notes' AND metadata @> '{"tenant":"a"}'::jsonb/);
  // The score is read, not recomputed: the store already ordered the rows.
  assert.deepEqual(hits, [
    { id: 'n2', score: 0.98, metadata: { tenant: 'a' } },
    { id: 'n3', score: 0.71, metadata: { tenant: 'a' } },
  ]);
});

test('a search without topK asks for ten rows and creates the ANN index once', async () => {
  const { driver, queries } = loadDriver(env);
  await driver.vectorSearch('notes', [1, 0, 0]);
  await driver.vectorSearch('notes', [0, 1, 0]);
  assert.match(queries.find((sql) => sql.startsWith('SELECT id'))!, /LIMIT 10$/);
  const ddl = queries.filter((sql) => sql.startsWith('CREATE'));
  assert.equal(ddl.length, 3, 'extension, table and index are created once per process');
  assert.match(queries.join('\n'), /USING hnsw \(embedding vector_cosine_ops\)/);
  assert.match(queries.join('\n'), /CREATE EXTENSION IF NOT EXISTS vector/);
});

test('a bad embedding is Invalid before any SQL leaves the process', async () => {
  const { driver, queries } = loadDriver(env);
  await assert.rejects(() => driver.vectorUpsert('notes', 'n1', [0.1, 0.2]), (error: any) => {
    assert.equal(error.name, 'Invalid');
    assert.match(error.message, /2 dimensions, the binding declares 3/);
    return true;
  });
  await assert.rejects(() => driver.vectorUpsert('notes', 'n1', [0.1, 0.2, Number.NaN]), /not a number/);
  await assert.rejects(() => driver.vectorSearch('notes', [1, 0, 0], { topK: 0 }), /topK must be an integer/);
  assert.deepEqual(queries, [], 'no statement reached the client');
});

test('an unbound service answers Unavailable instead of dialling localhost', async () => {
  const { driver } = loadDriver({});
  await assert.rejects(() => driver.vectorSearch('notes', [1, 0, 0]), (error: any) => {
    assert.equal(error.name, 'Unavailable');
    assert.match(error.message, /VECTOR_URL is not set/);
    return true;
  });
});

test('the memory driver keeps the order, the filter and the dim check', async () => {
  const { driver, queries } = loadDriver({ VECTOR_DRIVER: 'memory', VECTOR_DIM: '2' });
  await driver.vectorUpsert('notes', 'a', [1, 0], { tenant: 'a' });
  await driver.vectorUpsert('notes', 'b', [0.9, 0.1], { tenant: 'a' });
  await driver.vectorUpsert('notes', 'c', [0, 1], { tenant: 'b' });
  const all = await driver.vectorSearch('notes', [1, 0]);
  assert.deepEqual(all.map((row) => row.id), ['a', 'b', 'c']);
  assert.ok(all[0]!.score > all[1]!.score);
  const filtered = await driver.vectorSearch('notes', [1, 0], { filter: { tenant: 'b' }, topK: 1 });
  assert.deepEqual(filtered.map((row) => row.id), ['c']);
  await assert.rejects(() => driver.vectorUpsert('notes', 'x', [1, 0, 0]), /dimensions/);
  // No URL and no statement: the memory driver is the whole store.
  assert.deepEqual(queries, []);
  await driver.vectorProbe();
});

const spec = [
  'module notes @0.1.0 {}',
  'use capability arcod.std.vector @1',
  'use capability arcod.std.ids @1',
  'type NoteId = uuid',
  'error Invalid',
  'service Notes : http {',
  '  uses docs: vector(dim: 3)',
  '  uses uuid: ids',
  '  effects {',
  '    allow docs.upsert, docs.search, uuid.new',
  '  }',
  '  contract {',
  '    public op index(id: NoteId, text: string) -> string {',
  '      route: "POST /v1/notes"',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind docs -> pgvector(dim: 3)',
  '  bind uuid -> local',
  '  deploy docker',
  '}',
].join('\n');

test('the model accepts vector, and the emitted service carries the adapter', () => {
  const mod = parse(spec, 'main.arc');
  const diags = check(mod);
  assert.deepEqual(diags.filter((d) => d.severity === 'error'), []);
  const body = "export async function index(input, io) { await io.vectorUpsert('notes', String(input.id), [0, 0, 0], {}); return 'ok'; }";
  const code = emitService(mod, { impl: { index: body } });
  assert.match(code, /async function vectorUpsert\(collection, id, embedding, metadata\)/);
  assert.match(code, /async vectorSearch\(collection, embedding, options\)/);
  assert.match(code, /class PgConnection/);
  assert.match(code, /const VECTOR_URL = process\.env\.VECTOR_URL/);
  assert.match(code, /CREATE TABLE IF NOT EXISTS arcod_vectors/);
  // /healthz probes the vector store when the adapter is present, and a failed
  // probe turns the answer degraded instead of healthy-while-500.
  assert.match(code, /if \(vectorProbe\) await vectorProbe\(\)/);
  assert.match(code, /health\.vector = 'up'/);
  assert.match(code, /health\.vector = 'down'/);
});

test('the Go kit refuses vector by name instead of emitting a dead call', () => {
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0]!;
  assert.deepEqual(goUnsupported(mod, svc), ['vector']);
});

test('the provider registry sells vector as pgvector with a URL and a dim', () => {
  assert.deepEqual(providersForCapability('vector'), ['pgvector']);
  const spec = PROVIDERS.pgvector!;
  assert.equal(spec.capability, 'vector');
  assert.equal(spec.image, 'pgvector/pgvector:pg16');
  assert.equal(spec.port, 5432);
  assert.ok(spec.options?.includes('dim'));
  const env = spec.appEnv!({ host: 'vectors', port: 5432, args: { dim: 3 } });
  assert.deepEqual(env, {
    VECTOR_URL: 'postgres://arcod:arcod@vectors:5432/arcod',
    VECTOR_DIM: '3',
  });
  // Without dim the service still reads a URL; the width is unchecked there.
  const bare = spec.appEnv!({ host: 'vectors', port: 5432, args: {} });
  assert.equal(bare.VECTOR_DIM, undefined);
});
