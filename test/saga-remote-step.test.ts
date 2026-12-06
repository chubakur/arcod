import { test } from 'node:test';
import { freePort } from './harness.ts';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

// B169, the half the layout test did not cover: a saga step that names another
// service (call: Vault.hold) is not an own body, so sagaInvoke sends it through
// remoteCall -- the route from the contract, the base URL from <ALIAS>_URL. The
// own-op lookup by key must not swallow the qualified name and must not turn it
// into the old 'saga: unknown own op' at runtime.

const SPEC = [
  'module m @0.1.0 { }',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'error Invalid',
  '',
  'external service Vault : http {',
  '  contract {',
  '    op hold(x: string) -> string { route: "POST /v1/hold" }',
  '    op release(x: string) -> string { route: "POST /v1/release" }',
  '  }',
  '}',
  '',
  'service Ledger : http {',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  effects {',
  '    allow store.insert, events.publish, Vault.hold, Vault.release',
  '  }',
  '',
  '  contract {',
  '    op begin(x: string) -> string {',
  '      route: "POST /v1/begin"',
  '      effects: events.publish',
  '    }',
  '    op stop(x: string) -> string {',
  '      route: "POST /v1/stop"',
  '      errors: Invalid',
  '      on error Invalid: x != null',
  '    }',
  '    job drive(x: string) {',
  '      on: events.work',
  '      saga: deposit',
  '    }',
  '  }',
  '',
  '  saga deposit {',
  '    step hold { call: Vault.hold compensate: Vault.release }',
  '    step stop { call: stop }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind events -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
].join('\n');

const BEGIN = [
  'export async function begin(input, io) {',
  "  const x = String(input.x || 'w1');",
  "  await io.queuePublish('work', { x });",
  '  return { result: x };',
  '}',
].join('\n');

const STOP = [
  'export async function stop(input) {',
  "  return { error: 'Invalid' };",
  '}',
].join('\n');

async function upTo(base: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('the service started');
}

test('a saga step naming Service.op answers through remoteCall', async () => {
  const ast = parse(SPEC, 'main.arc');
  const errors = check(ast).filter((d) => d.severity === 'error');
  assert.equal(errors.length, 0, 'the spec checks clean: ' + JSON.stringify(errors.map((d) => d.code + ' ' + d.message)));

  const root = await mkdtemp(join(tmpdir(), 'arcod-remote-step-'));
  // The bodies sit under impl/<Service>/ (the modern layout), so one build
  // proves the own-op lookup and the qualified step together.
  const impl = join(root, 'impl');
  await mkdir(join(impl, 'Ledger'), { recursive: true });
  await writeFile(join(impl, 'Ledger', 'begin.mjs'), BEGIN);
  await writeFile(join(impl, 'Ledger', 'stop.mjs'), STOP);
  const built = await buildExample(ast, join(root, 'out'), { implDir: impl });
  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');

  assert.ok(code.includes('"Vault.hold": {'), 'the external route is in the REMOTE table');
  const ownOps = code.slice(code.indexOf('const OWN_OPS'), code.indexOf('async function sagaInvoke'));
  assert.ok(ownOps.includes('"stop": impl'), 'the own step is found under impl/Ledger/');
  assert.ok(!ownOps.includes('Vault'), 'a qualified step is not an own body');

  // The other service: a stub that records what the saga asked it to do.
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const vault = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      calls.push({ method: String(req.method), url: String(req.url), body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });
  });
  await new Promise<void>((resolve) => vault.listen(0, '127.0.0.1', resolve));
  const vaultUrl = 'http://127.0.0.1:' + (vault.address() as AddressInfo).port;

  const port = await freePort();
  const child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory', VAULT_URL: vaultUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const base = 'http://127.0.0.1:' + port;
  try {
    await upTo(base);
    const started = await fetch(base + '/v1/begin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'w1' }),
    });
    assert.equal(started.status, 201, 'begin answers: ' + stderr);

    for (let attempt = 0; attempt < 80 && calls.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(calls.length, 2, 'the saga called the other service twice: ' + stderr);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, '/v1/hold', 'the step used the contract route');
    assert.deepEqual(JSON.parse(calls[0].body), { x: 'w1' }, 'the step input travelled as JSON');
    assert.equal(calls[1].url, '/v1/release', 'the compensation ran in reverse, also remote');
  } finally {
    child.kill();
    await new Promise<void>((resolve) => vault.close(() => resolve()));
  }
});
