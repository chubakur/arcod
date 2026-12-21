// B396 slice 2: arcod.lock pins a vendored module by name, version, source
// and the sha256 of every file. Locking and verification are deterministic
// and never touch the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
  assert.match(bad((lock) => { lock.modules['shared.orders'].files[0].sha256 = 'ABC'; }), /64-digit lowercase sha256/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: '../main.arc', sha256: sha256Hex('x') }); }), /unsafe or missing file path/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: 'C:/main.arc', sha256: sha256Hex('x') }); }), /unsafe or missing file path/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].files.push({ path: 'main.arc', sha256: sha256Hex('x') }); }), /lists main\.arc twice/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = 'other'; }), /requires must be a list/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'Bad Name', version: '1' }]; }), /invalid requirement name/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'other', version: 'latest' }]; }), /needs a numeric version/);
  assert.match(bad((lock) => { lock.modules['shared.orders'].requires = [{ name: 'other', version: '1' }, { name: 'other', version: '1' }]; }), /requires other twice/);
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
