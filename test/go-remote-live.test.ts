// B227 live half: a Go service reaches another service through arcodio.Call.
// The route table comes from the .arc model, the base URL from PAYMENTS_URL,
// and the answer keeps the far side's status — including a JSON refusal,
// which is an answer the body maps (B173), not a transport failure.
//
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as probeServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = `module goremote @0.1.0 {}

external service Payments : http {
  contract {
    op charge(item: string, amount: int) -> { id: string } {
      route: "POST /v1/charge"
    }
    op reject(item: string) -> { reason: string } {
      route: "POST /v1/reject"
    }
    op unreadable(item: string) -> { reason: string } {
      route: "POST /v1/unreadable"
    }
    op item(id: string) -> { id: string } {
      route: "GET /v1/items/:id"
    }
  }
}

service Orders : http {
  language: go

  contract {
    public op charge(item: string, amount: int) -> int {
      route: "POST /v1/charge"
      effects: Payments.charge
    }

    public op reject(item: string) -> int {
      route: "POST /v1/reject"
      effects: Payments.reject
    }

    public op unreadable(item: string) -> int {
      route: "POST /v1/unreadable"
      effects: Payments.unreadable
    }

    public op item(id: string) -> int {
      route: "GET /v1/items/:id"
      effects: Payments.item
    }
  }
}

environment dev {}
`;

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

// One body per operation. `unreadable` maps the error to 502, which is how a
// Go body says "the far side broke" without a try/catch.
const bodies = [
  'func opCharge(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\tanswer, err := io.Call("Payments", "charge", map[string]any{"item": in["item"], "amount": in["amount"]})\n' +
    '\tif err != nil {\n\t\treturn nil, err\n\t}\n' +
    '\treturn answer.Status, nil\n' +
    '}\n',
  'func opReject(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\tanswer, err := io.Call("Payments", "reject", map[string]any{"item": in["item"]})\n' +
    '\tif err != nil {\n\t\treturn nil, err\n\t}\n' +
    '\treturn answer.Status, nil\n' +
    '}\n',
  'func opUnreadable(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\t_, err := io.Call("Payments", "unreadable", map[string]any{"item": in["item"]})\n' +
    '\tif err != nil {\n\t\treturn 502, nil\n\t}\n' +
    '\treturn 200, nil\n' +
    '}\n',
  'func opItem(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\tanswer, err := io.Call("Payments", "item", map[string]any{"id": in["id"]})\n' +
    '\tif err != nil {\n\t\treturn nil, err\n\t}\n' +
    '\treturn answer.Status, nil\n' +
    '}\n',
].join(String.fromCharCode(10));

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
  'a go body calls another service through io.Call and keeps its status',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goremote-live-'));
    let service: ReturnType<typeof spawn> | null = null;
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
        if (request.url === '/v1/charge') {
          response.writeHead(201, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ id: 'ch_1' }));
          return;
        }
        if (request.url === '/v1/reject') {
          // A refusal with a JSON body is an answer the caller maps itself.
          response.writeHead(409, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reason: 'already charged' }));
          return;
        }
        if (request.url === '/v1/unreadable') {
          response.writeHead(500, { 'content-type': 'text/plain' });
          response.end('boom');
          return;
        }
        if ((request.url ?? '').startsWith('/v1/items/')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ id: decodeURIComponent((request.url ?? '').slice('/v1/items/'.length)) }));
          return;
        }
        response.writeHead(404);
        response.end();
      });
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        const address = upstream.address();
        resolve(typeof address === 'object' && address !== null ? address.port : 0);
      });
    });
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'calls.go'), bodies, 'utf8');
      await buildExample(parse(spec, 'main.arc'), dir, { implDir });
      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const main = await readFile(join(serviceDir, 'main.go'), 'utf8');
      assert.match(main, /var remoteRoutes = map\[string\]arcodio\.RemoteRoute\{/);
      assert.match(main, /"Payments\.charge": \{Method: "POST", Path: "\/v1\/charge", Env: "PAYMENTS_URL"\}/);
      assert.match(main, /arcodio\.Connect\(remoteRoutes\)/);
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), PAYMENTS_URL: 'http://127.0.0.1:' + upstreamPort },
        stdio: 'ignore',
      });
      await waitForHealth(url);
      const post = async (path: string, body: unknown): Promise<number> => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await response.text();
        assert.equal(response.status, 201, 'route ' + path + ' answered ' + response.status + ': ' + text);
        return Number(text);
      };
      assert.equal(await post('/v1/charge', { item: 'book', amount: 3 }), 201);
      assert.equal(await post('/v1/reject', { item: 'book' }), 409);
      assert.equal(await post('/v1/unreadable', { item: 'book' }), 502);
      // A path capture travels in the path, encoded; the upstream sees the name.
      const item = await fetch(url + '/v1/items/a%20b');
      assert.equal(item.status, 200);
      assert.equal(Number(await item.json()), 200);
      const chargeCall = seen.find((entry) => entry.url === '/v1/charge');
      assert.ok(chargeCall, 'the upstream never saw the charge call');
      assert.equal(chargeCall.method, 'POST');
      assert.deepEqual(JSON.parse(chargeCall.body), { amount: 3, item: 'book' });
      const itemCall = seen.find((entry) => entry.url === '/v1/items/a%20b');
      assert.ok(itemCall, 'the upstream never saw the encoded capture: ' + JSON.stringify(seen));
      // A service the environment never bound is an error io.Call raises; the
      // body hands it up and the route answers 500, not a silent 200.
      service.kill('SIGKILL');
      const unboundPort = await freePort();
      const unboundUrl = 'http://127.0.0.1:' + unboundPort;
      service = spawn(binary, [], { env: { ...process.env, PORT: String(unboundPort) }, stdio: 'ignore' });
      await waitForHealth(unboundUrl);
      const unbound = await fetch(unboundUrl + '/v1/charge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ item: 'book', amount: 1 }),
      });
      assert.equal(unbound.status, 500, 'an unbound service must not answer 200: ' + (await unbound.text()));
    } finally {
      service?.kill('SIGKILL');
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
