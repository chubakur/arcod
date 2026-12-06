// B204: the Python hash facade must speak the record Node writes, or a
// password sealed by one kit would not open in the other. The test builds a
// Python service, starts it, and hands it a record produced by node:crypto's
// scryptSync with the same parameters (N=16384, r=8, p=1, 32 bytes).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { drainStderr } from './child.ts';

const SPEC = `module pyhash @0.1.0 {}

use capability arcod.std.hash @1

service Vault : http {
  language: python
  uses sig: hash

  effects {
    allow sig.hash, sig.verify
  }

  contract {
    public op seal(secret: string) -> { digest: string } {
      route: "POST /v1/seal"
      effects: sig.hash
    }

    public op open(secret: string, digest: string) -> bool {
      route: "POST /v1/open"
      effects: sig.verify
    }
  }
}

environment dev {
  bind sig -> local
}
`;

const post = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a Python body verifies the scrypt record Node writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyhash-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    await writeFile(join(dir, 'impl', 'seal.py'), 'def seal(input, io):' + String.fromCharCode(10) + '    return {"digest": io.hash(input.get("secret") or "")}' + String.fromCharCode(10), 'utf8');
    await writeFile(join(dir, 'impl', 'open.py'), 'def open(input, io):' + String.fromCharCode(10) + '    return io.verify(input.get("secret") or "", input.get("digest") or "")' + String.fromCharCode(10), 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const main = await import('node:fs/promises').then((fs) => fs.readFile(join(built.dir, 'service', 'main.py'), 'utf8'));
    assert.match(main, /class HashIo:/);
    const netMod = await import('node:net');
    const probe = netMod.createServer();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
        probe.close();
      });
    });
    const base = 'http://127.0.0.1:' + port;
    child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderrTail = drainStderr(child);
    let up = false;
    for (let attempt = 0; attempt < 100 && !up; attempt += 1) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        // not up yet
      }
      if (!up) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(up, 'the python service started on ' + port + '\n' + stderrTail());

    const sealed = await post(base + '/v1/seal', { secret: 'a|b' });
    assert.ok(sealed.status === 200 || sealed.status === 201, 'seal ' + sealed.status);
    const digest = ((await sealed.json()) as { digest: string }).digest;
    assert.match(digest, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    const right = await post(base + '/v1/open', { secret: 'a|b', digest });
    assert.equal(await right.json(), true);
    const wrong = await post(base + '/v1/open', { secret: 'a|c', digest });
    assert.equal(await wrong.json(), false);

    // The same salt and parameters as Node: scryptSync(password, salt, 32).
    const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const hash = scryptSync('a|b', salt, 32);
    const nodeRecord = 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
    const cross = await post(base + '/v1/open', { secret: 'a|b', digest: nodeRecord });
    assert.equal(await cross.json(), true, 'Python must verify the Node record');
  } finally {
    child?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(dir, { recursive: true, force: true });
  }
});
