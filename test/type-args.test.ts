// A086/A087 — arguments refine a builtin name. B128 (owner, 2026-11-19): a
// declared type that finally names a builtin may be refined where it is used
// (`type Slug = string` plus `Slug(max: 40)`); check reads those arguments
// against the builtin's own rule and every emitter publishes the bound. A086
// is reserved for the case nothing can read: arguments on a record, an enum or
// a union.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

function moduleOf(body: string): ReturnType<typeof parse> {
  return parse('module m @0.1.0 {\n}\n\n' + body + '\n', 'types.arc');
}

function a086(body: string): ReturnType<typeof check> {
  return check(moduleOf(body)).filter((item) => item.code === 'A086');
}

function a087(body: string): ReturnType<typeof check> {
  return check(moduleOf(body)).filter((item) => item.code === 'A087');
}

function a099(body: string): ReturnType<typeof check> {
  return check(moduleOf(body)).filter((item) => item.code === 'A099');
}

const title = 'type Title = string(max: 80)\n';

test('a refinement on a type that names a builtin is clean (B128)', () => {
  const diags = a086(title + 'type Account = { name: Title(min: 3) }');
  assert.deepEqual(diags, []);
});

test('a chain of aliases still reaches the builtin', () => {
  const diags = a086(title + 'type Short = Title(min: 5)\ntype Account = { name: Short(max: 20) }');
  assert.deepEqual(diags, []);
});

test('an argument the builtin does not read is A087 on the use site', () => {
  const diags = a087(title + 'type Account = { name: Title(mx: 3) }');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].severity, 'error');
  assert.match(diags[0].message, /unknown argument "mx" for Title/);
  assert.match(diags[0].hint ?? '', /known arguments on Title: min, max, format/);
});

test('a bound on an alias must still be a number', () => {
  const diags = a087(title + 'type Account = { name: Title(max: unlimited) }');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Title\(max:\) needs a number/);
});

test('a type argument on a refined alias is A087, not a dropped generic', () => {
  const diags = a087(title + 'type Account = { name: Title<uuid> }');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Title refines string, which takes no type argument/);
});

test('format on an alias follows the string rule: empty, unknown, email', () => {
  const empty = a087(title + 'type Account = { name: Title(format: "") }');
  assert.equal(empty.length, 1);
  assert.match(empty[0].message, /Title\(format: \.\.\.\) needs a format name/);
  const unknown = a087(title + 'type Account = { name: Title(format: "xml") }');
  assert.equal(unknown.length, 1);
  assert.match(unknown[0].message, /unknown string format xml on Title/);
  const valid = a087(title + 'type Account = { name: Title(format: "email") }');
  assert.deepEqual(valid, []);
});

test('an alias of a builtin that reads nothing rejects every argument', () => {
  const diags = a087('type Id = uuid\ntype Account = { id: Id(max: 5) }');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Id refines uuid, which takes no arguments/);
});

test('an enum takes no arguments either', () => {
  const diags = a086('enum Plan { free, pro }\ntype Account = { plan: Plan(max: 5) }');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Plan/);
});

test('a record alias has nothing to refine: every call site is A086', () => {
  const body = [
    'type Item = { id: uuid }',
    'service Items : http {',
    '  contract {',
    '    public op read(name: Item(min: 2)) -> list<Item(max: 4)> {',
    '      route: "GET /v1/items"',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const diags = a086(body);
  assert.equal(diags.length, 2, diags.map((item) => item.message).join('; '));
  assert.deepEqual(diags.map((item) => item.range.line).sort((a, b) => a - b), [7, 7]);
});

test('the same fact written where the builtin is declared is clean', () => {
  const diags = a086(title + 'type Account = { name: Title, bio: string(max: 200) }');
  assert.deepEqual(diags, []);
});

test('builtin generic arguments are not mistaken for refinements', () => {
  const diags = a086('type Item = { id: uuid }\ntype Page = { items: list<Item> }');
  assert.deepEqual(diags, []);
});

test('a misspelled string argument is A087, not a dropped bound', () => {
  const diags = a087('type Account = { name: string(mx: 80) }');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].severity, 'error');
  assert.match(diags[0].message, /unknown argument "mx" for string/);
  assert.match(diags[0].hint ?? '', /min, max, format/);
});

test('a builtin with no argument readers rejects any argument', () => {
  const diags = a087('type Account = { active: bool(max: 5) }');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /bool takes no arguments/);
});

test('list and map count their type arguments', () => {
  const list = a087('type Item = { id: uuid }\ntype Page = { items: list<Item, Item> }');
  assert.equal(list.length, 1);
  assert.match(list[0].message, /list takes 1 type argument, got 2/);
  const map = a087('type Page = { byId: map<uuid> }');
  assert.equal(map.length, 1);
  assert.match(map[0].message, /map takes 2 type arguments, got 1/);
});

test('a bound must be a number, not a string or an identifier', () => {
  const text = a087('type Account = { age: int(min: "1") }');
  assert.equal(text.length, 1);
  assert.match(text[0].message, /int\(min:\) needs a number/);
  const ident = a087('type Account = { name: string(max: unlimited) }');
  assert.equal(ident.length, 1);
  assert.match(ident[0].message, /string\(max:\) needs a number/);
  const fraction = a087('type Account = { age: int(max: 2.5) }');
  assert.equal(fraction.length, 1);
  assert.match(fraction[0].message, /int\(max:\) needs a whole number/);
});

test('the documented argument sets stay clean', () => {
  const diags = a087('type Item = { id: uuid }\ntype Account = { name: string(min: 1, max: 80, format: email), photo: bytes(max: 2mb), age: int(min: 0, max: 150) }\ntype Page = { items: list<Item>, byId: map<uuid, Item> }');
  assert.deepEqual(diags, []);
});

// A099 — a bound is a count or a size. bytes(max: 5s) read the 5 and dropped
// the unit, so check stayed clean, OpenAPI published five bytes and the
// runtime enforced five bytes: the author wrote a time and got a size.
test('a time unit on a bound is A099, not a silent five bytes', () => {
  const bytes = a099('type Body = bytes(max: 5s)');
  assert.equal(bytes.length, 1);
  assert.equal(bytes[0].severity, 'error');
  assert.match(bytes[0].message, /max bound is a size, not a time: 5s/);
  assert.match(bytes[0].hint ?? '', /\(max: 64kb\)/);
  const text = a099('type Account = { name: string(min: 2h) }');
  assert.equal(text.length, 1);
  assert.match(text[0].message, /min bound is a size, not a time: 2h/);
  assert.match(text[0].hint ?? '', /\(max: 80\)/);
  const unknown = a099('type Body = bytes(max: 5q)');
  assert.equal(unknown.length, 1);
  assert.match(unknown[0].message, /max bound has no size unit: 5q/);
  // An integer bound is already A087 ("needs a whole number"): one code per
  // mistake is enough.
  assert.deepEqual(a099('type Age = int(max: 5s)'), []);
});

test('a size unit and a plain count stay clean', () => {
  assert.deepEqual(a099('type Body = bytes(min: 1kb, max: 64kb)\ntype Small = bytes(max: 512)\ntype One = bytes(max: 5b)\ntype Name = string(max: 80)'), []);
});
