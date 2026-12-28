// Guarded reference handlers at runtime: the template stores {b, h} and checks
// the password before taking the message. The example's runExamples covers the
// happy path with JSON; here the raw (non-JSON) create body, invalid JSON,
// a short body, the password query/header pair and the consumed error are
// driven over HTTP.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService } from './harness.ts';

const SPEC = [
  'module guardedref @0.1.0 {}',
  'type Password = string(min: 1, max: 128)',
  'error NotFound',
  'error Gone',
  'error Invalid',
  'error WrongPassword',
  '',
  'service Msg : http {',
  '  contract {',
  '    public op create(body: string, password: Password?) -> { id: string } {',
  '      route: "POST /v1/messages"',
  '      errors: Invalid',
  '    }',
  '    public op read(id: string, password: Password?) -> string {',
  '      route: "GET /v1/messages/:id"',
  '      errors: NotFound, Gone, WrongPassword',
  '    }',
  '  }',
  '}',
].join('\n');

const postJson = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('guarded reference handlers answer wrong password, gone and raw create', async () => {
  const svc = await startService(SPEC, { reference: true });
  try {
    const created = await postJson(svc.base + '/v1/messages', { body: 'hi', password: 's3cret' });
    assert.equal(created.status, 201);
    const { id } = (await created.json()) as { id: string };

    const wrong = await fetch(svc.base + '/v1/messages/' + id + '?password=nope');
    assert.equal(wrong.status, 403, 'wrong password ' + wrong.status);
    assert.equal(((await wrong.json()) as { error: string }).error, 'WrongPassword');

    const ok = await fetch(svc.base + '/v1/messages/' + id, { headers: { 'x-password': 's3cret' } });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'hi');

    const again = await fetch(svc.base + '/v1/messages/' + id + '?password=s3cret');
    assert.equal(again.status, 410, 'consumed message ' + again.status);
    assert.equal(((await again.json()) as { error: string }).error, 'Gone');

    const unknown = await fetch(svc.base + '/v1/messages/00000000-0000-0000-0000-000000000000');
    assert.equal(unknown.status, 404);

    const badId = await fetch(svc.base + '/v1/messages/not-an-id');
    assert.equal(badId.status, 404, 'a malformed id is NotFound');

    // A client that is not JSON: the raw bytes are the body, no password.
    const raw = await fetch(svc.base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'plain' });
    assert.equal(raw.status, 201, 'raw create ' + raw.status + ' ' + (await raw.clone().text()));
    const rawId = ((await raw.json()) as { id: string }).id;
    const readRaw = await fetch(svc.base + '/v1/messages/' + rawId);
    assert.equal(readRaw.status, 200);
    assert.equal(await readRaw.text(), 'plain');

    const badJson = await fetch(svc.base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    assert.equal(badJson.status, 400, 'invalid JSON ' + badJson.status);

    const empty = await postJson(svc.base + '/v1/messages', { body: '' });
    assert.equal(empty.status, 400, 'empty body ' + empty.status);
  } finally {
    await svc.stop();
  }
});
