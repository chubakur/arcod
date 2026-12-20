import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const SPEC = [
  'module guards @0.1.0 {',
  '}',
  '',
  'type Receipt = { id: string }',
  'error Invalid',
  '',
  'service Guarded : http {',
  '  uses store: kv(ttl: 60s)',
  '',
  '  contract {',
  '    public op reserve(amount: int, id: string) -> Receipt {',
  '      route: "POST /v1/reserve"',
  '      errors: Invalid',
  '      pre: amount > 0',
  '      pre: amount <= 1000',
  '      post: result != null',
  '    }',
  '',
  '    public op consume(id: string) -> Receipt {',
  '      route: "POST /v1/consume"',
  '      post: !store.has(id)',
  '    }',
  '',
  '    public op leak(id: string) -> Receipt {',
  '      route: "POST /v1/leak"',
  '      post: !store.has(id)',
  '    }',
  '',
  '    public op broken(id: string) -> Receipt {',
  '      route: "POST /v1/broken"',
  '      post: result != null',
  '    }',
  '  }',
  '',
  '  effects {',
  '    allow store.has, store.set, store.del, store.get',
  '  }',
  '}',
].join('\n');

const IMPL = {
  reserve: [
    'export async function reserve(input, io) {',
    '  await io.set(input.id, { id: input.id });',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  consume: [
    'export async function consume(input, io) {',
    '  await io.del(input.id);',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  leak: [
    'export async function leak(input, io) {',
    '  await io.set(input.id, { id: input.id });',
    '  return { result: { id: input.id } };',
    '}',
  ].join('\n'),
  broken: [
    'export async function broken(input, io) {',
    '  return { result: null };',
    '}',
  ].join('\n'),
};

async function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('pre: violation answers 422 before the body runs', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const denied = await post(svc.base, '/v1/reserve', { amount: 0, id: 'a' });
    assert.equal(denied.status, 422);
    const body = await denied.json();
    assert.equal(body.error, 'PreconditionFailed');
    assert.match(body.message, /precondition failed: reserve/);

    const tooMuch = await post(svc.base, '/v1/reserve', { amount: 1001, id: 'b' });
    assert.equal(tooMuch.status, 422);

    const ok = await post(svc.base, '/v1/reserve', { amount: 5, id: 'c' });
    assert.equal(ok.status, 201);
    assert.deepEqual(await ok.json(), { id: 'c' });
  } finally {
    await svc.stop();
  }
});

test('post: on result passes, a false post: is a 500 and never the result', async () => {
  const svc = await startService(SPEC, { impl: IMPL });
  try {
    const consumed = await post(svc.base, '/v1/consume', { id: 'x' });
    assert.equal(consumed.status, 201);
    assert.deepEqual(await consumed.json(), { id: 'x' });

    const leaked = await post(svc.base, '/v1/leak', { id: 'y' });
    assert.equal(leaked.status, 500);
    assert.equal((await leaked.json()).error, 'Internal');

    const broken = await post(svc.base, '/v1/broken', { id: 'z' });
    assert.equal(broken.status, 500);
    const body = await broken.json();
    assert.equal(body.error, 'Internal');
    assert.match(body.message, /postcondition failed: broken/);
  } finally {
    await svc.stop();
  }
});

test('guards off: pre: stays declarative and the body answers', async () => {
  const svc = await startService(SPEC, { impl: IMPL, guards: 'off' });
  try {
    const res = await post(svc.base, '/v1/reserve', { amount: 0, id: 'a' });
    assert.equal(res.status, 201);
  } finally {
    await svc.stop();
  }
});

function diagnosticsFor(extraClause: string): string[] {
  const spec = [
    'module predicate @0.1.0 {',
    '}',
    'type Receipt = { id: string }',
    'error Invalid',
    'service Guarded : http {',
    '  contract {',
    '    public op run(amount: int) -> Receipt {',
    '      route: "POST /v1/run"',
    '      errors: Invalid',
    '      ' + extraClause,
    '    }',
    '  }',
    '}',
  ].join('\n');
  return check(parse(spec, 'main.arc')).filter((d) => d.code === 'A150').map((d) => d.code);
}

