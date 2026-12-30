// B396 slice 2: arcod.lock pins a vendored module by name, version, source
// and the sha256 of every file. Locking and verification are deterministic
// and never touch the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { main } from '../src/cli.ts';
import { parse } from '../src/parser.ts';
import { resolveUsedModules, useModuleKey } from '../src/used-modules.ts';
import { runPipeline } from '../src/pipeline.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARCOD_LOCK_FILE,
  ARCOD_MODULES_DIR,
  buildLockModule,
  lockedModule,
  moduleDirectory,
  moduleFileDigests,
  parseArcodLock,
  serializeArcodLock,
  sha256Hex,
  validModuleName,
  validModuleVersion,
  validateLockGraph,
  verifyLockedModule,
  type ArcodLock,
  type ArcodLockModule,
} from '../src/lockfile.ts';

async function moduleDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-lockmod-'));
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, text, 'utf8');
  }
  return dir;
}

test('sha256Hex hashes text and bytes identically', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), sha256Hex('abc'));
});

test('module names are dotted lower-case names and versions are numeric', () => {
  assert.equal(validModuleName('shared.orders'), true);
  assert.equal(validModuleName('orders'), true);
  assert.equal(validModuleName('Shared.Orders'), false);
  assert.equal(validModuleName('shared..orders'), false);
  assert.equal(validModuleName('../orders'), false);
  assert.equal(validModuleVersion('1'), true);
  assert.equal(validModuleVersion('1.2.3'), true);
  assert.equal(validModuleVersion('1.2.3-beta.1'), true);
  assert.equal(validModuleVersion('latest'), false);
  assert.equal(validModuleVersion('^1.2.0'), false);
});

test('a vendored module locks every file and verifies against the tree', async () => {
  const dir = await moduleDir({ 'main.arc': 'module shared.orders @1.2.0 {}', 'impl/a.mjs': 'export async function a() {}', 'types.arc': 'type Id = string' });
  const locked = buildLockModule('shared.orders', '1.2.3', 'path:./vendor/orders', dir);
  assert.deepEqual(locked.files.map((file) => file.path), ['impl/a.mjs', 'main.arc', 'types.arc']);
  assert.equal(locked.files[0].sha256, sha256Hex('export async function a() {}'));
  assert.deepEqual(verifyLockedModule(locked, dir), []);

  await writeFile(join(dir, 'impl/a.mjs'), 'export async function a() { return 1; }', 'utf8');
  assert.deepEqual(verifyLockedModule(locked, dir), ['sha256 mismatch for impl/a.mjs']);

  await writeFile(join(dir, 'impl/a.mjs'), 'export async function a() {}', 'utf8');
  await writeFile(join(dir, 'extra.txt'), 'x', 'utf8');
  assert.deepEqual(verifyLockedModule(locked, dir), ['unexpected file extra.txt']);
  assert.deepEqual(moduleFileDigests(dir).map((file) => file.path), ['extra.txt', 'impl/a.mjs', 'main.arc', 'types.arc']);
});

test('missing and extra files are reported and an empty directory cannot be locked', async () => {
  const dir = await moduleDir({ 'main.arc': 'module x @1 {}', 'types.arc': 'type Y = string' });
  const locked = buildLockModule('x', '1', 'path:./x', dir);
  await rm(join(dir, 'types.arc'));
  assert.deepEqual(verifyLockedModule(locked, dir), ['missing file types.arc']);
  await writeFile(join(dir, 'other.arc'), 'type Z = string', 'utf8');
  assert.deepEqual(verifyLockedModule(locked, dir), ['missing file types.arc', 'unexpected file other.arc']);
  const empty = await moduleDir({});
  assert.throws(() => buildLockModule('x', '1', 'path:./x', empty), /has no files/);
  assert.match(verifyLockedModule(locked, join(dir, 'nope'))[0], /cannot read module directory/);
});

