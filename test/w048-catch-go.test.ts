// B224 said the Go half of W048 is not a scanner: a Go body cannot call an
// external service at all. B227 changed that — arcodio.Call carries the call —
// but the scan still reads `io.remote(` inside try/catch, which no Go body
// writes, so W048 stays off for Go instead of firing on every correct body.
// The python and node halves keep reading bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleNode } from '../src/ast.ts';
import { buildExample, goBodiesFor, goBodyKeysFor, implBodiesFor } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { goUnsupported } from '../src/emit/go.ts';
import { main } from '../src/cli.ts';

const spec = [
  'module m @0.1.0 {}',
  'type Answer = { status: int, body: string }',
  '',
  'external service Foreign : http {',
  '  contract {',
  '    op look(id: string) -> Answer {',
  '      route: "POST /v1/look"',
  '    }',
  '  }',
  '}',
  '',
  'service Api : http {',
  '  language: go',
  '  contract {',
  '    public op guarded(id: string) -> Answer {',
  '      route: "POST /v1/guarded"',
  '      effects: Foreign.look',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

function w048(mod: ModuleNode, options: Parameters<typeof check>[1]) {
  return check(mod, options).filter((diag) => diag.code === 'W048');
}

// A Go body answers io.Call's error with `if err != nil` and a result, which
// is the Go shape of the node try/catch the scanner already read (B228).
function goBody(inner: string): string {
  return 'func opGuarded(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' + inner + '\n}\n';
}

function goDiags(inner: string) {
  return w048(parse(spec, 'w048go.arc'), { impl: { guarded: goBody(inner) } });
}

test('a go service gets no W048 and no A134 for a carried remote call', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil');
  assert.deepEqual(diags, []);
  const errors = check(parse(spec, 'w048go.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(errors, []);
});

test('a go call whose paren never closes keeps W048 without throwing', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
});

test('a go body that checks the call\'s error answers W048', () => {
  assert.deepEqual(goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil'), []);
});

test('a go body that drops the error keeps W048', () => {
  const diags = goDiags('\tanswer, _ := io.Call("Foreign", "look", in)\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
  assert.match(diags[0].hint ?? '', /if err != nil/);
});

test('a go body that passes the error on keeps W048', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
});

test('a go body that checks another variable keeps W048', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif problem != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
});

test('a go if-init check of the call\'s error answers W048', () => {
  const diags = goDiags('\tif answer, err := io.Call("Foreign", "look", in); err != nil {\n\t\treturn 502, nil\n\t} else {\n\t\treturn answer.Status, nil\n\t}');
  assert.deepEqual(diags, []);
});

test('two handled go calls keep W048 quiet', () => {
  const diags = goDiags('\tfirst, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\tsecond, err2 := io.Call("Foreign", "look", in)\n\tif err2 != nil {\n\t\treturn 503, nil\n\t}\n\treturn []any{first.Status, second.Status}, nil');
  assert.deepEqual(diags, []);
});

test('one unhandled go call among handled ones still warns', () => {
  const diags = goDiags('\tfirst, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\tsecond, _ := io.Call("Foreign", "look", in)\n\treturn []any{first.Status, second.Status}, nil');
  assert.equal(diags.length, 1);
});

test('a go body that calls another operation does not answer this one', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "other", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
});

test('a comment between the call and its check keeps the answer', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\t// the far side may refuse\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil');
  assert.deepEqual(diags, []);
});

test('a reversed check keeps W048', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err == nil {\n\t\treturn answer.Status, nil\n\t}\n\treturn nil, err');
  assert.equal(diags.length, 1);
});

test('a check that only logs the failure keeps W048', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\tlog.Println(err)\n\t}\n\treturn answer.Status, nil');
  assert.equal(diags.length, 1);
});

test('a handler that answers a map with a nil error answers W048', () => {
  const diags = goDiags('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn map[string]any{"error": err.Error()}, nil\n\t}\n\treturn answer.Status, nil');
  assert.deepEqual(diags, []);
});

test('the node hint still offers the body catch', () => {
  const nodeSpec = spec.replace('language: go', 'language: node');
  const diags = w048(parse(nodeSpec, 'w048node.arc'), {});
  assert.equal(diags.length, 1);
  assert.match(diags[0].hint ?? '', /catch the failure in the body/);
});

test('goUnsupported carries a remote effect (B227)', () => {
  const mod = parse(spec, 'w048go.arc');
  const svc = mod.services.find((item) => item.name === 'Api');
  assert.deepEqual(goUnsupported(mod, svc!), []);
});

test('goUnsupported refuses an llm capability', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.llm @1',
    '',
    'service Api : http {',
    '  language: go',
    '  uses model: llm',
    '  contract {',
    '    public op ask(q: string) -> string {',
    '      route: "POST /v1/ask"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const mod = parse(source, 'ask.arc');
  assert.deepEqual(goUnsupported(mod, mod.services[0]), ['llm']);
});

