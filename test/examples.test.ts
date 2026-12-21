import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../src/parser.ts';
import { loadExample } from './helpers/module.ts';
import { check } from '../src/check.ts';
import { loadRegistry } from '../src/registry.ts';
import { resolveUsedModules } from '../src/used-modules.ts';
import { buildExample, goBodiesFor, goBodyKeysFor, implBodiesFor, pythonBodiesFor } from '../src/build.ts';
import { runExamples } from '../src/test.ts';
import { main } from '../src/cli.ts';

// examples/ is the project's promise: every file there is a working service.
// Nothing enforced that across the whole directory — a change to the checker
// or an emitter could quietly rot one example while the suites covering the
// others stayed green.

const examplesDir = fileURLToPath(new URL('../examples', import.meta.url));

async function examples(): Promise<Array<{ name: string; spec: string; source: string }>> {
  const names = (await readdir(examplesDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const out: Array<{ name: string; spec: string; source: string }> = [];
  for (const name of names) {
    const spec = join(examplesDir, name, 'main.arc');
    const source = await readFile(spec, 'utf8').catch(() => null);
    if (source !== null) out.push({ name, spec, source });
  }
  return out;
}

// A warning a demo carries on purpose, with the item that owns it. This is a
// ratchet: the entry goes away when the item does, and a new warning is red.
// An undocumented W041 (an example calling an op with a parameter missing) and
// the orders W046 both sat green in this suite until they were named here.
const DOCUMENTED_WARNINGS: Record<string, Record<string, string>> = {
  'tasks-sql': { W046: 'prod keeps mysql so the missing managed resource stays visible' },
};

test('every example parses and checks with no errors and only documented warnings', async () => {
  const list = await examples();
  assert.ok(list.length >= 10, 'the examples directory is populated (found ' + list.length + ')');
  const broken: string[] = [];
  for (const example of list) {
    const dir = join(examplesDir, example.name);
    const mod = loadExample(dir, example.name + '/main.arc').mod;
    // Implementation bodies are read: without them W018 would fire on every
    // demo that ships impl/ and the ratchet would mean nothing.
    const pythonServices = mod.services.filter((svc) => !svc.external && svc.language === 'python').map((svc) => svc.name);
    // Bodies of a multi-service module live under impl/<Service>/<op>.mjs, so
    // the flat listing misses them and W018 blamed the demo for a file that
    // exists (the same gap pythonBodiesFor and goBodyKeysFor close below).
    const nodeServices = mod.services.filter((svc) => !svc.external && (svc.language ?? 'node') === 'node').map((svc) => svc.name);
    // A go body lives in impl/<service>/<op>.go, so W018 needs that key set as
    // well (B180); checkMissingImplBodies already reads it.
    const goServices = mod.services.filter((svc) => !svc.external && svc.language === 'go').map((svc) => svc.name);
    const diags = check(mod, {
      registry: loadRegistry(dir),
      impl: await implBodiesFor(dir, nodeServices),
      implPython: await pythonBodiesFor(dir, pythonServices),
      implGo: await goBodyKeysFor(dir, goServices),
      implGoBodies: await goBodiesFor(dir, goServices),
      usedModules: resolveUsedModules(dir, mod.uses),
    });
    const allowed = DOCUMENTED_WARNINGS[example.name] ?? {};
    for (const item of diags) {
      if (item.severity === 'error') {
        broken.push(example.name + ': error ' + item.code + ' ' + item.message);
      } else if (!allowed[item.code]) {
        broken.push(example.name + ': warning ' + item.code + ' ' + item.message);
      }
    }
  }
  assert.deepEqual(broken, [], 'examples must check clean (documented warnings only)');
});

// docs/examples.md is the index a reader lands on. A demo that is not listed
// there is a demo nobody finds; a list entry with no directory is a lie.
test('docs/examples.md lists every demo and nothing else', async () => {
  const doc = await readFile(join(examplesDir, '..', 'docs', 'examples.md'), 'utf8');
  const list = await examples();
  const missing = list.filter((example) => !doc.includes('examples/' + example.name) && !doc.includes('`' + example.name + '`'));
  assert.deepEqual(missing.map((example) => example.name), [], 'every demo is named in docs/examples.md');
  const named = [...doc.matchAll(/^\| `([a-z0-9-]+)`/gm)].map((match) => match[1]);
  const dirs = new Set(list.map((example) => example.name));
  assert.deepEqual(named.filter((name) => !dirs.has(name)), [], 'every table row names a real demo');
});

test('every example builds in place, with its own inputs', async () => {
  const list = await examples();
  const failed: string[] = [];
  for (const example of list) {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-example-'));
    try {
      // Copy the directory and build inside it: an example may carry inputs
      // beyond main.arc (files/realm.json), and the build resolves those
      // relative to the project, exactly as a user's in-place build would.
      await cp(join(examplesDir, example.name), dir, { recursive: true });
      const mod = loadExample(dir, example.name + '/main.arc').mod;
      const built = await buildExample(mod, dir, {});
      const files = await readdir(join(built.dir, 'service'));
      // A node service writes index.mjs, a python service main.py, a go
      // service main.go with go.mod beside it (B180); each is the entry point
      // the deployment runs.
      const entry = files.includes('index.mjs') || files.includes('main.py') || files.includes('main.go');
      assert.ok(entry, example.name + ' produced a service entry point');
    } catch (error) {
      failed.push(example.name + ': ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(failed, [], 'every example compiles');
});

// The examples block is an example's own acceptance test: arcod test builds the
// service and calls it over HTTP. Nothing ran the shipped blocks, so a demo
// could keep examples that no longer pass — and examples/saga declared none at
// all while being the demo of a saga.
test('every shipped example runs the examples it declares', async () => {
  const list = await examples();
  const failed: string[] = [];
  let ran = 0;
  // A go service is skipped when the host has no Go toolchain (the CI test
  // job does not install one). That skip is honest for a laptop, but it kept
  // the shipped go demos out of every job that does run: the live-go job only
  // ran two named files. ARCOD_REQUIRE_GO turns the skip into a failure there,
  // so a go emission that stops compiling cannot pass unnoticed again (B231).
  let goRan = 0;
  let goSkipped = 0;
  const goSkipDetails: string[] = [];
  for (const example of list) {
    const mod = loadExample(join(examplesDir, example.name), example.name + '/main.arc').mod;
    // A python service is not run here: the node runExamples harness starts
    // index.mjs, and python needs the deps the live-db job installs. The twin
    // example (tasks-sql-py) is proven by that job, and
    // test/tasks-sql-py.test.ts guards its build locally.
    if (mod.services.some((service) => (service.language ?? 'node') === 'python')) continue;
    const declared = mod.services.reduce((total, service) => total + service.examples.length, 0);
    if (declared === 0) continue;
    const hasGo = mod.services.some((service) => service.language === 'go');
    const dir = await mkdtemp(join(tmpdir(), 'arcod-example-run-'));
    try {
      await cp(join(examplesDir, example.name), dir, { recursive: true });
      const built = await buildExample(mod, dir, {});
      const report = await runExamples(mod, built.dir);
      ran += report.examples.length;
      for (const item of report.examples) {
        if (item.skipped) {
          goSkipped += 1;
          if (hasGo) goSkipDetails.push(example.name + ': ' + (item.detail ?? 'skipped'));
        } else if (hasGo) goRan += 1;
        if (!item.ok) failed.push(example.name + ': ' + item.example + ' - ' + item.error);
      }
      if (report.examples.length !== declared) {
        failed.push(example.name + ': declared ' + declared + ', ran ' + report.examples.length);
      }
    } catch (error) {
      failed.push(example.name + ': ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(failed, [], failed.join('\n'));
  assert.ok(ran >= 15, 'the shipped examples still declare runnable examples: ' + ran);
  if (process.env.ARCOD_REQUIRE_GO) {
    assert.equal(goSkipped, 0, 'ARCOD_REQUIRE_GO is set but a go example was skipped: ' + goSkipDetails.join('; '));
    assert.ok(goRan > 0, 'no go example ran although ARCOD_REQUIRE_GO is set');
  }
});

// check() defaults to one environment. A cloud environment is where the new
// k8s/terraform wiring lives, so each of them is checked on its own: an example
// must not only be clean at home.
test('every environment of every example checks without errors', async () => {
  const list = await examples();
  const broken: string[] = [];
  let checked = 0;
  for (const example of list) {
    const mod = parse(example.source, example.name + '/main.arc');
    for (const env of mod.environments) {
      checked += 1;
      const errors = check(mod, { environment: env.name, usedModules: resolveUsedModules(join(examplesDir, example.name), mod.uses) }).filter((item) => item.severity === 'error');
      if (errors.length > 0) {
        broken.push(example.name + ' ' + env.name + ': ' + errors.map((item) => item.code + ' ' + item.message).join('; '));
      }
    }
  }
  assert.deepEqual(broken, [], broken.join('\n'));
  assert.ok(checked >= 20, 'the examples still declare environments: ' + checked);
});

// `arcod check 'examples/**'` is the one command that is supposed to cover the
// whole directory. For a long time it expanded to no file at all and answered
// "no files match" with exit 2 — a pattern naming sixteen projects behaved as
// if the directory were empty, and the fix has to keep finding all sixteen.
test('a ** pattern reaches every shipped example', async () => {
  const out: string[] = [];
  const realLog = console.log;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map((item) => String(item)).join(' ')); };
  let code = 0;
  try {
    await main(['check', join(examplesDir, '**')]);
    code = Number(process.exitCode ?? 0);
  } finally {
    console.log = realLog;
    process.exitCode = before;
  }
  const printed = out.join('\n');
  assert.equal(code, 0, printed);
  for (const example of await examples()) {
    assert.match(printed, new RegExp(example.name + '[/\\\\]main\\.arc'), example.name + ' was not checked');
  }
});
