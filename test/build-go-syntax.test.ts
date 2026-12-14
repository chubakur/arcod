// A Go body is spliced into ops.go verbatim, and the build's own check reads
// only the op signature. A body with that signature and a second, broken
// declaration used to be published as a successful build; the container then
// failed to compile (B256). The build now runs gofmt over every emitted .go
// file and refuses by name before the tree is published.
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
  'module gobroken @0.1.0 {}',
  '',
  'service Go : http {',
  '  language: go',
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

const BODY = [
  'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '  return "ok", nil',
  '}',
  'func broken( {',
  '',
].join('\n');

const hasGofmt = !spawnSync('gofmt', ['-e', '-l'], { input: 'package p\n' }).error;

test('a body that leaves ops.go uncompilable fails the build before publishing', { skip: hasGofmt ? false : 'no gofmt on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-syntax-'));
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'impl', 'ping.go'), BODY, 'utf8');
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      /service\/ops\.go is not valid Go: /,
    );
    assert.equal(existsSync(join(dir, '.arcod', 'build')), false, 'nothing was published');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
