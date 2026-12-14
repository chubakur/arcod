// B172: a Go body implements the function it declares, not the file it is
// saved in. Keying bodies by file name made two shapes wrong: a file with two
// bodies (validate.go with opValidate and opArchive) answered one route and
// redeclared the other, and a file named otherwise than its function
// (validateBatch.go with opValidate) built a silent 501 with only W050 as a
// hint. The key is now the symbol, and one file is spliced once.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample, goBodyKeysFor } from '../src/build.ts';

const spec = `module gobody @0.1.0 {}

error Invalid

service Catalog : http {
  language: go

  contract {
    public op validate(name: string) -> string {
      route: "POST /v1/validate"
    }

    public op archive(name: string) -> string {
      route: "POST /v1/archive"
    }

    public op list(limit: int) -> list<string> {
      route: "GET /v1/items"
    }
  }
}
`;

function body(name: string, value: string): string {
  return 'func op' + name + '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\tv, _ := in["' + value + '"].(string)\n' +
    '\treturn v, nil\n' +
    '}\n';
}

async function build(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gobody-'));
  // Bodies go where the CLI looks for them (impl/ beside the spec), so the
  // check's evidence and the build read the same directory.
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(implDir, name), text);
  const result = await buildExample(parse(spec, 'main.arc'), dir, { implDir });
  return { dir, result, implDir };
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test('one file with two bodies answers both routes and is spliced once', async () => {
  const { dir } = await build({
    'validate.go': body('Validate', 'name') + '\n' + body('Archive', 'name'),
    'list.go': body('List', 'name'),
  });
  try {
    const ops = await readFile(join(dir, '.arcod', 'build', 'service', 'ops.go'), 'utf8');
    assert.equal(count(ops, 'func opValidate('), 1, 'opValidate is declared once');
    assert.equal(count(ops, 'func opArchive('), 1, 'opArchive is declared once, not redeclared');
    assert.equal(count(ops, 'func opList('), 1, 'the third operation has its own body');
    assert.doesNotMatch(ops, /NotImplemented/, 'no operation falls back to the 501 stub in impl mode');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an operation no file declares fails the build instead of answering 501', async () => {
  await assert.rejects(
    () => build({
      'validate.go': body('Validate', 'name') + '\n' + body('Archive', 'name'),
    }),
    (error: Error) => {
      assert.match(error.message, /no Go body for list/);
      assert.match(error.message, /func op<Name>/);
      assert.match(error.message, /impl/);
      return true;
    },
  );
});

test('a body is found by the symbol it declares, not by its file name', async () => {
  const { dir } = await build({
    'validateBatch.go': body('Validate', 'name'),
    'archive.go': body('Archive', 'name'),
    'list.go': body('List', 'name'),
  });
  try {
    const keys = await goBodyKeysFor(dir);
    assert.ok(keys.has('validate'), 'validateBatch.go carrying opValidate is a body for validate');
    assert.equal(keys.has('validateBatch'), false, 'the file name is not an operation');
    const ops = await readFile(join(dir, '.arcod', 'build', 'service', 'ops.go'), 'utf8');
    assert.equal(count(ops, 'func opValidate('), 1, 'the body is spliced under its own operation');
    assert.doesNotMatch(ops, /func opValidateBatch\(/, 'no operation is invented from the file name');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a helper file without an op signature is spliced into ops.go', async () => {
  const { dir } = await build({
    'validate.go': body('Validate', 'name'),
    'archive.go': body('Archive', 'name'),
    'list.go': body('List', 'name'),
    'helpers.go': 'func normalizeName(raw string) string { return raw }\n',
  });
  try {
    const ops = await readFile(join(dir, '.arcod', 'build', 'service', 'ops.go'), 'utf8');
    assert.equal(count(ops, 'func normalizeName('), 1, 'the helper is in the package once');
    assert.match(ops, /Helpers from impl\/helpers\.go/);
    assert.doesNotMatch(ops, /NotImplemented/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two helper files declaring the same func fail with both names', async () => {
  await assert.rejects(
    () => build({
      'validate.go': body('Validate', 'name'),
      'archive.go': body('Archive', 'name'),
      'list.go': body('List', 'name'),
      'a.go': 'func shared() string { return "a" }\n',
      'b.go': 'func shared() string { return "b" }\n',
    }),
    (error: Error) => {
      assert.match(error.message, /Go helper shared is declared in both/);
      assert.match(error.message, /impl\/a\.go/);
      assert.match(error.message, /impl\/b\.go/);
      return true;
    },
  );
});

test('a file with neither an op nor a helper still fails and names the file', async () => {
  await assert.rejects(
    () => build({ 'notes.go': '// nothing here\n' }),
    (error: Error) => {
      assert.match(error.message, /impl\/notes\.go/);
      assert.match(error.message, /no helper function/);
      return true;
    },
  );
});
