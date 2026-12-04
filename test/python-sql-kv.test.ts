// B203: a Python service that declares sql (store:) and kv (counters:) in one
// service. Until B203 the pair was refused outright (A115, "does not carry sql
// with kv in one service yet"), because one io facade answers io.get from the
// sql client while the kv alias also owns get — the compiler could not tell
// which store the body meant. The owner chose variant (в): the pair is carried,
// and the kit gives the body two named doors, io.sql.<method> and
// io.kv.<method>. A bare store word in such a body is now A135 with both
// spellings in the fix, and the runtime backstop raises AttributeError instead
// of reading the wrong store. A single-store service is unchanged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

function spec(uses: string[]): string {
  const sql = uses.some((line) => line.includes('sql'));
  const kv = uses.some((line) => line.includes('kv'));
  // The allow-list names the aliases the service actually declares: a
  // single-store spec has no second alias to answer for.
  const allow = [sql ? 'store.insert' : '', kv ? 'counters.counter' : ''].filter(Boolean).join(', ');
  return [
    'module pysqlkv @0.1.0 {}',
    '',
    'type Task = {',
    '  id: string,',
    '  title: string',
    '}',
    '',
    'service Auditor : http {',
    '  language: python',
    ...uses.map((line) => '  ' + line),
    '',
    '  effects {',
    '    allow ' + allow,
    '  }',
    '',
    '  contract {',
    '    public op record(title: string) -> { ok: boolean } {',
    '      route: "POST /v1/record"',
    '      effects: ' + allow,
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> postgres(host: "db", port: 5432)',
    '  bind counters -> redis(host: "redis", port: 6379)',
    '  deploy docker',
    '}',
    '',
  ].join(String.fromCharCode(10));
}

const MIXED = ['uses store: sql', 'uses counters: kv'];

const GOOD_BODY = [
  'def record(input, io):',
  '    io.sql.insert("Task", {"id": "t-1", "title": input.get("title")})',
  '    io.kv.counter("recorded")',
  '    return {"ok": True}',
].join(String.fromCharCode(10));

const BARE_BODY = [
  'def record(input, io):',
  '    io.insert("Task", {"id": "t-1", "title": input.get("title")})',
  '    return {"ok": True}',
].join(String.fromCharCode(10));

async function project(text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysqlkv-'));
  await writeFile(join(dir, 'main.arc'), text, 'utf8');
  return dir;
}

async function checkCli(dir: string): Promise<{ text: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(['check', dir]);
    return { text: out.join(String.fromCharCode(10)) + err.join(String.fromCharCode(10)), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

test('python sql + kv: the pair is no longer refused (B203)', async () => {
  const dir = await project(spec(MIXED));
  const checked = await checkCli(dir);
  assert.equal(checked.code, 0, checked.text);
  assert.doesNotMatch(checked.text, /A115/);
  assert.doesNotMatch(checked.text, /sql with kv in one service/);
});

test('python sql + kv: a body with both doors builds (B203)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysqlkv-build-'));
  const impl = join(dir, 'impl');
  await mkdir(impl, { recursive: true });
  await writeFile(join(impl, 'record.py'), GOOD_BODY, 'utf8');
  const mod = parse(spec(MIXED), 'main.arc');
  const diags = check(mod, { implPython: { record: GOOD_BODY } });
  assert.deepEqual(diags.filter((item) => item.code === 'A135'), []);
  const built = await buildExample(mod, dir, { implDir: impl });
  const generated = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  assert.ok(generated.includes('self.sql = sql'), 'io.sql is the sql client');
  assert.ok(generated.includes('self.kv = kv'), 'io.kv is the kv client');
  assert.ok(generated.includes('IO = Io(SQL, CLIENT)'), 'the kv client is arcodio');
  assert.ok(generated.includes('self.kv.ping()'), 'the health probe pings both stores');
  assert.ok(generated.includes('import arcodio'));
  assert.ok(generated.includes('import arcodsql'));
  // The io.kv door is arcodio.py itself: a mixed service that carried the
  // class but not the file died with ModuleNotFoundError at start (B203).
  const facade = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
  assert.ok(facade.includes('def connect('), 'the kv facade file is emitted');
  assert.ok(facade.includes('def ping('), 'the facade carries the kv surface, not an empty Io');
  assert.ok(facade.includes('def counter('), 'io.kv.counter exists');
});

