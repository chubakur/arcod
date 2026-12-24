// B182: a language: python kv body could call io.load/io.save/io.takeIf/
// io.seen/io.scan and the entity family, all of which arcodio.py never
// defines. check said "clean", build wrote the service, and the first request
// that reached the line answered 500 AttributeError. check now names the
// method (A120) and build refuses with the same words before an image exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.ts';
import { CAPABILITIES } from '../src/capabilities.ts';
import { PYTHON_KV_IO_METHODS, PYTHON_KV_MISSING_METHODS, pythonBodyIoMethods, pythonKvIoSurface } from '../src/emit/python.ts';

const SPEC = [
  'module pytake @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type KeyId = string',
  '',
  'error NotFound',
  '',
  'service Shelf : http {',
  '  language: python',
  '  uses store: kv(ttl: 600s)',
  '',
  '  effects {',
  '    allow store.get, store.set, store.del, store.has',
  '    deny net, fs, exec',
  '  }',
  '',
  '  examples {',
  '    example missing {',
  '      when {',
  '        let r = take("absent")',
  '      }',
  '      then {',
  '        r is NotFound',
  '      }',
  '    }',
  '  }',
  '',
  '  contract {',
  '    public op take(id: KeyId) -> string {',
  '      route: "POST /v1/take"',
  '      errors: NotFound',
  '      post: !store.has(id)',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const TAKEN = [
  'def take(input, io):',
  '    key = input["id"]',
  '    io.updateWhere("Shelf", {"qty": 1}, {"qty": 2})',
  '    return {"result": key}',
  '',
].join(String.fromCharCode(10));

const PLAIN = [
  'def take(input, io):',
  '    key = input["id"]',
  '    value = io.get(key)',
  '    # io.takeIf would be the atomic read; this body only peeks.',
  '    if value is None:',
  '        return {"error": "NotFound"}',
  '    return {"result": value}',
  '',
].join(String.fromCharCode(10));

async function project(body: string, spec = SPEC, op = 'take'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pykv-'));
  await mkdir(join(dir, 'impl', 'Shelf'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await writeFile(join(dir, 'impl', 'Shelf', op + '.py'), body, 'utf8');
  return dir;
}

interface Result {
  out: string;
  err: string;
  code: number;
}

async function run(argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(argv);
    return { out: out.join(String.fromCharCode(10)), err: err.join(String.fromCharCode(10)), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

test('updateWhere is carried: a body that patches by filter stays clean (B193)', async () => {
  const dir = await project(TAKEN);
  const result = await run(['check', dir]);
  const text = result.out + result.err;
  assert.equal(result.code, 0, text);
  assert.doesNotMatch(text, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.err + built.out);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  assert.match(source, /    def updateWhere\(self, entity, where, patch\):/, 'arcodio.py defines updateWhere');
  assert.match(source, /_lease\(self, lock_key, token, "updateWhere /, 'updateWhere re-reads under a lease');
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(dir, '.arcod', 'build', 'service', 'arcodio.py')], { encoding: 'utf8' });
  if (compiled.error === undefined) assert.equal(compiled.status, 0, compiled.stderr);
});

// B193: the kv family is complete, so A120 has no word to name today. The arm
// still has to fire for the next word a slice adds before the kit grows it:
// this puts one in the set for the length of the test and proves check and
// build still print the same surface (the B184 promise, kept alive).
const SEAM = [
  'def take(input, io):',
  '    key = input["id"]',
  '    io.olapSelect("Shelf", {"qty": 1})',
  '    return {"result": key}',
  '',
].join(String.fromCharCode(10));

test('A120 still fires for a word the kit lacks, and build names the same surface (B193)', async () => {
  PYTHON_KV_MISSING_METHODS.add('olapSelect');
  try {
    const dir = await project(SEAM);
    const checked = await run(['check', dir]);
    const text = checked.out + checked.err;
    assert.equal(checked.code, 1, text);
    assert.match(text, /A120/);
    assert.match(text, /io\.olapSelect/);
    assert.match(text, /impl\/Shelf\/take\.py/);
    const checkedWords = text.match(/may call ([^\n;]*)/);
    assert.ok(checkedWords, 'check prints the allowed surface');
    const built = await run(['build', '--impl', dir]);
    assert.equal(built.code, 2, built.err + built.out);
    assert.match(built.err, /operation take calls io\.olapSelect/);
    assert.match(built.err, /Python kv kit does not carry/);
    const builtWords = built.err.match(/may call ([^\n;]*)/);
    assert.ok(builtWords, 'build prints the allowed surface');
    assert.equal(builtWords[1], checkedWords[1]);
  } finally {
    PYTHON_KV_MISSING_METHODS.delete('olapSelect');
  }
});

test('the kv word list is the whole kv contract (B193)', () => {
  assert.equal(PYTHON_KV_MISSING_METHODS.size, 0, 'the kv kit carries every kv word');
  const effects = Object.keys(CAPABILITIES.kv.effects);
  assert.ok(effects.length >= 15, 'the kv contract is populated');
  for (const effect of effects) {
    const name = effect === 'del' ? 'delete' : effect;
    assert.ok(PYTHON_KV_IO_METHODS.includes(name), 'arcodio.py names io.' + name);
  }
});

test('load/save/takeIf are carried now and stay clean (B183)', async () => {
  const body = [
    'def take(input, io):',
    '    key = input["id"]',
    '    rec = io.load(key)',
    '    if rec is None:',
    '        return {"error": "NotFound"}',
    '    if not io.takeIf(key, rec):',
    '        return {"error": "NotFound"}',
    '    return {"result": rec["b"]}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await project(body);
  const result = await run(['check', dir]);
  const text = result.out + result.err;
  assert.equal(result.code, 0, text);
  assert.doesNotMatch(text, /A120/);
});

test('find is carried: a body that pages an entity stays clean (B190)', async () => {
  const body = [
    'def take(input, io):',
    '    page = io.find("Order", {"where": {"sku": input["id"]}, "order": "-qty", "limit": 10})',
    '    items = page["items"]',
    '    if not items:',
    '        return {"error": "NotFound"}',
    '    return {"result": items[0]["value"]}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await project(body, ENTITY_SPEC);
  const result = await run(['check', dir]);
  const text = result.out + result.err;
  assert.equal(result.code, 0, text);
  assert.doesNotMatch(text, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  assert.match(source, /    def find\(self, entity, query=None\):/, 'arcodio.py defines find');
  assert.match(source, /KEYS/, 'find scans the entity prefix, not every key');
});

test('aggregate totals one numeric field (B192)', async () => {
  const body = [
    'def take(input, io):',
    '    return {"result": io.aggregate("Order", {"field": "qty", "op": "sum"})}',
    '',
  ].join(String.fromCharCode(10));
  const dir = await project(body, ENTITY_SPEC);
  const checked = await run(['check', dir]);
  assert.equal(checked.code, 0, checked.out + checked.err);
  assert.doesNotMatch(checked.out + checked.err, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  assert.match(source, /    def aggregate\(self, entity, query=None\):/, 'arcodio.py defines aggregate');
});

test('count answers the same filters without a page (B191)', async () => {
  const dir = await project(PLAIN);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  assert.match(source, /    def count\(self, entity, query=None\):/, 'arcodio.py defines count');
});

test('the generated facade carries the B183 methods over one EVAL', async () => {
  const dir = await project(PLAIN);
  const result = await run(['build', '--impl', dir]);
  assert.equal(result.code, 0, result.out + result.err);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  for (const name of ['load', 'save', 'seen', 'scan', 'takeIf']) {
    assert.match(source, new RegExp('    def ' + name + '\\('), 'arcodio.py defines ' + name);
  }
  // takeIf is the one compare-and-delete step, not a GET+DEL pair.
  assert.match(source, /LUA_TAKE_IF/);
  assert.match(source, /\"EVAL\", LUA_TAKE_IF, \"2\"/);
});

// B184: A120's prose and the facade drifted once (B182 shipped a message that
// named takeIf while the constant beside it still listed the first six words).
// The message now comes from one list, and this pins that list to the def
// lines of the generated module: a method the kit drops or forgets to name in
// the text fails here instead of answering 500 for a body check called clean.
test('the allowed-method words are the facade def lines (B184)', async () => {
  const dir = await project(PLAIN);
  const result = await run(['build', '--impl', dir]);
  assert.equal(result.code, 0, result.out + result.err);
  const source = await readFile(join(dir, '.arcod', 'build', 'service', 'arcodio.py'), 'utf8');
  // Only the Io facade: Redis.call and the queue helpers are plumbing, not
  // words a body may reach for.
  const start = source.indexOf('class Io:');
  assert.ok(start >= 0, 'arcodio.py has an Io class');
  const rest = source.slice(start + 'class Io:'.length);
  const nextClass = rest.search(/^class /m);
  const facade = nextClass < 0 ? rest : rest.slice(0, nextClass);
  const defined = new Set<string>();
  for (const match of facade.matchAll(/^    def ([A-Za-z_][A-Za-z0-9_]*)\(/gm)) {
    if (!match[1]!.startsWith('_')) defined.add(match[1]!);
  }
  assert.deepEqual([...defined].sort(), [...PYTHON_KV_IO_METHODS].sort(),
    'arcodio.py defines exactly the io surface the message names');
  assert.equal(pythonKvIoSurface(),
    'io.get, io.set, io.load, io.save, io.delete, io.has, io.counter, io.claim, io.release, io.seen, io.scan, io.takeIf, io.fetch, io.insert, io.update, io.remove, io.find, io.count, io.aggregate, io.updateWhere, io.incr and io.ping');
  // A word the message offers can never be one check refuses.
  for (const method of PYTHON_KV_IO_METHODS) {
    assert.equal(PYTHON_KV_MISSING_METHODS.has(method), false, method);
  }
});

// B185: a kv body reaches an entity by name — insert and fetch — over the
// same table layout the Node and Go kits write (a lowercase prefix, the
// {b, h} envelope, a unique claim per declared tuple). update/remove/incr/find/count/aggregate and, with B193, updateWhere are carried.
const ENTITY_SPEC = [
  'module pyent @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type OrderId = string',
  '',
  'type Order = {',
  '  id: OrderId,',
  '  sku: string,',
  '  qty: int,',
  '  status: string = "new"',
  '}',
  '',
  'error Conflict',
  '',
  'service Shelf : http {',
  '  language: python',
  '  uses store: kv(ttl: 600s)',
  '',
  '  effects {',
  '    allow store.insert, store.fetch, store.remove',
  '    deny net, fs, exec',
  '  }',
  '',
  '  rules {',
  '    unique Order.sku',
  '  }',
  '',
  '  examples {',
  '    example duplicate {',
  '      when {',
  '        let first = put("a", "s", 1)',
  '        let again = put("b", "s", 1)',
  '      }',
  '      then {',
  '        again is Conflict',
  '      }',
  '    }',
  '  }',
  '',
  '  contract {',
  '    public op put(id: OrderId, sku: string, qty: int) -> Order {',
  '      route: "POST /v1/orders"',
  '      status: 201',
  '      errors: Conflict',
  '      effects: store.insert, store.fetch',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const ENTITY_BODY = [
  'def put(input, io):',
  '    io.insert("Order", {"id": input["id"], "sku": input["sku"], "qty": input["qty"]})',
  '    return io.fetch("Order", input["id"])',
  '',
].join(String.fromCharCode(10));

const ENTITY_UPDATE = [
  'def put(input, io):',
  '    return io.update("Order", input["id"], {"qty": input["qty"]})',
  '',
].join(String.fromCharCode(10));

// B186: remove answers false for a missing id and releases the record's
// unique claims, so the same sku can be used again afterwards.
// B188: incr moves one numeric field under a lease, so two increments do not
// lose a step; a non-numeric field is Invalid, a missing record NotFound.
const ENTITY_INCR = [
  'def put(input, io):',
  '    io.incr("Order", input["id"], "qty", input["qty"])',
  '    return io.fetch("Order", input["id"])',
  '',
].join(String.fromCharCode(10));

const ENTITY_REMOVE = [
  'def put(input, io):',
  '    removed = io.remove("Order", input["id"])',
  '    return io.insert("Order", {"id": input["id"], "sku": input["sku"], "qty": input["qty"]})',
  '',
].join(String.fromCharCode(10));

test('fetch and insert reach the same tables the Node kit writes (B185)', async () => {
  const dir = await project(ENTITY_BODY, ENTITY_SPEC, 'put');
  const checked = await run(['check', dir]);
  assert.equal(checked.code, 0, checked.out + checked.err);
  assert.doesNotMatch(checked.out + checked.err, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const file = join(dir, '.arcod', 'build', 'service', 'arcodio.py');
  const source = await readFile(file, 'utf8');
  // The layout, not a second namespace: fetch and insert must read the keys
  // the Node adapter reads, or one redis would hold two copies of an order.
  assert.match(source, /"prefix": "order:"/);
  assert.match(source, /"columns": \[/);
  assert.match(source, /"status": "new"/);
  assert.match(source, /"unique": \[/);
  assert.match(source, /"sku"/);
  assert.match(source, /class ArcodioError/);
  // main.py turns a typed entity failure into the declared status, not a 500.
  const main = await readFile(join(dir, '.arcod', 'build', 'service', 'main.py'), 'utf8');
  assert.match(main, /except arcodio\.ArcodioError as error:/);
  // py_compile, not import: the facade opens a socket only at runtime.
  const compiled = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  if (compiled.error === undefined) assert.equal(compiled.status, 0, compiled.stderr);
});

test('remove is carried too and keeps the unique claim honest (B186)', async () => {
  const dir = await project(ENTITY_REMOVE, ENTITY_SPEC, 'put');
  const checked = await run(['check', dir]);
  assert.equal(checked.code, 0, checked.out + checked.err);
  assert.doesNotMatch(checked.out + checked.err, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const file = join(dir, '.arcod', 'build', 'service', 'arcodio.py');
  const source = await readFile(file, 'utf8');
  assert.match(source, /    def remove\(self, entity, id\):/);
  // The claim must go with the record: a DEL of the unique key, not a leak.
  assert.match(source, /self\._call\("DEL", _unique_key\(entity/);
  const compiled = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  if (compiled.error === undefined) assert.equal(compiled.status, 0, compiled.stderr);
});

// B187: update joined the family — a patch, the id rule, the unique claim
// moved from the old tuple to the new one, and the { if } precondition under
// a lease. A120 no longer names it, and the generated kit answers it.
const ENTITY_GUARD = [
  'def put(input, io):',
  '    return io.update("Order", input["id"], {"qty": input["qty"]}, {"if": {"status": "new"}})',
  '',
].join(String.fromCharCode(10));

test('update is carried, with the unique claim moved and a lease for { if } (B187)', async () => {
  for (const body of [ENTITY_UPDATE, ENTITY_GUARD]) {
    const dir = await project(body, ENTITY_SPEC, 'put');
    const result = await run(['check', dir]);
    assert.equal(result.code, 0, result.out + result.err);
    assert.doesNotMatch(result.out + result.err, /A120/);
  }
  const dir = await project(ENTITY_GUARD, ENTITY_SPEC, 'put');
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const file = join(dir, '.arcod', 'build', 'service', 'arcodio.py');
  const source = await readFile(file, 'utf8');
  assert.match(source, /    def update\(self, entity, id, patch, guard=None\):/);
  // The claim of the old tuple is released only after the record is written.
  assert.match(source, /released\.append\(_unique_key\(entity/);
  assert.match(source, /for item in released:/);
  // A guarded update is not a bare read-modify-write: it holds a lease and
  // gives it back with compare-and-delete, so a racing writer waits or gets
  // the declared Conflict.
  assert.match(source, /def _lease\(io, key, token, what\):/);
  assert.match(source, /LUA_UNLOCK/);
  assert.match(source, /_lease\(self, lock_key, token/);
  assert.match(source, /raise ArcodioError\("Conflict", "update "/);
  const compiled = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  if (compiled.error === undefined) assert.equal(compiled.status, 0, compiled.stderr);
});

test('incr moves one numeric field under a lease (B188)', async () => {
  const dir = await project(ENTITY_INCR, ENTITY_SPEC, 'put');
  const checked = await run(['check', dir]);
  assert.equal(checked.code, 0, checked.out + checked.err);
  assert.doesNotMatch(checked.out + checked.err, /A120/);
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const file = join(dir, '.arcod', 'build', 'service', 'arcodio.py');
  const source = await readFile(file, 'utf8');
  assert.match(source, /"numeric":/);
  assert.match(source, /    def incr\(self, entity, id, field, by\):/);
  assert.match(source, /_lease\(self, lock_key, token, "incr "/);
  assert.match(source, /is not numeric/);
  const compiled = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  if (compiled.error === undefined) assert.equal(compiled.status, 0, compiled.stderr);
});

// B187/B188: the answers, not just the text. The generated kit runs against
// a dict-backed _call, so the Conflict of a stale guard, the released unique
// claim and the step of incr are proven without a broker.
test('the generated kit keeps the guard, the unique claim and the step (B187/B188)', async () => {
  const dir = await project(ENTITY_BODY, ENTITY_SPEC, 'put');
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const script = [
  "import sys",
  "sys.path.insert(0, '.arcod/build/service')",
  "import arcodio",
  "",
  "data = {}",
  "",
  "def call(*args):",
  "    cmd = args[0].upper()",
  "    if cmd == 'GET':",
  "        return data.get(args[1])",
  "    if cmd == 'SET':",
  "        key, value = args[1], args[2]",
  "        if 'NX' in args[3:] and key in data:",
  "            return None",
  "        data[key] = value",
  "        return 'OK'",
  "    if cmd == 'DEL':",
  "        return 1 if data.pop(args[1], None) is not None else 0",
  "    if cmd == 'EXISTS':",
  "        return 1 if args[1] in data else 0",
  "    if cmd == 'KEYS':",
  "        prefix = args[1][:-1] if args[1].endswith('*') else args[1]",
  "        return [key for key in data if key.startswith(prefix)]",
  "    if cmd == 'EVAL':",
  "        key, token = args[3], args[4]",
  "        if data.get(key) == token:",
  "            del data[key]",
  "            return 1",
  "        return 0",
  "    raise AssertionError('unexpected ' + cmd)",
  "",
  "io = object.__new__(arcodio.Io)",
  "io._call = call",
  "",
  "created = io.insert('Order', {'id': 'a', 'sku': 's1', 'qty': 2})",
  "assert created['status'] == 'new', created",
  "patched = io.update('Order', 'a', {'qty': 5}, {'if': {'status': 'new'}})",
  "assert patched['qty'] == 5 and patched['status'] == 'new', patched",
  "try:",
  "    io.update('Order', 'a', {'qty': 6}, {'if': {'status': 'old'}})",
  "    raise AssertionError('a stale guard must be Conflict')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Conflict', error.name",
  "io.insert('Order', {'id': 'b', 'sku': 's2', 'qty': 1})",
  "try:",
  "    io.update('Order', 'a', {'sku': 's2'})",
  "    raise AssertionError('a taken sku must be Conflict')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Conflict', error.name",
  "io.update('Order', 'a', {'sku': 's3'})",
  "io.update('Order', 'b', {'sku': 's1'})",
  "grown = io.incr('Order', 'a', 'qty', 3)",
  "assert grown == 8, grown",
  "try:",
  "    io.incr('Order', 'a', 'sku', 1)",
  "    raise AssertionError('a non-numeric field must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.incr('Order', 'nope', 'qty', 1)",
  "    raise AssertionError('a missing id must be NotFound')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'NotFound', error.name",
  "",
  "page = io.find('Order', {'order': 'qty', 'limit': 1})",
  "assert [item['id'] for item in page['items']] == ['b'], page",
  "assert page['next'] is None, page",
  "assert page['items'][0]['value']['qty'] == 1, page",
  "filtered = io.find('Order', {'where': {'sku': 's3'}})",
  "assert [item['id'] for item in filtered['items']] == ['a'], filtered",
  "try:",
  "    io.find('Order', {'where': {'nope': 1}})",
  "    raise AssertionError('an unknown field must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.find('Order', {'where': {'qty': {'gt': 1}}})",
  "    raise AssertionError('an operator filter must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.find('Order', {'cursor': 'abc'})",
  "    raise AssertionError('a cursor must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "assert io.count('Order') == 2, io.count('Order')",
  "assert io.count('Order', {'where': {'sku': 's3'}}) == 1, io.count('Order', {'where': {'sku': 's3'}})",
  "assert io.count('Order', {'where': {'sku': 'gone'}}) == 0",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'sum'}) == 9, io.aggregate('Order', {'field': 'qty', 'op': 'sum'})",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'max'}) == 8",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'min'}) == 1",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'avg'}) == 4.5",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'sum', 'where': {'sku': 's3'}}) == 8",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'sum', 'where': {'sku': 'gone'}}) == 0",
  "assert io.aggregate('Order', {'field': 'qty', 'op': 'min', 'where': {'sku': 'gone'}}) is None",
  "try:",
  "    io.aggregate('Order', {'field': 'sku', 'op': 'sum'})",
  "    raise AssertionError('a non-numeric field must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.aggregate('Order', {'field': 'qty', 'op': 'median'})",
  "    raise AssertionError('an unknown op must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.count('Order', {'where': {'qty': {'gt': 1}}})",
  "    raise AssertionError('an operator filter must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "patched = io.updateWhere('Order', {'sku': 's3'}, {'qty': {'inc': 2}, 'status': 'paid'})",
  "assert patched['updated'] == 1, patched",
  "assert patched['record']['qty'] == 10 and patched['record']['status'] == 'paid', patched",
  "assert io.updateWhere('Order', {'sku': 'gone'}, {'qty': {'inc': 1}})['updated'] == 0",
  "stepped = io.updateWhere('Order', {'sku': 's3'}, {'qty': {'dec': 4}})",
  "assert stepped['record']['qty'] == 6, stepped",
  "try:",
  "    io.updateWhere('Order', {'sku': 's1'}, {'sku': 's3'})",
  "    raise AssertionError('a taken sku must be Conflict')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Conflict', error.name",
  "try:",
  "    io.updateWhere('Order', {'sku': 's3'}, {'id': 'zzz'})",
  "    raise AssertionError('id cannot be changed')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.updateWhere('Order', {'sku': 's3'}, {'sku': {'inc': 1}})",
  "    raise AssertionError('a non-numeric step must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.updateWhere('Order', {'qty': {'gt': 1}}, {'qty': 1})",
  "    raise AssertionError('an operator filter must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "try:",
  "    io.updateWhere('Order', {'sku': 's3'}, {'nope': 1})",
  "    raise AssertionError('an unknown field must be Invalid')",
  "except arcodio.ArcodioError as error:",
  "    assert error.name == 'Invalid', error.name",
  "print('ok')",
  "",
  ].join(String.fromCharCode(10));
  await writeFile(join(dir, 'probe.py'), script, 'utf8');
  const probe = spawnSync('python3', ['probe.py'], { cwd: dir, encoding: 'utf8' });
  if (probe.error !== undefined) return;
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  assert.equal(probe.stdout.trim(), 'ok');
});


test('KV_DRIVER=memory runs a python kv body without redis even when KV_URL is set (B194)', async () => {
  const dir = await project(ENTITY_BODY, ENTITY_SPEC, 'put');
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const file = join(dir, '.arcod', 'build', 'service', 'arcodio.py');
  const source = await readFile(file, 'utf8');
  assert.match(source, /class MemoryStore:/, 'the kit carries the in-process store');
  assert.match(source, /os\.environ\.get\(\"KV_DRIVER\"\) == \"memory\"/, 'connect reads the harness env');
  const script = [
    'import sys',
    'sys.path.insert(0, ".arcod/build/service")',
    'import arcodio',
    'io = arcodio.connect()',
    'io.insert("Order", {"id": "a", "sku": "s1", "qty": 2})',
    'assert io.fetch("Order", "a")["qty"] == 2',
    'assert io.count("Order") == 1',
    'patched = io.updateWhere("Order", {"sku": "s1"}, {"qty": {"inc": 3}})',
    'assert patched["updated"] == 1 and patched["record"]["qty"] == 5, patched',
    'page = io.find("Order", {"where": {"sku": "s1"}})',
    'assert [item["id"] for item in page["items"]] == ["a"], page',
    'assert io.counter("usage:x", 2) == 2',
    'assert io.counter("usage:x", 1) == 3',
    'io.set("limit:x", "100000")',
    'assert io.get("limit:x") == "100000"',
    'assert io.has("limit:x") is True',
    'io.delete("limit:x")',
    'assert io.has("limit:x") is False',
    'try:',
    '    io.insert("Order", {"id": "a", "sku": "s2", "qty": 1})',
    '    raise AssertionError("a taken id must be Conflict")',
    'except arcodio.ArcodioError as error:',
    '    assert error.name == "Conflict", error.name',
    'print("ok")',
    '',
  ].join(String.fromCharCode(10));
  await writeFile(join(dir, 'probe-memory.py'), script, 'utf8');
  // KV_DRIVER=memory must win over addresses left in the shell, as Node and Go already do.
  const probe = spawnSync('python3', ['probe-memory.py'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KV_DRIVER: 'memory', KV_URL: 'redis://127.0.0.1:1', KV_HOST: '127.0.0.1', KV_PORT: '1' } });
  if (probe.error !== undefined) return;
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  assert.equal(probe.stdout.trim(), 'ok');
});

test('a memory store ages a PX deadline like the go driver (B195)', async () => {
  const dir = await project(ENTITY_BODY, ENTITY_SPEC, 'put');
  const built = await run(['build', '--impl', dir]);
  assert.equal(built.code, 0, built.out + built.err);
  const script = [
    'import sys',
    'sys.path.insert(0, ".arcod/build/service")',
    'import time',
    'import arcodio',
    'store = arcodio.MemoryStore()',
    'store.call("SET", "row:a", "v", "PX", "50")',
    'assert store.call("GET", "row:a") == "v"',
    'time.sleep(0.09)',
    'assert store.call("GET", "row:a") is None, "an expired row must not be served"',
    'assert store.call("EXISTS", "row:a") == 0',
    'store.call("SET", "row:b", "1", "PX", "50")',
    'time.sleep(0.09)',
    'assert store.call("KEYS", "row:*") == [], store.call("KEYS", "row:*")',
    'assert store.call("SET", "row:a", "again", "NX", "PX", "50") == "OK", "an expired row no longer blocks NX"',
    'assert store.call("GET", "row:a") == "again"',
    'store.call("SET", "keep", "forever")',
    'time.sleep(0.06)',
    'assert store.call("GET", "keep") == "forever", "a write without PX has no deadline"',
    'store.call("SET", "ex:1", "v", "EX", "1")',
    'assert store.call("GET", "ex:1") == "v"',
    'time.sleep(1.05)',
    'assert store.call("GET", "ex:1") is None, "EX seconds age too"',
    'store.call("SET", "count", "5", "PX", "50")',
    'time.sleep(0.09)',
    'assert store.call("INCRBY", "count", "2") == 2, "an expired counter starts at zero"',
    'assert store.call("GET", "count") == "2"',
    'store.call("SET", "msg:lease", "t", "PX", "50")',
    'time.sleep(0.09)',
    'assert store.call("EVAL", arcodio.LUA_TAKE_IF, "2", "msg:lease", "msg:gone", "t", "50") == "missing", "an expired row cannot be taken"',
    'assert store.call("GET", "msg:lease") is None',
    'print("ok")',
    '',
  ].join(String.fromCharCode(10));
  await writeFile(join(dir, 'probe-ttl.py'), script, 'utf8');
  const probe = spawnSync('python3', ['probe-ttl.py'], { cwd: dir, encoding: 'utf8' });
  if (probe.error !== undefined) return;
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  assert.equal(probe.stdout.trim(), 'ok');
});

test('a carried method and a comment stay clean', async () => {
  const dir = await project(PLAIN);
  const result = await run(['check', dir]);
  const text = result.out + result.err;
  assert.equal(result.code, 0, text);
  assert.doesNotMatch(text, /A120/);
  assert.deepEqual(pythonBodyIoMethods('# io.takeIf(key, rec)' + String.fromCharCode(10) + '    io.get(key)'),
    [{ method: 'get', line: 2 }]);
});
