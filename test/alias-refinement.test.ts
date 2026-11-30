// B128 — a bound written on the use site of an alias is in the contract, not
// dropped. OpenAPI 3.1 is JSON Schema 2020-12, which applies keywords beside
// $ref, so `Slug(max: 40)` publishes `{$ref: Slug, maxLength: 40}`: the
// component keeps its name, the call site narrows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { MYSQL, POSTGRES } from '../src/dialects.ts';
import { migrationPlan } from '../src/migrate.ts';
import { graphqlSchema } from '../src/emit/graphql.ts';
import { grpcProto } from '../src/emit/grpc.ts';
import { startService } from './harness.ts';

// A bound that lives only in the OpenAPI document is half a contract: the
// database still accepts the 41st character. The same resolver feeds the DDL,
// so the column width is the bound written in the spec.
test('a length bound is the SQL column width, in both dialects', () => {
  const spec = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Slug = string',
    'type Account = { id: uuid, slug: Slug, short: Slug(max: 12), wide: Slug(max: 20000) }',
    'service Api : http {',
    '  uses store: sql',
    '  rules { unique Account.slug }',
    '  contract { public op create(slug: Slug) -> Account { route: "POST /v1/accounts" } }',
    '}',
    'environment prod { bind store -> postgres }',
  ].join('\n');
  const mod = parse(spec, 'alias.arc');
  const svc = mod.services[0];
  const ddl = (dialect: typeof MYSQL) => migrationPlan(mod, svc, { dialect }).migrations.map((m) => m.up).join('\n');
  const mysql = ddl(MYSQL);
  assert.match(mysql, /`short` VARCHAR\(12\)/);
  assert.match(mysql, /`slug` VARCHAR\(191\)/, 'a unique string is an index key');
  assert.match(mysql, /`wide` TEXT/, 'a bound past VARCHAR stays TEXT and the runtime enforces it');
  const pg = ddl(POSTGRES);
  assert.match(pg, /"short" VARCHAR\(12\)/);
  assert.match(pg, /"wide" VARCHAR\(20000\)/);
});

