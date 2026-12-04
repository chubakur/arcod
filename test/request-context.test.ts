// B207 slice 1: a body routes by the request itself — method, path, query and
// headers — not only by declared parameters. An API gateway reads X-Api-Key and
// forwards the path; a job has no request, so request() is null there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { mockHttp, startService } from './harness.ts';

const spec = [
  'module gw @0.1.0 {}',
  'service Gateway : http {',
  '  contract {',
  '    public op look() -> { method: string, path: string, key: string, source: string } {',
      '      route: "POST /v1/look"' ,
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const body = [
  'export async function look(input, io) {',
  '  const r = request();',
  '  return { result: { method: r.method, path: r.path, key: r.headers["x-api-key"] || "", source: r.query.source || "" } };',
  '}',
].join(String.fromCharCode(10));

test('request() carries method, path, query and headers', async () => {
  const svc = await startService(spec, { impl: { look: body } });
  try {
    const answer = await fetch(svc.base + '/v1/look?source=web', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k-1' },
      body: '{}',
    });
    const seen = await answer.json();
    assert.equal(seen.method, 'POST');
    assert.equal(seen.path, '/v1/look');
    assert.equal(seen.key, 'k-1', 'a header the contract never declared still reaches the body');
    assert.equal(seen.source, 'web', 'the query string is a map on request()');
  } finally {
    await svc.stop();
  }
});

test('only the HTTP entry installs a request, so a job sees null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-request-source-'));
  try {
    const built = await buildExample(parse(spec, 'main.arc'), dir, {});
    const source = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.match(source, /function request\(\)/, 'the runtime owns the helper');
    assert.match(source, /request: requestSnapshot\(req\)/, 'the server snapshots the request');
    const entries = source.split(String.fromCharCode(10)).filter((line) => line.includes('requestSnapshot(req)'));
    assert.ok(entries.length >= 1, 'the server snapshots the request');
    assert.ok(entries.some((line) => line.includes('requestCtx.run')), 'the served request installs the snapshot');
    assert.equal(source.split('request: requestSnapshot(req)').length - 1, 1, 'no other entry point installs one');
    assert.match(source, /ctx && ctx.request \? ctx.request : null/, 'a context without a request answers null');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check stays quiet about request()', () => {
  const named = check(parse(spec, 'main.arc')).filter((item) => /request/.test(item.message));
  assert.deepEqual(named, [], 'a bare request() is not an undeclared effect');
});

