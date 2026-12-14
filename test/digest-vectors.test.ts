// B204: hash is scrypt with a fresh salt, so the same input never gives the
// same string; an audit chain, a checksum or a dedup key needs a deterministic
// content hash. digest/hmac answer sha256/sha512 in lowercase hex, and the
// vectors are the published ones (FIPS 180-4, RFC 4231).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { startService } from './harness.ts';
import { drainStderr } from './child.ts';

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

test('check names a literal algorithm in a Python body too', async () => {
  const pySpec = SPEC.replace('service Signer : http {\n', 'service Signer : http {\n  language: python\n');
  const implPython = { hashOf: 'def hashOf(input, io):\n    return {"hex": io.digest("md5", input["text"])}\n' };
  const codes = check(parse(pySpec, 'main.arc'), { implPython }).map((d) => d.code);
  assert.ok(codes.includes('A123'), 'check reports A123 for impl/hashOf.py: ' + codes.join(','));
});

test('check names a digest call in a service with no hash capability', async () => {
  const bare = SPEC.replace('  uses sig: hash\n', '').replace('    allow sig.digest, sig.hmac\n', '');
  const mod = parse(bare, 'main.arc');
  const codes = check(mod, { impl: IMPL }).map((d) => d.code);
  assert.ok(codes.includes('A123'), 'check reports A123: ' + codes.join(','));
});

