// Reachable branches of src/emit/service.ts that the example corpus does not
// enter: unreadable plugin signatures, every write effect that marks an op
// transactional on sql+queue, invariant rules without a consumed error, the
// no-create body ceiling, and the record-shape tables for nested containers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import {
  accessNotes,
  bodyLimits,
  budgetConcurrency,
  bytesParamOf,
  consumedErrorName,
  declaredErrorStatus,
  durationMs,
  emitService,
  maxBodyBytes,
  messageForError,
  pickService,
  pluginBindings,
  routeOf,
  statusForError,
  storageTtlMs,
} from '../src/emit/service.ts';
import type { ProviderRegistry } from '../src/registry.ts';

const PLUGIN_SPEC = [
  'module plugc @0.1.0 {}',
  'use capability acme.fake @1',
  'service S : http {',
  '  uses fx: fake',
  '  contract { public op ping() -> string { route: "GET /v1/ping" } }',
  '}',
  'environment dev {',
  '  bind fx -> fake',
  '  bind fx2 -> fake',
  '  bind other -> unknown',
  '  bind again -> fake',
  '}',
].join('\n');

test('pluginBindings skips unreadable signatures and duplicate providers', () => {
  const mod = parse(PLUGIN_SPEC, 'plugc.arc');
  const signatures = [
    'noParen',
    'x)(',
    'bad-name(a)',
    'ok()',
    'ok( )',
    'ok(a: int, , b: int)',
    'ok(bad-name)',
    'send(to: string, body: string) -> Receipt',
  ];
  const registry = {
    origin: { fake: 'arcod-plugin-fake' },
    get(name: string) {
      if (name === 'unknown') return null;
      if (name !== 'fake') return null;
      return { name: 'fake', capability: 'acme.fake', runtime: { adapter: 'dist/fake.mjs', dir: '/tmp' } };
    },
    signaturesFor(capability: string) {
      return capability.endsWith('.fake') || capability === 'fake' ? signatures : [];
    },
  } as unknown as ProviderRegistry;
  const bindings = pluginBindings(mod, registry);
  assert.equal(bindings.length, 1, 'the second bind of a provider is skipped');
  assert.equal(bindings[0]!.package, 'arcod-plugin-fake');
  assert.equal(bindings[0]!.exportName, 'createAdapter', 'a runtime without export falls back');
  const names = bindings[0]!.methods.map((method) => method.name);
  assert.deepEqual(names, ['ok', 'ok', 'ok', 'send']);
  assert.deepEqual(bindings[0]!.methods[0]!.params, []);
  assert.deepEqual(bindings[0]!.methods[1]!.params, []);
  assert.deepEqual(bindings[0]!.methods[2]!.params, ['a', 'b']);
  assert.deepEqual(bindings[0]!.methods[3]!.params, ['to', 'body']);

  const explicit = {
    ...registry,
    get() {
      return { name: 'fake', capability: 'fake', runtime: { adapter: 'dist/fake.mjs', export: 'create', dir: '/tmp' } };
    },
    signaturesFor() { return ['op(a: int)']; },
  } as unknown as ProviderRegistry;
  const withExport = pluginBindings(mod, explicit);
  assert.equal(withExport[0]!.exportName, 'create');
  assert.equal(withExport[0]!.package, 'arcod-plugin-fake');

  const noRuntime = {
    ...registry,
    get(name: string) {
      return name === 'fake' ? { name: 'fake', capability: 'acme.fake' } : null;
    },
  } as unknown as ProviderRegistry;
  assert.deepEqual(pluginBindings(mod, noRuntime), [], 'a provider without a runtime adapter is skipped');
});

const OUTBOX_SPEC = [
  'module obc @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.queue @1',
  'type Row = { id: uuid, n: int }',
  'service S : http {',
  '  uses store: sql',
  '  uses events: queue',
  '  contract {',
  '    public op ins(id: uuid) -> Row { route: "POST /v1/ins" effects: store.insert, events.publish }',
  '    public op upd(id: uuid) -> Row { route: "POST /v1/upd" effects: store.update, events.publish }',
  '    public op upw(id: uuid) -> Row { route: "POST /v1/upw" effects: store.updateWhere, events.publish }',
  '    public op inc(id: uuid) -> Row { route: "POST /v1/inc" effects: store.incr, events.publish }',
  '    public op rem(id: uuid) -> Row { route: "POST /v1/rem" effects: store.remove, events.publish }',
  '    public op set(id: uuid) -> Row { route: "POST /v1/set" effects: store.set, events.publish }',
  '    public op del(id: uuid) -> Row { route: "POST /v1/del" effects: store.del, events.publish }',
  '    public op tki(id: uuid) -> Row { route: "POST /v1/tki" effects: store.takeIf, events.publish }',
  '    public op pub(id: uuid) -> Row { route: "POST /v1/pub" effects: events.publish }',
  '    public op writeOnly(id: uuid) -> Row { route: "POST /v1/wo" effects: store.insert }',
  '    public op plain(id: uuid) -> Row { route: "POST /v1/plain" }',
  '    job tick() { every: 30s }',
  '  }',
  '}',
].join('\n');

