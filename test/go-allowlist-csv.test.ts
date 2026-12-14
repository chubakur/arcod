// B338: encoding/csv is on the Go body import allowlist. A body that parses
// CSV with csv.NewReader gets the import in ops.go; one that never names csv.
// gets no unused import (Go rejects an unused import at compile time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module gcsv @0.1.0 {}',
  'service Gate : http {',
  '  language: go',
  '  contract {',
  '    public op check(line: string) -> int {',
  '      route: "POST /v1/check"',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const WITH_CSV = [
  'func opCheck(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tline, _ := in["line"].(string)',
  '\treader := csv.NewReader(strings.NewReader(line))',
  '\tfields, err := reader.Read()',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn len(fields), nil',
  '}',
].join(String.fromCharCode(10));

const PLAIN = [
  'func opCheck(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tline, _ := in["line"].(string)',
  '\treturn strings.Count(line, ","), nil',
  '}',
].join(String.fromCharCode(10));

async function buildWith(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-csv-'));
  try {
    await mkdir(join(dir, 'impl', 'Gate'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Gate', 'check.go'), body + String.fromCharCode(10));
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, {});
    return await readFile(join(built.dir, 'service', 'ops.go'), 'utf8');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a body that names csv gets the encoding/csv import', async () => {
  const ops = await buildWith(WITH_CSV);
  assert.match(ops, /"encoding\/csv"/, 'ops.go imports encoding/csv');
});

test('a body without csv. gets no unused import', async () => {
  const ops = await buildWith(PLAIN);
  assert.doesNotMatch(ops, /"encoding\/csv"/);
  assert.match(ops, /"strings"/, 'the import the body does use is still there');
});