test('serialize sorts modules and files, and parse round-trips the same bytes', () => {
  const lock: ArcodLock = {
    version: 1,
    modules: {
      'shared.orders': { version: '1.2.0', source: 'path:./vendor/orders', files: [
        { path: 'z.arc', sha256: sha256Hex('z') },
        { path: 'a.arc', sha256: sha256Hex('a') },
      ] },
      'shared.billing': { version: '2', source: 'git:https://example.com/billing', files: [
        { path: 'main.arc', sha256: sha256Hex('main') },
      ] },
    },
  };
  const text = serializeArcodLock(lock);
  assert.ok(text.endsWith('\n'));
  assert.ok(text.indexOf('shared.billing') < text.indexOf('shared.orders'), 'modules sorted by name');
  assert.ok(text.indexOf('a.arc') < text.indexOf('z.arc'), 'files sorted by path');
  const parsed = parseArcodLock(text);
  assert.deepEqual(parsed.errors, []);
  assert.ok(parsed.lock);
  assert.equal(serializeArcodLock(parsed.lock!), text);
  assert.deepEqual(parsed.lock!.modules['shared.orders'].files.map((file) => file.path), ['a.arc', 'z.arc']);
});

test('parse rejects a malformed lock with a sentence per problem', () => {
  interface RawLock {
    version: number;
    modules: Record<string, { version: string; source: string; files: Array<{ path: string; sha256: string }>; requires?: Array<{ name: string; version: string }> | unknown }>;
  }
  const good: RawLock = {
    version: 1,
    modules: {
      'shared.orders': { version: '1', source: 'path:./x', files: [{ path: 'main.arc', sha256: sha256Hex('x') }] },
    },
  };
  assert.equal(parseArcodLock('{').lock, null);
  assert.deepEqual(parseArcodLock('[]').errors, ['arcod.lock must be a JSON object']);
  assert.match(parseArcodLock(JSON.stringify({ ...good, version: 2 })).errors.join(';'), /version must be 1/);
  assert.match(parseArcodLock(JSON.stringify({ version: 1 })).errors.join(';'), /needs a modules object/);
  const bad = (mutate: (lock: RawLock) => void): string => {
    const copy = JSON.parse(JSON.stringify(good));
    mutate(copy);
    const result = parseArcodLock(JSON.stringify(copy));
    assert.equal(result.lock, null);
    return result.errors.join('; ');
  };
  assert.match(bad((lock) => { lock.modules['Shared.Orders'] = lock.modules['shared.orders']; delete lock.modules['shared.orders']; }), /not a dotted lower-case name/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].version = 'latest'; }), /needs a numeric version/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].source = ' '; }), /needs a non-empty source/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files = []; }), /needs a non-empty files list/);
  assert.match(parseArcodLock(JSON.stringify({ version: 1, modules: { 'shared.orders': 'bad' } })).errors.join('; '), /module shared\.orders must be an object/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files[0].sha256 = 'ABC'; }), /64-digit lowercase sha256/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: '../main.arc', sha256: sha256Hex('x') }); }), /unsafe or missing file path/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: 'C:/main.arc', sha256: sha256Hex('x') }); }), /unsafe or missing file path/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: 'main.arc', sha256: sha256Hex('x') }); }), /lists main\.arc twice/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = 'other'; }), /requires must be a list/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'Bad Name', version: '1' }]; }), /invalid requirement name/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'other', version: 'latest' }]; }), /needs a numeric version/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'other', version: '1' }, { name: 'other', version: '1' }]; }), /requires other twice/);
});

test('lock file paths refuse traversal, absolute, backslash, NUL and non-string entries', () => {
  const good = {
    version: 1,
    modules: { m: { version: '1', source: 'path:./m', files: [{ path: 'main.arc', sha256: sha256Hex('x') }] } },
  };
  const bad = (mutate: (files: unknown[]) => void): string => {
    const copy = JSON.parse(JSON.stringify(good)) as typeof good;
    mutate(copy.modules.m.files as unknown[]);
    const result = parseArcodLock(JSON.stringify(copy));
    assert.equal(result.lock, null);
    return result.errors.join('; ');
  };
  const unsafe = ['', '/etc/passwd', 'a\\b.arc', 'a\0b.arc', './main.arc', 'a//b.arc', 'a/../b.arc', 'a/./b.arc'];
  for (const path of unsafe) {
    assert.match(
      bad((files) => files.push({ path, sha256: sha256Hex('x') })),
      /unsafe or missing file path/,
      'refuses ' + JSON.stringify(path),
    );
  }
  assert.match(bad((files) => files.push('main.arc')), /unsafe or missing file path/, 'a bare string is not a file entry');
  assert.match(bad((files) => files.push(null)), /unsafe or missing file path/, 'null is not a file entry');
});

