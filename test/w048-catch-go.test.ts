// B224: the Go half of W048 is not a scanner but a refusal. The Go kit has no
// remote method (src/emit/arcodio.ts carries KV and Queue only), so a Go body
// cannot call an external service at all — the build refuses the effect by
// name, and W048 must stop offering "catch the failure in the body" as the way
// out. The python and node halves keep reading bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleNode } from '../src/ast.ts';
import { buildExample } from '../src/build.ts';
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

test('a go service gets no W048: the effect is an A134 error instead', () => {
  const diags = w048(parse(spec, 'w048go.arc'), { impl: { guarded: 'export default async function () {}' } });
  assert.deepEqual(diags, []);
  const errors = check(parse(spec, 'w048go.arc'), {}).filter((item) => item.code === 'A134');
  assert.match(errors[0].message, /remote call Foreign\.look/);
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

// The refusal is only useful if the build says it: a Go module whose op names
// another service must fail with the effect and the way out, not build a
// handler that skips the call.
const foreignSpec = [
  'module m @0.1.0 {}',
  '',
  'external service Foreign : http {',
  '  contract {',
  '    op look(id: string) -> { status: int } {',
  '      route: "POST /v1/look"',
  '    }',
  '  }',
  '}',
  '',
  'service Api : http {',
  '  language: go',
  '  contract {',
  '    public op guarded(id: string) -> { status: int } {',
  '      route: "POST /v1/guarded"',
  '      effects: Foreign.look',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

test('A134: check names a refused go feature before a build starts', () => {
  const mod = parse(spec, 'w048go.arc');
  const diags = check(mod, {}).filter((item) => item.code === 'A134');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].path, 'services.Api');
  assert.match(diags[0].message, /Go kit does not carry remote call Foreign\.look/);
  // No slice would add a network call half-way: the hint says so.
  assert.doesNotMatch(diags[0].hint ?? '', /next Go slice/);
  assert.match(diags[0].hint ?? '', /carries no remote call and no llm/);
});

test('A134: an llm-bound go service is named at check time', () => {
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
  const diags = check(parse(source, 'ask.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags.map((item) => item.message), ['service Api is language: go, but the Go kit does not carry llm yet']);
});

test('A134: a sql store is left to the build, which knows the dialect', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    '',
    'service Api : http {',
    '  language: go',
    '  uses store: sql',
    '  contract {',
    '    public op read(key: string) -> string {',
    '      route: "GET /v1/:key"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'sql.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags, []);
});

test('the build refuses a go remote effect and names the escape', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-remote-'));
  try {
    const mod = parse(foreignSpec, 'main.arc');
    await assert.rejects(
      () => buildExample(mod, dir, { reference: true, implDir: null }),
      (error: Error) => {
        assert.match(error.message, /does not carry remote call Foreign\.look/);
        assert.match(error.message, /keep the service in node/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