// The refusal is only useful if the build says it: a Go module whose op names
// another service must fail with the effect and the way out, not build a
// handler that skips the call.
const foreignSpec = [
  'module m @0.1.0 {}',
  '',
  'external service Foreign : http {',
  '  contract {',
  '    op look(id: string) -> { status: int } {',
  '      route: "POST /v1/look"',
  '    }',
  '  }',
  '}',
  '',
  'service Api : http {',
  '  language: go',
  '  contract {',
  '    public op guarded(id: string) -> { status: int } {',
  '      route: "POST /v1/guarded"',
  '      effects: Foreign.look',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

test('A134 no longer names a remote effect: the kit carries io.Call', () => {
  const mod = parse(spec, 'w048go.arc');
  const diags = check(mod, {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags, []);
});

test('A134: an llm-bound go service is named at check time', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.llm @1',
    '',
    'service Api : http {',
    '  language: go',
    '  uses model: llm',
    '  contract {',
    '    public op ask(q: string) -> string {',
    '      route: "POST /v1/ask"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'ask.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags.map((item) => item.message), ['service Api is language: go, but the Go kit does not carry llm yet']);
});

test('A134: a second sql alias is refused, the Go kit carries one sql client', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'type Doc = { id: string, body: string }',
    'type Other = { id: string, note: string }',
    '',
    'service Api : http {',
    '  language: go',
    '  uses main: sql',
    '  uses archive: sql',
    '  rules {',
    '    store Doc -> main',
    '    store Other -> archive',
    '  }',
    '  contract {',
    '    public op read(id: string) -> Doc {',
    '      route: "GET /v1/docs/:id"',
    '      effects: main.find',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind main -> mysql',
    '  bind archive -> mysql',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'twosql.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags.map((item) => item.message), ['service Api is language: go, but the Go kit does not carry uses archive: sql yet']);
});

test('A134: a sql store is left to the build, which knows the dialect', () => {
  const source = [
    'module m @0.1.0 {}',
    'use capability arcod.std.sql @1',
    '',
    'service Api : http {',
    '  language: go',
    '  uses store: sql',
    '  contract {',
    '    public op read(key: string) -> string {',
    '      route: "GET /v1/:key"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'sql.arc'), {}).filter((item) => item.code === 'A134');
  assert.deepEqual(diags, []);
});

// The CLI carries Go bodies as text, not only as keys: with keys alone W048
// fired on every correct Go body, because the scanner never saw the file.
test('check reads a go body from impl/<service>/<op>.go', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-w048-gobody-'));
  try {
    await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Api', 'guarded.go'), goBody('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil'), 'utf8');
    const diags = check(parse(spec, 'w048go.arc'), {
      impl: await implBodiesFor(dir, ['Api']),
      implGo: await goBodyKeysFor(dir, ['Api']),
      implGoBodies: await goBodiesFor(dir, ['Api']),
      implScanned: true,
    }).filter((item) => item.code === 'W048');
    assert.deepEqual(diags, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check reads a go body that drops the error from the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-w048-gobody-'));
  try {
    await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Api', 'guarded.go'), goBody('\tanswer, _ := io.Call("Foreign", "look", in)\n\treturn answer.Status, nil'), 'utf8');
    const diags = check(parse(spec, 'w048go.arc'), {
      impl: await implBodiesFor(dir, ['Api']),
      implGo: await goBodyKeysFor(dir, ['Api']),
      implGoBodies: await goBodiesFor(dir, ['Api']),
      implScanned: true,
    }).filter((item) => item.code === 'W048');
    assert.equal(diags.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The CLI, not only check(): the option has to be filled from impl/*.go, or a
// correct service warns on every run.
test('arcod check reads a go body from impl/ and stays quiet', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-w048-cli-'));
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  try {
    await writeFile(join(dir, 'main.arc'), spec, 'utf8');
    await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Api', 'guarded.go'), goBody('\tanswer, err := io.Call("Foreign", "look", in)\n\tif err != nil {\n\t\treturn 502, nil\n\t}\n\treturn answer.Status, nil'), 'utf8');
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    console.error = (...args: unknown[]) => { err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    await main(['check', join(dir, 'main.arc')]);
    assert.doesNotMatch(out.join('\n') + err.join('\n'), /W048/);
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the build writes the route table for a go remote effect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-remote-'));
  try {
    const mod = parse(foreignSpec, 'main.arc');
    await buildExample(mod, dir, { reference: true, implDir: null });
    const main = await readFile(join(dir, '.arcod', 'build', 'service', 'main.go'), 'utf8');
    assert.match(main, /"Foreign[.]look"/);
    assert.match(main, /Env: "FOREIGN_URL"/);
    assert.match(main, /arcodio[.]Connect[(]remoteRoutes[)]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
