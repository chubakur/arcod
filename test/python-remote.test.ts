// B108.6b: io.remote in the Python kit. An external service is a client, not
// a store: the facade carries REMOTE (route + endpointEnv per declared op) and
// remote() sends the request with urllib, so a body never builds a host name.
// The test runs the generated main.py against a real http server: the method,
// the capture substitution, the GET query (booleans as true/false) and the
// JSON body are checked on the receiving side.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pyremote @0.1.0 {}',
  '',
  'external service Ledger : http {',
  '  contract {',
  '    op record(amount: int) -> { id: string } {',
  '      route: "POST /v1/entries"',
  '    }',
  '',
  '    op read(id: string) -> { id: string } {',
  '      route: "GET /v1/entries/:id"',
  '    }',
  '  }',
  '}',
  '',
  'service Front : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op pay(amount: int) -> { id: string } {',
  '      route: "POST /v1/pay"',
  '    }',
  '',
  '    public op lookup(id: string, verbose: boolean) -> { id: string } {',
  '      route: "GET /v1/lookup/:id"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '  bind Ledger -> endpoint(url: "http://localhost:9009")',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  pay: [
    'def pay(input, io):',
    '    out = io.remote("Ledger", "record", {"amount": input["amount"]})',
    '    return {"id": out["body"]["id"]}',
    '',
  ].join('\n'),
  lookup: [
    'def lookup(input, io):',
    '    out = io.remote("Ledger", "read", {"id": input["id"], "verbose": input["verbose"]})',
    '    return {"id": out["body"]["id"]}',
    '',
  ].join('\n'),
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

interface Seen {
  method: string;
  url: string;
  body: string;
  contentType: string;
}

test('language: python io.remote calls the declared external route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-remote-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  for (const [name, body] of Object.entries(BODIES)) {
    await writeFile(join(dir, 'impl', name + '.py'), body, 'utf8');
  }
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.match(facade, /"Ledger\.record"/);
  assert.match(facade, /"env": "LEDGER_URL"/);
  assert.match(facade, /def remote\(self, service, op, input=None, options=None\)/);
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY main\.py arcodio\.py \.\//, 'a client-only service still ships the facade');

  const seen: Seen[] = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body, contentType: String(req.headers['content-type'] ?? '') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: req.method === 'POST' ? 'entry-1' : 'from-get' }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address !== null ? address.port : 0;

  const port = await freePort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port), LEDGER_URL: 'http://127.0.0.1:' + upstreamPort },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        return false;
      }
    });

    const pay = await fetch(base + '/v1/pay', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 7 }),
    });
    assert.equal(pay.status, 201);
    assert.deepEqual(await pay.json(), { id: 'entry-1' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, '/v1/entries');
    assert.equal(seen[0]!.body, '{"amount":7}', 'the body has no separator spaces');
    assert.match(seen[0]!.contentType, /application\/json/);

    const lookup = await fetch(base + '/v1/lookup/abc?verbose=true');
    assert.equal(lookup.status, 200);
    assert.deepEqual(await lookup.json(), { id: 'from-get' });
    assert.equal(seen[1]!.method, 'GET');
    // The capture is substituted and the rest travels in the query, a boolean
    // spelled the way JSON spells it (the Node runtime does the same).
    assert.equal(seen[1]!.url, '/v1/entries/abc?verbose=true');
    assert.equal(seen[1]!.body, '');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('a Python service without a store, queue or external keeps io as None', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-nofacade-'));
  const spec = SPEC.slice(0, SPEC.indexOf('external service Ledger'))
    + SPEC.slice(SPEC.indexOf('service Front : http'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.match(main, /^IO = None$/m);
  await assert.rejects(() => readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8'));
});
