// B207 slice 6: `relay: status` — the transport code is the operation's own
// result field, not a constant the contract fixed. A gateway that proxies an
// API answers with the upstream's code (502 stays 502), the checker keeps the
// clause to a wildcard route, and OpenAPI publishes the unnamed codes as
// `default` so a generated client can type them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { adoptOpenapi } from '../src/adopt.ts';
import { printModule } from '../src/fmt.ts';
import { startService } from './harness.ts';

const spec = [
  'module gw @0.1.0 {}',
  'type Answer = { status: int, body: string }',
  'service Gateway : http {',
  '  contract {',
  '    public op relay() -> Answer {',
  '      route: "ANY /gateway/*"',
  '      relay: status',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const body = [
  'export async function relay(input, io) {',
  '  const path = request().suffix;',
  '  if (path === "/missing") return { result: { status: 404, body: "nope" } };',
  '  if (path === "/down") return { result: { status: 502, body: "bad gateway" } };',
  '  if (path === "/blank") return { result: { status: null, body: "" } };',
  '  return { result: { status: 200, body: "ok" } };',
  '}',
].join(String.fromCharCode(10));

test('a relay answers with the status its result carries', async () => {
  const svc = await startService(spec, { impl: { relay: body } });
  try {
    const ok = await fetch(svc.base + '/gateway/orders');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).body, 'ok');
    const missing = await fetch(svc.base + '/gateway/missing');
    assert.equal(missing.status, 404, 'a code the contract never named is still the answer');
    const down = await fetch(svc.base + '/gateway/down', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(down.status, 502, 'an upstream failure is not rewritten into a local 500');
    const blank = await fetch(svc.base + '/gateway/blank');
    assert.equal(blank.status, 500, 'no code at all is a body bug, not a silent 200');
    assert.match((await blank.json()).message, /relay operation relay answered no status/);
  } finally {
    await svc.stop();
  }
});

test('relay: status needs a wildcard route and a numeric status field', () => {
  const concrete = spec.replace('ANY /gateway/*', 'POST /gateway');
  const routeDiags = check(parse(concrete, 'main.arc')).filter((item) => item.code === 'A132');
  assert.equal(routeDiags.length, 1);
  assert.match(routeDiags[0].message, /needs a wildcard route/);

  const noField = spec.replace('type Answer = { status: int, body: string }', 'type Answer = { code: int, body: string }');
  const fieldDiags = check(parse(noField, 'main.arc')).filter((item) => item.code === 'A132');
  assert.equal(fieldDiags.length, 1);
  assert.match(fieldDiags[0].message, /numeric status/);

  const textField = spec.replace('status: int', 'status: string');
  assert.equal(check(parse(textField, 'main.arc')).filter((item) => item.code === 'A132').length, 1, 'a string status names no code');

  assert.deepEqual(check(parse(spec, 'main.arc')).filter((item) => item.severity === 'error'), [], 'the gateway shape stays legal');
});

test('fmt keeps relay: status and the model round-trips', () => {
  const printed = printModule(parse(spec, 'main.arc'));
  assert.match(printed, /relay: status/);
  const again = printModule(parse(printed, 'main.arc'));
  assert.equal(again, printed, 'fmt is idempotent on the clause');
});

test('openapi publishes the unnamed codes as default', () => {
  const doc: any = emitOpenapi(parse(spec, 'main.arc'));
  const operation = doc.paths['/gateway/{rest}']?.['x-arcod-any'];
  assert.ok(operation, 'the ANY route stays an extension');
  assert.equal(operation.responses['200'].description, 'ok', 'the declared outcome is still published');
  assert.ok(operation.responses.default, 'a relay publishes a default response');
  assert.ok(operation.responses.default.content['application/json'].schema, 'the default carries the result schema');

  const adopted = adoptOpenapi(doc);
  assert.match(adopted, /relay: status/, 'adopt reads the default back as the clause');
  assert.match(adopted, /ANY \/gateway\/\*/);
});

test('a relay with declared outcomes still reports an outside code', () => {
  const declared = spec.replace('relay: status', 'status: 200' + String.fromCharCode(10) + '      relay: status');
  const doc: any = emitOpenapi(parse(declared, 'main.arc'));
  const operation = doc.paths['/gateway/{rest}']['x-arcod-any'];
  assert.equal(operation.responses['200'].description, 'ok');
  assert.ok(operation.responses.default, 'codes outside the contract are documented, not dropped');
});