// B392 slice: a Go wildcard relay answers the transport code its result carries
// (relay: status), the same way the Node router does: a code outside the
// declared outcomes is still sent, and a result without a status is a 500.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module grelay @0.1.0 {}',
  'type Answer = { status: int, body: string }',
  'service Gateway : http {',
  '  language: go',
  '  contract {',
  '    public op relay() -> Answer { route: "ANY /gateway/*" relay: status }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const OPS = [
  'func opRelay(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tpath := io.Request().Suffix',
  '\tswitch path {',
  '\tcase "/missing":',
  '\t\treturn map[string]any{"status": 404, "body": "nope"}, nil',
  '\tcase "/down":',
  '\t\treturn map[string]any{"status": 502, "body": "bad gateway"}, nil',
  '\tcase "/blank":',
  '\t\treturn map[string]any{"body": ""}, nil',
  '\t}',
  '\treturn map[string]any{"status": 200, "body": "ok"}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

test('B392: a Go relay answers with the status its result carries', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  const errors = check(mod).filter((item) => item.severity === 'error');
  assert.deepEqual(errors.map((item) => item.code + ' ' + item.message), [], 'the relay shape passes check');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gorelay-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'grelay');
  const compile = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(compile.status, 0, compile.stderr + compile.stdout);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child: ReturnType<typeof spawn> | null = null;
  let log = '';
  try {
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + log);
    const ok = await fetch(base + '/gateway/orders');
    assert.equal(ok.status, 200, 'a result without a special status answers 200');
    assert.deepEqual(await ok.json(), { status: 200, body: 'ok' });
    const missing = await fetch(base + '/gateway/missing');
    assert.equal(missing.status, 404, 'a code the contract never named is still the answer');
    const down = await fetch(base + '/gateway/down', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(down.status, 502, 'an upstream failure is not rewritten into a local 500');
    const blank = await fetch(base + '/gateway/blank');
    assert.equal(blank.status, 500, 'no status at all is a body bug');
    const blankBody: any = await blank.json();
    assert.match(String(blankBody.message), /relay operation relay answered no status/);
  } finally {
    if (child) child.kill('SIGTERM');
  }
});
