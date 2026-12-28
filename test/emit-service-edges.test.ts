// Edge inputs of the emitters that the main examples do not exercise: a
// non-literal budget concurrency and store ttl (no limiter, no expiry), byte
// ceilings in gb and b, a scheduled saga job with a failure hook run by the
// Node timer, and the Python cron scheduler emitted for a job with no body.
import '../src/build.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { budgetConcurrency, emitService, pickService, storageTtlMs } from '../src/emit/service.ts';
import { hasSqlStore, pythonSqlModule } from '../src/emit/python-sql.ts';
import { pythonMain, pythonSchedules } from '../src/emit/python.ts';

const EDGE_SPEC = [
  'module edge @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'service Edge : http {',
  '  uses store: kv(ttl: limit)',
  '  uses events: queue',
  '  budget { concurrency: limit }',
  '  contract {',
  '    public op pick(a: bytes(max: 1gb)) -> string { route: "POST /v1/pick" }',
  '    public op tiny(a: bytes(max: 100b)) -> string { route: "POST /v1/tiny" }',
  '    internal op report(step: string, error: string) -> string {}',
  '    job tick() { every: 30s saga: checkout on failure: report }',
  '  }',
  '  saga checkout { step a { call: report } }',
  '}',
].join('\n');

test('non-literal budget concurrency and ttl disable the limiter and expiry', () => {
  const mod = parse(EDGE_SPEC, 'edge.arc');
  const svc = pickService(mod)!;
  assert.equal(budgetConcurrency(svc), null, 'a concurrency expression is not a literal limit');
  assert.equal(storageTtlMs(svc), 0, 'a ttl expression is not a duration, so nothing expires');
});

test('byte ceilings in gb and b reach BODY_LIMITS per operation', () => {
  const mod = parse(EDGE_SPEC, 'edge.arc');
  const out = emitService(mod, {
    impl: {
      pick: 'export async function pick() { return { result: "x" }; }',
      tiny: 'export async function tiny() { return { result: "x" }; }',
      report: 'export async function report() { return { result: "x" }; }',
    },
  });
  const block = out.slice(out.indexOf('const BODY_LIMITS'), out.indexOf('const AUTHZ'));
  assert.match(block, /"pick": \{\s*"min": 1,\s*"max": 1073741824,\s*"name": "a"/);
  assert.match(block, /"tiny": \{\s*"min": 1,\s*"max": 100,\s*"name": "a"/);
});

test('a scheduled saga job carries its failure hook to runSaga', () => {
  const mod = parse(EDGE_SPEC, 'edge.arc');
  const out = emitService(mod, {
    impl: {
      pick: 'export async function pick() { return { result: "x" }; }',
      tiny: 'export async function tiny() { return { result: "x" }; }',
      report: 'export async function report() { return { result: "x" }; }',
    },
  });
  assert.match(out, /fn: \(input, io\) => runSaga\("checkout", input, io, "report"\)/);
  assert.match(out, /name: "tick",[\s\S]*?everyMs: 30000/);
});

const PY_CRON = [
  'module pcron @0.1.0 {}',
  'service Tick : http {',
  '  language: python',
  '  contract {',
  '    public op ping() -> { ok: boolean } { route: "GET /v1/ping" }',
  '    job night() { cron: "0 3 * * 1-5" }',
  '  }',
  '}',
].join('\n');

test('a Python cron job emits the cron matcher and a body stub when no impl is given', () => {
  const mod = parse(PY_CRON, 'pcron.arc');
  const svc = mod.services[0]!;
  assert.deepEqual(pythonSchedules(svc), [{ name: 'night', everySeconds: 0, cron: '0 3 * * 1-5' }]);
  const main = pythonMain(mod, svc);
  assert.match(main, /def _cron_field_matches\(field, index, value\):/);
  assert.match(main, /def _next_cron_delay\(expr\):/);
  assert.match(main, /time\.sleep\(_next_cron_delay\("0 3 \* \* 1-5"\)\)/);
  assert.match(main, /def night\(input, io\):\n    raise ArcError\("NotImplemented"\)/);
});

test('a non-duration sql ttl expression emits TTL_MS = 0', () => {
  const mod = parse([
    'module ps @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Row = { id: uuid, n: int }',
    'service S : http {',
    '  language: python',
    '  uses store: sql(ttl: limit)',
    '  contract {',
    '    public op p(id: uuid) -> Row { route: "GET /v1/p/:id" effects: store.fetch }',
    '  }',
    '}',
  ].join('\n'), 'ps.arc');
  const sql = pythonSqlModule(mod, mod.services[0]!, 'postgres');
  assert.match(sql, /^TTL_MS = 0$/m);
});

test('pythonMain emits a stub body for an internal op and a job with no impl', () => {
  const mod = parse([
    'module pstub @0.1.0 {}',
    'service P : http {',
    '  language: python',
    '  contract {',
    '    public op ping() -> string { route: "GET /v1/ping" }',
    '    internal op helper() -> string {}',
    '    job tick() { every: 30s }',
    '  }',
    '}',
  ].join('\n'), 'pstub.arc');
  const out = pythonMain(mod, mod.services[0]!, { ping: 'def ping(input, io):\n    return "ok"' });
  assert.match(out, /^def helper\(input, io\):\n    raise ArcError\("NotImplemented"\)$/m);
  assert.match(out, /^def tick\(input, io\):\n    raise ArcError\("NotImplemented"\)$/m);
  assert.match(out, /^def ping\(input, io\):\n    return "ok"$/m, 'a supplied body is emitted verbatim');
});

test('hasSqlStore names only a sql-backed service', () => {
  const sqlMod = parse('module s @0.1.0 {} use capability arcod.std.sql @1 service S : http { uses store: sql contract { public op p() -> string { route: "GET /v1/p" } } }', 's.arc');
  const kvMod = parse('module k @0.1.0 {} use capability arcod.std.kv @1 service K : http { uses store: kv contract { public op p() -> string { route: "GET /v1/p" } } }', 'k.arc');
  assert.equal(hasSqlStore(sqlMod.services[0]!), true);
  assert.equal(hasSqlStore(kvMod.services[0]!), false);
});
