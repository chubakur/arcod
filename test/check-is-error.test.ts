// B179: `x is true` parsed `true` as an error name, so check stayed quiet and
// `arcod test` answered "assertion failed ... (got false)" — a reader saw a
// wrong value instead of a wrong spec. check now names it (A119), while
// `reply is NotFound` on a declared error stays clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const exampleSpec = (then: string, opErrors: string): string => [
  'module iserror @0.1.0 {}',
  '',
  'type Key = string',
  '',
  'error NotFound',
  '',
  'service Api : http {',
  '  uses store: kv',
  '',
  '  effects {',
  '    allow store.get',
  '  }',
  '',
  '  contract {',
  '    public op peek(key: Key) -> { ok: bool } {',
  '      route: "GET /peek/:key"',
  '    }',
  '',
  '    public op read(key: Key) -> string {',
  '      route: "GET /read/:key"',
  opErrors,
  '    }',
  '  }',
  '',
  '  examples {',
  '    example answers {',
  '      when {',
  '        let reply = peek("k")',
  '        let value = read("k")',
  '      }',
  '      then {',
  then,
  '      }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const a119 = (source: string) =>
  check(parse(source, 'main.arc')).filter((diag) => diag.code === 'A119');

test('an example that writes `x is true` is a check error', () => {
  const found = a119(exampleSpec('reply.ok is true', '      errors: NotFound'));
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'error');
  assert.match(found[0].message, /names an error; true is a value — use ==/);
});

test('an example that asserts a declared error is still clean', () => {
  const found = a119(exampleSpec('value is NotFound', '      errors: NotFound'));
  assert.deepEqual(found, []);
});
