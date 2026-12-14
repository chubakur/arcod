// B336: a Go body written before B305 slice 1 still declares the old
// two-argument signature. It is valid Go on its own, so gofmt accepted it and
// the author learned about the migration only when Docker failed with
// "too many arguments" on the generated main.go. check and build now name the
// stale signature and the expected one before Docker.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module gosig @0.1.0 {}',
  '',
  'service Api : http {',
  '  language: go',
  '',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '      status: 200',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
].join('\n');

const OLD = 'func opPing(io *arcodio.IO, in map[string]any) (any, error) {\n\treturn "ok", nil\n}\n';
const CURRENT = 'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn "ok", nil\n}\n';
const HELPER = 'func helper() string {\n\treturn "helper"\n}\n';

test('check names an old two-argument Go body signature (A145)', () => {
  const found = check(parse(SPEC, 'main.arc'), { implGoBodies: { ping: OLD } }).filter((item) => item.code === 'A145');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.file, 'impl/ping.go');
  assert.equal(found[0]!.range.line, 1);
  assert.match(found[0]!.message, /declares func opPing with 2 arguments/);
  assert.match(found[0]!.message, /expected func opPing\(io \*arcodio\.IO, in map\[string\]any, actor \*arcodio\.Actor\) \(any, error\)/);
});

test('check accepts the three-argument signature and a helper file', () => {
  assert.deepEqual(
    check(parse(SPEC, 'main.arc'), { implGoBodies: { ping: CURRENT } }).filter((item) => item.code === 'A145'),
    [],
  );
  assert.deepEqual(
    check(parse(SPEC, 'main.arc'), { implGoBodies: { 'Api/helper': HELPER } }).filter((item) => item.code === 'A145'),
    [],
  );
});

test('build --impl refuses the old signature before Docker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gosig-'));
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'ping.go'), OLD, 'utf8');
    await assert.rejects(
      buildExample(parse(SPEC, 'main.arc'), dir, { implDir }),
      (error: Error) => {
        assert.match(error.message, /Go body impl\/ping\.go declares func opPing with 2 arguments/);
        assert.match(error.message, /expected func opPing\(io \*arcodio\.IO, in map\[string\]any, actor \*arcodio\.Actor\) \(any, error\)/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build --impl accepts three-argument bodies and helper files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gosig-'));
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'ping.go'), CURRENT, 'utf8');
    await writeFile(join(implDir, 'helper.go'), HELPER, 'utf8');
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, { implDir });
    assert.ok(built.dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
