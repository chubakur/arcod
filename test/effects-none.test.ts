import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { formatSource } from '../src/fmt.ts';
import { parse } from '../src/parser.ts';

// `errors: none` has always been legal; `effects: none` read "none" as an
// alias and died on the next token (`expected ".", got "errors"`), so a body
// that reaches no capability could not say so in a clause of its own. It is an
// empty allow-list: nothing is allowed, and the formatter prints it back.

const SOURCE = [
  'module effnone @0.1.0 {}',
  '',
  'type Ack = { ok: boolean }',
  '',
  'service S : http {',
  '  contract {',
  '    public op ping() -> Ack {',
  '      route: "GET /v1/ping"',
  '      effects: none',
  '      errors: none',
  '      post: result.ok == true',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

test('effects: none parses as an empty allow-list', () => {
  const mod = parse(SOURCE, 'main.arc');
  const op = mod.services[0].contract[0];
  const clause = op.clauses.find((item) => item.kind === 'effects');
  assert.ok(clause && clause.kind === 'effects');
  assert.deepEqual(clause.names, []);
});

test('effects: none passes check without an "unknown effect" diagnostic', () => {
  const diagnostics = check(parse(SOURCE, 'main.arc'), {});
  const errors = diagnostics.filter((item) => item.severity === 'error');
  assert.deepEqual(errors.map((item) => item.code + ': ' + item.message), []);
});

test('fmt prints effects: none back and the result parses again', () => {
  const once = formatSource(SOURCE, 'main.arc');
  assert.match(once, /effects: none/);
  assert.doesNotMatch(once, /effects: \s*\n/);
  const again = formatSource(once, 'main.arc');
  assert.equal(again, once, 'fmt is idempotent');
  const op = parse(once, 'main.arc').services[0].contract[0];
  const clause = op.clauses.find((item) => item.kind === 'effects');
  assert.ok(clause && clause.kind === 'effects');
  assert.deepEqual(clause.names, []);
});

