import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginRoots, scanPlugins, PLUGIN_API } from '../src/plugins.ts';

// Manifest-shape edges that plugins.test.ts does not reach: null entries,
// non-string fields, a non-integer pluginApi, a runtime adapter that escapes
// by absolute path, missing package/version fallbacks, and env root parts.

async function pluginDir(root: string, name: string, manifest: unknown): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'arcod.plugin.json'), JSON.stringify(manifest), 'utf8');
  return dir;
}

async function scanWith(root: string) {
  const before = process.env.ARC_PLUGIN_PATH;
  process.env.ARC_PLUGIN_PATH = root;
  try {
    return scanPlugins(root);
  } finally {
    if (before === undefined) delete process.env.ARC_PLUGIN_PATH;
    else process.env.ARC_PLUGIN_PATH = before;
  }
}

test('pluginRoots splits ARC_PLUGIN_PATH and skips empty segments', () => {
  const before = process.env.ARC_PLUGIN_PATH;
  process.env.ARC_PLUGIN_PATH = ':/a::/b:';
  try {
    const cwd = '/work/app';
    assert.deepEqual(pluginRoots(cwd), ['/a', '/b', join(cwd, '.arcod', 'plugins'), join(homedir(), '.arcod', 'plugins')]);
  } finally {
    if (before === undefined) delete process.env.ARC_PLUGIN_PATH;
    else process.env.ARC_PLUGIN_PATH = before;
  }
});

test('an arcod block that is not an object or an api that is not an integer is an error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-plugin-shape-'));
  await pluginDir(root, 'null-block', { arcod: null });
  await pluginDir(root, 'array-block', { arcod: [] });
  await pluginDir(root, 'fraction-api', { arcod: { pluginApi: 1.5 } });
  const scan = await scanWith(root);
  assert.equal(scan.plugins.length, 0);
  assert.equal(scan.issues.filter((i) => /no "arcod" block/.test(i.message)).length, 1, 'null is not a block');
  assert.equal(scan.issues.filter((i) => /pluginApi must be an integer/.test(i.message)).length, 2, 'an array and a fraction both lack an integer api');
});

test('null entries and non-string fields in capabilities are skipped, the rest survives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-plugin-cap-'));
  await pluginDir(root, 'caps', {
    arcod: {
      pluginApi: PLUGIN_API,
      capabilities: [
        null,
        3,
        { name: 5 },
        { name: 'ok-cap', summary: 7, effects: ['read', 4, null], signatures: [1, 'sig()'] },
      ],
    },
  });
  const scan = await scanWith(root);
  assert.equal(scan.plugins.length, 1);
  const errors = scan.issues.filter((i) => i.severity === 'error');
  assert.equal(errors.length, 3, 'null and number entries plus the nameless one: ' + errors.map((e) => e.message).join('; '));
  assert.deepEqual(scan.plugins[0].capabilities, [
    { name: 'ok-cap', summary: undefined, effects: ['read'], signatures: ['sig()'] },
  ]);
});

test('provider entry edges: null entries, non-string adapter, absolute adapter, args/appEnv fallbacks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-plugin-prov-'));
  await pluginDir(root, 'provs', {
    arcod: {
      pluginApi: PLUGIN_API,
      providers: [
        null,
        { name: 'abs', capability: 'kv', runtime: { adapter: '/etc/passwd.mjs' } },
        { name: 'num-adapter', capability: 'kv', runtime: { adapter: 7 } },
        {
          name: 'good',
          capability: 'kv',
          summary: 9,
          args: 'nope',
          secrets: ['A', 2, null],
          appEnv: null,
          runtime: { adapter: './adapter.mjs', export: 'run' },
        },
      ],
    },
  });
  const scan = await scanWith(root);
  assert.equal(scan.plugins.length, 1);
  const errors = scan.issues.filter((i) => i.severity === 'error');
  assert.equal(errors.length, 3, errors.map((e) => e.message).join('; '));
  assert.ok(errors.every((e) => /outside its package/.test(e.message) || /is not \[a-z\]/.test(e.message), errors.map((e) => e.message).join('; ')));
  assert.deepEqual(scan.plugins[0].providers, [
    {
      name: 'good',
      capability: 'kv',
      summary: undefined,
      args: {},
      secrets: ['A'],
      appEnv: {},
      runtime: { adapter: './adapter.mjs', export: 'run' },
    },
  ]);
});

test('a manifest without name or version falls back to the path and 0.0.0', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-plugin-nover-'));
  const dir = await pluginDir(root, 'bare', { arcod: { pluginApi: PLUGIN_API } });
  const scan = await scanWith(root);
  assert.equal(scan.plugins.length, 1);
  assert.equal(scan.plugins[0].package, join(dir, 'arcod.plugin.json'));
  assert.equal(scan.plugins[0].version, '0.0.0');
  assert.equal(scan.plugins[0].dir, dir);
  assert.deepEqual(scan.plugins[0].capabilities, []);
  assert.deepEqual(scan.plugins[0].providers, []);
});

test('a builtin capability needs no declaration, but a second plugin cannot reuse a provider name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-plugin-collide-'));
  await pluginDir(root, 'one', {
    name: 'one',
    arcod: { pluginApi: PLUGIN_API, providers: [{ name: 'kv-p', capability: 'kv' }] },
  });
  await pluginDir(root, 'two', {
    name: 'two',
    arcod: { pluginApi: PLUGIN_API, providers: [{ name: 'kv-p', capability: 'kv' }] },
  });
  const scan = await scanWith(root);
  assert.equal(scan.plugins.length, 2);
  const errors = scan.issues.filter((i) => i.severity === 'error');
  assert.equal(errors.length, 1, errors.map((e) => e.message).join('; '));
  assert.match(errors[0].message, /provider kv-p shadows a built-in or an earlier plugin/);
  assert.equal(errors[0].path, join(root, 'two', 'arcod.plugin.json'));
});
