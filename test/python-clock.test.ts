// B108.8o.2: a Python body has no clock. A body may not import anything, and
// the Node kit answers with new Date(); the Python kit now defines now() in
// main.py — an ISO 8601 instant in UTC with Z, the text a datetime column
// stores. Without it a body that stamps createdAt cannot be written at all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { systemFor } from '../src/impl.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pyclock @0.1.0 {}',
  '',
  'service Clock : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op stamp() -> { at: string } {',
  '      route: "POST /v1/stamp"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const BODY = [
  'def stamp(input, io):',
  '    return {"at": now()}',
  '',
].join(String.fromCharCode(10));

test('language: python gives a body now() (B108.8o.2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-clock-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'stamp.py'), BODY, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.ok(main.includes('import datetime'));
  // The impl prompt names the helper, so a model does not reach for an import.
  assert.ok(systemFor('python').includes('now()'));
  assert.match(main, /^def now\(\):$/m);

  await writeFile(
    join(dir, 'run_clock.py'),
    [
      'import json',
      'import os',
      'import sys',
      'sys.path.insert(0, os.environ["SERVICE_DIR"])',
      'import main',
      'print(json.dumps(main.stamp({}, main.IO)))',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const result = spawnSync('python3', [join(dir, 'run_clock.py')], {
    encoding: 'utf8',
    cwd: join(built.dir, 'service'),
    env: { ...process.env, SERVICE_DIR: join(built.dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  // ISO 8601 in UTC with Z: what a datetime column round-trips unchanged.
  assert.match(out.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
});
