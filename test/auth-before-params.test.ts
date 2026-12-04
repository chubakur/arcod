// B216: who is asking comes before what they sent. A generated Node service
// used to read and validate the body first, so an anonymous caller learned
// the schema from a 400 that named the first missing parameter; with the
// identity guard first both an empty and a full body answer the same 401.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService, as } from './harness.ts';

const SPEC = [
  'module catalog @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.identity @1',
  'error Unauthorized',
  'service Catalog : http {',
  '  uses store: kv',
  '  uses auth: identity',
  '  effects {',
  '    allow store.set, auth.actor',
  '  }',
  '  contract {',
  '    auth op create(title: string, price: int) -> string {',
  '      route: "POST /v1/products"',
  '      effects: store.set, auth.actor',
  '      errors: Unauthorized',
  '      post: result != null',
  '      on error Unauthorized: title != null',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "redis", port: 6379)',
  '  bind auth -> keycloak(host: "idp", port: 8080)',
  '}',
].join(String.fromCharCode(10));

const BODY = [
  'export async function create(input, io) {',
  '  const actor = await io.actor();',
  '  await io.set("p:" + String(input.title), { title: input.title, price: input.price, owner: actor.id });',
  '  return { result: String(input.title) };',
  '}',
].join(String.fromCharCode(10));

test('an anonymous caller gets 401 before the body is read', async () => {
  const svc = await startService(SPEC, { impl: { create: BODY } });
  try {
    const empty = await fetch(svc.base + '/v1/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(empty.status, 401, 'an empty body is not validated for an anonymous caller');
    const emptyText = await empty.text();
    assert.doesNotMatch(emptyText, /title|price/, 'the answer names no parameter: ' + emptyText);

    const full = await fetch(svc.base + '/v1/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'book', price: 10 }),
    });
    assert.equal(full.status, 401, 'a full body is refused the same way');
    assert.equal(await full.text(), emptyText, 'the body shape makes no difference to an anonymous caller');
  } finally {
    await svc.stop();
  }
});

test('an authenticated caller still gets 400 and 201', async () => {
  const svc = await startService(SPEC, { impl: { create: BODY } });
  try {
    const missing = await fetch(svc.base + '/v1/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...as('alice') },
      body: '{}',
    });
    assert.equal(missing.status, 400, 'a missing parameter is Invalid once the caller is known');
    assert.match(await missing.text(), /title/, 'the schema is only named to a caller who may send it');

    const created = await fetch(svc.base + '/v1/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...as('alice') },
      body: JSON.stringify({ title: 'book', price: 10 }),
    });
    assert.equal(created.status, 201, 'a valid body still creates');
    assert.equal(await created.text(), 'book');
  } finally {
    await svc.stop();
  }
});

test('a malformed body is 401 for an anonymous caller, not 400', async () => {
  const svc = await startService(SPEC, { impl: { create: BODY } });
  try {
    const broken = await fetch(svc.base + '/v1/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(broken.status, 401, 'the parser never sees an anonymous body');
  } finally {
    await svc.stop();
  }
});