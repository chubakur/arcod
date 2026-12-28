// The printer tolerates an AST whose optional location fields were trimmed:
// `?? []` / `?? {}` / `close?.offset ?? -1` are fallbacks for a hand-built or
// migrated tree. Each fallback must still print the same text instead of
// throwing or losing a closing brace, and the clauses the parser rejects
// today still have a printer branch of their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { printModule } from '../src/fmt.ts';
import { parse } from '../src/parser.ts';

const SOURCE = [
  'module m @0.1.0 {',
  '  meta { title: "T" }',
  '}',
  'include "./x.arc"',
  'enum Color { red, blue }',
  'service api : http {',
  '  effects {',
  '    allow sql.query',
  '    deny http.get',
  '  }',
  '  rules {',
  '    unique Item.sku',
  '  }',
  '  budget {',
  '    latency: p95 <= 50ms',
  '  }',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '  saga flow {',
  '    step mark { call: ping compensate: ping }',
  '  }',
  '  examples {',
  '    example ok {',
  '      when {',
  '        let r = ping()',
  '      }',
  '    }',
  '  }',
  '}',
  'workflow Flow {',
  '  trigger after 500ms',
  '  overlap: skip',
  '  step open() -> string {',
  '    call: api.ping',
  '  }',
  '}',
  'ui Web {',
  '  kind: spa',
  '  route: "/"',
  '  title: "T"',
  '  uses api.ping',
  '  slide "Hi" {',
  '    body: "Hi"',
  '  }',
  '  screen home {',
  '    title: "Home"',
  '  }',
  '}',
  '',
].join('\n');

function trimmed(text: string, edit: (mod: any) => void): string {
  const mod = parse(text, 'main.arc');
  const plain = printModule(mod);
  edit(mod);
  const out = printModule(mod);
  return out === plain ? 'same' : out;
}

test('fmt prints the same text when optional locations are trimmed', () => {
  const edits: Array<[string, (mod: any) => void]> = [
    ['metaEntryLocs', (m) => { delete m.metaEntryLocs; }],
    ['enum valueLocs', (m) => { delete m.enums[0].valueLocs; }],
    ['service blockCloses', (m) => { delete m.services[0].blockCloses; }],
    ['effects nameLocs', (m) => { delete m.services[0].effects.nameLocs; }],
    ['saga step clauseLocs', (m) => { delete m.services[0].sagas[0].steps[0].clauseLocs; }],
    ['saga step closeLoc', (m) => { delete m.services[0].sagas[0].steps[0].closeLoc; }],
    ['workflow clauseLocs', (m) => { delete m.workflows[0].clauseLocs; }],
    ['workflow closeLoc', (m) => { delete m.workflows[0].closeLoc; }],
    ['workflow step clauseLocs', (m) => { delete m.workflows[0].steps[0].clauseLocs; }],
    ['workflow step closeLoc', (m) => { delete m.workflows[0].steps[0].closeLoc; }],
    ['ui clauseLocs', (m) => { delete m.uis[0].clauseLocs; }],
    ['ui closeLoc', (m) => { delete m.uis[0].closeLoc; }],
    ['ui slide closeLoc', (m) => { delete m.uis[0].slides[0].closeLoc; }],
    ['ui screen clauseLocs', (m) => { delete m.uis[0].screens[0].clauseLocs; }],
    ['ui screen closeLoc', (m) => { delete m.uis[0].screens[0].closeLoc; }],
  ];
  for (const [name, edit] of edits) {
    assert.equal(trimmed(SOURCE, edit), 'same', name + ' changed the printed text');
  }
});

test('a module without an includes list prints and parses without it', () => {
  const mod = parse(SOURCE, 'main.arc');
  delete (mod as any).includes;
  const out = printModule(mod);
  assert.ok(!out.includes('include '), 'no include line is invented');
  assert.doesNotThrow(() => parse(out, 'main.arc'));
});

test('ui written with impl: prints kind: and stays idempotent', () => {
  const source = [
    'module m @0.1.0 {}',
    'ui Web {',
    '  impl: spa',
    '  route: "/"',
    '}',
    '',
  ].join('\n');
  const out = printModule(parse(source, 'main.arc'));
  assert.match(out, /^  kind: spa$/m);
  assert.equal(printModule(parse(out, 'main.arc')), out);
});

test('clauses the parser rejects still print from a built AST', () => {
  const mod = parse(['module m @0.1.0 {}', 'service api : http {', '  contract {', '    job tick() {', '    }', '  }', '}', ''].join('\n'), 'main.arc');
  const op = (mod.services[0].contract[0] as any);
  const loc = op.loc;
  op.clauses.push({ kind: 'schedule', value: '0 0 * * *', loc });
  op.clauses.push({ kind: 'idempotent', loc });
  op.clauses.push({ kind: 'since', value: '1.2', loc });
  const out = printModule(mod);
  assert.match(out, /^      schedule: "0 0 \* \* \*"$/m);
  assert.match(out, /^      idempotent$/m);
  assert.match(out, /^      since: "1.2"$/m);
});
