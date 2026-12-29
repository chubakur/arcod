// The component page's defaults and refusals: a page with no theme/locale
// still renders a complete document, a regional locale falls back to its base
// language, an unknown locale to English, and a screen that names an operation
// no service declares is refused rather than rendered with an empty op table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitWeb } from '../src/emit/web.ts';
import { fillTemplate } from '../src/emit/component-page.ts';

function page(extra: string, serviceUses = ''): string {
  return [
    'module demo @0.1.0 {}',
    '',
    'type Room = { id: string }',
    '',
    'service Api : http {',
    serviceUses,
    '  contract {',
    '    public op list() -> Room {',
    '      route: "GET /v1/rooms"',
    '    }',
    '  }',
    '}',
    '',
    'ui Poker {',
    '  kind: spa',
    '  route: "/"',
    extra,
    '  screen home {',
    '    Stack {',
    '      Text { text: "hi" }',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  deploy docker',
    '}',
    '',
  ].join('\n');
}

function stringsOf(html: string): Record<string, string> {
  const match = html.match(/var T = (\{.*?\});/);
  assert.ok(match, 'the page carries its strings table');
  return JSON.parse(match![1]!);
}

test('a component page with no locale, theme or title uses its defaults', () => {
  const html = emitWeb(parse(page(''), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<html lang="en" data-theme="auto">/);
  assert.match(html, /<title>demo<\/title>/);
  assert.equal(stringsOf(html).save, 'Save');
  assert.match(html, /var HAS_AUTH = false;/);
});

test('a regional locale keeps its tag and reads the base language table', () => {
  const html = emitWeb(parse(page('  locale: "ru-RU"\n  theme: light'), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<html lang="ru-RU" data-theme="light">/);
  const strings = stringsOf(html);
  assert.equal(strings.lang, 'ru-RU');
  assert.equal(strings.save, 'Сохранить');
  assert.equal(strings.missingField, 'Не заполнено поле');
});

test('an unknown locale falls back to English strings under its own tag', () => {
  const html = emitWeb(parse(page('  locale: "de-AT"'), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<html lang="de-AT" data-theme="auto">/);
  const strings = stringsOf(html);
  assert.equal(strings.lang, 'de-AT');
  assert.equal(strings.save, 'Save');
  assert.equal(strings.notFound, 'Screen not found');
});

test('a page whose service uses identity ships the auth path', () => {
  const html = emitWeb(parse(page('', '  uses auth: identity'), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /var HAS_AUTH = true;/);
});

test('a component page with a password-guarded operation ships the auth path', () => {
  const source = page('').replace(
    '    public op list() -> Room {\n      route: "GET /v1/rooms"\n    }',
    '    public op login(password: string) -> string {\n      route: "POST /v1/login"\n    }',
  );
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /var HAS_AUTH = true;/);
});

test('a qualified identity capability still turns the auth path on', () => {
  const html = emitWeb(parse(page('', '  uses auth: acme.identity'), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /var HAS_AUTH = true;/);
});

test('a ui title is the fallback for screens and the document', () => {
  const html = emitWeb(parse(page('  title: "Table"'), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /<title>Table<\/title>/);
  assert.match(html, /"name":"home","title":"Table"/);
});

test('the template filler keeps unmatched markers and never rescans inserted values', () => {
  assert.equal(fillTemplate('__A__ __KEEP__', { A: '__B__', B: 'x' }), '__B__ __KEEP__');
  assert.equal(fillTemplate('__B__', { B: 'x' }), 'x');
});

test('a screen naming an operation no service declares is refused', () => {
  const source = page('').replace('  screen home {', '  screen home {\n    data: Api.nope');
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /references unknown operation Api\.nope/);
});
