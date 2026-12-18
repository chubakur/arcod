// B392 slice 4: a Python service carries wildcard and ANY routes, matching
// the Node semantics: exact routes win, /prefix/* covers the prefix and any
// deeper path, and ANY answers every method.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const SPEC = [
  'module pwild @0.1.0 {}',
  'service Gw : http {',
  '  language: python',
  '  contract {',
  '    public op exact() -> string { route: "GET /v1/exact" }',
  '    public op catchall() -> string { route: "ANY /v1/*" }',
  '  }',
  '}',
].join(String.fromCharCode(10));

test('B392: Python wildcard/ANY routes pass check and route like Node', async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A129'), [], 'python carries wildcard/ANY');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pywild-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'exact.py'), 'def exact(input, io):\n    return "exact"\n', 'utf8');
  await writeFile(join(implDir, 'catchall.py'), 'def catchall(input, io):\n    return "catch"\n', 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const port = await freePort();
  let child: ChildProcess | null = null;
  try {
    child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'python service started: ' + stderr);
    const ask = async (method: string, path: string) => {
      const response = await fetch(base + path, { method });
      const text = await response.text();
      let body: any = text;
      try { body = JSON.parse(text); } catch (ignored) {}
      return { status: response.status, body };
    };
    assert.deepEqual(await ask('GET', '/v1/exact'), { status: 200, body: 'exact' }, 'exact route wins');
    assert.deepEqual(await ask('GET', '/v1/deep/more'), { status: 200, body: 'catch' }, 'wildcard covers deeper path');
    assert.deepEqual(await ask('POST', '/v1/deep'), { status: 200, body: 'catch' }, 'ANY accepts POST');
    assert.deepEqual(await ask('DELETE', '/v1/deep'), { status: 200, body: 'catch' }, 'ANY accepts DELETE');
    assert.deepEqual(await ask('GET', '/v1'), { status: 200, body: 'catch' }, 'wildcard covers its prefix');
    assert.deepEqual(await ask('POST', '/v1/exact'), { status: 200, body: 'catch' }, 'a method mismatch falls to ANY wildcard');
    assert.equal((await ask('GET', '/v1x')).status, 404, 'the prefix is matched on a segment boundary');
  } finally {
    if (child) child.kill('SIGTERM');
  }
});
