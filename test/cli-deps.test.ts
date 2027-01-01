// B396 slice 3: arcod deps add/list/verify vendored modules and arcod.lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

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

async function fixture(): Promise<{ root: string; vendor: string }> {
  const root = await mkdtemp(join(tmpdir(), 'arcod-deps-'));
  const vendor = join(root, 'vendor', 'orders');
  await mkdir(join(vendor, 'impl'), { recursive: true });
  await writeFile(join(vendor, 'main.arc'), 'module shared.orders @1.2.0 {}' + String.fromCharCode(10), 'utf8');
  await writeFile(join(vendor, 'impl', 'a.mjs'), 'export async function a() {}' + String.fromCharCode(10), 'utf8');
  return { root, vendor };
}

test('deps add vendors a module, writes arcod.lock and list/verify read it back', async () => {
  const { root, vendor } = await fixture();
  const added = await run(['deps', 'add', 'shared.orders@1.2.0', '--from', vendor, root]);
  assert.equal(added.code, 0, added.out + added.err);
  assert.match(added.out, /locked shared\.orders@1\.2\.0 \(2 files\)/);
  const copied = await readFile(join(root, 'arc_modules', 'shared.orders', '1.2.0', 'impl', 'a.mjs'), 'utf8');
  assert.match(copied, /export async function a/);
  const lockText = await readFile(join(root, 'arcod.lock'), 'utf8');
  assert.match(lockText, /"source": "path:vendor\/orders"/);
  assert.match(lockText, /"path": "main\.arc"/);

  const listed = await run(['deps', 'list', root]);
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /arcod\.lock: 1 module\(s\)/);
  assert.match(listed.out, /shared\.orders@1\.2\.0 path:vendor\/orders files=2/);

  const asJson = await run(['deps', 'list', '--json', root]);
  assert.equal(asJson.code, 0, asJson.err);
  const parsed = JSON.parse(asJson.out);
  assert.equal(parsed.modules['shared.orders'].version, '1.2.0');

  const verified = await run(['deps', 'verify', root]);
  assert.equal(verified.code, 0, verified.err);
  assert.match(verified.out, /ok: 1 module\(s\) verified/);
});

test('deps verify fails on a changed file, and deps add keeps one version per name', async () => {
  const { root, vendor } = await fixture();
  assert.equal((await run(['deps', 'add', 'shared.orders@1.2.0', '--from', vendor, root])).code, 0);
  const vendored = join(root, 'arc_modules', 'shared.orders', '1.2.0', 'main.arc');
  await writeFile(vendored, 'module shared.orders @1.2.0 { /* edited */ }' + String.fromCharCode(10), 'utf8');
  const tampered = await run(['deps', 'verify', root]);
  assert.equal(tampered.code, 1);
  assert.match(tampered.err, /shared\.orders@1\.2\.0: sha256 mismatch for main\.arc/);

  const conflict = await run(['deps', 'add', 'shared.orders@1.3.0', '--from', vendor, root]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /already locked at 1\.2\.0/);

  const badName = await run(['deps', 'add', 'Shared..Orders@1', '--from', vendor, root]);
  assert.equal(badName.code, 2);
  assert.match(badName.err, /module name must be dotted lower-case/);
  const noFrom = await run(['deps', 'add', 'shared.orders@1', root]);
  assert.equal(noFrom.code, 2);
  assert.match(noFrom.err, /--from <dir> is required/);
});

test('deps list and verify report a missing lock; unknown subcommand is a usage error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-deps-empty-'));
  const listed = await run(['deps', 'list', root]);
  assert.equal(listed.code, 1);
  assert.match(listed.err, /no arcod\.lock in/);
  const verified = await run(['deps', 'verify', root]);
  assert.equal(verified.code, 1);
  const usage = await run(['deps', 'show']);
  assert.equal(usage.code, 2);
  assert.match(usage.err, /^usage: arcod deps/);
});

test('deps list reports a lock path that is a directory and refuses a file as --from', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-deps-dir-'));
  await mkdir(join(root, 'arcod.lock'));
  const listed = await run(['deps', 'list', root]);
  assert.equal(listed.code, 1);
  assert.match(listed.err, /cannot read .*arcod\.lock: is a directory \(pass a file path\)/);

  const { vendor } = await fixture();
  const fromFile = join(root, 'not-a-dir.txt');
  await writeFile(fromFile, 'x' + String.fromCharCode(10), 'utf8');
  const added = await run(['deps', 'add', 'shared.orders@1.2.0', '--from', fromFile, root]);
  assert.equal(added.code, 1);
  assert.match(added.err, /--from must be a directory/);
});

test('deps add refuses a spec without @, a non-numeric version, and a symlink in the module', async () => {
  const { root, vendor } = await fixture();
  const noAt = await run(['deps', 'add', 'shared.orders', '--from', vendor, root]);
  assert.equal(noAt.code, 2);
  assert.match(noAt.err, /^usage: arcod deps add <name>@<version>/);
  const badVersion = await run(['deps', 'add', 'shared.orders@v1', '--from', vendor, root]);
  assert.equal(badVersion.code, 2);
  assert.match(badVersion.err, /version must be numeric, got "v1"/);

  await symlink(join(vendor, 'main.arc'), join(vendor, 'link.arc'));
  const linked = await run(['deps', 'add', 'shared.orders@1.2.0', '--from', vendor, root]);
  assert.equal(linked.code, 1);
  assert.match(linked.err, /module file .*link\.arc is not a regular file/);
});
