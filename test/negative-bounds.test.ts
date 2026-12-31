// A bound can be negative: temperature, offsets, P&L. The parser folded
// `-5` into a unary expression, so check answered A087 "needs a number" and
// any OpenAPI document with minimum: -5 was adopted into a file that did not
// compile (and `int(min: -5) = -1` could not be written at all).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { adoptOpenapi } from '../src/adopt.ts';
import { startService } from './harness.ts';

function src(spec: string): string {
  return [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op read(' + spec + ') -> { n: int } {',
    '      route: "GET /v1/n"',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

test('negative integer and real bounds are literals check accepts', () => {
  for (const spec of ['n: int(min: -5, max: 5)', 'n: number(min: -0.5, max: 0.5)', 'n: int(max: -1)']) {
    const errors = check(parse(src(spec), 'main.arc')).filter((d) => d.severity === 'error');
    assert.deepEqual(errors.map((d) => d.code), [], spec);
  }
});

test('a negative bound reaches the OpenAPI schema with its sign', () => {
  const doc = emitOpenapi(parse(src('n: int(min: -40, max: 60)'), 'main.arc'));
  const param = (doc.paths as any)['/v1/n'].get.parameters[0];
  assert.deepEqual(param.schema, { type: 'integer', minimum: -40, maximum: 60 });
});

test('a default outside a negative bound is A060 with the negative limit', () => {
  const diags = check(parse('module m @0.1.0 {}\ntype T = { n: int(min: -5) = -6 }', 'x.arc'))
    .filter((d) => d.code === 'A060');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /must be >= -5/);
});

test('the runtime enforces a negative lower bound', async () => {
  const source = [
    'module m @0.1.0 {}',
    'service Temps : http {',
    '  contract {',
    '    public op read(c: int(min: -40, max: 60)) -> { c: int } {',
    '      route: "GET /v1/temps"',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const impl = 'export async function read(input) { return { result: { c: Number(input.c) } }; }';
  const svc = await startService(source, { impl: { read: impl } });
  try {
    const ok = await fetch(svc.base + '/v1/temps?c=-40');
    assert.equal(ok.status, 200);
    const low = await fetch(svc.base + '/v1/temps?c=-41');
    assert.equal(low.status, 400);
    assert.match(await low.text(), /must be >= -40/);
    const high = await fetch(svc.base + '/v1/temps?c=61');
    assert.equal(high.status, 400);
    assert.match(await high.text(), /must be <= 60/);
  } finally {
    await svc.stop();
  }
});

test('adopting a document with negative minimums yields a checking module', () => {
  const out = adoptOpenapi({
    openapi: '3.0.3',
    info: { title: 'Temps', version: '1' },
    paths: {
      '/temps': {
        get: {
          operationId: 'list',
          parameters: [{ name: 'c', in: 'query', schema: { type: 'integer', minimum: -40, maximum: 60 } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  });
  assert.deepEqual(check(parse(out, 'main.arc')).filter((d) => d.severity === 'error'), []);
  assert.match(out, /c: int\(min: -40, max: 60\)\?/);
});
