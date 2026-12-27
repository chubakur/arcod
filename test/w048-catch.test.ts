// B219: W048 offers "catch the failure in the body" as an alternative to
// declaring an error, so a body that does exactly that must not keep the
// warning. The clause alone said "declares no error"; the body is the other
// half of the answer. A call that is not wrapped, or wrapped by a try that has
// only a finally, still warns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check, tryCatchBodyRanges } from '../src/check.ts';

function spec(): string {
  return [
    'module m @0.1.0 {}',
    'use capability arcod.std.llm @1',
    'type Answer = { status: int, body: string }',
    '',
    'external service Foreign : http {',
    '  contract {',
    '    op look(id: string) -> Answer {',
    '      route: "POST /v1/look"',
    '    }',
    '    op ping(id: string) -> Answer {',
    '      route: "POST /v1/ping"',
    '    }',
    '  }',
    '}',
    '',
    'service Api : http {',
    '  uses brain: llm',
    '  contract {',
    '    public op guarded(id: string) -> Answer {',
    '      route: "POST /v1/guarded"',
    '      effects: Foreign.look',
    '    }',
    '    public op plain(id: string) -> Answer {',
    '      route: "POST /v1/plain"',
    '      effects: Foreign.look',
    '    }',
    '    public op elsewhere(id: string) -> Answer {',
    '      route: "POST /v1/elsewhere"',
    '      effects: Foreign.look',
    '    }',
    '    public op finallyOnly(id: string) -> Answer {',
    '      route: "POST /v1/finally"',
    '      effects: Foreign.look',
    '    }',
    '    public op ask(id: string) -> Answer {',
    '      route: "POST /v1/ask"',
    '      effects: brain.chat',
    '    }',
    '    public op askBare(id: string) -> Answer {',
    '      route: "POST /v1/ask-bare"',
    '      effects: brain.chat',
    '    }',
    '  }',
    '}',
    'environment prod { bind brain -> ollama }',
  ].join(String.fromCharCode(10));
}

function w048(bodies: Record<string, string>) {
  const mod = parse(spec(), 'w048.arc');
  return check(mod, { impl: bodies }).filter((diag) => diag.code === 'W048');
}

// The module has six operations, so a body map that fills one of them still
// warns for the other five; a case asks about its own operation only.
function warnsFor(bodies: Record<string, string>, op: string) {
  return w048(bodies).filter((diag) => diag.path === 'services.Api.contract.' + op + '.effects');
}

const caught = [
  'export async function guarded(input, io) {',
  '  try {',
  "    const answer = await io.remote('Foreign', 'look', { id: input.id });",
  '    return { result: { status: Number(answer.status), body: String(answer.body) } };',
  '  } catch (error) {',
  "    return { result: { status: 503, body: 'unavailable' } };",
  '  }',
  '}',
].join(String.fromCharCode(10));

const bare = [
  'export async function plain(input, io) {',
  "  const answer = await io.remote('Foreign', 'look', { id: input.id });",
  '  return { result: { status: Number(answer.status), body: String(answer.body) } };',
  '}',
].join(String.fromCharCode(10));

// The try wraps a different call: the Foreign.look below it is still bare.
const otherCall = [
  'export async function elsewhere(input, io) {',
  '  try {',
  "    const ping = await io.remote('Foreign', 'ping', { id: input.id });",
  '    void ping;',
  '  } catch (error) {',
  "    return { result: { status: 503, body: 'ping down' } };",
  '  }',
  "  const answer = await io.remote('Foreign', 'look', { id: input.id });",
  '  return { result: { status: Number(answer.status), body: String(answer.body) } };',
  '}',
].join(String.fromCharCode(10));

const finallyOnly = [
  'export async function finallyOnly(input, io) {',
  '  try {',
  "    const answer = await io.remote('Foreign', 'look', { id: input.id });",
  '    return { result: { status: Number(answer.status), body: String(answer.body) } };',
  '  } finally {',
  '    await io.save(input.id, { b: "{}", h: null });',
  '  }',
  '}',
].join(String.fromCharCode(10));

