// B230 sibling: examples/payments is the Node twin of payments-go. Its shipped
// examples only cover the zero amount, so the io.remote hop, the uuid and the
// kv write were never exercised. This builds the demo as shipped, points
// LEDGER_URL at a stub, runs with KV_DRIVER=memory and drives the route.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as probeServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const exampleDir = fileURLToPath(new URL('../examples/payments', import.meta.url));

async function freePort(): Promise<number> {
  const probe = probeServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the node service never answered /healthz at ' + url);
}

test('the shipped payments demo charges through Ledger and keeps its refusals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-payments-live-'));
  let service: ReturnType<typeof spawn> | null = null;
  let mode: 'accept' | 'refuse' | 'break' = 'accept';
  const seen: Array<{ method: string; url: string; body: string }> = [];
  const upstream = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    // B246: decode the bytes once — a Cyrillic letter cut by a chunk must
    // not become U+FFFD in the body these tests assert on.
    const decoder = new StringDecoder('utf8');
    request.on('data', (chunk) => { body += decoder.write(chunk); });
    request.on('end', () => {
      body += decoder.end();
      seen.push({ method: request.method ?? '', url: request.url ?? '', body });
      if (mode === 'refuse') {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ reason: 'already charged' }));
        return;
      }
      if (mode === 'break') {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('boom');
        return;
      }
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'led_1', accepted: true }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => {
    upstream.listen(0, '127.0.0.1', () => {
      const address = upstream.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
  try {
    await cp(exampleDir, dir, { recursive: true });
    const mod = parse(await readFile(join(dir, 'main.arc'), 'utf8'), 'payments/main.arc');
    const built = await buildExample(mod, dir);
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    service = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
      env: {
        ...process.env,
        PORT: String(port),
        KV_DRIVER: 'memory',
        LEDGER_URL: 'http://127.0.0.1:' + upstreamPort,
      },
      stdio: 'ignore',
    });
    await waitForHealth(url);
    const charge = async (amount: number): Promise<{ status: number; body: any }> => {
      const response = await fetch(url + '/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount }),
      });
      const text = await response.text();
      let parsed: any = text;
      try { parsed = JSON.parse(text); } catch { /* the far side's body stands */ }
      return { status: response.status, body: parsed };
    };

    // The amount is checked before io.new/io.remote: no ledger request, no row.
    const zero = await charge(0);
    assert.equal(zero.status, 400, 'a zero amount is the declared Invalid: ' + JSON.stringify(zero.body));
    assert.equal(seen.length, 0, 'a rejected charge must not reach Ledger: ' + JSON.stringify(seen));

    const accepted = await charge(5);
    assert.ok(accepted.status === 200 || accepted.status === 201, 'a successful charge answers 2xx: ' + JSON.stringify(accepted.body));
    assert.equal(accepted.body.accepted, true);
    assert.equal(typeof accepted.body.id, 'string');
    assert.equal(seen.length, 1, 'the body calls Ledger exactly once');
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/v1/entries');
    assert.deepEqual(JSON.parse(seen[0].body), { order: accepted.body.id, amount: 5 });

    // A refusal with a JSON body is an answer, not a throw: the order is not
    // marked charged and the route still answers.
    mode = 'refuse';
    const refused = await charge(7);
    assert.equal(refused.body.accepted, false, 'a refusal is not an accepted charge: ' + JSON.stringify(refused.body));

    // A ledger that breaks is the declared Unavailable, never a silent 200.
    mode = 'break';
    const broken = await charge(9);
    assert.equal(broken.status, 502, 'a broken ledger is Unavailable: ' + JSON.stringify(broken.body));
    assert.equal(broken.body.error, 'Unavailable');
  } finally {
    service?.kill('SIGKILL');
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});
