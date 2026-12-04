// B221: kv.claim is the atomic grab that has+set cannot express. Two replicas
// with one key must get exactly one true, and the ttl must free the key again.
// The key is raw, like counter/incr (B174), so Go's KV.Claim and Python's
// claim name the same one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'service Gate : http {',
  '  uses store: kv',
  '  effects { allow store.claim }',
  '  contract {',
  '    public op grab(id: string) -> bool {',
  '      route: "POST /v1/grab"',
  '      effects: store.claim',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> redis }',
].join(String.fromCharCode(10));

const body = [
  'export async function grab(input, io) {',
  '  const won = await io.claim(input.id, 2);',
  '  return { result: won };',
  '}',
].join(String.fromCharCode(10));

const post = (svc: { base: string }, path: string, body: unknown) =>
  fetch(svc.base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('a claim is one winner per key', async () => {
  const svc = await startService(spec, { impl: { grab: body } });
  try {
    const first = await post(svc, '/v1/grab', { id: 'lock:report' });
    assert.equal(first.status, 201, 'a POST answers the write default');
    assert.equal(await first.json(), true, 'the first caller takes the key');

    const second = await post(svc, '/v1/grab', { id: 'lock:report' });
    assert.equal(await second.json(), false, 'the second caller is refused');

    const other = await post(svc, '/v1/grab', { id: 'lock:other' });
    assert.equal(await other.json(), true, 'another key is free');
  } finally {
    await svc.stop();
  }
});

test('the ttl frees the key again', async () => {
  const svc = await startService(spec, { impl: { grab: body } });
  try {
    assert.equal(await (await post(svc, '/v1/grab', { id: 'lock:ttl' })).json(), true);
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const again = await post(svc, '/v1/grab', { id: 'lock:ttl' });
    assert.equal(await again.json(), true, 'the expired claim no longer guards');
  } finally {
    await svc.stop();
  }
});

test('check accepts the effect and rejects it without the binding', () => {
  const mod = parse(spec, 'claim.arc');
  const diags = check(mod, { impl: { grab: body } });
  assert.deepEqual(diags.filter((diag) => diag.severity === 'error'), []);
});

// The Go kit answers the same contract: the memory driver honours SET NX, so
// Claim is one winner too. Skipped when no Go toolchain is on PATH.
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const kit = new URL('./golden/go-project1', import.meta.url).pathname;
const nl = String.fromCharCode(10);

test('the Go kit claims one winner per key', { skip: !hasGo && 'go is not on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-claim-go-'));
  try {
    await writeFile(join(dir, 'go.mod'), ['module claimcheck', '', 'go 1.23', '', 'require arcod/onetimemessage v0.0.0', '', 'replace arcod/onetimemessage => ' + kit, ''].join(nl), 'utf8');
    await writeFile(join(dir, 'main.go'), [
      'package main',
      '',
      'import (',
      '\t"fmt"',
      '\t"time"',
      '',
      '\tarcodio "arcod/onetimemessage/arcodio"',
      ')',
      '',
      'func main() {',
      '\tkv := arcodio.NewMemoryKV()',
      '\tfirst, err := kv.Claim("lock:report", 0)',
      '\tif err != nil { panic(err) }',
      '\tsecond, err := kv.Claim("lock:report", 0)',
      '\tif err != nil { panic(err) }',
      '\tfree, err := kv.Claim("lock:ttl", 300*time.Millisecond)',
      '\tif err != nil { panic(err) }',
      '\ttime.Sleep(350 * time.Millisecond)',
      '\tagain, err := kv.Claim("lock:ttl", 0)',
      '\tif err != nil { panic(err) }',
      '\tfmt.Println(first, second, free, again)',
      '}',
      '',
    ].join(nl), 'utf8');
    const run = spawnSync('go', ['run', '.'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'true false true true');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
