// A137/A138: check reads a Python or Go body's `def`/`func` signature, but
// only the language's own parser decides the rest. build refuses a body it
// cannot splice (B255, B256); check has the same text in hand and names the
// file and line before anyone starts a build (B257 did this for Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { goSourceProblem, pythonSourceProblem } from '../src/syntax.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
// gofmt has no --version; a valid file on stdin is the cheapest probe.
const hasGo = spawnSync('gofmt', ['-e'], { input: 'package main\n', encoding: 'utf8' }).status === 0;

const PY = [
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
].join('\n');

const GO = PY.replace('language: python', 'language: go');

function codes(spec: string, options: Parameters<typeof check>[1], code: string) {
  return check(parse(spec, 'main.arc'), options).filter((item) => item.code === code);
}

test('an unclosed parenthesis in a Python body is A137 with its line', { skip: hasPython ? false : 'no python3 on PATH' }, () => {
  const body = 'def ping(input, io):\n  return (\n';
  const found = codes(PY, { implPython: { ping: body } }, 'A137');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.file, 'impl/ping.py');
  assert.equal(found[0]!.range.line, 2, 'the line the parser stops on');
  assert.match(found[0]!.message, /is not valid Python: SyntaxError/);
});

test('a Python body filed flat and under its service is blamed once', { skip: hasPython ? false : 'no python3 on PATH' }, () => {
  const body = 'def ping(input, io):\n  return (\n';
  const found = codes(PY, { implPython: { ping: body, 'Py/ping': body } }, 'A137');
  assert.equal(found.length, 1, 'the same text is one body, not two');
});

test('the flat file names the body even when the service sorts first', { skip: hasPython ? false : 'no python3 on PATH' }, () => {
  // A one-service module carries both keys; the file on disk is impl/ping.py,
  // so that is the path the author has to open.
  const body = 'def ping(input, io):\n  return (\n';
  const found = codes(PY, { implPython: { 'AA/ping': body, ping: body } }, 'A137');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.file, 'impl/ping.py');
});

test('a valid Python body is not blamed', { skip: hasPython ? false : 'no python3 on PATH' }, () => {
  const body = 'def ping(input, io):\n    return "ok"\n';
  assert.deepEqual(codes(PY, { implPython: { ping: body } }, 'A137'), []);
});

test('an unclosed brace in a Go body is A138', { skip: hasGo ? false : 'no gofmt on PATH' }, () => {
  const body = 'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn nil, nil\n';
  const found = codes(GO, { implGoBodies: { 'Py/ping': body } }, 'A138');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.file, 'impl/Py/ping.go');
  assert.match(found[0]!.message, /is not valid Go: /);
});

test('a valid Go body is not blamed', { skip: hasGo ? false : 'no gofmt on PATH' }, () => {
  const body = 'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn "ok", nil\n}\n';
  assert.deepEqual(codes(GO, { implGoBodies: { 'Py/ping': body } }, 'A138'), []);
});

test('a probe reports the body line, not the wrapper', { skip: hasGo ? false : 'no gofmt on PATH' }, () => {
  // gofmt reports the EOF on the wrapper's second line; the body's line 1 is
  // what the author has to fix.
  assert.equal(goSourceProblem('func F() {\n', 'x.go')?.line, 1);
  assert.equal(pythonSourceProblem('def f():\n  return (\n', 'x.py')?.line, 2);
});

function load(dir: string, ext: string, prefix = '', out: Record<string, string> = {}): Promise<Record<string, string>> {
  return (async () => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (entry.name === '.arcod' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await load(path, ext, prefix + entry.name + '/', out);
      else if (entry.name.endsWith(ext)) out[prefix + entry.name.slice(0, -ext.length)] = await readFile(path, 'utf8');
    }
    return out;
  })();
}

test('a host without the interpreter skips the probe, not the check', () => {
  // build treats a missing python3/gofmt as "nothing to prove here"; check must
  // do the same, or an editor on a node-only host would see a crash.
  const before = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    assert.equal(pythonSourceProblem('def f():\n  return (\n', 'x.py'), null);
    assert.equal(goSourceProblem('func F() {\n', 'x.go'), null);
  } finally {
    process.env.PATH = before;
  }
});

test('A137/A138 stay quiet on every demo body', { skip: hasPython && hasGo ? false : 'needs python3 and gofmt' }, async () => {
  const demos = (await readdir(join(root, 'examples'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  let seenPython = 0;
  let seenGo = 0;
  const blamed: string[] = [];
  for (const demo of demos.sort()) {
    let spec;
    try {
      spec = await readFile(join(root, 'examples', demo, 'main.arc'), 'utf8');
    } catch {
      continue;
    }
    const implPython = await load(join(root, 'examples', demo, 'impl'), '.py');
    const implGoBodies = await load(join(root, 'examples', demo, 'impl'), '.go');
    seenPython += Object.keys(implPython).length;
    seenGo += Object.keys(implGoBodies).length;
    for (const diag of check(parse(spec, join('examples', demo, 'main.arc')), { implPython, implGoBodies })) {
      if (diag.code === 'A137' || diag.code === 'A138') blamed.push(diag.file + ': ' + diag.message);
    }
  }
  assert.ok(seenPython + seenGo >= 5, 'the scan read ' + (seenPython + seenGo) + ' demo bodies');
  assert.deepEqual(blamed, [], 'a probe blamed a demo body the build accepts');
});
