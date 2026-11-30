// B128 — a bound written on the use site of an alias is in the contract, not
// dropped. OpenAPI 3.1 is JSON Schema 2020-12, which applies keywords beside
// $ref, so `Slug(max: 40)` publishes `{$ref: Slug, maxLength: 40}`: the
// component keeps its name, the call site narrows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';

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
