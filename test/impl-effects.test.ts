// B121: effects { allow … } guarded the model but never the body, so
// io.mailSend(...) without allow mail.send passed check while W011 called the
// capability unused. A004 names the call with its body file and line; the read
// family of a store (get/fetch/seen/takeIf) stays covered by the uses line,
// because the examples honestly write those without a matching allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const HEAD = `module effects @0.1.0 {}

use capability arcod.std.kv @1

type Note = { id: string, body: string }
`;

function spec(effects: string): string {
  return HEAD + `
service Notes : http {
  uses store: kv

  effects {
    ${effects}
  }

  contract {
    public op save() -> string {
      route: "POST /v1/notes"
      effects: store.set
      post: result != null
    }
  }
}

environment dev {}
`;
}

const SAVE = [
  'export async function save(input, io) {',
  '  await io.set("note:1", { b: "x", h: null });',
  '  await io.del("note:1");',
  '  return { result: "ok" };',
  '}',
  '',
].join('\n');

function diagnostics(effects: string, body: string) {
  return check(parse(spec(effects), 'main.arc'), { impl: { save: body } });
}

test('A004: a body call outside allow is named with the file and the line', () => {
  const found = diagnostics('allow store.set', SAVE).filter((item) => item.code === 'A004');
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0]?.file, 'impl/save.mjs');
  assert.equal(found[0]?.range.line, 3);
  assert.match(found[0]?.message ?? '', /store\.del/);
  assert.match(found[0]?.hint ?? '', /add store\.del to allow/);
});

test('A021: a body call the service denies is an error, not a warning', () => {
  const diags = diagnostics('allow store.set\n    deny store.del', SAVE);
  assert.equal(diags.filter((item) => item.code === 'A004').length, 0);
  const denied = diags.filter((item) => item.code === 'A021');
  assert.equal(denied.length, 1, JSON.stringify(denied));
  assert.equal(denied[0]?.file, 'impl/save.mjs');
});

test('the read family of the store needs no allow entry', () => {
  const body = [
    'export async function save(input, io) {',
    '  const seen = await io.seen("note:1");',
    '  const record = await io.get("note:1");',
    '  return { result: seen && record ? "ok" : "no" };',
    '}',
    '',
  ].join('\n');
  const diags = diagnostics('allow store.set', body);
  assert.equal(diags.filter((item) => item.code === 'A004' || item.code === 'A021').length, 0, JSON.stringify(diags));
});

test('a service with no effects block keeps its old silence', () => {
  const source = HEAD + `
service Notes : http {
  uses store: kv

  contract {
    public op save() -> string {
      route: "POST /v1/notes"
      post: result != null
    }
  }
}

environment dev {}
`;
  const diags = check(parse(source, 'main.arc'), { impl: { save: SAVE } });
  assert.equal(diags.filter((item) => item.code === 'A004').length, 0);
});

test('A004: mail is matched by its runtime name, not the effect key', () => {
  const source = `module post @0.1.0 {}

use capability arcod.std.kv @1
use capability arcod.std.mail @1

service Post : http {
  uses store: kv
  uses post: mail

  effects {
    allow store.set, post.send
  }

  contract {
    public op save() -> string {
      route: "POST /v1/send"
      post: result != null
    }
  }
}

environment dev {}`;
  const body = [
    'export async function save(input, io) {',
    '  await io.mailSend({ from: "a@x", to: "b@x", subject: "s", text: "t" });',
    '  return { result: "ok" };',
    '}',
    '',
  ].join('\n');
  const diags = check(parse(source, 'main.arc'), { impl: { save: body } });
  assert.equal(diags.filter((item) => item.code === 'A004' || item.code === 'A027').length, 0, JSON.stringify(diags));
});

test('A027: a body method whose capability the service never declares is named', () => {
  const body = [
    'export async function save(input, io) {',
    '  await io.mailSend({ from: "a@x", to: "b@x", subject: "s", text: "t" });',
    '  return { result: "ok" };',
    '}',
    '',
  ].join('\n');
  const diags = diagnostics('allow store.set', body);
  const found = diags.filter((item) => item.code === 'A027');
  assert.equal(found.length, 1, JSON.stringify(diags));
  assert.match(found[0]?.message ?? '', /no uses of mail/);
});
