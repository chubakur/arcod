import { test } from 'node:test';
import { freePort } from './harness.ts';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, copyFile, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';

// B169, the half B149 needed: a service that files its bodies under
// impl/<Service>/ was invisible to the consumer table and to OWN_OPS, because
// both were keyed by the flat operation name. The layout is the modern one
// (A106 refuses a flat body in a mixed-language module), so a job or a saga in
// that layout used to build clean and then do nothing at runtime:
// 'function startConsumers() {}' and 'saga: unknown own op <step>'.

const implDir = fileURLToPath(new URL('../examples/saga/impl', import.meta.url));
const specUrl = new URL('../examples/saga/main.arc', import.meta.url);

// The same bodies, filed under the service folder the layout wants.
async function serviceFolderImpl(root: string): Promise<string> {
  const dir = join(root, 'impl');
  await mkdir(join(dir, 'Checkout'), { recursive: true });
  for (const name of await readdir(implDir)) {
    if (!name.endsWith('.mjs')) continue;
    await copyFile(join(implDir, name), join(dir, 'Checkout', name));
  }
  return dir;
}

test('a job and a saga find bodies filed under impl/<Service>/', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-layout-'));
  const bodies = await serviceFolderImpl(root);
  const ast = parse(await readFile(specUrl, 'utf8'), 'main.arc');
  const built = await buildExample(ast, join(root, 'out'), { implDir: bodies });
  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');

  // The consumer table is not empty: the body was found under Checkout/.
  const consumers = code.slice(code.indexOf('const CONSUMERS'), code.indexOf('// Retry backoff'));
  assert.match(consumers, /topic: "checkout"/, 'the job registered its topic');
  assert.match(consumers, /runSaga\("checkout", input, io, "recordFailure"\)/, 'the saga job keeps its hook');

  // OWN_OPS names every step and the hook by operation name, not by key.
  const ownOps = code.slice(code.indexOf('const OWN_OPS'), code.indexOf('async function sagaInvoke'));
  for (const op of ['mark', 'boom', 'unmark', 'recordFailure']) {
    assert.match(ownOps, new RegExp('"' + op + '": impl'), op + ' is in OWN_OPS');
  }
  assert.doesNotMatch(ownOps, /"[^"]+\/[^"]+":/, 'keys are operation names, not <Service>/<op> keys');

  // And it runs: the message drives the saga, which fails and compensates.
  const port = await freePort();
  const child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrTail = drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 80 && !up; attempt += 1) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'the service started\n' + stderrTail());
    const started = await fetch(base + '/v1/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'layout-1' }),
    });
    assert.equal(started.status, 201);
    let failures = 0;
    for (let attempt = 0; attempt < 80 && failures === 0; attempt += 1) {
      failures = Number(await (await fetch(base + '/v1/failures')).json());
      if (failures === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(failures, 1, 'the saga ran its own steps and reported through the hook');
  } finally {
    child.kill('SIGTERM');
  }
});
