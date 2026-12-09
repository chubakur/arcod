// A `bytes` value travels as UTF-8 text: the JSON string IS the payload and
// the store keeps its bytes (pg writes decode(hex), kv the string). No base64
// step exists anywhere in the pipeline, so a declared bound is judged on the
// value's UTF-8 length, not on an encoding's character count.
//
// The bound has to reach the caller as a fact: a body refused by the route's
// own ceiling used to answer a bare Invalid, and an empty file answered
// "missing parameter" instead of the min bound. Both are the 400 the contract
// publishes, and the message names the bound in bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { boundsNote } from '../src/constraints.ts';
import { startService } from './harness.ts';

const source = [
  'module probe @0.1.0 {}',
  '',
  'type Blob = bytes(min: 1, max: 2mb)',
  '',
  'service Upload : http {',
  '  contract {',
  '    op upload(file: Blob) -> string {',
  '      route: "POST /v1/upload"',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

const impl = 'export async function upload(input, io) { return { result: "ok:" + Buffer.byteLength(String(input.file), "utf8") }; }';

async function post(base: string, body: string, json: boolean): Promise<{ status: number; text: string }> {
  const response = await fetch(base + '/v1/upload', {
    method: 'POST',
    headers: { 'content-type': json ? 'application/json' : 'application/octet-stream' },
    body,
  });
  return { status: response.status, text: await response.text() };
}

const megabyte = 1024 * 1024;

test('bytes(max: 2mb) accepts a 1.6 MiB payload and refuses 2.1 MiB with the bound named', async () => {
  const svc = await startService(source, { impl: { upload: impl } });
  try {
    const inside = await post(svc.base, 'x'.repeat(Math.round(1.6 * megabyte)), false);
    assert.ok(inside.status === 200 || inside.status === 201, '1.6 MiB fits 2mb: ' + inside.status + ' ' + inside.text);
    assert.match(inside.text, /ok:1677722/);

    const past = await post(svc.base, 'x'.repeat(Math.round(2.1 * megabyte)), false);
    assert.equal(past.status, 400);
    assert.match(past.text, /file must be at most 2097152 bytes/, 'the refusal names the bound: ' + past.text);
  } finally {
    await svc.stop();
  }
});

test('a JSON body past the ceiling answers the same bounded 400, not a bare Invalid', async () => {
  const svc = await startService(source, { impl: { upload: impl } });
  try {
    const past = await post(svc.base, JSON.stringify({ file: 'x'.repeat(Math.round(2.1 * megabyte)) }), true);
    assert.equal(past.status, 400);
    assert.match(past.text, /file must be at most 2097152 bytes/);
  } finally {
    await svc.stop();
  }
});

test('an empty file is refused by min, not by "missing parameter"', async () => {
  const svc = await startService(source, { impl: { upload: impl } });
  try {
    const empty = await post(svc.base, '', false);
    assert.equal(empty.status, 400);
    assert.match(empty.text, /file must be at least 1 bytes/, 'an empty file names min: ' + empty.text);
  } finally {
    await svc.stop();
  }
});

test('a JSON string inside the bound is accepted and its bytes, not characters, are counted', async () => {
  const svc = await startService(source, { impl: { upload: impl } });
  try {
    const ok = await post(svc.base, JSON.stringify({ file: 'я'.repeat(1000) }), true);
    assert.ok(ok.status === 200 || ok.status === 201, '2000 bytes fit 2mb');
    assert.match(ok.text, /ok:2000/);
    const exact = await post(svc.base, JSON.stringify({ file: 'я'.repeat(1024 * 1024) }), true);
    assert.ok(exact.status === 200 || exact.status === 201, 'exactly 2 MiB of bytes is inside 2mb');
    const wide = await post(svc.base, JSON.stringify({ file: 'я'.repeat(1024 * 1024 + 1) }), true);
    assert.equal(wide.status, 400, '2 MiB and one Cyrillic letter is over the byte bound');
    assert.match(wide.text, /file must be at most 2097152 bytes/);
  } finally {
    await svc.stop();
  }
});

// A published bound names its unit: maxLength is the closest JSON Schema
// keyword, so the bytes document says which unit it counts, and the GraphQL
// and gRPC notes stop calling a byte bound "characters".
test('the schema and the notes say the bound is in bytes', () => {
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod);
  const schemas = (doc.components as Record<string, any>).schemas as Record<string, any>;
  assert.deepEqual(schemas.Blob, { type: 'string', minLength: 1, maxLength: 2 * megabyte, 'x-arcod-unit': 'bytes' });
  assert.match(boundsNote(mod, parse('module p @0.1.0 {}' + String.fromCharCode(10) + 'type B = bytes(max: 2kb)', 'b.arc').types[0].type) ?? '', /2048 bytes/);
});
