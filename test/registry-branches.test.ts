// Branches of the provider registry the plugin-lookup fixtures do not hit:
// short capability names, a plugin provider with no args/runtime/appEnv, the
// interpolation fallbacks, shadowed and duplicate declarations in a scan, and
// the per-directory load cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  builtinRegistry,
  loadRegistry,
  pluginProviderSpec,
  providerRows,
  registryFromScan,
  resetRegistryCache,
} from '../src/registry.ts';
import type { PluginManifest, PluginScan } from '../src/plugins.ts';

function manifest(over: Partial<PluginManifest> = {}): PluginManifest {
  return {
    package: 'arcod-plugin-x',
    version: '1.0.0',
    path: '/pkg/arcod-plugin.json',
    dir: '/pkg',
    pluginApi: 1,
    capabilities: [],
    providers: [],
    ...over,
  };
}

test('short capability names resolve like qualified ones', () => {
  const registry = builtinRegistry();
  const qualified = registry.forCapability('arcod.std.kv');
  assert.ok(qualified.length > 0);
  assert.deepEqual(registry.forCapability('kv'), qualified);
  assert.deepEqual(registry.signaturesFor('arcod.std.unknown'), []);
  assert.deepEqual(registry.signaturesFor('unknown'), []);
});

test('pluginProviderSpec without args, runtime or appEnv has empty declarations', () => {
  const spec = pluginProviderSpec({ name: 'bare', capability: 'cap' });
  assert.equal(spec.options, undefined);
  assert.deepEqual(spec.requires, []);
  assert.deepEqual(spec.secrets, []);
  assert.equal(spec.runtime, undefined);
  assert.equal(spec.external, true);
  const env = spec.appEnv!({ host: 'h', port: 1, alias: 'svc', args: {} });
  assert.deepEqual(env, {});
});

test('pluginProviderSpec interpolates declared args, host/port and drops missing variables', () => {
  const spec = pluginProviderSpec({
    name: 'fax',
    capability: 'fax',
    args: { url: 'provider url', token: 'secret name' },
    secrets: ['token'],
    appEnv: { DSN: '${url}://${missing}/${host}:${port}', TOKEN: '${token}' },
    runtime: { adapter: './adapter.mjs', export: 'create' },
  }, { url: 'base' }, '/opt/plugin');
  assert.deepEqual(spec.options, ['url', 'token']);
  assert.deepEqual(spec.requires, ['url', 'token']);
  assert.deepEqual(spec.runtime, { adapter: './adapter.mjs', export: 'create', dir: '/opt/plugin' });
  const env = spec.appEnv!({ host: 'db.local', port: 5432, alias: 'svc', args: { token: 'tok' } });
  assert.deepEqual(env, { DSN: 'base:///db.local:5432', TOKEN: 'tok' });
});

test('pluginProviderSpec with a runtime and no export keeps the optional export', () => {
  const spec = pluginProviderSpec({ name: 'p', capability: 'c', runtime: { adapter: './a.mjs' } });
  assert.deepEqual(spec.runtime, { adapter: './a.mjs', export: undefined, dir: '' });
});

test('registryFromScan keeps the first capability signature and skips shadowed providers', () => {
  const scan: PluginScan = {
    issues: [],
    plugins: [
      manifest({
        package: 'first',
        capabilities: [
          { name: 'custom', signatures: ['send(to) -> string'] },
          { name: 'quiet' },
          { name: 'custom' },
        ],
        providers: [
          { name: 'redis', capability: 'kv' },
          { name: 'fax', capability: 'custom', args: { url: 'x' } },
        ],
      }),
      manifest({
        package: 'second',
        path: '/other/arcod-plugin.json',
        dir: '/other',
        capabilities: [
          { name: 'custom', signatures: ['other() -> string'] },
          { name: 'quiet', signatures: ['ping() -> string'] },
          { name: 'fresh', signatures: [] },
        ],
        providers: [
          { name: 'fax', capability: 'custom' },
          { name: 'other', capability: 'custom' },
        ],
      }),
    ],
  };
  const registry = registryFromScan(scan);
  assert.equal(registry.origin.redis, undefined, 'a built-in is never shadowed');
  assert.equal(registry.get('redis')!.image, 'redis:7-alpine');
  assert.equal(registry.origin.fax, 'first');
  assert.equal(registry.origin.other, 'second');
  assert.deepEqual(registry.signaturesFor('custom'), ['send(to) -> string'], 'first declaration wins');
  assert.deepEqual(registry.signaturesFor('arcod.std.quiet'), ['ping() -> string']);
  assert.deepEqual(registry.extraCapabilities, ['custom', 'fresh', 'quiet']);

  const fax = providerRows(registry).find((row) => row.provider === 'fax')!;
  assert.equal(fax.origin, 'first');
  assert.equal(fax.image, '(external)');
  assert.equal(fax.port, null);
  assert.equal(fax.external, true);
  assert.equal(fax.noRuntime, null);
  assert.deepEqual(fax.options, ['url']);
});

test('loadRegistry caches per directory and resets on request', async () => {
  resetRegistryCache();
  const dir = await mkdtemp(join(tmpdir(), 'arcod-registry-'));
  const other = await mkdtemp(join(tmpdir(), 'arcod-registry-'));
  try {
    const first = loadRegistry(dir);
    assert.equal(loadRegistry(dir), first, 'the same directory reuses the scan');
    const second = loadRegistry(other);
    assert.notEqual(second, first, 'another directory scans again');
    resetRegistryCache();
    const fresh = loadRegistry(dir);
    assert.notEqual(fresh, first, 'reset forces a new scan');
  } finally {
    resetRegistryCache();
  }
});
