// B220: a Go body is spliced into ops.go, whose imports are per file. A body
// that validates a pattern with regexp used to reach `undefined: regexp`,
// because the allowlist had no entry for it. The import appears only when the
// body spells the identifier: an unused import is a compile error in Go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module g @0.1.0 {}',
  'service Gate : http {',
  '  language: go',
  '  contract {',
  '    public op check(name: string) -> bool {',
  '      route: "POST /v1/check"',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const WITH_REGEXP = [
  'func opCheck(io *arcodio.IO, input map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tname, _ := input["name"].(string)',
  '\tok, err := regexp.MatchString("^[a-z]+$", name)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn ok, nil',
  '}',
].join(String.fromCharCode(10));

const PLAIN = [
  'func opCheck(io *arcodio.IO, input map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tname, _ := input["name"].(string)',
  '\treturn strings.ToUpper(name) != "", nil',
  '}',
].join(String.fromCharCode(10));

async function buildWith(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-regexp-'));
  try {
    await mkdir(join(dir, 'impl', 'Gate'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Gate', 'check.go'), body + String.fromCharCode(10));
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, {});
    return await readFile(join(built.dir, 'service', 'ops.go'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a body that names regexp gets the import', async () => {
  const ops = await buildWith(WITH_REGEXP);
  assert.match(ops, /"regexp"/, 'ops.go imports regexp');
});

test('a body without regexp gets no unused import', async () => {
  const ops = await buildWith(PLAIN);
  assert.doesNotMatch(ops, /"regexp"/);
  assert.match(ops, /"strings"/, 'the import the body does use is still there');
});