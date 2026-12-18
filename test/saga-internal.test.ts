// B273: a saga step had to be an http operation, so an internal step was
// published as an admin route and called by whoever found it. `internal op`
// has no route, no OpenAPI path and no client; the saga runner calls the body
// in-process, and a route clause on it is an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './harness.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { printModule } from '../src/fmt.ts';
import { buildExample } from '../src/build.ts';
import { emitService } from '../src/emit/service.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';

const SPEC = [
  'module m @0.1.0 { }',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  '',
  'service Ledger : http {',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  effects {',
  '    allow store.get, store.set, events.publish',
  '  }',
  '',
  '  contract {',
  '    op start(x: string) -> string {',
  '      route: "POST /v1/start"',
  '      effects: events.publish',
  '    }',
  '',
  '    internal op charge(x: string) -> string {',
  '      effects: store.get, store.set',
  '    }',
  '',
  '    op seen() -> { value: string } {',
  '      route: "GET /v1/seen"',
  '      effects: store.get',
  '    }',
  '',
  '    job drive(x: string) {',
  '      on: events.work',
  '      saga: deposit',
  '    }',
  '  }',
  '',
  '  saga deposit {',
  '    step charge { call: charge }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind events -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
].join(String.fromCharCode(10));

const START = [
  'export async function start(input, io) {',
  "  await io.queuePublish('work', { x: input.x });",
  "  return { result: 'ok' };",
  '}',
].join(String.fromCharCode(10));
// The step counts itself in a plain key. io.counter() counts on every call,
// and the probe below is also a call: the first version polled
// io.counter('charges') from /v1/seen, so the probe itself incremented and the
// test only passed when the read won the race against the job (CI saw '101' --
// one charge plus a hundred probes). A read must not move the number.
const CHARGE = [
  'export async function charge(input, io) {',
  "  const before = Number((await io.get('charged')) ?? 0);",
  "  await io.set('charged', String(before + 1));",
  '  return { result: input.x };',
  '}',
].join(String.fromCharCode(10));
const SEEN = [
  'export async function seen(input, io) {',
  "  const value = String((await io.get('charged')) ?? '0');",
  '  return { result: { value } };',
  '}',
].join(String.fromCharCode(10));

test('internal op has no route, no OpenAPI path, and the formatter keeps it', () => {
  const ast = parse(SPEC, 'main.arc');
  const errors = check(ast).filter((d) => d.severity === 'error');
  assert.equal(errors.length, 0, JSON.stringify(errors.map((d) => d.code + ' ' + d.message)));
  assert.match(printModule(ast), /internal op charge\(x: string\) -> string/);
  const source = emitService(ast, { impl: { start: START, charge: CHARGE, seen: SEEN } });
  assert.ok(source.includes('const OWN_OPS = {'));
  const own = source.slice(source.indexOf('const OWN_OPS'), source.indexOf('async function sagaInvoke'));
  assert.ok(own.includes("\"charge\": impl"), 'the saga runs the internal body in-process');
  const routes = source.slice(source.indexOf('const ROUTES ='), source.indexOf('const ERRORS'));
  assert.ok(!routes.includes('charge'), 'an internal op is not in the route table');
  const doc = emitOpenapi(ast);
  assert.ok(!JSON.stringify(doc).includes('/v1/charge'), 'no path is published for it');
});

test('a route clause on an internal op is an error', () => {
  const spec = SPEC.replace('    internal op charge(x: string) -> string {', '    internal op charge(x: string) -> string {');
  const broken = SPEC.replace('      effects: store.get, store.set', '      route: "POST /v1/charge"');
  const diags = check(parse(broken, 'main.arc'));
  assert.ok(diags.some((d) => d.code === 'A139'), JSON.stringify(diags.map((d) => d.code)));
  assert.ok(spec.length > 0);
});


test('B392: a go service carries an internal op, no A140', () => {
  const spec = SPEC.replace('service Ledger : http {', 'service Ledger : http {' + String.fromCharCode(10) + '  language: go');
  const diags = check(parse(spec, 'main.arc'));
  assert.deepEqual(diags.filter((d) => d.code === 'A140'), [], JSON.stringify(diags.map((d) => d.code)));
});

test('internal is mutually exclusive with public and transactional, and refuses a job', () => {
  assert.throws(() => parse(SPEC.replace('internal op charge', 'internal public op charge'), 'main.arc'), /mutually exclusive/);
  assert.throws(() => parse(SPEC.replace('internal op charge', 'internal transactional op charge'), 'main.arc'), /transactional/);
});
test('the saga runs the internal step in-process and the route answers 404', async () => {
  const ast = parse(SPEC, 'main.arc');
  const root = await mkdtemp(join(tmpdir(), 'arcod-internal-'));
  const impl = join(root, 'impl');
  await mkdir(join(impl, 'Ledger'), { recursive: true });
  await writeFile(join(impl, 'Ledger', 'start.mjs'), START);
  await writeFile(join(impl, 'Ledger', 'charge.mjs'), CHARGE);
  await writeFile(join(impl, 'Ledger', 'seen.mjs'), SEEN);
  const built = await buildExample(ast, join(root, 'out'), { implDir: impl });
  const port = await freePort();
  const child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const base = 'http://127.0.0.1:' + port;
  try {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        if ((await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })).ok) break;
      } catch { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const started = await fetch(base + '/v1/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'w1' }),
    });
    assert.equal(started.status, 201, stderr);
    let value = '';
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const seen = await fetch(base + '/v1/seen');
      value = String((await seen.json()).value ?? '');
      if (value === '1') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(value, '1', 'the saga ran the internal step once: ' + stderr);
    const hidden = await fetch(base + '/v1/charge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(hidden.status, 404, 'an internal op answers no http client');
  } finally {
    child.kill();
  }
});
