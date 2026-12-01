// B173: a 4xx/5xx answer with a JSON body is data, not a transport failure.
// io.remote hands the caller { status, body } so a declared domain error is
// mapped from the body; a connection break or an unreadable body still throws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startService } from './harness.ts';

const spec = [
  'module remoteerror @0.1.0 {',
  '  meta {',
  '    owner: "@me"',
  '  }',
  '}',
  'external service Ledger : http {',
  '  contract {',
  '    op record(amount: int) -> { id: string } {',
  '      route: "POST /v1/entries"',
  '    }',
  '  }',
  '}',
  'service Proxy : http {',
  '  effects {',
  '    allow Ledger.record',
  '  }',
  '  contract {',
  '    public op send(amount: int) -> { status: int, error: string } {',
  '      route: "POST /v1/send"',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind Ledger -> endpoint(url: "SURL")',
  '  deploy docker',
  '}',
  '',
].join('\n');

const bodies = {
  send: [
    'export async function send(input, io) {',
    '  try {',
    "    const out = await io.remote('Ledger', 'record', { amount: input.amount });",
    "    const body = out.body && typeof out.body === 'object' ? out.body : {};",
    "    return { result: { status: out.status, error: String(body.error || 'ok') } };",
    '  } catch (error) {',
    "    return { result: { status: 0, error: 'throw' } };",
    '  }',
    '}',
  ].join('\n'),
};

test('io.remote returns { status, body } for a JSON 4xx/5xx and throws otherwise', async () => {
  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const amount = Number(JSON.parse(raw || '{}').amount);
      if (amount === 418) {
        res.writeHead(418, { 'content-type': 'text/plain' });
        res.end('nope');
        return;
      }
      const replies = {
        400: 'Invalid',
        409: 'Duplicate',
        500: 'Boom',
      } as Record<number, string>;
      res.writeHead(amount, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: replies[amount] || 'Ok' }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const svc = await startService(spec.replace('SURL', url), { impl: bodies, env: { LEDGER_URL: url } });
  const send = async (amount: number) => {
    const res = await fetch(svc.base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount }),
    });
    return res.json();
  };
  try {
    assert.deepEqual(await send(400), { status: 400, error: 'Invalid' });
    assert.deepEqual(await send(409), { status: 409, error: 'Duplicate' });
    assert.deepEqual(await send(500), { status: 500, error: 'Boom' });
    // An unreadable rejection has no body to hand over, so it stays a throw.
    assert.deepEqual(await send(418), { status: 0, error: 'throw' });
    // A broken connection is a transport failure, not a rejection.
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    assert.deepEqual(await send(400), { status: 0, error: 'throw' });
  } finally {
    await svc.stop();
    if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