test('python sql + kv: a bare store word is A135 and names both doors (B203)', async () => {
  const mod = parse(spec(MIXED), 'main.arc');
  const diags = check(mod, { implPython: { record: BARE_BODY } });
  const errors = diags.filter((item) => item.code === 'A135');
  assert.equal(errors.length, 1, JSON.stringify(diags.map((item) => item.code)));
  assert.match(errors[0]!.message, /io\.insert is ambiguous in a service with sql and kv/);
  assert.match(errors[0]!.message, /io\.sql\.insert/);
  assert.match(errors[0]!.message, /io\.kv\.insert/);
  assert.match(errors[0]!.hint ?? '', /write io\.sql\.insert for the sql store or io\.kv\.insert/);
  assert.equal(errors[0]!.range.line, 2, 'the line of the call inside the body');
});

test('python sql + kv: queue words stay bare (B203)', async () => {
  const body = [
    'def record(input, io):',
    '    io.sql.insert("Task", {"id": "t-1", "title": "x"})',
    '    io.publish("audited", {"id": "t-1"})',
    '    return {"ok": True}',
  ].join(String.fromCharCode(10));
  const mod = parse(spec(MIXED), 'main.arc');
  const diags = check(mod, { implPython: { record: body } });
  assert.deepEqual(diags.filter((item) => item.code === 'A135'), [], 'io.publish belongs to one kit');
});

test('python sql + kv: io routes io.sql and io.kv, a bare word raises (B203)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysqlkv-io-'));
  const impl = join(dir, 'impl');
  await mkdir(impl, { recursive: true });
  await writeFile(join(impl, 'record.py'), GOOD_BODY, 'utf8');
  const built = await buildExample(parse(spec(MIXED), 'main.arc'), dir, { implDir: impl });
  const harness = await writeFile(join(dir, 'io_check.py'), "import sys, types\nclass Sql:\n    def insert(self, entity, row):\n        return {'door': 'sql'}\nclass Kv:\n    def counter(self, key):\n        return {'door': 'kv'}\n    def get(self, key):\n        return {'door': 'kv'}\nsqlmod = types.ModuleType('arcodsql')\nsqlmod.connect = lambda: Sql()\niomod = types.ModuleType('arcodio')\niomod.connect = lambda: Kv()\nsys.modules['arcodsql'] = sqlmod\nsys.modules['arcodio'] = iomod\nsys.path.insert(0, sys.argv[1])\nimport main\nio = main.IO\nassert io.sql.insert('Task', {}) == {'door': 'sql'}, 'io.sql goes to the sql client'\nassert io.kv.counter('c') == {'door': 'kv'}, 'io.kv goes to the kv client'\ntry:\n    io.get('t-1')\nexcept AttributeError as error:\n    text = str(error)\n    assert 'io.sql.get' in text and 'io.kv.get' in text, text\nelse:\n    raise SystemExit('a bare io.get did not raise')\nprint('ok')" + String.fromCharCode(10), 'utf8');
  const run = spawnSync('python3', [join(dir, 'io_check.py'), join(built.dir, 'service')], { encoding: 'utf8' });
  assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  assert.equal(run.stdout.trim(), 'ok');
});

test('python sql alone and kv alone stay clean (B203)', async () => {
  for (const uses of [['uses store: sql'], ['uses counters: kv']]) {
    const dir = await project(spec(uses));
    const checked = await checkCli(dir);
    assert.equal(checked.code, 0, checked.text);
    assert.doesNotMatch(checked.text, /A115/);
  }
});