test('a requirement entry that is not an object is refused with its raw value', () => {
  const lock = {
    version: 1,
    modules: {
      m: {
        version: '1',
        source: 'path:./m',
        files: [{ path: 'main.arc', sha256: sha256Hex('x') }],
        requires: ['shared.other'],
      },
    },
  };
  const parsed = parseArcodLock(JSON.stringify(lock));
  assert.equal(parsed.lock, null);
  assert.match(parsed.errors.join('; '), /invalid requirement name "shared\.other"/);
});

test('buildLockModule refuses bad metadata and a directory with no regular files', async () => {
  const dir = await moduleDir({ 'main.arc': 'module m @1 {}' + String.fromCharCode(10) });
  assert.throws(() => buildLockModule('Bad', '1', 'path:x', dir), /not a dotted lower-case name/);
  assert.throws(() => buildLockModule('m', 'latest', 'path:x', dir), /is not numeric/);
  assert.throws(() => buildLockModule('m', '1', '  ', dir), /source must not be empty/);
  const empty = await mkdtemp(join(tmpdir(), 'arcod-lockmod-empty-'));
  assert.throws(() => buildLockModule('m', '1', 'path:x', empty), /has no files/);
  const linked = await moduleDir({ 'main.arc': 'module m @1 {}' + String.fromCharCode(10) });
  await symlink('/etc/hostname', join(linked, 'leak.arc'));
  assert.throws(() => buildLockModule('m', '1', 'path:x', linked), /leak\.arc is not a regular file/);
});

test('validateLockGraph checks requirements against locked versions and rejects cycles', () => {
  const files = [{ path: 'main.arc', sha256: sha256Hex('x') }];
  const base: ArcodLock = {
    version: 1,
    modules: {
      'app.core': { version: '1', source: 'path:./app', files, requires: [{ name: 'shared.orders', version: '1.2.0' }] },
      'shared.orders': { version: '1.2.0', source: 'path:./orders', files },
    },
  };
  assert.deepEqual(validateLockGraph(base), []);
  const wrongVersion: ArcodLock = {
    ...base,
    modules: { ...base.modules, 'app.core': { ...base.modules['app.core'], requires: [{ name: 'shared.orders', version: '2' }] } },
  };
  assert.deepEqual(validateLockGraph(wrongVersion), ['app.core requires shared.orders @2, but it is locked at 1.2.0']);
  const missing: ArcodLock = {
    ...base,
    modules: { ...base.modules, 'app.core': { ...base.modules['app.core'], requires: [{ name: 'shared.none', version: '1' }] } },
  };
  assert.deepEqual(validateLockGraph(missing), ['app.core requires shared.none @1, which is not in arcod.lock']);
  const cyclic: ArcodLock = {
    version: 1,
    modules: {
      a: { version: '1', source: 'path:./a', files, requires: [{ name: 'b', version: '1' }] },
      b: { version: '1', source: 'path:./b', files, requires: [{ name: 'a', version: '1' }] },
    },
  };
  assert.deepEqual(validateLockGraph(cyclic), ['dependency cycle: a -> b -> a']);
});

test('requires round-trips sorted by name', () => {
  const lock: ArcodLock = {
    version: 1,
    modules: {
      app: {
        version: '1',
        source: 'path:./app',
        files: [{ path: 'main.arc', sha256: sha256Hex('a') }],
        requires: [{ name: 'shared.z', version: '1' }, { name: 'shared.a', version: '2' }],
      },
    },
  };
  const parsed = parseArcodLock(serializeArcodLock(lock));
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.lock!.modules.app.requires, [{ name: 'shared.a', version: '2' }, { name: 'shared.z', version: '1' }]);
  assert.equal(serializeArcodLock(parsed.lock!), serializeArcodLock(lock));
});