// GraphQL and proto3 have no maxLength keyword, so the refinement travels as a
// note beside the field: dropping it from these two emitters made the limit a
// REST-only promise.
test('graphql and proto carry the bound beside the field', () => {
  const spec = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Slug = string',
    'type Account = { id: uuid, short: Slug(max: 12), count: int(max: 5) }',
    'service Api : http {',
    '  uses store: sql',
    '  contract { public op create(short: Slug) -> Account { route: "POST /v1/accounts" } }',
    '}',
    'environment prod { bind store -> postgres }',
  ].join('\n');
  const mod = parse(spec, 'alias.arc');
  const gql = graphqlSchema(mod);
  assert.match(gql, /# up to 12 characters\n  short: String!/);
  assert.match(gql, /# at most 5\n  count: Int!/);
  const proto = grpcProto(mod);
  assert.match(proto, /\/\/ up to 12 characters\n  string short = /);
  assert.match(proto, /\/\/ at most 5\n  int64 count = /);
});

function doc(body: string): any {
  const spec = 'module m @0.1.0 {\n}\n\n' + body + '\n';
  return emitOpenapi(parse(spec, 'alias.arc'));
}

function withService(types: string, returned: string): string {
  return types + [
    'service Api : http {',
    '  contract {',
    '    public op read() -> ' + returned + ' {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

test('a refinement on an alias travels beside $ref', () => {
  const schemas = doc(withService(
    'type Slug = string\ntype Code = Slug\n' +
    'type Account = { slug: Slug, short: Slug(max: 12), code: Code(min: 2) }',
    'Account',
  )).components.schemas;
  const account = schemas.Account;
  assert.deepEqual(account.properties.slug, { $ref: '#/components/schemas/Slug' }, 'no bound, no sibling');
  assert.deepEqual(account.properties.short, { $ref: '#/components/schemas/Slug', maxLength: 12 });
  assert.deepEqual(account.properties.code, { $ref: '#/components/schemas/Code', minLength: 2 }, 'a chain still names its own declaration');
});

test('the component itself keeps the declaration body', () => {
  const schemas = doc(withService(
    'type Slug = string\ntype Code = Slug\ntype Account = { slug: Slug }',
    'Account',
  )).components.schemas;
  assert.deepEqual(schemas.Slug, { type: 'string' }, 'a call-site bound does not rewrite the component');
  assert.deepEqual(schemas.Code, { $ref: '#/components/schemas/Slug' });
});

test('a record alias publishes no sibling: nothing to refine', () => {
  const schemas = doc(withService(
    'type Item = { id: uuid }\ntype Box = { item: Item }\ntype Page = { items: list<Item> }',
    'Page',
  )).components.schemas;
  assert.deepEqual(schemas.Page.properties.items, { type: 'array', items: { $ref: '#/components/schemas/Item' } });
  assert.deepEqual(schemas.Box.properties.item, { $ref: '#/components/schemas/Item' });
});

test('a format refinement reaches the use site too', () => {
  const schemas = doc(withService(
    'type Text = string\ntype Contact = { mail: Text(format: email) }',
    'Contact',
  )).components.schemas;
  assert.deepEqual(schemas.Contact.properties.mail, { $ref: '#/components/schemas/Text', format: 'email' });
});

// The same refinement is a runtime fact, not only a schema one: the boundary
// reads lengthBoundsOf/boundsOf, so a use-site bound narrows what the service
// accepts and never widens what the declaration already refused.
const runtimeSource = [
  'module m @0.1.0 {',
  '}',
  '',
  'type Slug = string(max: 40)',
  'type Count = int(max: 100)',
  'type Account = { slug: Slug, page: Count }',
  '',
  'service Api : http {',
  '  contract {',
  '    public op read(name: Slug(max: 12), page: Count(max: 5)) -> Account {',
  '      route: "GET /v1/read"',
  '    }',
  '  }',
  '}',
].join('\n');

test('a use-site bound that contradicts the declaration admits nothing (A090)', () => {
  const a090 = (body: string) => check(parse('module m @0.1.0 {\n}\n' + body, 'x.arc')).filter((item) => item.code === 'A090');
  const tight = a090('type Slug = string(max: 40)\ntype Account = { slug: Slug(min: 50) }');
  assert.equal(tight.length, 1);
  assert.equal(tight[0].severity, 'error');
  assert.match(tight[0].message, /admits no value/);
  const range = a090('type Count = int(max: 100)\ntype Page = { size: Count(min: 200) }');
  assert.equal(range.length, 1);
  assert.match(range[0].message, /admits no value/);
  assert.deepEqual(a090('type Slug = string(max: 40)\ntype Account = { slug: Slug(min: 2, max: 30) }'), []);
});

test('the runtime narrows a use-site bound and keeps the declaration bound', async () => {
  assert.deepEqual(check(parse(runtimeSource, 'main.arc')).filter((item) => item.severity === 'error'), []);
  const svc = await startService(runtimeSource, { impl: { read: 'export async function read(input) { return { result: { slug: input.name, page: input.page } }; }' } });
  try {
    const ok = await fetch(svc.base + '/v1/read?name=abcdefghijkl&page=3');
    assert.equal(ok.status, 200, 'twelve characters and three are inside both bounds');
    const long = await fetch(svc.base + '/v1/read?name=abcdefghijklm&page=3');
    assert.equal(long.status, 400, 'thirteen characters exceed the use-site maximum');
    assert.match(await long.text(), /12/);
    const big = await fetch(svc.base + '/v1/read?name=abc&page=9');
    assert.equal(big.status, 400, 'nine exceeds the use-site maximum of five');
    assert.match(await big.text(), /5/);
    const huge = await fetch(svc.base + '/v1/read?name=abc&page=900');
    assert.equal(huge.status, 400, 'the declaration still refuses past 100');
  } finally {
    await svc.stop();
  }
});