const chatCaught = [
  'export async function ask(input, io) {',
  '  try {',
  "    const reply = await io.chat([{ role: 'user', content: input.id }], null);",
  "    return { result: { status: 200, body: reply.content } };",
  '  } catch (error) {',
  "    return { result: { status: 503, body: 'model down' } };",
  '  }',
  '}',
].join(String.fromCharCode(10));

const chatBare = [
  'export async function askBare(input, io) {',
  "  const reply = await io.chat([{ role: 'user', content: input.id }], null);",
  "  return { result: { status: 200, body: reply.content } };",
  '}',
].join(String.fromCharCode(10));

test('a try/catch around the remote call silences W048', () => {
  const diags = w048({ guarded: caught, plain: bare, elsewhere: otherCall, finallyOnly, ask: chatCaught, askBare: chatBare });
  const names = diags.map((diag) => diag.message.split(' ')[0]);
  assert.deepEqual(names.sort(), ['askBare', 'elsewhere', 'finallyOnly', 'plain'].sort());
});

test('the very example from the issue is clean', () => {
  assert.deepEqual(warnsFor({ guarded: caught }, 'guarded'), []);
});

test('a try around another call does not cover the bare one', () => {
  const diags = warnsFor({ elsewhere: otherCall }, 'elsewhere');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Foreign\.look/);
});

test('a finally without a catch is not a handler', () => {
  assert.equal(warnsFor({ finallyOnly }, 'finallyOnly').length, 1);
});

test('a caught llm.chat is answered, a bare one still warns', () => {
  assert.deepEqual(warnsFor({ ask: chatCaught }, 'ask'), []);
  const bareDiags = warnsFor({ askBare: chatBare }, 'askBare');
  assert.equal(bareDiags.length, 1);
  assert.match(bareDiags[0].message, /brain\.chat/);
});

test('no body keeps the warning', () => {
  const diags = w048({});
  assert.equal(diags.length, 6);
});

// The scanner is a heuristic, so its blind spots are pinned: a "try" inside a
// string or a comment opens nothing, and a brace inside a string does not close
// the block early.
test('a try inside a literal or comment is not a handler', () => {
  const text = [
    'const note = "try { not code";',
    '// try { also not code',
    'const other = \'try { nor this\';',
    'export async function guarded(input, io) {',
    '  return { result: { status: 1 } };',
    '}',
  ].join(String.fromCharCode(10));
  assert.deepEqual(tryCatchBodyRanges(text), []);
});

test('a brace inside a string does not close the try block', () => {
  const text = [
    'export async function guarded(input, io) {',
    '  try {',
    '    const brace = "}";',
    '    await io.remote("Foreign", "look", { id: brace });',
    '  } catch (error) {',
    '    return { result: { status: 503 } };',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const ranges = tryCatchBodyRanges(text);
  assert.equal(ranges.length, 1);
  const call = text.indexOf('io.remote(');
  assert.ok(ranges[0]![0] < call && call < ranges[0]![1], 'the call sits inside the try body');
});

// The scanner stops at end of file rather than guessing: an unterminated
// comment, string or block is a blind spot, so no handler is claimed and the
// warning stays. None of these shapes may throw.
test('an unterminated literal, comment or brace opens no handler', () => {
  const cases = [
    '/* try { await io.remote("Foreign", "look", {}); } catch (e) {}',
    'try { // no newline and no brace',
    'try { const s = "unterminated',
    'try { await io.remote("Foreign", "look", {});',
  ];
  for (const text of cases) assert.deepEqual(tryCatchBodyRanges(text), [], text);
});

test('an escaped quote does not match a different effect name', () => {
  const body = [
    'export async function guarded(input, io) {',
    '  const answer = await io.remote("For\\"eign", "look", {});',
    '  return { result: { status: 200 } };',
    '}',
  ].join(String.fromCharCode(10));
  const diags = warnsFor({ guarded: body }, 'guarded');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Foreign\.look/);
});