test('check rejects predicates the runtime cannot evaluate (A150)', () => {
  assert.deepEqual(diagnosticsFor('pre: amount > 0'), []);
  assert.deepEqual(diagnosticsFor('pre: result != null'), ['A150']);
  assert.deepEqual(diagnosticsFor('pre: missing > 0'), ['A150']);
  assert.deepEqual(diagnosticsFor('pre: len(amount) > 0'), ['A150']);
  assert.deepEqual(diagnosticsFor('post: result is NotFound'), ['A150']);
});

const PY_SPEC = [
  'module pyguards @0.1.0 {',
  '}',
  '',
  'type Receipt = { id: string }',
  'error Invalid',
  '',
  'service PyGuards : http {',
  '  language: python',
  '  contract {',
  '    public op reserve(amount: int, id: string) -> Receipt {',
  '      route: "POST /v1/reserve"',
  '      errors: Invalid',
  '      pre: amount > 0',
  '      post: result.id != null',
  '    }',
  '',
  '    public op broken(id: string) -> Receipt {',
  '      route: "POST /v1/broken"',
  '      errors: Invalid',
  '      post: result.id != null',
  '    }',
  '  }',
  '}',
].join('\n');

const PY_RESERVE = [
  'def reserve(input, io):',
  '    return {"id": input.get("id")}',
  '',
].join('\n');

const PY_BROKEN = [
  'def broken(input, io):',
  '    return None',
  '',
].join('\n');

async function pyPort(): Promise<number> {
  const net = await import('node:net');
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test('python runtime guards: pre 422, post 500 on result.id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyguards-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'reserve.py'), PY_RESERVE, 'utf8');
  await writeFile(join(implDir, 'broken.py'), PY_BROKEN, 'utf8');
  const built = await buildExample(parse(PY_SPEC, 'main.arc'), dir, { implDir });
  const port = await pyPort();
  const child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 80 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'python service answers /healthz');
    const denied = await fetch(base + '/v1/reserve', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 0, id: 'a' }),
    });
    assert.equal(denied.status, 422);
    assert.equal((await denied.json()).error, 'PreconditionFailed');
    const ok = await fetch(base + '/v1/reserve', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 3, id: 'b' }),
    });
    assert.equal(ok.status, 201);
    assert.deepEqual(await ok.json(), { id: 'b' });
    const broken = await fetch(base + '/v1/broken', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'c' }),
    });
    assert.equal(broken.status, 500);
    const body = await broken.json();
    assert.equal(body.error, 'Internal');
    assert.match(body.message, /postcondition failed: broken/);
  } finally {
    child.kill();
  }
});

const GO_SPEC = [
  'module goguards @0.1.0 {',
  '}',
  '',
  'type Receipt = { id: string }',
  'error Invalid',
  '',
  'service GoGuards : http {',
  '  language: go',
  '  uses store: kv',
  '  effects {',
  '    allow store.has, store.set, store.del',
  '  }',
  '  contract {',
  '    public op reserve(amount: int, id: string) -> Receipt {',
  '      route: "POST /v1/reserve"',
  '      errors: Invalid',
  '      pre: amount > 0',
  '      post: result.id != null',
  '    }',
  '',
  '    public op broken(id: string) -> Receipt {',
  '      route: "POST /v1/broken"',
  '      errors: Invalid',
  '      post: result.id != null',
  '    }',
  '',
  '    public op claim(id: string) -> Receipt {',
  '      route: "POST /v1/claim"',
  '      errors: Invalid',
  '      pre: !store.has(id)',
  '      post: store.has(id)',
  '    }',
  '',
  '    public op leak(id: string) -> Receipt {',
  '      route: "POST /v1/leak"',
  '      errors: Invalid',
  '      post: !store.has(id)',
  '    }',
  '  }',
  '}',
].join('\n');

const GO_RESERVE = [
  'func opReserve(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treturn map[string]any{"id": in["id"]}, nil',
  '}',
  '',
].join('\n');

const GO_BROKEN = [
  'func opBroken(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treturn nil, nil',
  '}',
  '',
].join('\n');

const GO_CLAIM = [
  'func opClaim(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tid, _ := in["id"].(string)',
  '\tif err := io.KV.Set(id, id, 0); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"id": id}, nil',
  '}',
  '',
].join('\n');

