// B392 slice 7: a Go service carries an internal op. Its body is emitted in
// ops.go, it has no route and no http door, and callInternal runs it in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module gint @0.1.0 {}',
  'service Chat : http {',
  '  language: go',
  '  contract {',
  '    internal op charge(x: string) -> string { }',
  '    op seen() -> string { route: "GET /v1/seen" }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const OPS = [
  'func opCharge(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tx, _ := in["x"].(string)',
  '\treturn x + "!", nil',
  '}',
  '',
  'func opSeen(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treturn "seen", nil',
  '}',
  '',
].join(String.fromCharCode(10));

const PROBE = [
  'package main',
  '',
  'import (',
  '\t"testing"',
  '',
  '\t"arcod/chat/arcodio"',
  ')',
  '',
  'func TestCallInternal(t *testing.T) {',
  '\tout, err := callInternal(&arcodio.IO{}, "charge", map[string]any{"x": "a"}, nil)',
  '\tif err != nil || out != "a!" {',
  '\t\tt.Fatalf("callInternal: %v %v", out, err)',
  '\t}',
  '\tif _, err := callInternal(&arcodio.IO{}, "nope", nil, nil); err == nil {',
  '\t\tt.Fatal("unknown internal op must fail")',
  '\t}',
  '}',
  '',
].join(String.fromCharCode(10));

test('B392: Go internal op has no route and callInternal runs it', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error').map((d) => d.code + ' ' + d.message), []);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-goint-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const main = await readFile(join(serviceDir, 'main.go'), 'utf8');
  assert.ok(!main.includes('/v1/charge') && !main.includes('handleCharge'), 'an internal op has no mux route');
  const ops = await readFile(join(serviceDir, 'ops.go'), 'utf8');
  assert.ok(ops.includes('func callInternal('), 'the in-process runner is emitted');
  await writeFile(join(serviceDir, 'internal_test.go'), PROBE, 'utf8');
  const run = spawnSync('go', ['test', './...'], { cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
  assert.equal(run.status, 0, run.stderr + run.stdout);
});
