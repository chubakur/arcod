// Operation and job clauses that no example formatted before: named and bare
// status outcomes, `errors: none`, `relay: status`, a downloadable file, an
// every/cron job and a retry. fmt must print each clause back and stay
// idempotent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSource } from '../src/fmt.ts';
import { parse } from '../src/parser.ts';

const L = String.fromCharCode(10);

test('fmt prints every op and job clause and stays idempotent', () => {
  const source = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op a() -> string {',
    '      route: "GET /v1/a"',
    '      errors: none',
    '      status: created 201, existed 200',
    '      relay: status',
    '      file: "text/csv", "report.csv"',
    '    }',
    '    public op b() -> string {',
    '      route: "GET /v1/b"',
    '      status: 200',
    '      errors: NotFound',
    '    }',
    '    job tick() {',
    '      every: 30s',
    '      retry: 2',
    '    }',
    '    job night() { cron: "0 3 * * 1-5" }',
    '    public op c(x: int) -> string {',
    '      route: "GET /v1/c"',
    '      roles: admin, staff',
    '      pre: x > 0',
    '      post: x > 1',
    '      effects: none',
    '    }',
    '    internal op d(x: int) -> string {',
    '    }',
    '    auth stream op w() -> string {',
    '      route: "GET /v1/w"',
    '    }',
    '  }',
    '}',
    '',
  ].join(L);
  const out = formatSource(source, 'm.arc');
  assert.match(out, /^      errors: none$/m);
  assert.match(out, /^      status: created 201, existed 200$/m);
  assert.match(out, /^      relay: status$/m);
  assert.match(out, /^      file: "text\/csv", "report.csv"$/m);
  assert.match(out, /^      status: 200$/m);
  assert.match(out, /^      errors: NotFound$/m);
  assert.match(out, /^      every: 30s$/m);
  assert.match(out, /^      retry: 2$/m);
  assert.match(out, /^      cron: "0 3 \* \* 1-5"$/m);
  assert.match(out, /^      roles: admin, staff$/m);
  assert.match(out, /^      pre: x > 0$/m);
  assert.match(out, /^      post: x > 1$/m);
  assert.match(out, /^      effects: none$/m);
  assert.match(out, /^    internal op d\(x: int\) -> string \{$/m);
  assert.match(out, /^    auth stream op w\(\) -> string \{$/m);
  parse(out, 'm.arc');
  assert.equal(formatSource(out, 'm.arc'), out, 'formatting is idempotent');
});
