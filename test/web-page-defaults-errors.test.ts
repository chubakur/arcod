// Page defaults and refusal paths around emitWeb: the forms page falls back
// to the module name and the auto theme, a chat without a start binding
// emits null instead of guessing, a presentation with an unknown operation is
// refused, and emitWeb refuses a module with no ui or no service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitWeb } from '../src/emit/web.ts';

const SERVICE = [
  'service Chat : http {',
  '  contract {',
  '    public op start() -> string {',
  '      route: "POST /v1/start"',
  '    }',
  '    public op send(id: string, text: string) -> string {',
  '      route: "POST /v1/send/:id"',
  '    }',
  '    public op history(id: string) -> string {',
  '      route: "GET /v1/history/:id"',
  '    }',
  '    public op list() -> string {',
  '      route: "GET /v1/list"',
  '    }',
  '    op hidden() -> string {',
  '      route: "GET /v1/hidden"',
  '    }',
  '    auth op secure() -> string {',
  '      route: "POST /v1/secure"',
  '    }',
  '  }',
  '}',
].join('\n');

function moduleWith(uiBody: string): string {
  return ['module m @0.1.0 {}', '', SERVICE, '', 'ui Web {', '  kind: spa', '  route: "/"', uiBody, '}', ''].join('\n');
}

test('a chat page without a start binding emits start null', () => {
  const html = emitWeb(parse(moduleWith([
    '  layout: chat',
    '  title: "Chat"',
    '  history: Chat.history',
    '  send: Chat.send',
    '  uses Chat.history, Chat.send',
  ].join('\n')), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /"start":null/);
});

test('emitWeb refuses a module without a ui block', () => {
  const source = ['module m @0.1.0 {}', '', SERVICE, ''].join('\n');
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /no ui block declared/);
});

test('emitWeb refuses a module without a service', () => {
  const source = ['module m @0.1.0 {}', '', 'ui Web {', '  kind: spa', '  route: "/"', '  title: "T"', '}', ''].join('\n');
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /no service to emit web for/);
});

test('emitWeb refuses a ui that names no public operation', () => {
  const source = moduleWith(['  title: "T"', '  uses Chat.hidden'].join('\n'));
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /ui block names no public operation/);
});

test('a forms page without theme or title falls back to auto and the module name', () => {
  const source = moduleWith(['  uses Chat.list'].join('\n'));
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<html lang="en" data-theme="auto">/);
  assert.match(html, /<title>m<\/title>/);
  assert.match(html, /<h1>m<\/h1>/);
  assert.match(html, /var LOCALES = null;/);
});

test('a presentation page without a title falls back to the module name', () => {
  const source = moduleWith([
    '  layout: presentation',
    '  start: Chat.start',
    '  join: Chat.start',
    '  state: Chat.list',
    '  advance: Chat.start',
    '  slide "One" {',
    '    body: "b"',
    '  }',
  ].join('\n'));
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<title>m<\/title>/);
  assert.match(html, /"title":"m"/);
  assert.match(html, /var HAS_AUTH = false;/);
});

test('a chat page without a title falls back to the module name', () => {
  const source = moduleWith([
    '  layout: chat',
    '  history: Chat.history',
    '  send: Chat.send',
    '  uses Chat.history, Chat.send',
  ].join('\n'));
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<title>m<\/title>/);
  assert.match(html, /var HAS_AUTH = false;/);
});

test('a password operation turns the auth path on for presentation and chat pages', () => {
  const withPassword = (uiBody: string) => moduleWith(uiBody).replace('  contract {',
    '  contract {\n    public op login(password: string) -> string {\n      route: "POST /v1/login"\n    }');
  const deck = emitWeb(parse(withPassword([
    '  layout: presentation',
    '  start: Chat.start',
    '  join: Chat.start',
    '  state: Chat.list',
    '  advance: Chat.start',
    '  slide "One" {',
    '    body: "b"',
    '  }',
  ].join('\n')), 'main.arc'), { maxBytes: 65536 });
  assert.match(deck, /var HAS_AUTH = true;/);
  const chat = emitWeb(parse(withPassword([
    '  layout: chat',
    '  history: Chat.history',
    '  send: Chat.send',
    '  uses Chat.history, Chat.send',
  ].join('\n')), 'main.arc'), { maxBytes: 65536 });
  assert.match(chat, /var HAS_AUTH = true;/);
});

test('a presentation page refuses an unknown operation binding', () => {
  const source = moduleWith([
    '  layout: presentation',
    '  title: "Deck"',
    '  start: Chat.start',
    '  join: Chat.start',
    '  state: Chat.nope',
    '  advance: Chat.start',
    '  slide "One" {',
    '    body: "b"',
    '  }',
  ].join('\n'));
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /presentation needs a state operation/);
});

test('a presentation page accepts an auth-guarded operation binding', () => {
  const source = moduleWith([
    '  layout: presentation',
    '  title: "Deck"',
    '  start: Chat.start',
    '  join: Chat.start',
    '  state: Chat.secure',
    '  advance: Chat.start',
    '  slide "One" {',
    '    body: "b"',
    '  }',
  ].join('\n'));
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /"state":\{"name":"secure"/);
});

