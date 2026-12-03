// B212: a module's own error had nowhere to declare its http status, so
// 'errors: InvalidCredentials' answered 500 with the right body. The word
// after the name carries it: error InvalidCredentials status 401.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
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


// B212 parity: the go and python kits carry the same table, so a client
// cannot tell which language generated the service from the status alone.
const kitSpec = (language: string) => [
  'module m @0.1.0 {}',
  'error InvalidCredentials status 401',
  'service Auth : http {',
  '  language: ' + language,
  '  contract {',
  '    public op login(user: string, password: string) -> string {',
  '      route: "POST /v1/login"',
  '      errors: InvalidCredentials',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

test('the go kit answers the declared status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-error-go-'));
  try {
    const built = await buildExample(parse(kitSpec('go'), 'main.arc'), dir, {});
    const source = await readFile(join(built.dir, 'service', 'main.go'), 'utf8');
    assert.match(source, /Status: 401, Message: "InvalidCredentials"/, 'the declaration wins over the 500 fallback');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the python kit answers the declared status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-error-py-'));
  try {
    const built = await buildExample(parse(kitSpec('python'), 'main.arc'), dir, {});
    const source = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
    assert.match(source, /"InvalidCredentials": 401,/, 'the status is in ERROR_STATUS');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('the openapi document publishes the declared status', async () => {
  const { emitOpenapi } = await import('../src/emit/openapi.ts');
  const doc = emitOpenapi(parse(spec, 'main.arc')) as any;
  const path = doc.paths['/v1/login'].post;
  assert.ok(path.responses['401'], 'the error answers 401 in the contract: ' + Object.keys(path.responses).join(','));
  assert.ok(path.responses['423'], 'a second declared status lands on its own code');
});
// B212 slice 4: graphql and grpc read the same declaration, and an example that
// attaches an error lands on the declared code in the openapi document.
test('graphql and grpc publish the declared status', async () => {
  const { graphqlSchema } = await import('../src/emit/graphql.ts');
  const { grpcProto } = await import('../src/emit/grpc.ts');
  const mod = parse(spec, 'main.arc');
  const schema = graphqlSchema(mod);
  assert.match(schema, /InvalidCredentials \(401\)/, 'the field description carries the declared number');
  assert.match(schema, /Locked \(423\)/);
  assert.match(schema, /NoStatus \(500\)/, 'a bare name keeps the fallback');
  const proto = grpcProto(mod);
  assert.match(proto, /InvalidCredentials \(UNAUTHENTICATED\)/);
  assert.match(proto, /Locked \(FAILED_PRECONDITION\)/);
});

test('an api example attaches the error to its declared status', async () => {
  const { emitOpenapi } = await import('../src/emit/openapi.ts');
  const src = [
    'module m @0.1.0 {}',
    'error InvalidCredentials status 401',
    'service Auth : http {',
    '  contract {',
    '    public op login(user: string) -> string {',
      '      route: "POST /v1/login"',
    '      errors: InvalidCredentials',
    '    }',
    '  }',
    '  examples {',
    '    example wrong {',
    '      when {',
        '        let e = login("ann")',
    '      }',
    '      then {',
    '        e is InvalidCredentials',
    '      }',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const doc = emitOpenapi(parse(src, 'main.arc')) as any;
  const responses = doc.paths['/v1/login'].post.responses;
  assert.ok(responses['401'], 'the declared status is a response: ' + Object.keys(responses).join(','));
  assert.equal(responses['401'].content['application/json'].examples.wrong.value.error, 'InvalidCredentials');
});
