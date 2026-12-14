// B177: `arcod test` used to spawn node on index.mjs for every service, so a
// go service failed with "service did not start" and no mention of the
// language. The harness now compiles the go tree and starts the binary with
// the same memory store a node service gets. This test runs the whole command
// on a go module whose example touches the store: a green "1 passed, 0
// failed" is the criterion, not a generated-text regexp.
// Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { runExamples } from '../src/test.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module gotest @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  '',
  'service Api : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  effects {',
  '    allow store.get, store.set, store.del',
  '  }',
  '',
  '  contract {',
  '    public op put(key: Key, value: string) -> { ok: bool } {',
  '      route: "POST /kv/:key"',
  '      status: 201',
  '    }',
  '',
  '    public op read(key: Key) -> string {',
  '      route: "GET /kv/:key"',
  '    }',
  '  }',
  '',
  '  examples {',
  '    example roundtrip {',
  '      when {',
  '        let written = put("plan:a", "100000")',
  '        let value = read("plan:a")',
  '      }',
  '      then {',
  '        written.ok == true',
  '        value == "100000"',
  '      }',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join('\n');

const putBody = [
  'func opPut(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tvalue, _ := in["value"].(string)',
  '\tif err := io.KV.Set(key, value, 0); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"ok": true}, nil',
  '}',
  '',
].join('\n');

const readBody = [
  'func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tkey, _ := in["key"].(string)',
  '\tvalue, ok, err := io.KV.Get(key)',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tif !ok {',
  '\t\treturn "", nil',
  '\t}',
  '\treturn value, nil',
  '}',
  '',
].join('\n');

test(
  'arcod test builds a go service and runs its examples against a memory store',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gotest-run-'));
    await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    await writeFile(join(dir, 'impl', 'Api', 'put.go'), putBody, 'utf8');
    await writeFile(join(dir, 'impl', 'Api', 'read.go'), readBody, 'utf8');

    const out: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
    try {
      await main(['test', dir]);
    } finally {
      console.log = realLog;
    }
    const text = out.join('\n');
    assert.match(text, /1 passed, 0 failed/, 'arcod test answered:\n' + text);
    assert.doesNotMatch(text, /did not start|not start a go service/);
  },
);

// A checkout without Go still tests its node and python services, so the go
// service is reported as skipped instead of failing the run. The probe reads
// PATH, so emptying it is enough to stand in for that host.
test('without a go toolchain the go examples are skipped, not failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gotest-skip-'));
  await mkdir(join(dir, 'impl', 'Api'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'Api', 'put.go'), putBody, 'utf8');
  await writeFile(join(dir, 'impl', 'Api', 'read.go'), readBody, 'utf8');
  const mod = parse(SPEC, 'main.arc');
  const built = await buildExample(mod, dir, {});

  const saved = process.env.PATH;
  let report: Awaited<ReturnType<typeof runExamples>>;
  try {
    process.env.PATH = '';
    report = await runExamples(mod, built.dir);
  } finally {
    process.env.PATH = saved;
  }

  assert.equal(report.examples.length, 1);
  assert.equal(report.examples[0].skipped, true, 'the example is skipped');
  assert.equal(report.examples[0].ok, true, 'a skipped example is not a failure');
  assert.match(report.examples[0].detail ?? '', /go toolchain is not on PATH/);
});
