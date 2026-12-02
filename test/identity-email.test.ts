import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

// The actor comes from a verified token; the address in it is the only one a
// service may use for mail it did not receive from the client (issue #94).
const SPEC = [
  'module people @0.1.0 {',
  '}',
  '',
  'use capability arcod.std.identity @1',
  '',
  'type Who = { id: string, name: string, email: string }',
  '',
  'service People : http {',
  '  uses auth: identity',
  '',
  '  effects {',
  '    allow auth.actor, auth.users',
  '  }',
  '',
  '  contract {',
  '    auth op me() -> Who {',
  '      route: "GET /v1/me"',
  '      status: 200',
  '      errors: none',
  '      post: result.id != null',
  '    }',
  '',
  '    auth op everyone() -> list<Who> {',
  '      route: "GET /v1/people"',
  '      status: 200',
  '      errors: none',
  '      post: result != null',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind auth -> keycloak(host: "idp", port: 8080)',
  '}',
].join('\n');

const IMPL = {
  me: [
    'export async function me(input, io) {',
    '  const actor = await io.actor();',
    '  return { result: { id: actor.id, name: actor.name, email: actor.email } };',
    '}',
  ].join('\n'),
  everyone: [
    'export async function everyone(input, io) {',
    '  const users = await io.users();',
    '  return { result: users.map((user) => ({ id: user.id, name: user.name, email: user.email })) };',
    '}',
  ].join('\n'),
};

test('the actor carries the verified email, not a body field', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const withMail = await fetch(svc.base + '/v1/me', {
      headers: { 'x-actor': 'u-ann', 'x-actor-name': 'ann', 'x-actor-email': 'ann@example.com' },
    });
    assert.equal(withMail.status, 200);
    assert.deepEqual(await withMail.json(), { id: 'u-ann', name: 'ann', email: 'ann@example.com' });

    // A token without an address yields an empty string, never a guess.
    const without = await fetch(svc.base + '/v1/me', { headers: { 'x-actor': 'u-bob' } });
    assert.deepEqual(await without.json(), { id: 'u-bob', name: 'u-bob', email: '' });

    const all = await fetch(svc.base + '/v1/people', { headers: { 'x-actor': 'u-ann' } });
    assert.equal(all.status, 200);
    const people = await all.json();
    assert.equal(people.length, 3);
    assert.equal(people[0].email, 'andrey@example.com');
  } finally {
    await svc.stop();
  }
});
