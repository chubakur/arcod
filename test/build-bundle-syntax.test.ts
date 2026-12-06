// A hand-written body is copied into the service module unparsed, so a body
// that is not valid module code used to be published as a successful build and
// only failed at container start (B252). The build now parses the staged
// bundle; the message names the emitted file, which is what the developer has
// to open when the body itself parses but the splice does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module retdemo @0.1.0 {}',
  '',
  'service Ret : http {',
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

test('a body that makes the bundle unparsable fails the build before publishing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-bundle-syntax-'));
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    // A bare `return` is legal in neither a module nor the IIFE the body is
    // spliced into; the body file is copied without a parse of its own.
    await writeFile(join(dir, 'impl', 'ping.mjs'), "return 1;\nexport async function ping(input, io) { return 'ok'; }\n", 'utf8');
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      /service\/index\.mjs is not valid JavaScript: SyntaxError: Illegal return statement/,
    );
    assert.equal(existsSync(join(dir, '.arcod', 'build')), false, 'nothing was published');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a bundle that fails the check leaves the previous good tree in place', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-bundle-keep-'));
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'impl', 'ping.mjs'), "export async function ping(input, io) { return 'ok'; }\n", 'utf8');
    const first = await buildExample(parse(SPEC, 'main.arc'), dir);
    const before = await readFile(join(first.dir, 'service', 'index.mjs'), 'utf8');
    await writeFile(join(dir, 'impl', 'ping.mjs'), "return 1;\nexport async function ping(input, io) { return 'ok'; }\n", 'utf8');
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      /service\/index\.mjs is not valid JavaScript/,
    );
    assert.equal(await readFile(join(first.dir, 'service', 'index.mjs'), 'utf8'), before, 'the previous bundle is intact');
    const entries = await readdir(join(dir, '.arcod'));
    assert.deepEqual(entries.filter((name) => name.startsWith('build.')), [], 'no staging or rollback directory is left');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
