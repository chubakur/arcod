// B392 slice: a Go service runs a saga in-process. A job with saga: has no
// body; its consumer calls runSaga, which runs steps through callInternal,
// retries a failing step, compensates completed steps in reverse and calls
// the failure hook with {step, error}.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { goUnsupported } from '../src/emit/go.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const LINES = String.fromCharCode(10);

const SPEC = [
  'module gsaga @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'service Checkout : http {',
  '  language: go',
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
].join(LINES);

const OPS = [
  'func opCharge(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tlog, _ := in["log"].([]string)',
  '\tin["log"] = append(log, "charge")',
  '\treturn "charged", nil',
  '}',
  '',
  'func opReserve(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tlog, _ := in["log"].([]string)',
  '\tin["log"] = append(log, "reserve")',
  '\tif fail, _ := in["fail"].(bool); fail {',
  '\t\treturn nil, errors.New("Invalid")',
  '\t}',
  '\treturn "reserved", nil',
  '}',
  '',
  'func opRelease(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tlog, _ := in["log"].([]string)',
  '\tin["log"] = append(log, "release")',
  '\treturn "released", nil',
  '}',
  '',
  'var sagaReport []string',
  '',
  'func opReport(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tstep, _ := in["step"].(string)',
  '\tmessage, _ := in["error"].(string)',
  '\tsagaReport = append(sagaReport, "report:"+step+":"+message)',
  '\treturn "reported", nil',
  '}',
  '',
].join(LINES);

const PROBE = [
  'package main',
  '',
  'import (',
  '\t"strings"',
  '\t"testing"',
  '',
  '\t"arcod/checkout/arcodio"',
  ')',
  '',
  'func TestSaga(t *testing.T) {',
  '\tok := map[string]any{"x": "1"}',
  '\tout, err := runSaga("deposit", ok, &arcodio.IO{}, "report")',
  '\tif err != nil || out["status"] != "completed" {',
  '\t\tt.Fatalf("completed: %v %v", out, err)',
  '\t}',
  '\tlog, _ := ok["log"].([]string)',
  '\tif strings.Join(log, ",") != "charge,reserve" {',
  '\t\tt.Fatalf("log: %v", log)',
  '\t}',
  '\tbad := map[string]any{"x": "1", "fail": true}',
  '\tout, err = runSaga("deposit", bad, &arcodio.IO{}, "report")',
  '\tif err != nil || out["status"] != "compensated" || out["step"] != "reserve" {',
  '\t\tt.Fatalf("compensated: %v %v", out, err)',
  '\t}',
  '\tbadLog, _ := bad["log"].([]string)',
  '\tif strings.Join(badLog, ",") != "charge,reserve,release" {',
  '\t\tt.Fatalf("compensation order: %v", badLog)',
  '\t}',
  '\tif len(sagaReport) != 1 || !strings.HasPrefix(sagaReport[0], "report:reserve:") {',
  '\t\tt.Fatalf("failure hook: %v", sagaReport)',
  '\t}',
  '}',
  '',
].join(LINES);

test('B392: Go saga runs to completion and compensates on failure', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error').map((d) => d.code + ' ' + d.message), []);
  assert.deepEqual(goUnsupported(mod, mod.services[0]!), []);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gosaga-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const main = await readFile(join(serviceDir, 'main.go'), 'utf8');
  assert.ok(main.includes('func runSaga('), 'the saga runner is emitted');
  assert.ok(main.includes('runSaga("deposit"'), 'the consumer calls runSaga');
  const ops = await readFile(join(serviceDir, 'ops.go'), 'utf8');
  assert.ok(!ops.includes('func opDrive('), 'a saga job has no body stub');
  await writeFile(join(serviceDir, 'saga_test.go'), PROBE, 'utf8');
  const run = spawnSync('go', ['test', './...'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod', KV_DRIVER: 'memory' },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
});