test('lockedModule wants the exact version and moduleDirectory keeps the vendor layout', () => {
  const lock: ArcodLock = {
    version: 1,
    modules: { 'shared.orders': { version: '1.2.0', source: 'path:./x', files: [{ path: 'main.arc', sha256: sha256Hex('x') }] } },
  };
  assert.equal(lockedModule(lock, 'shared.orders', '1.2.0')?.source, 'path:./x');
  assert.equal(lockedModule(lock, 'shared.orders'), lock.modules['shared.orders']);
  assert.equal(lockedModule(lock, 'shared.orders', '1.2.1'), null);
  assert.equal(lockedModule(lock, 'shared.missing', '1'), null);
  assert.equal(moduleDirectory('/repo', 'shared.orders', '1.2.0'), join('/repo', ARCOD_MODULES_DIR, 'shared.orders', '1.2.0'));
});


interface CliResult {
  out: string;
  err: string;
  code: number;
}

async function cli(argv: string[]): Promise<CliResult> {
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

const ORDER_MODULE = [
  'module shared.orders @1.2.0 {}',
  '',
  'type Order = { id: string, total: int }',
  '',
  'service Shop : http {',
  '  contract {',
  '    public op list() -> Order {',
  '      route: "GET /v1/orders"',
  '    }',
  '  }',
  '}',
  '',
].join(String.fromCharCode(10));

async function lockedProject(options: { spec?: string; moduleFiles?: Record<string, string>; moduleName?: string; moduleVersion?: string } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-resolve-'));
  const name = options.moduleName ?? 'shared.orders';
  const version = options.moduleVersion ?? '1.2.0';
  const files = options.moduleFiles ?? { 'main.arc': ORDER_MODULE };
  const vendor = join(root, 'vendor', 'orders');
  const vendored = join(root, ARCOD_MODULES_DIR, name, version);
  for (const [rel, text] of Object.entries(files)) {
    for (const base of [vendor, vendored]) {
      const path = join(base, rel);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, text, 'utf8');
    }
  }
  const entry = buildLockModule(name, version, 'path:vendor/orders', vendor);
  const lock = { version: 1 as const, modules: { [name]: entry } };
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock(lock), 'utf8');
  const spec = options.spec ?? [
    'module app @0.1.0 {}',
    'use module ' + name + ' @' + version,
    'service Api : http {',
    '  contract {',
    '    public op total(o: ' + name + '.Order) -> string {',
    '      route: "GET /v1/total"',
    '    }',
    '  }',
    '}',
    'workflow Sync {',
    '  trigger manual',
    '  step pull() -> ' + name + '.Order {',
    '    call: ' + name + '.Shop.list',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  await mkdir(join(root, 'impl'), { recursive: true });
  await writeFile(join(root, 'impl', 'total.mjs'), 'export async function total(input) { return "ok"; }' + String.fromCharCode(10), 'utf8');
  await writeFile(join(root, 'main.arc'), spec, 'utf8');
  return root;
}

test('a locked module resolves and check exposes namespaced types and public ops', async () => {
  const root = await lockedProject();
  const checked = await cli(['check', root]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 0, text);
  assert.doesNotMatch(text, /A122|A152|A153|A154|A155|A088|W023/);

  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module shared.orders @1.2.0' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.deepEqual(resolved.problems, []);
  assert.deepEqual(resolved.modules.map((item) => item.name + '@' + item.version), ['shared.orders@1.2.0']);
  assert.ok(resolved.modules[0].module.types.some((decl) => decl.name === 'Order'));
});

