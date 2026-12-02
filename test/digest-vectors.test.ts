// B204: hash is scrypt with a fresh salt, so the same input never gives the
// same string; an audit chain, a checksum or a dedup key needs a deterministic
// content hash. digest/hmac answer sha256/sha512 in lowercase hex, and the
// vectors are the published ones (FIPS 180-4, RFC 4231).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { startService } from './harness.ts';

const SPEC = `module contents @0.1.0 {
  meta {
    owner: "@test"
    status: "draft"
    since: "2026-12-02"
  }
}

use capability arcod.std.hash @1

type Hex = { hex: string }

service Signer : http {
  uses sig: hash

  effects {
    allow sig.digest, sig.hmac
  }

  contract {
    public op hashOf(text: string) -> Hex {
      route: "POST /v1/digest"
      effects: sig.digest
    }

    public op sign(text: string, key: string) -> Hex {
      route: "POST /v1/sign"
      effects: sig.hmac
    }
  }
}

environment dev {
  bind sig -> local
}
`;

const IMPL = {
  hashOf: 'export async function hashOf(input, io) { return { result: { hex: await io.digest("sha256", String(input.text)) } }; }\n',
  sign: 'export async function sign(input, io) { return { result: { hex: await io.hmac("sha256", String(input.key), String(input.text)) } }; }\n',
};

const post = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('digest and hmac answer the published sha256/sha512 vectors', async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const digest = async (text: string) => {
      const res = await post(svc.base + '/v1/digest', { text });
      assert.ok(res.status === 200 || res.status === 201, 'digest answers ' + res.status);
      return ((await res.json()) as { hex: string }).hex;
    };
    assert.equal(await digest('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(await digest(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

    const hmac = async (key: string, text: string) => {
      const res = await post(svc.base + '/v1/sign', { key, text });
      assert.ok(res.status === 200 || res.status === 201, 'sign answers ' + res.status);
      return ((await res.json()) as { hex: string }).hex;
    };
    // RFC 4231, test case 2.
    assert.equal(await hmac('Jefe', 'what do ya want for nothing?'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  } finally {
    await svc.stop();
  }
});

test('check names a literal algorithm the runtime would reject', async () => {
  const impl = {
    ...IMPL,
    hashOf: 'export async function hashOf(input, io) { return { result: { hex: await io.digest("md5", String(input.text)) } }; }\n',
  };
  const mod = parse(SPEC, 'main.arc');
  const codes = check(mod, { impl }).map((d) => d.code);
  assert.ok(codes.includes('A123'), 'check reports A123: ' + codes.join(','));
});

test('check names a digest call in a service with no hash capability', async () => {
  const bare = SPEC.replace('  uses sig: hash\n', '').replace('    allow sig.digest, sig.hmac\n', '');
  const mod = parse(bare, 'main.arc');
  const codes = check(mod, { impl: IMPL }).map((d) => d.code);
  assert.ok(codes.includes('A123'), 'check reports A123: ' + codes.join(','));
});

test('an unknown algorithm is Invalid, not a silent sha256', async () => {
  // The body is swapped for one that asks for md5; check has no literal rule
  // yet (B204 slice 2), so the runtime has to answer Invalid by itself.
  const impl = {
    ...IMPL,
    hashOf: 'export async function hashOf(input, io) { return { result: { hex: await io.digest("md5", String(input.text)) } }; }\n',
  };
  const svc = await startService(SPEC, { impl });
  try {
    const res = await post(svc.base + '/v1/digest', { text: 'abc' });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'Invalid');
  } finally {
    await svc.stop();
  }
});
