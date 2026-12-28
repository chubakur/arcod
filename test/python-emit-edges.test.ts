// Python emitter edges the main examples do not hit: every default literal
// kind (string, int, bool and null), a pre guard, a cron job whose body is
// supplied, and the names pythonUnsupported reports for ui/roles/auth.
import '../src/build.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { pythonArcodio, pythonImportSplit, pythonMain, pythonQueueIoSurface, pythonUnsupported } from '../src/emit/python.ts';

const L = String.fromCharCode(10);

test('pythonMain emits every default literal kind and a pre guard', () => {
  const mod = parse([
    'module pe @0.1.0 {}',
    'service P : http {',
    '  language: python',
    '  contract {',
    '    public op pick(a: string = "EUR", b: int = 20, c: bool = true, d: string? = null, e: bool = false) -> string {',
    '      route: "POST /v1/pick"',
    '      pre: b > 0',
    '    }',
    '  }',
    '}',
  ].join(L), 'pe.arc');
  const main = pythonMain(mod, mod.services[0]!);
  assert.match(main, /"a": "EUR",/);
  assert.match(main, /"b": 20,/);
  assert.match(main, /"c": True,/);
  assert.match(main, /"d": None,/);
  assert.match(main, /"e": False,/);
  assert.match(main, /PRE_GUARDS = \{\n    "pick": lambda values: \(\(values\.get\("b"\) > 0\)\),/);
});

test('a supplied cron job body replaces the NotImplemented stub', () => {
  const mod = parse([
    'module pc @0.1.0 {}',
    'service Tick : http {',
    '  language: python',
    '  contract {',
    '    job night() { cron: "0 3 * * 1-5" }',
    '  }',
    '}',
  ].join(L), 'pc.arc');
  const body = 'def night(input, io):' + L + '    return "tick"';
  const main = pythonMain(mod, mod.services[0]!, { night: body });
  assert.ok(main.includes(body), 'the supplied body is emitted verbatim');
  assert.ok(!main.includes('raise ArcError("NotImplemented")'), 'no stub is left behind');
  assert.match(main, /time\.sleep\(_next_cron_delay\("0 3 \* \* 1-5"\)\)/);
});

test('pythonUnsupported names ui pages, service roles and auth ops', () => {
  const mod = parse([
    'module pu @0.1.0 {}',
    'use capability arcod.std.auth @1',
    'service P : http {',
    '  language: python',
    '  roles: user',
    '  contract {',
    '    auth op me() -> string { route: "GET /v1/me" roles: user }',
    '  }',
    '}',
    'ui Web { kind: spa route: "/" }',
  ].join(L), 'pu.arc');
  const names = pythonUnsupported(mod, mod.services[0]!);
  assert.ok(names.includes('ui page'), names.join(', '));
  assert.ok(names.includes('roles'), names.join(', '));
  assert.ok(names.includes('auth'), names.join(', '));
});

test('pythonQueueIoSurface lists the queue io words', () => {
  const surface = pythonQueueIoSurface();
  assert.match(surface, /^io\.publish, io\.publishLater, /);
  assert.match(surface, / and io\.queueDeadDrop$/);
});

test('outbox wrapping covers ops, not jobs in the same contract', () => {
  const mod = parse([
    'module pj @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.queue @1',
    'service Shop : http {',
    '  language: python',
    '  uses store: sql',
    '  uses events: queue',
    '  contract {',
    '    public op send() -> string { route: "POST /v1/send" effects: store.insert, events.publish }',
    '    job tick() { every: 5m effects: store.insert, events.publish }',
    '  }',
    '}',
    'environment dev {',
    '  bind store -> mysql',
    '  bind events -> redis(host: "q", port: 6379)',
    '}',
  ].join(L), 'pj.arc');
  const main = pythonMain(mod, mod.services[0]!);
  assert.match(main, /TRANSACTIONAL = frozenset\(\(("send",)\)\)/);
  assert.ok(!/TRANSACTIONAL = frozenset\([^\n]*tick/.test(main), 'a job is never wrapped in the outbox transaction');
});

test('a host-local openai baseUrl pins ipv4 first in the Python arcodio kit', () => {
  const mod = parse([
    'module pa @0.1.0 {}',
    'use capability arcod.std.llm @1',
    'external service Ledger : http {',
    '  contract {',
    '    op record(amount: int) -> { id: string } { route: "POST /v1/entries" }',
    '  }',
    '}',
    'service P : http {',
    '  language: python',
    '  contract {',
    '    public op ping() -> string { route: "GET /v1/ping" }',
    '  }',
    '}',
    'environment dev {',
    '  bind model -> openai(baseUrl: "http://localhost:8080/v1")',
    '  bind Ledger -> endpoint(url: "http://127.0.0.1:9009")',
    '}',
  ].join(L), 'pa.arc');
  const svc = mod.services.find((item) => item.name === 'P')!;
  const kit = pythonArcodio(mod, svc);
  assert.match(kit, /socket\.getaddrinfo = _ipv4_first/);
  assert.match(kit, /_GETADDRINFO = socket\.getaddrinfo/);
});

test('a job-only service with a sql store takes the outbox guard without a queue', () => {
  const mod = parse([
    'module ps @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'service Store : http {',
    '  language: python',
    '  contract {',
    '    job tick() { every: 30s }',
    '  }',
    '}',
  ].join(L), 'ps.arc');
  const main = pythonMain(mod, mod.services[0]!);
  assert.match(main, /def tick\(/);
  assert.ok(!main.includes('TRANSACTIONAL'), 'no queue publish means no outbox wrapper');
});

test('every: 0s has no interval to sleep, so the cron delay is emitted', () => {
  const mod = parse([
    'module pz @0.1.0 {}',
    'service Zero : http {',
    '  language: python',
    '  contract {',
    '    job tick() { every: 0s }',
    '  }',
    '}',
  ].join(L), 'pz.arc');
  const main = pythonMain(mod, mod.services[0]!);
  assert.match(main, /time\.sleep\(_next_cron_delay\(""\)\)/);
});

test('a from-import of io with no names is kept without a refusal detail', () => {
  const split = pythonImportSplit('from io' + L);
  assert.equal(split.refused.length, 0);
  assert.ok(split.imports.some((entry) => entry.statement === 'from io'));
});