const GO_LEAK = [
  'func opLeak(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tid, _ := in["id"].(string)',
  '\tif err := io.KV.Set(id, id, 0); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"id": id}, nil',
  '}',
  '',
].join('\n');

test('go runtime guards: pre 422, post 500 on result.id', async () => {
  const { spawnSync } = await import('node:child_process');
  if (spawnSync('go', ['version'], { stdio: 'ignore' }).status !== 0) return;
  const dir = await mkdtemp(join(tmpdir(), 'arcod-goguards-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'reserve.go'), GO_RESERVE, 'utf8');
  await writeFile(join(implDir, 'broken.go'), GO_BROKEN, 'utf8');
  await writeFile(join(implDir, 'claim.go'), GO_CLAIM, 'utf8');
  await writeFile(join(implDir, 'leak.go'), GO_LEAK, 'utf8');
  await buildExample(parse(GO_SPEC, 'main.arc'), dir, {});
  const serviceDir = join(dir, '.arcod', 'build', 'service');
  const binary = join(dir, 'service');
  const built = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
  const port = await pyPort();
  const child = spawn(binary, [], { env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory' }, stdio: ['ignore', 'pipe', 'pipe'] });
  drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let attempt = 0; attempt < 80 && !up; attempt++) {
      try {
        up = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'go service answers /healthz');
    const denied = await fetch(base + '/v1/reserve', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 0, id: 'a' }),
    });
    assert.equal(denied.status, 422);
    assert.equal((await denied.json()).error, 'PreconditionFailed');
    const ok = await fetch(base + '/v1/reserve', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 3, id: 'b' }),
    });
    assert.equal(ok.status, 201);
    assert.deepEqual(await ok.json(), { id: 'b' });
    const broken = await fetch(base + '/v1/broken', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'c' }),
    });
    assert.equal(broken.status, 500);
    const body = await broken.json();
    assert.equal(body.error, 'Internal');
    assert.match(body.message, /postcondition failed: broken/);

    // Storage calls in guards: pre: !store.has(id) passes once, rejects the
    // second claim with 422; post: store.has(id) passes after the body sets it.
    const claimed = await fetch(base + '/v1/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k1' }),
    });
    assert.equal(claimed.status, 201);
    const again = await fetch(base + '/v1/claim', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k1' }),
    });
    assert.equal(again.status, 422);
    assert.equal((await again.json()).error, 'PreconditionFailed');

    const leaked = await fetch(base + '/v1/leak', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'k2' }),
    });
    assert.equal(leaked.status, 500);
    assert.equal((await leaked.json()).error, 'Internal');
  } finally {
    child.kill();
  }
});

const PROBE_SPEC = [
  'module probeguards @0.1.0 {}',
  '',
  'type Receipt = { id: string }',
  'error Invalid',
  '',
  'service ProbeGuards : http {',
  '  contract {',
  '    public op reserve(amount: int, id: string) -> Receipt {',
  '      route: "POST /v1/reserve"',
  '      errors: Invalid',
  '      pre: amount > 0',
  '      post: result != null',
  '    }',
  '',
  '    public op broken(id: string) -> Receipt {',
  '      route: "POST /v1/broken"',
  '      errors: Invalid',
  '      post: result != null',
  '    }',
  '  }',
  '}',
].join('\n');

test('arcod test synthesizes a pre: violation and catches a false post:', async () => {
  const { runExamples } = await import('../src/test.ts');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-probeguards-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'reserve.mjs'), 'export async function reserve(input, io) { return { result: { id: input.id } }; }\n', 'utf8');
  await writeFile(join(implDir, 'broken.mjs'), 'export async function broken(input, io) { return { result: null }; }\n', 'utf8');
  const ast = parse(PROBE_SPEC, 'main.arc');
  const built = await buildExample(ast, dir, { implDir });
  const report = await runExamples(ast, built.dir);
  const byGuard = new Map(report.guards.map((item) => [item.guard, item]));
  assert.equal(byGuard.get('pre: reserve')?.ok, true, JSON.stringify(report.guards));
  assert.equal(byGuard.get('post: reserve')?.ok, true, JSON.stringify(report.guards));
  const broken = byGuard.get('post: broken');
  assert.ok(broken, 'post probe ran for broken');
  assert.equal(broken.ok, false);
  assert.match(broken.detail ?? '', /postcondition|post:/);
});
