// B230: the shipped examples/payments-go is only proven to compile and to
// reject a zero amount. Its whole point is the io.Call hop, so this test builds
// the demo exactly as shipped, points LEDs at a stub ledger and drives the
// route: the refusal keeps the far side's status, a broken ledger becomes the
// declared Unavailable, and a zero amount never reaches the network. KV runs
// in memory (KV_DRIVER=memory), so the test needs no redis either.
//
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const exampleDir = fileURLToPath(new URL('../examples/payments-go', import.meta.url));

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
  throw new Error('the go service never answered /healthz at ' + url);
}

test(
  'the shipped payments-go demo calls Ledger and maps its answers',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-payments-go-live-'));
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
          // A text body the caller cannot read is a transport failure, not an
          // answer it maps (B173).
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
      const mod = parse(await readFile(join(dir, 'main.arc'), 'utf8'), 'payments-go/main.arc');
      const built = await buildExample(mod, dir);
      const serviceDir = join(built.dir, 'service');
      const binary = join(dir, 'service');
      const compiled = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(compiled.status, 0, 'go build failed: ' + compiled.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: {
          ...process.env,
          PORT: String(port),
          KV_DRIVER: 'memory',
          LEDGER_URL: 'http://127.0.0.1:' + upstreamPort,
        },
        stdio: 'ignore',
      });
      await waitForHealth(url);
      const charge = async (amount: number): Promise<{ status: number; body: unknown }> => {
        const response = await fetch(url + '/v1/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ order: 'order-1', amount }),
        });
        const text = await response.text();
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* the refusal body is still the answer */ }
        return { status: response.status, body: parsed };
      };

      // The amount is checked before the call: no ledger request is made.
      const zero = await charge(0);
      assert.equal(zero.status, 400, 'a zero amount is the declared Invalid: ' + JSON.stringify(zero.body));
      assert.equal(seen.length, 0, 'a rejected charge must not reach Ledger: ' + JSON.stringify(seen));

      const accepted = await charge(5);
      assert.equal(accepted.status, 201, 'a successful charge keeps the declared 201: ' + JSON.stringify(accepted.body));
      assert.deepEqual(accepted.body, { id: 'led_1', accepted: true });
      assert.equal(seen.length, 1, 'the body calls Ledger exactly once');
      assert.equal(seen[0].method, 'POST');
      assert.equal(seen[0].url, '/v1/entries');
      assert.deepEqual(JSON.parse(seen[0].body), { order: 'order-1', amount: 5 });

      // A refusal with a JSON body is an answer the Go body maps itself; the
      // far side's status travels out instead of a blanket 201.
      mode = 'refuse';
      const refused = await charge(7);
      assert.equal(refused.status, 409, 'a refusal keeps the far side status: ' + JSON.stringify(refused.body));

      // A ledger that breaks is the declared Unavailable, never a 200.
      mode = 'break';
      const broken = await charge(9);
      assert.equal(broken.status, 502, 'a broken ledger is Unavailable: ' + JSON.stringify(broken.body));
    } finally {
      service?.kill('SIGKILL');
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
