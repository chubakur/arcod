// Error branches of the parser that the happy-path examples never reach:
// include/line grammar, file: filename, screen/component block EOF and
// unknown clauses, negative component numbers, and the trigger form.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';

const L = String.fromCharCode(10);
const ui = (body: string) => ['module m @0.1.0 {}', 'ui Board {', '  kind: component', '  route: "/"', body, '}'].join(L);
const unclosedUi = (body: string) => ['module m @0.1.0 {}', 'ui Board {', '  kind: component', '  route: "/"', body].join(L);

test('include takes one path per line', () => {
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'include "a.arc" "b.arc"' + L, 'a.arc'), /include takes one path per line/);
});

test('a parenthesised type expression parses', () => {
  const mod = parse('module m @0.1.0 {}' + L + 'type X = (int)' + L, 'a.arc');
  assert.equal(mod.types[0]?.name, 'X');
});

test('a file: download name must be a quoted non-empty string', () => {
  const src = [
    'module m @0.1.0 {}',
    'use capability arcod.std.blob @1',
    'service S : http {',
    '  uses files: blob',
    '  contract {',
    '    public op get() -> bytes {',
    '      route: "GET /v1/get"',
    '      file: "text/csv", ""',
    '    }',
    '  }',
    '}',
  ].join(L);
  assert.throws(() => parse(src, 'a.arc'), /file: filename must be a quoted non-empty string/);
});

test('screen live must be a quoted template and unknown tokens are refused', () => {
  assert.throws(() => parse(ui('  screen room { live: 5 }'), 'a.arc'), /screen live requires a quoted topic template/);
  assert.throws(() => parse(ui('  screen room { 123 }'), 'a.arc'), /expected a screen property/);
  assert.throws(() => parse(unclosedUi('  screen room { title: "x"'), 'a.arc'), /missing closing .* for screen room/);
});

test('component blocks refuse a missing brace, stray token and non-literal value', () => {
  assert.throws(() => parse(unclosedUi('  screen room { Heading { text: "x"'), 'a.arc'), /missing closing .* for component Heading/);
  assert.throws(() => parse(ui('  screen room { Card { 123 } }'), 'a.arc'), /expected a property or a nested component in Card/);
  assert.throws(() => parse(ui('  screen room { Heading { text: (1) } }'), 'a.arc'), /Heading\.text requires a quoted string/);
});

test('a negative component number keeps its sign', () => {
  const src = ui('  screen room { Heading { text: "x", level: -7 } }');
  assert.match(formatSource(src, 'a.arc'), /level: -7/);
});

test('unknown saga, workflow and step clauses are named', () => {
  assert.throws(() => parse([
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract { op report() -> string {} }',
    '  saga s { step one { call: report bogus: 1 } }',
    '}',
  ].join(L), 'a.arc'), /unexpected saga step clause "bogus"/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'workflow W { trigger manual bogus: 1 }' + L, 'a.arc'), /unexpected workflow clause "bogus"/);
  assert.throws(() => parse([
    'module m @0.1.0 {}',
    'workflow W {',
    '  trigger manual',
    '  step s() { call: S.p bogus: 1 }',
    '}',
  ].join(L), 'a.arc'), /unexpected step clause "bogus"/);
});

test('a trigger must be a call, manual, after or at', () => {
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'workflow W { trigger 5 }' + L, 'a.arc'), /trigger must be cron/);
});