test('use module version mismatch and tampered vendored files are A152 and A153', async () => {
  const root = await lockedProject();
  const spec = [
    'module app @0.1.0 {}',
    'use module shared.orders @2.0.0',
    '',
  ].join(String.fromCharCode(10));
  await writeFile(join(root, 'main.arc'), spec, 'utf8');
  const mismatch = await cli(['check', root]);
  const mismatchText = mismatch.out + mismatch.err;
  assert.equal(mismatch.code, 1, mismatchText);
  assert.match(mismatchText, /A152/);
  assert.match(mismatchText, /arcod\.lock has @1\.2\.0/);

  const pinned = spec.replace('@2.0.0', '@1.2.0');
  await writeFile(join(root, 'main.arc'), pinned, 'utf8');
  await writeFile(join(root, ARCOD_MODULES_DIR, 'shared.orders', '1.2.0', 'main.arc'), ORDER_MODULE + '// edited' + String.fromCharCode(10), 'utf8');
  const tampered = await cli(['check', root]);
  const tamperedText = tampered.out + tampered.err;
  assert.equal(tampered.code, 1, tamperedText);
  assert.match(tamperedText, /A153/);
  assert.match(tamperedText, /sha256 mismatch for main\.arc/);
});

test('a module without main.arc or with a mismatched header is A155', async () => {
  const noMain = await lockedProject({ moduleFiles: { 'types.arc': 'type Id = string' + String.fromCharCode(10) } });
  const first = await cli(['check', noMain]);
  const firstText = first.out + first.err;
  assert.equal(first.code, 1, firstText);
  assert.match(firstText, /A155/);
  assert.match(firstText, /has no main\.arc/);

  const wrongHeader = await lockedProject({ moduleFiles: { 'main.arc': ORDER_MODULE.replace('shared.orders', 'shared.other') } });
  const second = await cli(['check', wrongHeader]);
  const secondText = second.out + second.err;
  assert.equal(second.code, 1, secondText);
  assert.match(secondText, /A155/);
  assert.match(secondText, /declares shared\.other @1\.2\.0/);
});

test('a dependency cycle in arcod.lock is A154 at the use module line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-cycle-'));
  const files = { 'main.arc': 'module a @1 {}' + String.fromCharCode(10) };
  const dirA = await moduleDir(files);
  const dirB = await moduleDir({ 'main.arc': 'module b @1 {}' + String.fromCharCode(10) });
  const lock: ArcodLock = {
    version: 1,
    modules: {
      a: { ...buildLockModule('a', '1', 'path:./a', dirA), requires: [{ name: 'b', version: '1' }] },
      b: { ...buildLockModule('b', '1', 'path:./b', dirB), requires: [{ name: 'a', version: '1' }] },
    },
  };
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock(lock), 'utf8');
  for (const name of ['a', 'b']) {
    const dest = join(root, ARCOD_MODULES_DIR, name, '1');
    await mkdir(dest, { recursive: true });
    await writeFile(join(dest, 'main.arc'), 'module ' + name + ' @1 {}' + String.fromCharCode(10), 'utf8');
  }
  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module a @1' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.equal(resolved.problems.length, 1);
  assert.equal(resolved.problems[0].code, 'A154');
  assert.match(resolved.problems[0].message, /dependency cycle: a -> b -> a/);
});

test('a cycle among transitive requirements is A154 for the module that pulls it in', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-cycle2-'));
  const dirTop = await moduleDir({ 'main.arc': 'module top @1 {}' + String.fromCharCode(10) });
  const dirA = await moduleDir({ 'main.arc': 'module shared.a @1 {}' + String.fromCharCode(10) });
  const dirB = await moduleDir({ 'main.arc': 'module shared.b @1 {}' + String.fromCharCode(10) });
  const lock: ArcodLock = {
    version: 1,
    modules: {
      top: { ...buildLockModule('top', '1', 'path:./top', dirTop), requires: [{ name: 'shared.a', version: '1' }] },
      'shared.a': { ...buildLockModule('shared.a', '1', 'path:./a', dirA), requires: [{ name: 'shared.b', version: '1' }] },
      'shared.b': { ...buildLockModule('shared.b', '1', 'path:./b', dirB), requires: [{ name: 'shared.a', version: '1' }] },
    },
  };
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock(lock), 'utf8');
  const dest = join(root, ARCOD_MODULES_DIR, 'top', '1');
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, 'main.arc'), 'module top @1 {}' + String.fromCharCode(10), 'utf8');
  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module top @1' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.equal(resolved.problems.length, 1, JSON.stringify(resolved.problems));
  assert.equal(resolved.problems[0].code, 'A154');
  assert.match(resolved.problems[0].message, /dependency cycle: shared\.a -> shared\.b -> shared\.a/);
  assert.deepEqual(validateLockGraph(lock, 'top'), ['dependency cycle: shared.a -> shared.b -> shared.a']);
});

