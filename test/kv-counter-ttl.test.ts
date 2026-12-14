// B270: io.counter(key, by) was one INCRBY on the raw key, so a counter used
// as a dedup marker never aged out: the ttl from `uses store: kv(ttl: ...)`
// covers records, not this raw integer. The optional third argument is a ttl
// in seconds: the step still runs on the raw key, then one PEXPIRE refreshes
// the deadline, and a repeat with the same ttl moves it forward.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'service Counter : http {',
  '  uses counters: kv',
  '  effects { allow counters.counter }',
  '  contract {',
  '    public op bump(id: string) -> int {',
  '      route: "GET /v1/bump"',
  '      effects: counters.counter',
  '    }',
  '    public op keep(id: string) -> int {',
  '      route: "GET /v1/keep"',
  '      effects: counters.counter',
  '    }',
  '  }',
  '}',
  'environment dev { bind counters -> redis }',
].join(String.fromCharCode(10));

const bodies = {
  bump: [
    'export async function bump(input, io) {',
    '  const n = await io.counter(input.id, 1, 1);',
    '  return { result: n };',
    '}',
  ].join(String.fromCharCode(10)),
  keep: [
    'export async function keep(input, io) {',
    '  const n = await io.counter(input.id, 1);',
    '  return { result: n };',
    '}',
  ].join(String.fromCharCode(10)),
};

const get = async (base: string, path: string) => (await fetch(base + path)).json();

test('io.counter with a ttl ages out, and a repeat refreshes the deadline (B270)', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    assert.equal(await get(svc.base, '/v1/bump?id=dedup:job-1'), 1, 'the first step starts at one');
    assert.equal(await get(svc.base, '/v1/bump?id=dedup:job-1'), 2, 'the counter still counts');
    await new Promise((resolve) => setTimeout(resolve, 700));
    // A second call inside the window moves the deadline forward, so the key
    // must survive the original 1s mark.
    assert.equal(await get(svc.base, '/v1/bump?id=dedup:job-1'), 3, 'the refresh keeps the key alive');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await get(svc.base, '/v1/bump?id=dedup:job-1'), 4, 'the refreshed deadline outlived the first second');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(await get(svc.base, '/v1/bump?id=dedup:job-1'), 1, 'after the ttl the counter starts at zero again');
  } finally {
    await svc.stop();
  }
});

test('io.counter without a ttl keeps the old behavior: the key stays (B270)', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    assert.equal(await get(svc.base, '/v1/keep?id=hits'), 1);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(await get(svc.base, '/v1/keep?id=hits'), 2, 'no ttl means no deadline');
  } finally {
    await svc.stop();
  }
});

test('the Python kit carries the counter ttl and its memory store honors EXPIRE (B270)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-counter-ttl-'));
  try {
    const source = [
      'module py @0.1.0 {}',
      'use capability arcod.std.kv @1',
      'service PyCounter : http {',
      '  language: python',
      '  uses counters: kv',
      '  contract {',
      '    public op bump(id: string) -> int {',
      '      route: "GET /v1/bump"',
      '    }',
      '  }',
      '}',
      'environment dev { bind counters -> redis }',
    ].join(String.fromCharCode(10));
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'impl', 'bump.py'), [
      'def bump(input, io):',
      '    return io.counter(input["id"], 1, 1)',
      '',
    ].join(String.fromCharCode(10)), 'utf8');
    const built = await buildExample(parse(source, 'main.arc'), dir, { implDir: join(dir, 'impl') });
    const kit = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
    assert.match(kit, /def counter\(self, key, by=1, ttl_seconds=0\):/, 'the kit takes the ttl');
    assert.match(kit, /self\._call\("EXPIRE", key, ttl\)/, 'the kit refreshes the deadline');
    assert.match(kit, /if cmd == "EXPIRE":/, 'the memory store speaks EXPIRE');
    assert.equal(built.files.some((file: string) => file.endsWith('arcodio.py')), true);
    const script = [
      'import sys',
      'sys.path.insert(0, ".arcod/build/service")',
      'import time',
      'import arcodio',
      'store = arcodio.MemoryStore()',
      'io = arcodio.Io(store, None)',
      'assert io.counter("dl:1", 1, 1) == 1',
      'assert store.call("GET", "dl:1") == "1"',
      'time.sleep(1.05)',
      'assert store.call("GET", "dl:1") is None, "the counter must age out"',
      'assert io.counter("keep", 1) == 1',
      'time.sleep(1.05)',
      'assert io.counter("keep", 1) == 2, "no ttl keeps the old behavior"',
      'print("ok")',
      '',
    ].join(String.fromCharCode(10));
    await writeFile(join(dir, 'probe.py'), script, 'utf8');
    const probe = spawnSync('python3', ['probe.py'], { cwd: dir, encoding: 'utf8' });
    if (probe.error !== undefined) return;
    assert.equal(probe.status, 0, probe.stderr + probe.stdout);
    assert.equal(probe.stdout.trim(), 'ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the Go kit carries IncrTTL and the memory driver speaks PEXPIRE (B270)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-counter-go-'));
  try {
    const source = [
      'module goc @0.1.0 {}',
      'use capability arcod.std.kv @1',
      'service GoCounter : http {',
      '  language: go',
      '  uses counters: kv',
      '  contract {',
      '    public op bump(id: string) -> int {',
      '      route: "GET /v1/bump"',
      '    }',
      '  }',
      '}',
      'environment dev { bind counters -> redis }',
    ].join(String.fromCharCode(10));
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'impl', 'bump.go'), [
      'func opBump(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
      '\treturn io.KV.IncrTTL("dl:1", 1, time.Second)',
      '}',
      '',
    ].join(String.fromCharCode(10)), 'utf8');
    await buildExample(parse(source, 'main.arc'), dir, { implDir: join(dir, 'impl') });
    const kit = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio', 'arcodio.go'), 'utf8');
    assert.match(kit, /func \(kv \*KV\) IncrTTL\(/, 'the kit carries the ttl step');
    assert.match(kit, /case "PEXPIRE":/, 'the memory driver honors the refresh');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
