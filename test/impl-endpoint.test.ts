// `isLocalEndpoint` decides whether a model endpoint may be called without
// --allow-remote. A URL the parser refuses is not local; the catch branch was
// the only uncovered line in impl.ts after the import tests landed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLocalEndpoint } from '../src/impl.ts';

test('a malformed endpoint is not local', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:11434'), true);
  assert.equal(isLocalEndpoint('http://localhost:11434'), true);
  assert.equal(isLocalEndpoint('http://[::1]:11434'), true);
  assert.equal(isLocalEndpoint('http://0.0.0.0:11434'), true);
  assert.equal(isLocalEndpoint('http://model.internal:11434'), false);
  assert.equal(isLocalEndpoint('not a url'), false);
  assert.equal(isLocalEndpoint(''), false);
});
