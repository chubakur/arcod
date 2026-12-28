// A guarded service (an operation takes a password) built in impl mode:
// the template gives bodies io.hash/io.verify plus the digest/hmac helpers
// (B204/B267). The reference guarded example covered only the reference
// handlers, so the impl branch — helpers, digestBytes for Buffer and views,
// unknown-algorithm refusals — had no test of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';
import { startService } from './harness.ts';

const SPEC = `module guardedimpl @0.1.0 {}
type Password = string(min: 1, max: 128)
error Invalid

service Vault : http {
  contract {
    public op seal(secret: string, password: Password?) -> { stored: string, sha: string, sha512: string, hmac: string, bytes: string, view: string, unknown: string, unknownHmac: string } {
      route: "POST /v1/seal"
      errors: Invalid
    }
    public op open(password: Password?, digest: string) -> bool {
      route: "POST /v1/open"
    }
  }
}
`;

const IMPL = {
  seal: [
    'export async function seal(input, io) {',
    "  const stored = await io.hash(String(input.password || ''));",
    '  const sha = await io.digest("sha256", input.secret);',
    '  const sha512 = await io.digest("SHA512", input.secret);',
    '  const hmac = await io.hmac("sha256", input.secret, "msg");',
    '  const bytes = await io.digest("sha256", Buffer.from([0xff, 0xfe]));',
    '  const view = await io.digest("sha256", new Uint8Array([0xff, 0xfe]));',
    '  let unknown = "accepted";',
    '  try { await io.digest("md5", input.secret); } catch (error) { unknown = String(error.message || error); }',
    '  let unknownHmac = "accepted";',
    '  try { await io.hmac("md5", "k", "msg"); } catch (error) { unknownHmac = String(error.message || error); }',
    '  return { result: { stored, sha, sha512, hmac, bytes, view, unknown, unknownHmac } };',
    '}',
  ].join('\n'),
  open: 'export async function open(input, io) { return { result: await io.verify(String(input.password || ""), String(input.digest)) }; }',
};

const SCRYPT = /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/;

function post(url: string, body: unknown) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('guarded impl mode emits the hash/verify/digest/hmac helpers', () => {
  const mod = parse(SPEC, 'main.arc');
  const code = emitService(mod, { impl: IMPL });
  assert.match(code, /function hashPassword\(/);
  assert.match(code, /function verifyPassword\(/);
  assert.match(code, /function digestAlgo\(/);
  assert.match(code, /function digestBytes\(/);
  assert.match(code, /function hmacText\(/);
  assert.match(code, /async digest\(algo, text\)/);
  assert.match(code, /async hmac\(algo, key, text\)/);
});

test('guarded impl mode hashes, verifies and digests through io', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const sealed = await post(svc.base + '/v1/seal', { secret: 'abc', password: 'pw' });
    assert.equal(sealed.status, 201, 'seal answers ' + sealed.status + ' ' + (await sealed.clone().text()));
    const out = (await sealed.json()) as {
      stored: string; sha: string; sha512: string; hmac: string; bytes: string; view: string; unknown: string; unknownHmac: string;
    };
    assert.match(out.stored, SCRYPT);
    assert.equal(out.sha, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.ok(out.sha512.startsWith('ddaf35a193617aba'), 'algorithm is case-insensitive: ' + out.sha512);
    assert.equal(out.hmac, 'eb14f17c9f056479f147adcf8020d27914f1e5971f049e75bf21a669cbd747e2');
    assert.equal(out.bytes, 'b3d510ef04275ca8e698e5b3cbb0ece3949ef9252f0cdc839e9ee347409a2209', 'a Buffer hashes its bytes');
    assert.equal(out.view, out.bytes, 'a Uint8Array hashes the same bytes');
    assert.match(out.unknown, /unknown algorithm "md5"/);
    assert.match(out.unknownHmac, /unknown algorithm "md5"/);

    const good = await post(svc.base + '/v1/open', { password: 'pw', digest: out.stored });
    assert.ok(good.status === 200 || good.status === 201, 'open answers ' + good.status);
    assert.equal(await good.json(), true);
    const bad = await post(svc.base + '/v1/open', { password: 'nope', digest: out.stored });
    assert.ok(bad.status === 200 || bad.status === 201, 'open answers ' + bad.status);
    assert.equal(await bad.json(), false);
  } finally {
    await svc.stop();
  }
});
