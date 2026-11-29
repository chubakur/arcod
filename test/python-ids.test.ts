// B108.8o: the ids capability in the Python kit. A body used to have no
// io.new(): the emitter refused `uses uuid: ids` by name, so the example that
// mints its own TaskId could not exist in Python. now() is a v4 uuid from the
// stdlib, so the facade carries it without a client, and every other name is
// still answered by the store facade underneath.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const IDS_SPEC = [
  'module pyids @0.1.0 {}',
  '',
  'use capability arcod.std.ids @1',
  '',
  'service Minter : http {',
  '  language: python',
  '  uses uuid: ids',
  '',
  '  effects {',
  '    allow uuid.new',
  '  }',
  '',
  '  contract {',
  '    public op mint() -> { id: string } {',
  '      route: "POST /v1/ids"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const MINT_BODY = [
  'def mint(input, io):',
  '    return {"id": io.new()}',
  '',
].join(String.fromCharCode(10));

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('language: python carries io.new() from the ids capability (B108.8o)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-ids-'));
  await writeFile(join(dir, 'main.arc'), IDS_SPEC, 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'mint.py'), MINT_BODY, 'utf8');
  const built = await buildExample(parse(IDS_SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.ok(main.includes('import uuid'));
  assert.ok(main.includes('class IdsIo:'));
  // No store is bound here, so the uuid stands alone.
  assert.ok(main.includes('IO = IdsIo(None)'));
  assert.ok(!main.includes('import arcodsql'));

  const probe = [
    'import json',
    'import os',
    'import sys',
    'sys.path.insert(0, os.environ["SERVICE_DIR"])',
    'import main',
    'out = {}',
    'out["mint"] = main.mint({}, main.IO)["id"]',
    'out["insert"] = hasattr(main.IO, "insert")',
    'print(json.dumps(out))',
    '',
  ].join(String.fromCharCode(10));
  await writeFile(join(dir, 'run_ids.py'), probe, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_ids.py')], {
    encoding: 'utf8',
    cwd: join(built.dir, 'service'),
    env: { ...process.env, SERVICE_DIR: join(built.dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  assert.match(out.mint, UUID4);
  // A name no capability declares stays absent instead of being guessed.
  assert.equal(out.insert, false);
});

test('language: python keeps the store behind io.new() (B108.8o)', async () => {
  // The same capability next to a store: the ids wrapper delegates every name
  // it does not own, so one io still answers insert and new.
  const spec = IDS_SPEC
    .replace('use capability arcod.std.ids @1', 'use capability arcod.std.ids @1' + String.fromCharCode(10) + 'use capability arcod.std.sql @1')
    .replace('  uses uuid: ids', '  uses uuid: ids' + String.fromCharCode(10) + '  uses store: sql')
    .replace('    allow uuid.new', '    allow uuid.new, store.insert');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-ids-sql-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.ok(main.includes('IO = IdsIo(arcodsql.connect())'));
  assert.ok(main.includes('class IdsIo:'));
  assert.ok(main.includes('import arcodsql'));
});
