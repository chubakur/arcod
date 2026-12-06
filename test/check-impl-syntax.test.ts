// A Node body is spliced into the generated module, so a top-level `return`
// or an unclosed brace is a SyntaxError only the container saw; since B252 the
// build runs `node --check` and refuses the tree, but the editor's check said
// nothing. check now parses each body as a script after the emitter's export
// rewrite and names the file and the line (A136).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const NL = String.fromCharCode(10);

const SPEC = [
  'module syntax @0.1.0 {}',
  '',
  'service Api : http {',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
].join(NL);

const codes = (impl: Record<string, string>) =>
  check(parse(SPEC, 'main.arc'), { impl }).filter((item) => item.code === 'A136');

test('a body with a top-level return is A136 with its line', () => {
  const body = [
    'export async function ping(input, io) {',
    '  if (input.x) return "early";',
    '}',
    'return "late";',
    '',
  ].join(NL);
  const found = codes({ ping: body });
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'error');
  assert.equal(found[0].file, 'impl/ping.mjs');
  assert.match(found[0].message, /does not parse: Illegal return statement/);
  assert.equal(found[0].range.line, 4, 'the line names the top-level return');
});

test('an unclosed brace is A136', () => {
  const found = codes({ ping: 'export async function ping(input, io) {' + NL });
  assert.equal(found.length, 1);
  assert.match(found[0].message, /Unexpected end of input/);
  assert.match(found[0].hint ?? '', /close the brace/, 'the hint names the missing brace');
});

test('a valid body is quiet, with or without the export keyword', () => {
  const exported = [
    'export async function ping(input, io) {',
    '  return "ok";',
    '}',
  ].join(NL);
  const plain = ['async function ping(input, io) {', '  return "ok";', '}'].join(NL);
  assert.deepEqual(codes({ ping: exported }), []);
  assert.deepEqual(codes({ ping: plain }), []);
});

test('a body that imports a module still parses under the stripped form', () => {
  // B261: implImportBundle removes exactly these statements before splicing,
  // so the import is not a reason to skip the body's own syntax.
  const body = [
    'import { tokenize } from "./lib/tokenize.mjs";',
    'export async function ping(input, io) {',
    '  return tokenize(input.x);',
    '}',
  ].join(NL);
  assert.deepEqual(codes({ ping: body }), []);
});

test('a top-level return under an import is A136 with the body line', () => {
  const body = [
    'import { tokenize } from "./lib/tokenize.mjs";',
    'export async function ping(input, io) {',
    '  if (input.x) return tokenize(input.x);',
    '}',
    'return "late";',
    '',
  ].join(NL);
  const found = codes({ ping: body });
  assert.equal(found.length, 1);
  assert.match(found[0].message, /Illegal return statement/);
  assert.equal(found[0].range.line, 5, 'the import line stays in place');
});

test('an unclosed brace under a multi-line import is A136 on its own line', () => {
  const body = [
    'import {',
    '  tokenize,',
    '  split,',
    '} from "./lib/tokenize.mjs";',
    'export async function ping(input, io) {',
    '  return tokenize(input.x);',
    '',
  ].join(NL);
  const found = codes({ ping: body });
  assert.equal(found.length, 1);
  assert.match(found[0].message, /Unexpected end of input/);
  assert.equal(found[0].range.line, 7, 'a three-line import keeps its lines');
});

test('a side-effect import does not hide a broken body', () => {
  const body = [
    'import "./lib/register.mjs";',
    'export async function ping(input, io) {',
    '  return "ok";',
    '}',
    'const broken = {',
    '',
  ].join(NL);
  const found = codes({ ping: body });
  assert.equal(found.length, 1);
  assert.equal(found[0].range.line, 6);
});

test('an import shape the bundler refuses stays with A109', () => {
  // A namespace import is not rewritten by implImportBundle; the build refuses
  // it with A109, so the probe must not blame the import as a syntax error too.
  const body = [
    'import * as lib from "./lib/tokenize.mjs";',
    'export async function ping(input, io) {',
    '  return lib.tokenize(input.x);',
    '}',
    'return "late";',
    '',
  ].join(NL);
  const found = check(parse(SPEC, 'main.arc'), {
    impl: { ping: body },
    implModules: { 'lib/tokenize.mjs': 'export function tokenize(x) { return x; }' + NL },
  });
  assert.deepEqual(found.filter((item) => item.code === 'A136'), []);
  assert.equal(found.filter((item) => item.code === 'A109').length, 1);
});

test('a default export is left to A096, not reported twice', () => {
  const body = ['export default async function ping(input, io) {', '  return "ok";', '}'].join(NL);
  const found = check(parse(SPEC, 'main.arc'), { impl: { ping: body } });
  assert.deepEqual(found.filter((item) => item.code === 'A136'), []);
  assert.equal(found.filter((item) => item.code === 'A096').length, 1);
});

test('impl/lib.mjs parses under the same rules', () => {
  const body = ['export async function ping(input, io) {', '  return helper();', '}'].join(NL);
  const found = check(parse(SPEC, 'main.arc'), {
    impl: { ping: body },
    implLib: ['export function helper() {', '  return "ok";', '}'].join(NL),
  }).filter((item) => item.code === 'A136');
  assert.deepEqual(found, []);
  const broken = check(parse(SPEC, 'main.arc'), {
    impl: { ping: body },
    implLib: 'export function helper() {' + NL,
  }).filter((item) => item.code === 'A136');
  assert.equal(broken.length, 1);
  assert.equal(broken[0].file, 'impl/lib.mjs');
});

test('a top-level await body is left to the build', () => {
  const body = [
    'const ready = await Promise.resolve(1);',
    'export async function ping(input, io) {',
    '  return String(ready);',
    '}',
  ].join(NL);
  assert.deepEqual(codes({ ping: body }), []);
});
