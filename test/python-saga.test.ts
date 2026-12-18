// B392 slice 8: a Python service runs a saga in-process. A job with saga:
// has no body; its consumer calls run_saga, which runs the steps, retries a
// failing step, compensates completed steps in reverse and calls the failure
// hook with {step, error}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const SPEC = [
  'module psaga @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'service Checkout : http {',
  '  language: python',
  '  uses store: kv',
  '  uses events: queue',
  '  effects { allow store.get, store.set, events.publish }',
  '  contract {',
  '    internal op charge(x: string) -> string {}',
  '    internal op reserve(x: string) -> string {}',
  '    internal op release(x: string) -> string {}',
  '    internal op report(step: string, error: string) -> string {}',
  '    job drive(x: string) {',
  '      on: events.work',
  '      saga: deposit',
  '      on failure: report',
  '    }',
  '  }',
  '  saga deposit {',
  '    step charge { call: charge compensate: release }',
  '    step reserve { call: reserve compensate: release }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind events -> redis(host: "kv", port: 6379)',
  '}',
].join(String.fromCharCode(10));

const BODIES: Record<string, string> = {
  charge: 'def charge(input, io):\n    input.setdefault("log", []).append("charge")\n    return "charged"\n',
  reserve: 'def reserve(input, io):\n    input.setdefault("log", []).append("reserve")\n    if input.get("fail"):\n        raise ArcError("Invalid")\n    return "reserved"\n',
  release: 'def release(input, io):\n    input.setdefault("log", []).append("release")\n    return "released"\n',
  report: 'def report(input, io):\n    io.log.append("report:" + str(input.get("step")) + ":" + str(input.get("error")))\n    return "reported"\n',
};

test('B392: Python saga runs to completion and compensates on failure', async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error').map((d) => d.code + ' ' + d.message), []);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-psaga-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  for (const [name, body] of Object.entries(BODIES)) await writeFile(join(implDir, name + '.py'), body, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const source = await readFile(join(serviceDir, 'main.py'), 'utf8');
  assert.ok(source.includes('def run_saga('), 'the saga runner is emitted');
  assert.ok(!source.includes('def drive('), 'a saga job has no body stub');
  const script = [
    'import os, sys',
    'sys.path.insert(0, os.environ["SERVICE_DIR"])',
    'import main',
    'class FakeIO:',
    '    def __init__(self):',
    '        self.log = []',
    'io = FakeIO()',
    'ok = {"x": "1"}',
    'out = main.run_saga("deposit", ok, io, "report")',
    'assert out["status"] == "completed", out',
    'assert ok["log"] == ["charge", "reserve"], ok["log"]',
    'bad = {"x": "1", "fail": True}',
    'out = main.run_saga("deposit", bad, io, "report")',
    'assert out["status"] == "compensated", out',
    'assert out["step"] == "reserve", out',
    'assert bad["log"][:3] == ["charge", "reserve", "release"], bad["log"]',
    'assert len(io.log) == 1 and io.log[0].startswith("report:reserve:"), io.log',
    'print("ok")',
  ].join('\n');
  const run = spawnSync('python3', ['-c', script], { env: { ...process.env, SERVICE_DIR: serviceDir, KV_DRIVER: 'memory' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /ok/);
});