test('an invalid arcod.lock is A152 at use module with the parse reason', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-badlock-'));
  await writeFile(join(root, ARCOD_LOCK_FILE), '{', 'utf8');
  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module shared.orders @1' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.deepEqual(resolved.modules, []);
  assert.equal(resolved.problems.length, 1, JSON.stringify(resolved.problems));
  assert.equal(resolved.problems[0].code, 'A152');
  assert.match(resolved.problems[0].message, /arcod\.lock is invalid: arcod\.lock is not valid JSON/);
});

test('a cycle in an unrelated lock entry is not A154 for a use with no requires', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-unrelated-'));
  const dirA = await moduleDir({ 'main.arc': 'module a @1 {}' + String.fromCharCode(10) });
  const dirX = await moduleDir({ 'main.arc': 'module shared.x @1 {}' + String.fromCharCode(10) });
  const dirY = await moduleDir({ 'main.arc': 'module shared.y @1 {}' + String.fromCharCode(10) });
  const lock: ArcodLock = {
    version: 1,
    modules: {
      a: buildLockModule('a', '1', 'path:./a', dirA),
      'shared.x': { ...buildLockModule('shared.x', '1', 'path:./x', dirX), requires: [{ name: 'shared.y', version: '1' }] },
      'shared.y': { ...buildLockModule('shared.y', '1', 'path:./y', dirY), requires: [{ name: 'shared.x', version: '1' }] },
    },
  };
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock(lock), 'utf8');
  const dest = join(root, ARCOD_MODULES_DIR, 'a', '1');
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, 'main.arc'), 'module a @1 {}' + String.fromCharCode(10), 'utf8');
  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module a @1' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.deepEqual(resolved.problems, []);
  assert.deepEqual(resolved.modules.map((item) => item.name), ['a']);
  assert.deepEqual(validateLockGraph(lock, 'a'), []);
  assert.deepEqual(validateLockGraph(lock), ['dependency cycle: shared.x -> shared.y -> shared.x']);
});

test('a vendored module whose main.arc does not parse is A155 with its location', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-badparse-'));
  const broken = [
    'module shared.bad @1 {}',
    '',
    'service Bad : http {',
    '  contract {',
    '    public op read( -> string {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const vendor = await moduleDir({ 'main.arc': broken });
  const lock: ArcodLock = {
    version: 1,
    modules: { 'shared.bad': buildLockModule('shared.bad', '1', 'path:./bad', vendor) },
  };
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock(lock), 'utf8');
  const dest = join(root, ARCOD_MODULES_DIR, 'shared.bad', '1');
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, 'main.arc'), broken, 'utf8');
  const uses = parse('module app @0.1.0 {}' + String.fromCharCode(10) + 'use module shared.bad @1' + String.fromCharCode(10)).uses;
  const resolved = resolveUsedModules(root, uses);
  assert.deepEqual(resolved.modules, []);
  assert.equal(resolved.problems.length, 1, JSON.stringify(resolved.problems));
  assert.equal(resolved.problems[0].code, 'A155');
  assert.match(resolved.problems[0].message, /cannot be loaded:.*\(line 5, column \d+\)/);
});

test('the make pipeline check step resolves locked modules instead of A122', async () => {
  const root = await lockedProject();
  const mod = parse(await readFile(join(root, 'main.arc'), 'utf8'));
  const result = await runPipeline(mod, root, { skipImpl: true, noTest: true });
  const check = result.steps.find((step) => step.name === 'check');
  assert.ok(check, 'pipeline runs check');
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.doesNotMatch(JSON.stringify(check), /A122|A152|A153|A154|A155/);
});

test('lightweight CLI commands use the module resolver (test on locked project)', async () => {
  const root = await lockedProject();
  const tested = await cli(['test', root]);
  const text = tested.out + tested.err;
  assert.equal(tested.code, 0, text);
  assert.match(text, /no examples or rules declared/);
  assert.doesNotMatch(text, /A122|A152/);
});

