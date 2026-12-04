// B223: the go and python kits carry no identity. Their handlers read the
// parameters and call the body, so `auth op`, `roles:` and `owner:` would
// build a service that answers everyone while the model says otherwise.
// check refuses the clause by name instead of shipping a guard that is not
// there (the Node runtime checks identity before the body, B216).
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

test('a go service with auth op is refused by A133', () => {
  const diags = a133('go');
  assert.equal(diags.length, 1, JSON.stringify(check(parse(spec('go'), 'm.arc')).map((d) => d.code)));
  assert.match(diags[0].message, /language: go/);
  assert.match(diags[0].message, /carries no identity/);
});

test('a python service with auth op is refused by A133', () => {
  const diags = a133('python');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /language: python/);
});

test('a node service keeps the guarded operation', () => {
  assert.deepEqual(a133('node'), []);
});

test('roles and owner are refused the same way, and a plain op stays legal', () => {
  const withRoles = spec('go').replace('auth op create(title: string) -> string {', 'op create(title: string) -> string {' + String.fromCharCode(10) + '      roles: admin');
  assert.equal(check(parse(withRoles, 'm.arc')).filter((diag) => diag.code === 'A133').length, 1);
  const plain = spec('go').replace('auth op create(title: string) -> string {', 'public op create(title: string) -> string {');
  assert.deepEqual(check(parse(plain, 'm.arc')).filter((diag) => diag.code === 'A133'), [], 'an unguarded op is fine in a kit');
});