// B207 slice 2: `ANY /gateway/*` answers every method and hands the rest of
// the path to the body, and an exact route still wins over the wildcard.
const wildSpec = [
  'module gw @0.1.0 {}',
  'service Gateway : http {',
  '  contract {',
  '    public op forward() -> { method: string, path: string, suffix: string } {',
      '      route: "ANY /gateway/*"',
  '    }',
  '    public op ping() -> string {',
      '      route: "GET /gateway/ping"',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const wildBody = [
  'export async function forward(input, io) {',
  '  const r = request();',
  '  return { result: { method: r.method, path: r.path, suffix: r.suffix } };',
  '}',
  'export async function ping() { return { result: "pong" }; }',
].join(String.fromCharCode(10));

test('ANY /gateway/* answers every method and keeps the suffix', async () => {
  const svc = await startService(wildSpec, { impl: { forward: wildBody, ping: 'export async function ping() { return { result: "pong" }; }' } });
  try {
    const posted = await fetch(svc.base + '/gateway/orders/7', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const seen = await posted.json();
    assert.equal(seen.method, 'POST');
    assert.equal(seen.path, '/gateway/orders/7', 'the whole path stays on request().path');
    assert.equal(seen.suffix, '/orders/7', 'the wildcard leaves the rest for the body');
    const got = await fetch(svc.base + '/gateway/x');
    assert.equal((await got.json()).method, 'GET');
    const exact = await fetch(svc.base + '/gateway/ping');
    assert.equal(await exact.text(), 'pong', 'an exact route wins over the wildcard');
    const missing = await fetch(svc.base + '/elsewhere/x');
    assert.equal(missing.status, 404);
  } finally {
    await svc.stop();
  }
});

test('check accepts ANY and a wildcard path', () => {
  const errors = check(parse(wildSpec, 'main.arc')).filter((item) => item.severity === 'error');
  assert.deepEqual(errors, []);
});

// B207: the wildcard is a Node-router feature; a Go or Python service would
// emit a literal pattern that never matches, so check names the runtime.
test('a wildcard route in a kit service is A129', () => {
  const goSpec = wildSpec.replace('service Gateway : http {', 'service Gateway : http {' + String.fromCharCode(10) + '  language: go');
  const diags = check(parse(goSpec, 'main.arc')).filter((item) => item.code === 'A129');
  assert.equal(diags.length, 1, 'only the wildcard is refused; an exact route stays legal');
  assert.match(diags[0].message, /language: go/);
  assert.deepEqual(check(parse(wildSpec, 'main.arc')).filter((item) => item.code === 'A129'), [], 'a node service keeps it');
});

test('the body prompt names request() where a wildcard route needs it', async () => {
  const { buildPrompts } = await import('../src/prompts.ts');
  const set: any = buildPrompts(parse(wildSpec, 'main.arc'), { format: 'full' });
  const forward = set.tasks.find((item: any) => item.op === 'forward');
  assert.ok(forward, 'task forward exists');
  assert.match(forward.prompt, /request\(\) -> \{ method, path, suffix, query, headers \}/);
  const plain = buildPrompts(parse(spec, 'main.arc'), { format: 'full' }) as any;
  const look = plain.tasks.find((item: any) => item.op === 'look');
  assert.doesNotMatch(look.prompt, /request\(\)/, 'an exact route keeps the prompt unchanged');
});

// B207 slice 5: the shipped gateway demo, driven the way a caller drives it.
// A fake upstream stands in for the host the bind names: the key is checked
// before it, the quota refuses the third request without reaching it, and a
// paid request arrives with the method, the suffix and the payload intact.
test('the gateway demo answers 401, forwards, then refuses the quota', async () => {
  const top = new URL('..', import.meta.url);
  const source = await readFile(new URL('examples/gateway/main.arc', top), 'utf8');
  const body = await readFile(new URL('examples/gateway/impl/forward.mjs', top), 'utf8');
  const api = await mockHttp((req) =>
    req.url === '/boom' ? { status: 502, body: { error: 'upstream down' } } : { status: 200, body: { seen: req.method + ' ' + req.url, got: req.body } },
  );
  const svc = await startService(source, { impl: { forward: body }, env: { UPSTREAM_URL: api.base } });
  try {
    const denied = await fetch(svc.base + '/gateway/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: '{"orderId":7}' }),
    });
    assert.equal(denied.status, 401, 'the key is checked before the upstream');
    assert.equal((await denied.json()).error, 'Unauthorized');
    assert.equal(api.requests.length, 0, 'nothing left the service without a key');

    const paid = await fetch(svc.base + '/gateway/orders/7', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k-live' },
      body: JSON.stringify({ payload: '{"orderId":7}' }),
    });
    assert.equal(paid.status, 200, 'a wildcard relay answers 200, not a write 201');
    const receipt = await paid.json();
    assert.equal(receipt.status, 200, JSON.stringify(receipt));
    const call = api.requests.find((item) => item.url === '/orders/7');
    assert.ok(call, 'the suffix of the wildcard is the upstream path: ' + JSON.stringify(api.requests));
    assert.equal(call.method, 'POST');
    assert.equal(call.body, '{"orderId":7}', 'the payload reaches the upstream verbatim');
    assert.ok(receipt.body.includes('orders/7'), 'the upstream answer is returned unchanged: ' + receipt.body);

    const again = await fetch(svc.base + '/gateway/orders/8', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k-live' }, body: '{}' });
    assert.equal(again.status, 200, 'the second paid request still goes through');
    const before = api.requests.length;
    const refused = await fetch(svc.base + '/gateway/orders/9', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k-live' }, body: '{}' });
    assert.equal(refused.status, 429);
    assert.equal((await refused.json()).error, 'TooManyRequests');
    assert.equal(api.requests.length, before, 'the refused request never reached the upstream');

    // A relay reads as well as writes: the method stays GET and an upstream
    // failure comes back as its own status and text, not as a local 500.
    const read = await fetch(svc.base + '/gateway/health', { headers: { 'x-api-key': 'k-read' } });
    assert.equal(read.status, 200);
    const health = api.requests.find((item) => item.url === '/health');
    assert.ok(health, 'the GET suffix is the upstream path');
    assert.equal(health.method, 'GET');
    const boom = await fetch(svc.base + '/gateway/boom', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k-boom' }, body: '{}' });
    // B207 `relay: status`: the transport code is the one the result carries,
    // so an upstream 502 is answered as 502, not as a local 200 with a field.
    assert.equal(boom.status, 502, 'the upstream status is the answer status');
    const failure = await boom.json();
    assert.equal(failure.status, 502, 'the receipt still names the code');
    assert.equal(failure.body, JSON.stringify({ error: 'upstream down' }));
  } finally {
    await svc.stop();
    await api.stop();
  }
});