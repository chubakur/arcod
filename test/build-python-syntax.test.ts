// A Python service is emitted as main.py with hand-written bodies spliced in.
// The body's `def ping(input, io)` signature satisfies check, but nothing used
// to compile the assembled file: a body that is not valid Python was published
// as a successful build and only failed when the container started (B255).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pybroken @0.1.0 {}',
  '',
  'service Py : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

test('a body that makes main.py uncompilable fails the build before publishing', { skip: hasPython ? false : 'no python3 on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-py-syntax-'));
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    // The signature is present, so the build's own body checks pass; only the
    // Python parser sees the unclosed parenthesis.
    await writeFile(join(dir, 'impl', 'ping.py'), 'def ping(input, io):\n  return (\n', 'utf8');
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      /service\/main\.py is not valid Python: SyntaxError/,
    );
    assert.equal(existsSync(join(dir, '.arcod', 'build')), false, 'nothing was published');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
