// Reachable emitter branches for guard tables, missing routes/services and the
// queue consumer table (retry default, saga jobs with and without failure hook,
// jobs without consume/body). These paths are skipped by check-driven tests
// because check refuses the specs first; the emitter must still build them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';

const GUARD_SPEC = [
  'module gcov @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'type Receipt = { id: string }',
  'service S : http {',
  '  uses store: kv',
  '  contract {',
  '    public op a(amount: int, limit: int = 20) -> Receipt {',
  '      route: "POST /v1/a"',
  '      pre: amount > 0',
  '      pre: amount <= 1000',
  '      pre: result != null',
  '      post: result != null',
  '    }',
  '    public op b(id: string) -> Receipt {',
  '      route: "POST /v1/b"',
  '      pre: store.has(id)',
  '      post: !store.has(id)',
  '    }',
  '  }',
  '}',
].join('\n');

test('guard tables keep valid predicates, skip uncompilable ones and carry defaults', () => {
  const mod = parse(GUARD_SPEC, 'gcov.arc');
  const out = emitService(mod, {
    impl: {
      a: 'export async function a() { return { result: { id: "1" } }; }',
      b: 'export async function b() { return { result: { id: "1" } }; }',
    },
  });
  assert.match(out, /const PRE_GUARDS = \{[\s\S]*?"a": async function\(io, input\) \{ return \(\(\(input\.amount > 0\)\) && \(\(input\.amount <= 1000\)\)\); \},/);
  assert.match(out, /"b": async function\(io, input\) \{ return \(/);
  assert.match(out, /const POST_GUARDS = \{[\s\S]*?"a": async function\(io, input, result\)/);
  assert.match(out, /const DEFAULTS = \{[\s\S]*?"a": \{[\s\S]*?"limit"/);
  assert.ok(!/PRE_GUARDS[\s\S]*?input\.result/.test(out), 'the uncompilable pre predicate is skipped');
});

test('emitService rejects a module without a service and an op without a route', () => {
  const empty = parse('module e @0.1.0 {}', 'e.arc');
  assert.throws(() => emitService(empty), /no service to emit/);
  assert.throws(() => emitService(empty, { service: 'Missing' }), /no service to emit: Missing/);
  const noRoute = parse('module nr @0.1.0 {} service S : http { contract { public op q() -> string {} } }', 'nr.arc');
  assert.throws(() => emitService(noRoute, { impl: { q: 'export async function q() { return { result: "x" }; }' } }), /has no route/);
});

const QUEUE_SPEC = [
  'module qcov @0.1.0 {}',
  'use capability arcod.std.queue @1',
  'service S : http {',
  '  uses events: queue',
  '  contract {',
  '    public op noop() -> string { route: "GET /v1/noop" }',
  '    job one(x: string) { on: events.t1 }',
  '    job two(x: string) { on: events.t2 retry: 5 }',
  '    job skipped(x: string) { on: events.t3 }',
  '    job sagaJob(x: string) { on: events.t4 saga: checkout }',
  '    job sagaFail(x: string) { on: events.t5 saga: checkout on failure: report }',
  '    job timer() { every: 30s }',
  '    internal op report(step: string, error: string) -> string {}',
  '  }',
  '  saga checkout { step a { call: report } }',
  '}',
].join('\n');

test('consumer table covers retry defaults, saga handlers and skipped jobs', () => {
  const mod = parse(QUEUE_SPEC, 'qcov.arc');
  const out = emitService(mod, {
    impl: {
      one: 'export async function one() { return { result: null }; }',
      two: 'export async function two() { return { result: null }; }',
    },
  });
  assert.match(out, /topic: "t1",[\s\S]*?fn: implOne,[\s\S]*?retry: 3,/);
  assert.match(out, /topic: "t2",[\s\S]*?fn: implTwo,[\s\S]*?retry: 5,/);
  assert.match(out, /topic: "t4",[\s\S]*?fn: \(input, io\) => runSaga\("checkout", input, io\),/);
  assert.match(out, /topic: "t5",[\s\S]*?fn: \(input, io\) => runSaga\("checkout", input, io, "report"\),/);
  assert.ok(!out.includes('topic: "t3"'), 'a consumer job with no impl body is not scheduled');
  assert.ok(!out.includes('"timer"'), 'a job without consume is not a queue consumer');
});
