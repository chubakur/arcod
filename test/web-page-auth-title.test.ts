// The forms page ships the auth path when any operation guards a password,
// even if the service never names the identity capability, and an explicit
// title option wins over the ui title.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitWeb } from '../src/emit/web.ts';

function spec(uses: string, op: string): string {
  return [
    'module webopt @0.1.0 {}',
    '',
    'service Api : http {',
    uses,
    '  contract {',
    op,
    '  }',
    '}',
    '',
    'ui Web {',
    '  kind: spa',
    '  route: "/"',
    '  title: "Ui title"',
    '  uses Api.login',
    '}',
    '',
    'environment dev {',
    '  deploy docker',
    '}',
    '',
  ].join('\n');
}

const PASSWORD_OP = [
  '    public op login(password: string) -> string {',
  '      route: "POST /v1/login"',
  '    }',
].join('\n');

test('a password parameter switches the page auth path on without identity', () => {
  const html = emitWeb(parse(spec('', PASSWORD_OP), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /var HAS_AUTH = true;/);
  assert.match(html, /<title>Ui title<\/title>/);
});

test('an explicit title option overrides the ui title', () => {
  const html = emitWeb(parse(spec('', PASSWORD_OP), 'main.arc'), { maxBytes: 65536, title: 'From CLI' });
  assert.match(html, /<title>From CLI<\/title>/);
  assert.match(html, /<h1>From CLI<\/h1>/);
});

test('a plain service keeps the auth path off', () => {
  const plain = [
    '    public op login(user: string) -> string {',
    '      route: "POST /v1/login"',
    '    }',
  ].join('\n');
  const html = emitWeb(parse(spec('', plain), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /var HAS_AUTH = false;/);
});
