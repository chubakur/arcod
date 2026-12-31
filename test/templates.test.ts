// v0.1 ships reference implementations as templates, with a guarded variant
// that verifies the password before revealing the payload. The emitter prints
// these names in its mode comment, so the mapping is part of the contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GUARDED_HANDLER_TEMPLATES, HANDLER_TEMPLATES, templateFor } from '../src/templates.ts';

test('plain handlers map create and read onto kv.put and kv.take', () => {
  assert.equal(templateFor('create'), 'kv.put');
  assert.equal(templateFor('read'), 'kv.take');
  assert.equal(templateFor('create', false), 'kv.put');
  assert.deepEqual(Object.keys(HANDLER_TEMPLATES).sort(), ['create', 'read']);
});

test('guarded handlers verify the password before taking the payload', () => {
  assert.equal(templateFor('create', true), 'kv.put+scrypt');
  assert.equal(templateFor('read', true), 'kv.verify+take');
  assert.deepEqual(Object.keys(GUARDED_HANDLER_TEMPLATES).sort(), ['create', 'read']);
});

test('an operation without a template yields null in both modes', () => {
  assert.equal(templateFor('update'), null);
  assert.equal(templateFor('update', true), null);
  assert.equal(templateFor(''), null);
});
