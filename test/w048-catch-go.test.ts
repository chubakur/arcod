// B224: the Go half of W048 is not a scanner but a refusal. The Go kit has no
// remote method (src/emit/arcodio.ts carries KV and Queue only), so a Go body
// cannot call an external service at all — the build refuses the effect by
// name, and W048 must stop offering "catch the failure in the body" as the way
// out. The python and node halves keep reading bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ModuleNode } from '../src/ast.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { goUnsupported } from '../src/emit/go.ts';

const spec = [
  'module m @0.1.0 {}',
  'type Answer = { status: int, body: string }',
  '',
  'external service Foreign : http {',
  '  contract {',
  '    op look(id: string) -> Answer {',
  '      route: "POST /v1/look"',
  '    }',
  '  }',
  '}',
  '',
  'service Api : http {',
  '  language: go',
  '  contract {',
  '    public op guarded(id: string) -> Answer {',
  '      route: "POST /v1/guarded"',
  '      effects: Foreign.look',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

function w048(mod: ModuleNode, options: Parameters<typeof check>[1]) {
  return check(mod, options).filter((diag) => diag.code === 'W048');
}

test('a go service is never told to catch the failure in a body', () => {
  const diags = w048(parse(spec, 'w048go.arc'), { impl: { guarded: 'export default async function () {}' } });
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Foreign\.look/);
  assert.match(diags[0].hint ?? '', /on error handler/);
  assert.doesNotMatch(diags[0].hint ?? '', /catch the failure in the body/);
});

test('the node hint still offers the body catch', () => {
  const nodeSpec = spec.replace('language: go', 'language: node');
  const diags = w048(parse(nodeSpec, 'w048node.arc'), {});
  assert.equal(diags.length, 1);
  assert.match(diags[0].hint ?? '', /catch the failure in the body/);
});

test('goUnsupported refuses a remote effect by name', () => {
  const mod = parse(spec, 'w048go.arc');
  const svc = mod.services.find((item) => item.name === 'Api');
  assert.deepEqual(goUnsupported(mod, svc!), ['remote call Foreign.look']);
});

test('goUnsupported refuses an llm capability', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.llm @1',
    '',
    'service Api : http {',
    '  language: go',
    '  uses model: llm',
    '  contract {',
    '    public op ask(q: string) -> string {',
    '      route: "POST /v1/ask"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const mod = parse(source, 'ask.arc');
  assert.deepEqual(goUnsupported(mod, mod.services[0]), ['llm']);
});