test('the Python kit answers the same vectors through HashIo (B204)', async () => {
  const pySpec = SPEC.replace('service Signer : http {\n', 'service Signer : http {\n  language: python\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-digest-py-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  const space = String.fromCharCode(32);
  await writeFile(join(dir, 'main.arc'), pySpec, 'utf8');
  await writeFile(
    join(dir, 'impl', 'hashOf.py'),
    'def hashOf(input, io):' + String.fromCharCode(10) +
      space.repeat(4) + 'return {"hex": io.digest("sha256", input.get("text") or "")}' + String.fromCharCode(10),
    'utf8',
  );
  await writeFile(
    join(dir, 'impl', 'sign.py'),
    'def sign(input, io):' + String.fromCharCode(10) +
      space.repeat(4) + 'return {"hex": io.hmac("sha256", input.get("key") or "", input.get("text") or "")}' + String.fromCharCode(10),
    'utf8',
  );
  const built = await buildExample(parse(pySpec, 'main.arc'), dir);
  const main = await import('node:fs/promises').then((fs) => fs.readFile(join(built.dir, 'service', 'main.py'), 'utf8'));
  assert.match(main, /class HashIo:/);
  assert.match(main, /hashlib\.scrypt/);
  const probe = await import('node:net').then((net) => net.createServer());
  const port = await new Promise<number>((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
      probe.close();
    });
  });
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const base = 'http://127.0.0.1:' + port;
  // B239: the stderr pipe needs a reader (a full pipe blocks the child) and a
  // dead child must fail the probe with its own words, not with a bare fetch
  // error; every probe also gets a timeout so the file cannot hang.
  const stderrTail = drainStderr(child);
  try {
    let up = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error('the python kit exited before listening; stderr: ' + stderrTail());
      }
      try {
        if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok) {
          up = true;
          break;
        }
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(up, 'the python kit did not listen; stderr: ' + stderrTail());
    const digest = await post(base + '/v1/digest', { text: 'abc' });
    assert.ok(digest.status === 200 || digest.status === 201, 'python digest ' + digest.status);
    assert.equal(((await digest.json()) as { hex: string }).hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const mac = await post(base + '/v1/sign', { key: 'Jefe', text: 'what do ya want for nothing?' });
    assert.ok(mac.status === 200 || mac.status === 201, 'python hmac ' + mac.status);
    assert.equal(((await mac.json()) as { hex: string }).hex, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

test('the Go kit answers the same vectors through arcodio.IO (B204)', { skip: hasGo ? false : 'no go toolchain on PATH' }, async () => {
  const goSpec = SPEC.replace('service Signer : http {\n', 'service Signer : http {\n  language: go\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-digest-go-'));
  let service: ReturnType<typeof spawn> | null = null;
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(
      join(dir, 'impl', 'hashOf.go'),
      'func opHashOf(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
        '\ttext, _ := in["text"].(string)\n' +
        '\thex, err := io.Digest("sha256", text)\n' +
        '\tif err != nil {\n\t\treturn nil, err\n\t}\n' +
        '\treturn map[string]any{"hex": hex}, nil\n' +
        '}\n',
      'utf8',
    );
    await writeFile(
      join(dir, 'impl', 'sign.go'),
      'func opSign(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
        '\ttext, _ := in["text"].(string)\n' +
        '\tkey, _ := in["key"].(string)\n' +
        '\thex, err := io.Hmac("sha256", key, text)\n' +
        '\tif err != nil {\n\t\treturn nil, err\n\t}\n' +
        '\treturn map[string]any{"hex": hex}, nil\n' +
        '}\n',
      'utf8',
    );
    await buildExample(parse(goSpec, 'main.arc'), dir);
    const serviceDir = join(dir, '.arcod', 'build', 'service');
    const binary = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: serviceDir,
      encoding: 'utf8',
      env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
    const probe = await import('node:net').then((net) => net.createServer());
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
        probe.close();
      });
    });
    const base = 'http://127.0.0.1:' + port;
    service = spawn(binary, [], {
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // B239: same probe rules as the Python half — a dead child names its
    // stderr tail instead of burning ten silent seconds, and a stuck fetch
    // cannot outlive the shift.
    const stderrTail = drainStderr(service);
    let up = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (service.exitCode !== null) {
        throw new Error('the go kit exited before listening; stderr: ' + stderrTail());
      }
      try {
        if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok) {
          up = true;
          break;
        }
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'the go kit did not listen; stderr: ' + stderrTail());
    const digest = await post(base + '/v1/digest', { text: 'abc' });
    assert.ok(digest.status === 200 || digest.status === 201, 'go digest ' + digest.status);
    assert.equal(((await digest.json()) as { hex: string }).hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const mac = await post(base + '/v1/sign', { key: 'Jefe', text: 'what do ya want for nothing?' });
    assert.ok(mac.status === 200 || mac.status === 201, 'go hmac ' + mac.status);
    assert.equal(((await mac.json()) as { hex: string }).hex, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  } finally {
    service?.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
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


// B267: a Buffer is bytes, not text. String(Buffer.from([0xff, 0xfe])) is two
// U+FFFD replacement characters, so the Node runtime hashed bytes the caller
// never sent while Go and Python hashed the buffer exactly — a signature over
// raw bytes verified in one kit and failed in Node.
test('digest and hmac hash a Buffer by its bytes, not by String(buffer)', async () => {
  const impl = {
    hashOf: 'export async function hashOf(input, io) { return { result: { hex: await io.digest("sha256", Buffer.from([0xff, 0xfe])) } }; }\n',
    sign: 'export async function sign(input, io) { return { result: { hex: await io.hmac("sha256", Buffer.from([0xff]), Buffer.from([0xfe])) } }; }\n',
  };
  const svc = await startService(SPEC, { impl });
  try {
    const digest = await post(svc.base + '/v1/digest', { text: 'ignored' });
    assert.ok(digest.status === 200 || digest.status === 201, 'digest answers ' + digest.status);
    assert.equal(
      ((await digest.json()) as { hex: string }).hex,
      // printf '\xff\xfe' | shasum -a 256
      'b3d510ef04275ca8e698e5b3cbb0ece3949ef9252f0cdc839e9ee347409a2209',
      'the two bytes are hashed as bytes, as shasum does',
    );

    const signed = await post(svc.base + '/v1/sign', { key: 'ignored', text: 'ignored' });
    assert.ok(signed.status === 200 || signed.status === 201, 'sign answers ' + signed.status);
    assert.equal(
      ((await signed.json()) as { hex: string }).hex,
      // python3 -c "import hmac; print(hmac.new(b'\xff', b'\xfe', 'sha256').hexdigest())"
      '357ea152cf91a4cc125f382f5499283133ffcb98cc0270c3d2fb635d2afc27fe',
      'the key and the message are hashed as bytes',
    );
  } finally {
    await svc.stop();
  }
});
