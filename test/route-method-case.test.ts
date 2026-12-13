// A070 looks the method up case-insensitively, so `route: "post /v1/x"` is a
// legal spec. The generated router compares the request method against ROUTES
// verbatim, so the written casing reached matchRoute as "post" and every
// request answered 404 — a spec that passed check, built, and served nothing.
// The remote client and the OpenAPI document already uppercase the method.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

const SPEC = [
  'module routecase @0.1.0 {',
  '}',
  '',
  'service Ping : http {',
  '  contract {',
  '    public op poke() -> { ok: bool } {',
  '      route: "post /v1/poke"',
  '      post: result != null',
  '    }',
  '',
  '    public op peek() -> { ok: bool } {',
  '      route: "Get /v1/peek"',
  '      post: result != null',
  '    }',
  '',
  '    public op item(id: string) -> { ok: bool } {',
  '      route: "GET /v1/items/:id"',
  '      post: result != null',
  '    }',
  '  }',
  '}',
].join('\n');

const IMPL = {
  poke: 'export async function poke() {\n  return { result: { ok: true } };\n}',
  peek: 'export async function peek() {\n  return { result: { ok: true } };\n}',
  item: 'export async function item(input) {\n  return { result: { ok: input.id === "a b" } };\n}',
};

test('a lowercase route method still reaches its operation', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const posted = await fetch(svc.base + '/v1/poke', { method: 'POST' });
    assert.equal(posted.status, 201, 'the declared "post" answers a POST with a created result');
    assert.deepEqual(await posted.json(), { ok: true });

    const peeked = await fetch(svc.base + '/v1/peek', { method: 'GET' });
    assert.equal(peeked.status, 200, 'the declared "Get" answers a GET');

    // The casing is normalized, not loosened: the other method is refused.
    // B326: the path exists, so the answer is 405 with Allow, not 404.
    const wrong = await fetch(svc.base + '/v1/poke', { method: 'GET' });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), 'POST');
  } finally {
    await svc.stop();
  }
});

test('a HEAD probe is answered by the GET route without a body', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    // RFC 9110: HEAD is the GET response minus the body; Node drops the body of
    // a HEAD reply itself. Health checks and `curl -I` used to get 404 here.
    const head = await fetch(svc.base + '/v1/peek', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '', 'HEAD carries no body');

    // A route that exists only as POST does not answer HEAD, but the path
    // exists: B326 answers 405 with Allow rather than a 404.
    const missing = await fetch(svc.base + '/v1/poke', { method: 'HEAD' });
    assert.equal(missing.status, 405);
    assert.equal(missing.headers.get('allow'), 'POST');
  } finally {
    await svc.stop();
  }
});

test('a malformed percent escape is a 404, not a 500', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    // decodeURIComponent throws URIError on "%zz"; the throw used to leave the
    // matcher and be caught as a server fault, so a typo in a URL counted as a
    // 5xx in the metrics.
    const broken = await fetch(svc.base + '/v1/items/%zz');
    assert.equal(broken.status, 404);

    const decoded = await fetch(svc.base + '/v1/items/a%20b');
    assert.equal(decoded.status, 200, 'a valid escape still matches, decoded');
    assert.deepEqual(await decoded.json(), { ok: true });

    const alive = await fetch(svc.base + '/v1/peek');
    assert.equal(alive.status, 200, 'the service keeps serving after the bad path');
  } finally {
    await svc.stop();
  }
});
