// B96: the build half of the mail capability. The adapter is only useful if it
// reaches the generated service, so this builds a real project and reads the
// file a container would run — not the emitter's return value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module mailex @0.1.0 {}',
  '',
  'type Note = { id: string, to: string }',
  '',
  'service Notify : http {',
  '  uses store: kv',
  '  uses mail: mail',
  '',
  '  effects {',
  '    allow mail.send',
  '  }',
  '',
  '  contract {',
  '    public op ping() -> { ok: boolean } {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis',
  '  bind mail -> mailpit',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const BODY = [
  'export async function ping(input, io) {',
  "  await io.mailSend({ from: 'noreply@arcod.test', to: 'user@example.com', subject: 'hi', text: 'hello' });",
  '  return { ok: true };',
  '}',
  '',
].join(String.fromCharCode(10));

async function build(spec: string) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mail-build-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await writeFile(join(dir, 'impl', 'ping.mjs'), BODY, 'utf8');
  const result = await buildExample(parse(spec, 'main.arc'), dir);
  const service = await readFile(join(result.dir, 'service', 'index.mjs'), 'utf8');
  const compose = await readFile(join(result.dir, 'docker-compose.yml'), 'utf8');
  return { service, compose };
}

test('a service that uses mail carries the SMTP adapter and io.mailSend', async () => {
  const { service, compose } = await build(SPEC);
  assert.match(service, /const SMTP_HOST = process\.env\.SMTP_HOST/);
  assert.match(service, /async function mailSend\(message\)/);
  assert.match(service, /async mailSend\(message\) \{ return mailSend\(message\); \}/);
  assert.match(service, /Content-Transfer-Encoding: base64/);
  // The container the binding provisions, and the env the adapter reads.
  assert.match(compose, /mailpit:/);
  assert.match(compose, /SMTP_HOST: "mailpit"/);
});

test('a service without mail carries no SMTP code at all', async () => {
  const spec = SPEC
    .split('  uses mail: mail').join('')
    .split('  bind mail -> mailpit\n').join('')
    .split('    allow mail.send').join('    allow store.get');
  const { service, compose } = await build(spec);
  assert.doesNotMatch(service, /SMTP_HOST/);
  assert.doesNotMatch(compose, /mailpit/);
});

// The production binding: a relay someone else runs, configured not
// provisioned. Nothing starts a container, and the account travels as env.
const SMTP_SPEC = [
  'module mailex2 @0.1.0 {}',
  '',
  'service Notify : http {',
  '  uses mail: mail',
  '',
  '  effects {',
  '    allow mail.send',
  '  }',
  '',
  '  contract {',
  '    public op ping() -> { ok: boolean } {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment prod {',
  '  bind mail -> smtp(host: "smtp.example.com", port: 587, user: "robot", from: "bot@acme.test")',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

test('a production relay is configured in env and starts no container', async () => {
  const { service, compose } = await build(SMTP_SPEC);
  assert.match(service, /const SMTP_HOST = process\.env\.SMTP_HOST/);
  assert.match(compose, /SMTP_HOST: "smtp\.example\.com"/);
  assert.match(compose, /SMTP_PORT: "587"/);
  assert.match(compose, /SMTP_STARTTLS: "1"/);
  assert.match(compose, /SMTP_SECURE: "0"/);
  assert.match(compose, /SMTP_USER: "robot"/);
  assert.doesNotMatch(compose, /mailpit/);
});

