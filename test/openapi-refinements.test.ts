import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';

// The schema helpers are shared by every route: a call-site refinement of a
// named builtin alias, byte units, an untyped container and a datetime
// default that is not an instant all have to survive the round trip.
test('openapi: alias refinements, byte units, untyped containers and defaults', () => {
  const spec = [
    'module api @0.1.0 {}',
    'type Slug = string',
    'type Slugger = Slug',
    'type LoopA = LoopB',
    'type LoopB = LoopA',
    'type Shape = geometry',
    'type Price = decimal(min: 0.5, max: 9.5)',
    'service Api : http {',
    '  contract {',
    '    public op show(slug: Slug(max: 40), slugger: Slugger(max: 5), loop: LoopA(max: 3), site: url, place: Shape, price: Price, raw: bytes(max: 10kb), size: bytes(max: 2mb), big: bytes(max: 1gb), lookup: map(), tags: list(), at: datetime = "yesterday") -> string { route: "GET /v1/items/:slug" }',
    '    internal op secret() -> string {}',
    '  }',
    '}',
  ].join('\n');
  const doc = emitOpenapi(parse(spec, 'main.arc'));
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
  const params = paths['/v1/items/{slug}']!.get!.parameters as Array<Record<string, unknown>>;
  const byName = Object.fromEntries(params.map((param) => [param.name, param.schema]));
  assert.deepEqual(byName.slug, { $ref: '#/components/schemas/Slug', maxLength: 40 });
  assert.deepEqual(byName.slugger, { $ref: '#/components/schemas/Slugger', maxLength: 5 });
  assert.deepEqual(byName.loop, { $ref: '#/components/schemas/LoopA' }, 'a cycle yields no refinement');
  assert.deepEqual(byName.site, { type: 'string', format: 'uri' });
  assert.deepEqual(byName.price, { $ref: '#/components/schemas/Price' });
  assert.equal((byName.raw as Record<string, unknown>).maxLength, 10240);
  assert.equal((byName.size as Record<string, unknown>).maxLength, 2097152);
  assert.equal((byName.big as Record<string, unknown>).maxLength, 1073741824);
  assert.deepEqual(byName.lookup, { type: 'object', additionalProperties: true });
  assert.deepEqual(byName.tags, { type: 'array', items: {} });
  assert.equal((byName.at as Record<string, unknown>).default, 'yesterday');
  const schemas = (doc.components as Record<string, Record<string, unknown>>).schemas;
  assert.deepEqual(schemas.Shape, { type: 'string', 'x-arcod-geometry': 'wkt-or-geojson' });
  assert.deepEqual(schemas.Price, { type: 'number', format: 'decimal', minimum: 0.5, maximum: 9.5 });
  assert.equal(Object.keys(paths).includes('/v1/items/{slug}'), true);
  assert.equal(Object.keys(paths).includes('/secret'), false, 'an internal op is not published');
});

// An example may pass a duration literal and more positional values than the
// operation declares; both still land in the example body.
test('openapi: examples keep duration literals and name extra positional args', () => {
  const spec = [
    'module ex @0.1.0 {}',
    'service Api : http {',
    '  contract {',
    '    public op set(ttl: int, label: string) -> string { route: "POST /v1/set" }',
    '  }',
    '  examples {',
    '    example short {',
    '      when { let a = set(10ms, "hi") }',
    '    }',
    '    example nameless {',
    '      when { let a = set(1, "x", 2) }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const doc = emitOpenapi(parse(spec, 'main.arc'));
  const examples = ((doc.paths as Record<string, Record<string, Record<string, unknown>>>)['/v1/set']!.post!.examples);
  assert.deepEqual((examples as Record<string, Record<string, unknown>>).short!.value, { ttl: '10ms', label: 'hi' });
  assert.deepEqual((examples as Record<string, Record<string, unknown>>).nameless!.value, { ttl: 1, label: 'x', arg2: 2 });
});

// A declared file answer publishes the media type, the binary schema and the
// download name, so a generated client can read the attachment header.
test('openapi: a file clause becomes a binary response with a disposition header', () => {
  const spec = [
    'module fileapi @0.1.0 {}',
    'service Files : http {',
    '  contract {',
    '    public op report(id: string) -> bytes {',
    '      route: "GET /v1/report/:id"',
    '      file: "text/csv", "report.csv"',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const doc = emitOpenapi(parse(spec, 'main.arc'));
  const response = ((doc.paths as Record<string, Record<string, Record<string, unknown>>>)['/v1/report/{id}']!.get!.responses as Record<string, Record<string, unknown>>)['200']!;
  const content = response.content as Record<string, Record<string, unknown>>;
  assert.deepEqual(content['text/csv']!.schema, { type: 'string', format: 'binary' });
  const disposition = (response.headers as Record<string, Record<string, unknown>>)['content-disposition']!;
  assert.match(String(disposition.description), /attachment; filename="report\.csv"/);
});

// A document that cannot say which service it describes is an error, and two
// services that claim the same route must not silently overwrite each other.
test('openapi: missing services and duplicate routes are refused', () => {
  const two = [
    'module dup @0.1.0 {}',
    'service A : http { contract { public op a() -> string { route: "GET /v1/x" } } }',
    'service B : http { contract { public op b() -> string { route: "GET /v1/x" } } }',
  ].join('\n');
  assert.throws(() => emitOpenapi(parse(two, 'main.arc')), /declared by both A\.a and B\.b/);
  const one = emitOpenapi(parse(two, 'main.arc'), { service: 'B' });
  assert.deepEqual(Object.keys(one.paths as Record<string, unknown>), ['/v1/x']);
  assert.throws(() => emitOpenapi(parse(two, 'main.arc'), { service: 'C' }), /no service named C/);
  const external = parse('module ext @0.1.0 {}\nexternal service Api : http { contract { public op a() -> string { route: "GET /v1/a" } } }\n', 'main.arc');
  assert.throws(() => emitOpenapi(external), /no service to emit OpenAPI for/);
});