test('resolveUsedModules reports a missing lock file and an unlocked module', async () => {
  const bare = await mkdtemp(join(tmpdir(), 'arcod-usemod-nolock-'));
  const uses = parse(['module app @0.1.0 {}', 'use module shared.orders @1.2.0', ''].join(String.fromCharCode(10))).uses;
  try {
    const noLock = resolveUsedModules(bare, uses);
    assert.equal(noLock.modules.length, 0);
    assert.equal(noLock.problems.length, 1);
    assert.equal(noLock.problems[0].code, 'A152');
    assert.match(noLock.problems[0].message, /cannot read arcod\.lock/);

    await writeFile(join(bare, ARCOD_LOCK_FILE), serializeArcodLock({ version: 1, modules: {} }), 'utf8');
    const unlocked = resolveUsedModules(bare, uses);
    assert.equal(unlocked.problems.length, 1);
    assert.equal(unlocked.problems[0].code, 'A152');
    assert.match(unlocked.problems[0].message, /is not recorded in arcod\.lock/);
    assert.match(unlocked.problems[0].hint, /arcod deps add <name>@<version>/);
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
  assert.equal(useModuleKey('shared.orders'), 'shared.orders@*');
  assert.equal(useModuleKey('shared.orders', '1.2.0'), 'shared.orders@1.2.0');
});

test('a module that uses an unlocked dependency is A152 at the importing use', async () => {
  const moduleSpec = ['module shared.orders @1.2.0 {}', 'use module shared.tax @1', ''].join(String.fromCharCode(10));
  const spec = ['module app @0.1.0 {}', 'use module shared.orders @1.2.0', ''].join(String.fromCharCode(10));
  const root = await lockedProject({ moduleFiles: { 'main.arc': moduleSpec }, spec });
  const checked = await cli(['check', root]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 1, text);
  assert.match(text, /A152/);
  assert.match(text, /uses module shared\.tax @1/);
  assert.match(text, /not recorded in arcod\.lock/);
});

const ARC_NL = String.fromCharCode(10);

// Builds a project whose lock pins several vendored modules, so a module can
// itself name another one. Each layer gets the same main.arc in vendor/ and
// arc_modules/, matching what buildLockModule hashes.
async function nestedProject(layers: Array<{ name: string; version: string; body: string[] }>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'arcod-usemod-nested-'));
  const modules: Record<string, ArcodLockModule> = {};
  for (const layer of layers) {
    const vendor = join(root, 'vendor', layer.name, layer.version);
    await mkdir(vendor, { recursive: true });
    await mkdir(join(root, ARCOD_MODULES_DIR, layer.name, layer.version), { recursive: true });
    const text = layer.body.join(ARC_NL) + ARC_NL;
    await writeFile(join(vendor, 'main.arc'), text, 'utf8');
    await writeFile(join(root, ARCOD_MODULES_DIR, layer.name, layer.version, 'main.arc'), text, 'utf8');
    modules[layer.name] = buildLockModule(layer.name, layer.version, 'path:vendor/' + layer.name, vendor);
  }
  await writeFile(join(root, ARCOD_LOCK_FILE), serializeArcodLock({ version: 1, modules }), 'utf8');
  return root;
}

function usesOf(spec: string) {
  return parse('module app @0.1.0 {}' + ARC_NL + spec + ARC_NL).uses;
}

test('resolveUsedModules returns empty for no uses or only capability uses', () => {
  assert.deepEqual(resolveUsedModules('/nonexistent', []), { modules: [], problems: [] });
  assert.deepEqual(resolveUsedModules('/nonexistent', usesOf('use capability kv')), { modules: [], problems: [] });
});

