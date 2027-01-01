// Printer paths the example corpus never reaches: a module header with no
// `meta` (so metaEntryLocs/includes stay undefined), an `ordering` rule and a
// list literal inside a rule expression. fmt must print each one back and
// stay idempotent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSource } from '../src/fmt.ts';
import { parse } from '../src/parser.ts';

const L = String.fromCharCode(10);

test('fmt prints a module without meta, an ordering rule and a list literal', () => {
  const source = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  uses store: kv',
    '  rules {',
    '    ordering {',
    '      read before write',
    '      write before archive',
    '    }',
    '    invariant tags: tag in ["a", "b"]',
    '  }',
    '  contract {',
    '    public op read(id: string) -> string {',
    '      route: "GET /v1/r"',
    '    }',
    '  }',
    '}',
  ].join(L);
  const out = formatSource(source, 'main.arc');
  assert.ok(out.includes('ordering { read before write; write before archive }'), out);
  assert.ok(out.includes('invariant tags: tag in ["a", "b"]'), out);
  assert.equal(formatSource(out, 'main.arc'), out, 'a second format pass is a no-op');
  const mod = parse(out, 'main.arc');
  assert.equal(mod.metaLoc, undefined, 'no meta block in the source');
  assert.equal(mod.services[0].rules.length, 2);
});