test('outboxOps marks every sql write paired with publish transactional', () => {
  const mod = parse(OUTBOX_SPEC, 'obc.arc');
  const ops = mod.services[0]!.contract.filter((op) => op.kind === 'op').map((op) => op.name);
  const impl = Object.fromEntries(ops.map((name) => [name, 'export async function ' + name + '(input, io) { return { result: null }; }']));
  const out = emitService(mod, { impl });
  const line = out.split('\n').find((row) => row.startsWith('const TX_OPS = new Set('))!;
  assert.ok(line, 'TX_OPS is emitted in impl mode');
  const list = JSON.parse(line.slice('const TX_OPS = new Set('.length, -2)) as string[];
  assert.deepEqual([...list].sort(), ['del', 'inc', 'ins', 'rem', 'set', 'tki', 'upd', 'upw']);
});

const PLUGIN_EMIT_SPEC = [
  'module plugx @0.1.0 {}',
  'use capability acme.fake @1',
  'service S : http {',
  '  uses fx: fake',
  '  contract { public op ping() -> string { route: "GET /v1/ping" } }',
  '}',
  'environment dev {',
  '  bind fx -> fake',
  '  bind zz -> odd',
  '}',
].join('\n');

test('emitService wires a plugin adapter method and skips a binding with no use', () => {
  const mod = parse(PLUGIN_EMIT_SPEC, 'plugx.arc');
  const registry = {
    origin: { fake: 'arcod-plugin-fake', odd: 'arcod-plugin-odd' },
    get(name: string) {
      if (name === 'fake') return { name, capability: 'acme.fake', runtime: { adapter: 'dist/fake.mjs', dir: '/tmp' } };
      if (name === 'odd') return { name, capability: 'acme.odd', runtime: { adapter: 'dist/odd.mjs', dir: '/tmp' } };
      return null;
    },
    signaturesFor(capability: string) {
      return capability === 'acme.fake' ? ['send(to: string) -> Receipt'] : ['other(x: int)'];
    },
  } as unknown as ProviderRegistry;
  const out = emitService(mod, {
    impl: { ping: 'export async function ping() { return { result: "ok" }; }' },
    registry,
  });
  assert.match(out, /PLUGIN_MANIFEST = /);
  assert.match(out, /async send\(to\) \{[\s\S]*?pluginAdapter\("fake"\)\.send\(to\)/);
  assert.ok(!out.includes('async other('), 'a binding with no use is skipped');
});

const INVARIANT_SPEC = [
  'module invc @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'error Gone',
  'service S : http {',
  '  uses store: kv',
  '  contract {',
  '    public op read(id: string) -> string { route: "GET /v1/r/:id" errors: Gone }',
  '  }',
  '  rules {',
  '    invariant c: once(read, by: id, else: Gone)',
  '  }',
  '}',
].join('\n');

test('consumedErrorName returns the else error and ignores unusable rules', () => {
  const mod = parse(INVARIANT_SPEC, 'invc.arc');
  assert.equal(consumedErrorName(mod.services[0]!), 'Gone');
  const atomic = parse(INVARIANT_SPEC.replace('invariant c: once(read, by: id, else: Gone)', 'atomic read { get; del }'), 'atomic.arc');
  assert.equal(consumedErrorName(atomic.services[0]!), null, 'an atomic rule is not a consumed error');
  const plain = parse(INVARIANT_SPEC.replace('invariant c: once(read, by: id, else: Gone)', 'invariant c: store.has("x")'), 'plain.arc');
  assert.equal(consumedErrorName(plain.services[0]!), null, 'a plain invariant has no else error');
  const noElse = parse(INVARIANT_SPEC.replace('invariant c: once(read, by: id, else: Gone)', 'invariant c: once(read, by: id)'), 'noelse.arc');
  assert.equal(consumedErrorName(noElse.services[0]!), null, 'once without else has no consumed error');
});

test('budgetConcurrency and maxBodyBytes fall back on absent clauses', () => {
  const none = parse('module m @0.1.0 {}\nservice S : http { contract { public op ping() -> string { route: "GET /v1/ping" } } }', 'm.arc');
  assert.equal(budgetConcurrency(none.services[0]!), null);
  assert.equal(maxBodyBytes(none), 64 * 1024, 'no create op keeps the default body ceiling');
  const withBudget = parse('module m @0.1.0 {}\nservice S : http { budget { concurrency: 4 } contract { public op ping() -> string { route: "GET /v1/ping" } } }', 'b.arc');
  assert.equal(budgetConcurrency(withBudget.services[0]!), 4);
  const empty = parse('module m @0.1.0 {}', 'e.arc');
  assert.equal(maxBodyBytes(empty), 64 * 1024, 'a module without a service keeps the default');
  assert.equal(pickService(empty), null);
  const ttl = parse('module m @0.1.0 {}\nuse capability arcod.std.kv @1\nservice S : http { uses store: kv(ttl: 5s) contract { public op ping() -> string { route: "GET /v1/ping" } } }', 't.arc');
  assert.equal(storageTtlMs(ttl.services[0]!), 5000);
});

const SHAPE_SPEC = [
  'module shpc @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'enum Plan { free, pro }',
  'type Alias = string',
  'type Inner = { when: datetime }',
  'type Dto = { note: string(format: email), plan: Plan }',
  'type Item = {',
  '  id: uuid,',
  '  opt: string?,',
  '  inline: { flag: bool },',
  '  listField: list<string>,',
  '  mapField: map<string, string>,',
  '  namedInner: Inner,',
  '  optInner: Inner?,',
  '  dto: Dto,',
  '  alias: Alias,',
  '  when: datetime,',
  '  optWhen: datetime?,',
  '  listWhen: list<datetime>,',
  '  optListWhen: list<datetime>?,',
  '  mapWhen: map<string, datetime>,',
  '  mapListWhen: map<string, list<datetime>>,',
  '  listMapWhen: list<map<string, datetime>>,',
  '  mapScalar: map<string, string>,',
  '  listScalar: list<string>,',
  '  unionField: int | string,',
  '  deep: list<list<list<datetime>>>',
  '}',
  'service S : http {',
  '  uses store: kv',
  '  contract {',
  '    public op create(item: Item) -> Item { route: "POST /v1/i" }',
  '    public op read(id: uuid) -> Item { route: "GET /v1/i/:id" }',
  '  }',
  '}',
].join('\n');

test('scaffold handlers list routed ops, skip internal/job entries and default errors', () => {
  const mod = parse([
    'module scaf @0.1.0 {}',
    'error Boom status 418',
    'service S : http {',
    '  contract {',
    '    public op ping() -> string { route: "GET /v1/ping" errors: Boom }',
    '    public op bare() -> string { route: "GET /v1/bare" }',
    '    internal op helper() -> string {}',
    '    job tick() { every: 30s }',
    '  }',
    '}',
  ].join('\n'), 'scaf.arc');
  const out = emitService(mod);
  assert.match(out, /\/\/ TODO: implement ping/);
  assert.match(out, /\/\/ Contract: GET \/v1\/ping; errors: Boom/);
  assert.match(out, /\/\/ Contract: GET \/v1\/bare; errors: none/);
  assert.match(out, /\/\/ Contract: \(no route\); errors: none/);
  const svc = mod.services[0]!;
  const helper = svc.contract.find((op) => op.name === 'helper')!;
  assert.equal(routeOf(helper), null, 'an internal op has no route');
  const bare = svc.contract.find((op) => op.name === 'bare')!;
  assert.equal(routeOf(bare), 'GET /v1/bare');
  const noRoute = parse('module nr @0.1.0 {} service S : http { contract { public op q() -> string {} } }', 'nr.arc');
  assert.equal(routeOf(noRoute.services[0]!.contract[0]!), null, 'an op without a route clause has none');
});

test('pickService honours an explicit name and ignores external services', () => {
  const mod = parse([
    'module pick @0.1.0 {}',
    'external service Ext : http { contract { op peek() -> string { route: "GET /v1/peek" } } }',
    'service One : http { contract { public op a() -> string { route: "GET /v1/a" } } }',
    'service Two : http { contract { public op b() -> string { route: "GET /v1/b" } } }',
  ].join('\n'), 'pick.arc');
  assert.equal(pickService(mod)!.name, 'One');
  assert.equal(pickService(mod, 'Two')!.name, 'Two');
  assert.equal(pickService(mod, 'Ext'), null, 'an external service is not emitted');
  assert.equal(pickService(mod, 'Missing'), null);
});

test('error tables and access notes answer both declared and built-in names', () => {
  const mod = parse([
    'module errs @0.1.0 {}',
    'error Locked status 423',
    'error Plain',
    'service S : http {',
    '  contract {',
    '    public op open() -> string { route: "GET /v1/open" }',
    '    auth op named(x: string) -> string { route: "GET /v1/named" roles: admin, user }',
    '    auth op owned(id: string) -> string { route: "GET /v1/owned/:id" owner: id }',
    '  }',
    '}',
  ].join('\n'), 'errs.arc');
  assert.equal(declaredErrorStatus(mod, 'Locked'), 423);
  assert.equal(declaredErrorStatus(mod, 'Plain'), null);
  assert.equal(declaredErrorStatus(mod, 'NotFound'), null);
  assert.equal(statusForError('Locked', declaredErrorStatus(mod, 'Locked')), 423);
  assert.equal(statusForError('NotFound'), 404);
  assert.equal(statusForError('UnknownThing'), 500);
  assert.equal(messageForError('UnknownThing'), 'UnknownThing');
  assert.equal(messageForError('Conflict'), 'conflict');
  const ops = mod.services[0]!.contract;
  assert.deepEqual(accessNotes(ops[0]!), []);
  assert.deepEqual(accessNotes(ops[1]!), ['Requires one of the roles: admin, user']);
  assert.deepEqual(accessNotes(ops[2]!), ['The record must belong to the caller']);
  const authOnly = parse('module ao @0.1.0 {} service S : http { contract { auth op q() -> string { route: "GET /v1/q" } } }', 'ao.arc');
  assert.deepEqual(accessNotes(authOnly.services[0]!.contract[0]!), ['Requires an authenticated actor']);
  assert.equal(durationMs(2, 'weeks'), 2000, 'an unknown unit falls back to seconds');
});

test('bodyLimits resolves bytes aliases and rejects non-bytes or deep chains', () => {
  const spec = [
    'module bl @0.1.0 {}',
    'type Small = bytes(max: 2kb)',
    'type T0 = T1',
    'type T1 = T2',
    'type T2 = T3',
    'type T3 = T4',
    'type T4 = T5',
    'type T5 = T6',
    'type T6 = T7',
    'type T7 = T8',
    'type T8 = bytes(max: 9kb)',
    'service S : http {',
    '  contract {',
    '    public op a(s: Small) -> string { route: "POST /v1/a" }',
    '    public op b(s: bytes(max: 3mb)) -> string { route: "POST /v1/b" }',
    '    public op c(s: string) -> string { route: "POST /v1/c" }',
    '    public op d(s: T0) -> string { route: "POST /v1/d" }',
    '    public op e(s: bytes(min: 5, max: 2kb)) -> string { route: "POST /v1/e" }',
    '    public op f(s: { inner: string }) -> string { route: "POST /v1/f" }',
    '  }',
    '}',
  ].join('\n');
  const mod = parse(spec, 'bl.arc');
  const ops = mod.services[0]!.contract;
  const byName = (name: string) => ops.find((op) => op.name === name)!;
  assert.deepEqual(bodyLimits(mod, byName('a')), { min: 1, max: 2048 });
  assert.deepEqual(bodyLimits(mod, byName('b')), { min: 1, max: 3 * 1024 * 1024 });
  assert.deepEqual(bodyLimits(mod, byName('c')), { min: 1, max: 64 * 1024 });
  assert.equal(bytesParamOf(mod, byName('c')), null);
  assert.deepEqual(bodyLimits(mod, byName('d')), { min: 1, max: 64 * 1024 }, 'a chain deeper than the resolver keeps the default');
  assert.deepEqual(bodyLimits(mod, byName('e')), { min: 5, max: 2048 });
  assert.deepEqual(bodyLimits(mod, byName('f')), { min: 1, max: 64 * 1024 });
  const numberTtl = parse('module nt @0.1.0 {} use capability arcod.std.kv @1 service S : http { uses store: kv(ttl: 30) contract { public op p() -> string { route: "GET /v1/p" } } }', 'nt.arc');
  assert.equal(storageTtlMs(numberTtl.services[0]!), 30000, 'a bare number ttl is seconds');
});

test('record shape tables cover nested containers, aliases and enums', () => {
  const mod = parse(SHAPE_SPEC, 'shpc.arc');
  const out = emitService(mod, { impl: { create: 'export async function create() { return { result: null }; }', read: 'export async function read() { return { result: null }; }' } });
  assert.match(out, /const STORES = /);
  assert.match(out, /"listWhen": 1/);
  assert.match(out, /"mapListWhen": 2/);
  assert.match(out, /"optListWhen": 1/);
});
