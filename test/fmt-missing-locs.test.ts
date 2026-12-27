// The printer closes blocks from AST structure, not from the recorded closing
// locations: `close` only says where trailing comments belong. A synthesized
// AST (or one whose locs were trimmed) must still print the same text instead
// of falling off the end of a block. Both `if (close)` branches in `section`
// and `examples` were reachable only from a hand-built AST and had no test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { printModule } from '../src/fmt.ts';
import { parse } from '../src/parser.ts';

const SOURCE = [
  'module m @0.1.0 {}',
  'service api {',
  '  examples {',
  '    example ok {',
  '      given {',
  '        let n = 1',
  '      }',
  '      when {',
  '        let r = start(n)',
  '      }',
  '      then {',
  '        r.ok == true',
  '      }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

test('a section with no recorded close still prints its brace', () => {
  const mod = parse(SOURCE, 'main.arc');
  const plain = printModule(mod);
  const example = mod.services[0].examples[0];
  delete example.sectionCloses;
  delete example.sectionOpens;
  delete mod.services[0].blockCloses;

  const out = printModule(mod);
  assert.equal(out, plain, 'closing locations do not change the text');
  const lines = out.split('\n');
  for (const name of ['given', 'when', 'then']) {
    assert.ok(lines.includes('      ' + name + ' {'), name + ' opens at its own indent');
  }
  assert.equal(lines.filter((line) => line === '      }').length, 3, 'each section closes at its own indent');
  parse(out, 'main.arc');
});

// The printer falls back to the literal value when `raw` was trimmed from the
// AST; a number has no other spelling to preserve.
test('a numeric literal without raw text still prints its value', () => {
  const mod = parse(SOURCE, 'main.arc');
  const plain = printModule(mod);
  const seen = new WeakSet<object>();
  let trimmed = 0;
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const node = value as { kind?: string; value?: unknown; raw?: string };
    if (node.kind === 'literal' && typeof node.value === 'number' && node.raw) {
      delete node.raw;
      trimmed += 1;
    }
    for (const entry of Object.values(node)) walk(entry);
  };
  walk(mod);
  assert.ok(trimmed > 0, 'the source has a numeric literal');
  assert.equal(printModule(mod), plain);
});
