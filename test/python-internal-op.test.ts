// B392 slice 5: a Python service carries an internal op. It has no route and
// no http door, its body is emitted, and dispatch() (or another body in the
// same module) runs it in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module pint @0.1.0 {}',
  'service Chat : http {',
  '  language: python',
  '  contract {',
  '    internal op double(x: string) -> string { }',
  '    op ask(x: string) -> string { route: "POST /v1/ask" }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const DOUBLE = 'def double(input, io):\n    return str(input.get("x")) + "!"\n';
const ASK = 'def ask(input, io):\n    return double(input, io)\n';

test('B392: Python internal op passes check, has no route, runs in-process', async () => {
  const mod = parse(SPEC, 'main.arc');
  const errors = check(mod).filter((d) => d.severity === 'error');
  assert.deepEqual(errors.map((d) => d.code + ' ' + d.message), [], 'python carries an internal op');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pint-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'double.py'), DOUBLE, 'utf8');
  await writeFile(join(implDir, 'ask.py'), ASK, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const source = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.ok(source.includes('def double(input, io):'), 'the internal body is emitted');
  const routes = source.slice(source.indexOf('ROUTES = ['), source.indexOf('def allowed_for'));
  assert.ok(!routes.includes('"double"'), 'an internal op is not in the route table');
  const script = [
    'import os, sys',
    'sys.path.insert(0, os.environ["SERVICE_DIR"])',
    'import main',
    'assert all(name != "double" for _v, _p, name in main.ROUTES), main.ROUTES',
    'assert main.dispatch("double", {"x": "a"}, set()) == "a!"',
    'assert main.dispatch("ask", {"x": "b"}, set()) == "b!"',
    'print("ok")',
  ].join('\n');
  const run = spawnSync('python3', ['-c', script], { env: { ...process.env, SERVICE_DIR: join(built.dir, 'service') }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /ok/);
});

test('B392: a Go internal op is still refused with A140', () => {
  const spec = SPEC.replace('language: python', 'language: go');
  const diags = check(parse(spec, 'main.arc'));
  assert.ok(diags.some((d) => d.code === 'A140'), JSON.stringify(diags.map((d) => d.code)));
});
