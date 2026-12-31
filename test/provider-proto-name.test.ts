// Both registries were read with a plain index. A name that is not registered
// but exists on Object.prototype — toString, constructor — answered a function
// instead of null, and every caller treats a truthy answer as a real provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deployNames, deployProvider } from '../src/deploy.ts';
import { PROVIDERS, providerFor, providerNames } from '../src/providers.ts';

test('an unregistered deploy provider is null, not a prototype member', () => {
  for (const name of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', 'nope']) {
    assert.equal(deployProvider(name), null, name);
  }
});

test('every registered deploy provider still resolves', () => {
  const names = deployNames();
  assert.ok(names.length > 0, 'the registry is not empty');
  for (const name of names) assert.ok(deployProvider(name), name);
});

test('an unregistered capability provider is null, not a prototype member', () => {
  for (const name of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', 'nope']) {
    assert.equal(providerFor(name), null, name);
  }
  assert.ok(providerFor('redis'), 'a real provider still resolves');
});

test('providerNames lists every provider in sorted order', () => {
  const names = providerNames();
  assert.ok(names.length > 0);
  assert.deepEqual(names, [...names].sort());
  assert.ok(names.includes('redis'));
  assert.ok(names.includes('mysql'));
});

test('every built-in provider declares an options list and accepts image when it ships a container image', () => {
  // W035 warns about unknown bind arguments through this list: a built-in
  // without it would be exempt by accident (only plugin manifests are), and
  // an image-reading provider that omits `image` would warn about the one
  // argument the compose emitter honours.
  const entries = Object.entries(PROVIDERS);
  assert.ok(entries.length > 0);
  for (const [name, spec] of entries) {
    assert.ok(Array.isArray(spec.options), name + ' declares an options list');
    assert.equal(new Set(spec.options).size, spec.options!.length, name + ' options are unique');
    if (spec.image) assert.ok(spec.options!.includes('image'), name + ' accepts the image argument');
  }
});
