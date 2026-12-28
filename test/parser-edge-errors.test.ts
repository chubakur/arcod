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

test('module header refuses a bad use word, unquoted include and out-of-range error status', () => {
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'use widget X', 'a.arc'), /expected module or capability/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'include ./billing.arc', 'a.arc'), /include takes a quoted path/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'error Locked status 200', 'a.arc'), /error status must be an http error code/);
});

test('a file: clause must name a quoted media type, a media type and a filename', () => {
  const fileOp = (clause: string) => [
    'module m @0.1.0 {}',
    'use capability arcod.std.blob @1',
    'service S : http {',
    '  uses files: blob',
    '  contract {',
    '    public op get() -> bytes {',
    '      route: "GET /v1/get"',
    '      ' + clause,
    '    }',
    '  }',
    '}',
  ].join(L);
  assert.throws(() => parse(fileOp('file: text/csv, "x.csv"'), 'a.arc'), /file expects a quoted media type/);
  assert.throws(() => parse(fileOp('file: "csv", "x.csv"'), 'a.arc'), /file: media type must look like/);
  assert.throws(() => parse(fileOp('file: "text/csv"'), 'a.arc'), /file also names the download file/);
});

test('every and cron refuse a non-duration and an unquoted expression', () => {
  const jobClause = (clause: string) => [
    'module m @0.1.0 {}',
    'service S : http { contract { job tick() { ' + clause + ' } } }',
  ].join(L);
  assert.throws(() => parse(jobClause('every: 30'), 'a.arc'), /every expects a duration/);
  assert.throws(() => parse(jobClause('cron: 5'), 'a.arc'), /cron expects a quoted five-field expression/);
});

test('a unique tuple cannot mix record types', () => {
  const src = [
    'module m @0.1.0 {}',
    'type A = { x: string }',
    'type B = { y: string }',
    'service S : http {',
    '  rules { unique A.x, B.y }',
    '  contract { public op p() -> string { route: "GET /" } }',
    '}',
  ].join(L);
  assert.throws(() => parse(src, 'a.arc'), /a unique tuple must stay on one record type/);
});

test('an example section must be given, when or then and catchup is validated', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract { public op p() -> string { route: "GET /" } }',
    '  examples { example e { bogus { } } }',
    '}',
  ].join(L);
  assert.throws(() => parse(src, 'a.arc'), /expected given, when or then, got bogus/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'workflow W { trigger manual catchup: sometimes }', 'a.arc'), /catchup must be none, last or all/);
});

test('a screen title must be quoted', () => {
  assert.throws(() => parse(ui('  screen room { title: 5 }'), 'a.arc'), /screen title requires a quoted string/);
});

test('op modifiers refuse internal auth, stream on a job and transactional on a job', () => {
  const contract = (member: string) => [
    'module m @0.1.0 {}',
    'service S : http { contract { ' + member + ' } }',
  ].join(L);
  assert.throws(() => parse(contract('internal auth op x() -> string { }'), 'a.arc'), /internal.*and.*auth.*mutually exclusive/);
  assert.throws(() => parse(contract('public auth op x() -> string { }'), 'a.arc'), /public and auth are mutually exclusive/);
  assert.throws(() => parse(contract('auth stream job tick() { }'), 'a.arc'), /stream.*belongs on an op/);
  assert.throws(() => parse(contract('transactional job tick() { }'), 'a.arc'), /transactional.*belongs on an op/);
});

test('workflow overlap takes only skip, queue or parallel', () => {
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'workflow W { trigger manual overlap: sometimes }', 'a.arc'), /overlap must be skip, queue or parallel/);
});

test('service migrations, rules and environment members are validated', () => {
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'service S : http { migrations: sometimes }', 'a.arc'), /migrations expects manual or auto/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'service S : http { rules { bogus X } }', 'a.arc'), /unknown rule/);
  assert.throws(() => parse('module m @0.1.0 {}' + L + 'environment dev { bogus }', 'a.arc'), /unexpected environment member/);
});

test('a duplicate meta key is refused', () => {
  assert.throws(
    () => parse('module m @0.1.0 { meta { status: "draft" status: "live" } }', 'a.arc'),
    /duplicate meta key "status"/,
  );
});

test('op clauses retry, status, relay, every and cron refuse bad values', () => {
  const opClause = (clause: string) => [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op p() -> string {',
    '      route: "GET /p"',
    '      ' + clause,
    '    }',
    '  }',
    '}',
  ].join(L);
  assert.throws(() => parse(opClause('retry: -1'), 'a.arc'), /retry expects a non-negative integer/);
  assert.throws(() => parse(opClause('status: bogus'), 'a.arc'), /status expects a code or a named outcome/);
  assert.throws(() => parse(opClause('status: 700'), 'a.arc'), /status expects an HTTP status code/);
  assert.throws(() => parse(opClause('relay: code'), 'a.arc'), /relay expects .status./);
  assert.throws(() => parse(opClause('every: 30s'), 'a.arc'), /every. belongs on a job/);
  assert.throws(() => parse(opClause('cron: "0 3 * * *"'), 'a.arc'), /cron. belongs on a job/);
  assert.throws(() => parse(opClause('bogus: 1'), 'a.arc'), /unknown op clause "bogus"/);
});

test('a failure hook is an own op, a slide title is quoted and onFail is validated', () => {
  assert.throws(() => parse([
    'module m @0.1.0 {}',
    'service S : http { contract { job tick() { on failure: Other.op } } }',
  ].join(L), 'a.arc'), /on failure expects an own operation/);
  assert.throws(() => parse(ui('  slide 5 { }'), 'a.arc'), /slide requires a quoted title/);
  assert.throws(() => parse([
    'module m @0.1.0 {}',
    'workflow W {',
    '  trigger manual',
    '  step s() { call: S.p onFail: sometimes }',
    '}',
  ].join(L), 'a.arc'), /onFail must be stop, skip, retry or continue/);
});

test('stray top-level, service and expression tokens are named', () => {
  assert.throws(() => parse('module m @0.1.0 {} garbage', 'a.arc'), /unexpected top-level token "garbage"/);
  assert.throws(() => parse('module m @0.1.0 {' + L, 'a.arc'), /missing closing .* for the module header/);
  assert.throws(() => parse('module m @0.1.0 {} service S : http { bogus }', 'a.arc'), /unexpected member "bogus"/);
  assert.throws(() => parse([
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op p() -> string {',
    '      route: "GET /p"',
    '      pre: ]',
    '    }',
    '  }',
    '}',
  ].join(L), 'a.arc'), /unexpected token in expression/);
});
