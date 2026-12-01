// B173: the Python kit answers a JSON 4xx/5xx with { status, body } too, so
// the two runtimes map a declared domain error the same way.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pyremoteerror @0.1.0 {}',
  '',
  'external service Ledger : http {',
  '  contract {',
  '    op record(amount: int) -> { id: string } {',
  '      route: "POST /v1/entries"',
  '    }',
  '  }',
  '}',
  '',
  'service Front : http {',
  '  language: python',
  '',
  '  effects {',
  '    allow Ledger.record',
  '  }',
  '',
  '  contract {',
  '    public op send(amount: int) -> { status: int, error: string } {',
  '      route: "POST /v1/send"',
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

const BODY = [
  'def send(input, io):',
  '    try:',
  '        out = io.remote("Ledger", "record", {"amount": input["amount"]})',
  '        body = out.get("body") or {}',
  '        return {"status": out["status"], "error": str(body.get("error") or "ok")}',
  '    except Exception:',
  '        return {"status": 0, "error": "throw"}',
  '',
].join('\n');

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

test('language: python io.remote returns { status, body } for a JSON 4xx', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-remote-error-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'send.py'), BODY, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);

  const upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      const amount = Number(JSON.parse(raw || '{}').amount);
      const replies: Record<number, string> = { 400: 'Invalid', 409: 'Duplicate', 500: 'Boom' };
      res.writeHead(amount, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: replies[amount] || 'Ok' }));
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
  try {
    const base = 'http://127.0.0.1:' + port;
    await waitFor('the service to listen', async () => {
      try {
        return (await fetch(base + '/healthz')).ok;
      } catch {
        return false;
      }
    });
    const send = async (amount: number) => {
      const res = await fetch(base + '/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount }),
      });
      return res.json();
    };
    assert.deepEqual(await send(400), { status: 400, error: 'Invalid' });
    assert.deepEqual(await send(409), { status: 409, error: 'Duplicate' });
    assert.deepEqual(await send(500), { status: 500, error: 'Boom' });
  } finally {
    child.kill();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