test('a locked module that uses another locked module resolves', async () => {
  const root = await nestedProject([
    { name: 'shared.base', version: '1.0.0', body: ['module shared.base @1.0.0 {}', 'type Id = string'] },
    { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use module shared.base @1.0.0', 'type Wrap = { id: string }'] },
  ]);
  try {
    const resolved = resolveUsedModules(root, usesOf('use module shared.top @1.0.0'));
    assert.deepEqual(resolved.problems, []);
    assert.deepEqual(resolved.modules.map((item) => item.name + '@' + item.version), ['shared.top@1.0.0']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a nested use names whether the locked version or no entry exists', async () => {
  const root = await nestedProject([
    { name: 'shared.base', version: '1.0.0', body: ['module shared.base @1.0.0 {}', 'type Id = string'] },
    { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use module shared.base @2.0.0', 'type Wrap = { id: string }'] },
  ]);
  try {
    const pinned = resolveUsedModules(root, usesOf('use module shared.top @1.0.0'));
    assert.equal(pinned.problems.length, 1);
    assert.match(pinned.problems[0].message, /uses module shared\.base @2\.0\.0, but arcod\.lock has @1\.0\.0/);
    assert.match(pinned.problems[0].hint, /arcod deps add shared\.base@2\.0\.0/);

    const bare = await nestedProject([
      { name: 'shared.base', version: '1.0.0', body: ['module shared.base @1.0.0 {}', 'type Id = string'] },
      { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use module shared.base', 'type Wrap = { id: string }'] },
    ]);
    try {
      const unpinned = resolveUsedModules(bare, usesOf('use module shared.top @1.0.0'));
      assert.deepEqual(unpinned.problems, [], 'an unversioned nested use follows the locked version');
      assert.deepEqual(unpinned.modules.map((item) => item.name + '@' + item.version), ['shared.top@1.0.0']);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a nested use with no lock entry names the missing module and a hint', async () => {
  const root = await nestedProject([
    { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use module shared.absent', 'type Wrap = { id: string }'] },
  ]);
  try {
    const resolved = resolveUsedModules(root, usesOf('use module shared.top @1.0.0'));
    assert.equal(resolved.problems.length, 1);
    assert.match(resolved.problems[0].message, /uses module shared\.absent, which is not recorded in arcod\.lock/);
    assert.match(resolved.problems[0].hint, /arcod deps add shared\.absent@<version>/);

    const withVersion = await nestedProject([
      { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use module shared.absent @0.9.0', 'type Wrap = { id: string }'] },
    ]);
    try {
      const pinned = resolveUsedModules(withVersion, usesOf('use module shared.top @1.0.0'));
      assert.equal(pinned.problems.length, 1);
      assert.match(pinned.problems[0].message, /uses module shared\.absent @0\.9\.0, which is not recorded in arcod\.lock/);
      assert.match(pinned.problems[0].hint, /arcod deps add shared\.absent@0\.9\.0/);
    } finally {
      await rm(withVersion, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a direct use module without a version says so without an empty @', async () => {
  const root = await nestedProject([
    { name: 'shared.base', version: '1.0.0', body: ['module shared.base @1.0.0 {}', 'type Id = string'] },
  ]);
  try {
    const resolved = resolveUsedModules(root, usesOf('use module shared.nope'));
    assert.equal(resolved.problems.length, 1);
    assert.equal(resolved.problems[0].code, 'A152');
    assert.match(resolved.problems[0].message, /use module shared\.nope is not recorded in arcod\.lock/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a vendored module whose header cannot be scanned is A155 with the loader location', async () => {
  const root = await nestedProject([
    { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'type Wrap = "unterminated'] },
  ]);
  try {
    const resolved = resolveUsedModules(root, usesOf('use module shared.top @1.0.0'));
    assert.equal(resolved.problems.length, 1);
    assert.equal(resolved.problems[0].code, 'A155');
    assert.match(resolved.problems[0].message, /cannot be loaded: .*\(line 2, column /);
    assert.match(resolved.problems[0].hint, /fix arc_modules\/shared\.top\/1\.0\.0\/main\.arc/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a nested capability use in a locked module is not a missing dependency', async () => {
  const root = await nestedProject([
    { name: 'shared.top', version: '1.0.0', body: ['module shared.top @1.0.0 {}', 'use capability kv', 'type Wrap = { id: string }'] },
  ]);
  try {
    const resolved = resolveUsedModules(root, usesOf('use module shared.top @1.0.0'));
    assert.deepEqual(resolved.problems, [], 'a capability use is not a modules entry');
    assert.deepEqual(resolved.modules.map((item) => item.name + '@' + item.version), ['shared.top@1.0.0']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
