import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { providerRows, builtinRegistry } from '../src/registry.ts';
import { capabilityFor } from '../src/capabilities.ts';

// B96: the capability the model writes (uses mail: mail), the providers the
// environment binds, and the effects allow-list. The runtime half of the
// adapter is test/mail-runtime.test.ts.

const spec = [
  'module mailer @0.1.0 {}',
  '',
  'type Note = { id: string, to: string }',
  '',
  'service Notify : http {',
  '  uses mail: mail',
  '',
  '  effects {',
  '    allow mail.send',
  '  }',
  '',
  '  contract {',
  '    public op ping() -> { ok: bool } {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '  bind mail -> mailpit',
  '}',
  '',
].join(String.fromCharCode(10));

test('the provider table offers a dev mailpit and a configured smtp relay', () => {
  const rows = providerRows(builtinRegistry());
  const mail = rows.filter((row) => row.capability === 'mail');
  assert.deepEqual(mail.map((row) => row.provider).sort(), ['mailpit', 'smtp']);
  const relay = mail.find((row) => row.provider === 'smtp');
  assert.equal(relay?.external, true);
});

test('the mail capability declares send and nothing the runtime cannot do', () => {
  const mail = capabilityFor('mail');
  assert.ok(mail);
  assert.deepEqual(Object.keys(mail.effects), ['send']);
  assert.match(mail.effects.send, /mailSend/);
});

test('check accepts uses mail: mail bound to mailpit', () => {
  const diags = check(parse(spec, 'mailer.arc'));
  const errors = diags.filter((item) => item.severity === 'error');
  assert.deepEqual(errors.map((item) => item.code + ': ' + item.message), []);
});

test('the smtp relay starts plain on 587 and implicit-TLS only when asked', () => {
  const smtp = builtinRegistry().get('smtp')!;
  const plain = smtp.appEnv!({ host: 'smtp.example.com', port: 587, args: { user: 'robot' } });
  assert.equal(plain.SMTP_SECURE, '0');
  assert.equal(plain.SMTP_STARTTLS, '1');
  assert.equal(plain.SMTP_USER, 'robot');
  assert.equal(plain.SMTP_PASSWORD, '${SMTP_PASSWORD:-}');
  const implicit = smtp.appEnv!({ host: 'smtp.example.com', port: 465, args: { secure: true } });
  assert.equal(implicit.SMTP_SECURE, '1');
  assert.equal(implicit.SMTP_STARTTLS, '0');
});

test('A044 names the effects mail has when the allow-list misspells one', () => {
  const typo = spec.replace('allow mail.send', 'allow mail.sendd');
  const diags = check(parse(typo, 'mailer.arc')).filter((item) => item.code === 'A044');
  assert.equal(diags.length, 1);
  assert.match(diags[0].hint ?? '', /known: send/);
});
