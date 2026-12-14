// B223/B305: the python kit carries no identity. Its handlers read the
// parameters and call the body, so `auth op`, `roles:` and `owner:` would
// build a service that answers everyone while the model says otherwise.
// check refuses the clause by name instead of shipping a guard that is not
// there (the Node and Go runtimes check identity before the body, B216/B305).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const spec = (language: string) => [
  'module m @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.identity @1',
  'error Unauthorized',
  'service Shop : http {',
  '  uses store: kv',
  '  uses auth: identity',
  '  language: ' + language,
  '  contract {',
  '    auth op create(title: string) -> string {',
  '      route: "POST /v1/shop"',
  '      effects: store.set, auth.actor',
  '      errors: Unauthorized',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "redis", port: 6379)',
  '  bind auth -> keycloak(host: "idp", port: 8080)',
  '}',
].join(String.fromCharCode(10));

function a133(language: string) {
  return check(parse(spec(language), 'm.arc')).filter((diag) => diag.code === 'A133');
}

test('a go service with auth op keeps the guarded operation', () => {
  assert.deepEqual(a133('go'), []);
});

test('a python service with auth op is refused by A133', () => {
  const diags = a133('python');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /language: python/);
});

test('a node service keeps the guarded operation', () => {
  assert.deepEqual(a133('node'), []);
});

test('python refuses roles and owner the same way, and a plain op stays legal', () => {
  const withRoles = spec('go').replace('auth op create(title: string) -> string {', 'op create(title: string) -> string {' + String.fromCharCode(10) + '      roles: admin');
  assert.deepEqual(check(parse(withRoles, 'm.arc')).filter((diag) => diag.code === 'A133'), []);
  const pyRoles = withRoles.replace('language: go', 'language: python');
  assert.equal(check(parse(pyRoles, 'm.arc')).filter((diag) => diag.code === 'A133').length, 1);
  const ownerGo = spec('go').replace('errors: Unauthorized', 'errors: Unauthorized' + String.fromCharCode(10) + '      owner: title');
  assert.deepEqual(check(parse(ownerGo, 'm.arc')).filter((diag) => diag.code === 'A133'), []);
  const plain = spec('go').replace('auth op create(title: string) -> string {', 'public op create(title: string) -> string {');
  assert.deepEqual(check(parse(plain, 'm.arc')).filter((diag) => diag.code === 'A133'), [], 'an unguarded op is fine in a kit');
});