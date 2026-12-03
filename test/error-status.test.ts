// B212: a module's own error had nowhere to declare its http status, so
// 'errors: InvalidCredentials' answered 500 with the right body. The word
// after the name carries it: error InvalidCredentials status 401.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { formatSource } from '../src/fmt.ts';
import { startService } from './harness.ts';

const spec = [
  'module m @0.1.0 {}',
  'error InvalidCredentials status 401',
  'error Locked status 423 { until: string }',
  'error NoStatus',
  'service Auth : http {',
  '  contract {',
  '    public op login(user: string, password: string) -> string {',
  '      route: "POST /v1/login"',
  '      errors: InvalidCredentials, Locked, NoStatus',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const body = [
  'export async function login(input, io) {',
  "  if (input.password === 'locked') return { error: 'Locked', until: '2027-01-01' };",
  "  if (input.password === 'blank') return { error: 'NoStatus' };",
  "  if (input.password !== 'secret') return { error: 'InvalidCredentials' };",
  '  return { result: input.user };',
  '}',
].join(String.fromCharCode(10));

test('the status is parsed, formatted and kept on the declaration', () => {
  const mod = parse(spec, 'main.arc');
  const byName = Object.fromEntries(mod.errors.map((decl) => [decl.name, decl.status]));
  assert.equal(byName.InvalidCredentials, 401);
  assert.equal(byName.Locked, 423);
  assert.equal(byName.NoStatus, null);

  const printed = formatSource(spec, 'main.arc');
  assert.match(printed, /error InvalidCredentials status 401/);
  assert.match(printed, /error Locked status 423 \{/);
  const again = parse(printed, 'main.arc');
  assert.deepEqual(again.errors.map((decl) => decl.status), [401, 423, null], 'fmt round-trips the status');
});

test('a status outside 400..599 is refused', () => {
  assert.throws(() => parse('module m @0.1.0 {}\nerror Weird status 200\n', 'main.arc'), /error status/);
  assert.throws(() => parse('module m @0.1.0 {}\nerror Weird status 99\n', 'main.arc'), /error status/);
});

test('a declared status is the answer, a bare name keeps 500', async () => {
  const svc = await startService(spec, { impl: { login: body } });
  const post = (payload: unknown) => fetch(svc.base + '/v1/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  try {
    const wrong = await post({ user: 'ann', password: 'nope' });
    assert.equal(wrong.status, 401, 'the declared status replaced the 500');
    assert.equal((await wrong.json()).error, 'InvalidCredentials');

    const locked = await post({ user: 'ann', password: 'locked' });
    assert.equal(locked.status, 423);

    const bare = await post({ user: 'ann', password: 'blank' });
    assert.equal(bare.status, 500, 'a name without a status stays what it was');

    const ok = await post({ user: 'ann', password: 'secret' });
    assert.equal(ok.status, 201);
  } finally {
    await svc.stop();
  }
});
