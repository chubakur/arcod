// Branches of the OpenAPI adapter that the round-trip tests do not reach:
// missing names and schemas, array/object corners, the upper exclusive bound
// and the number forms the language cannot write as a literal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adoptOpenapi } from '../src/adopt.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

function doc(schema: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    openapi: '3.0.3',
    info: { title: 'Corner', version: '1' },
    paths: {
      '/items': {
        post: {
          operationId: 'createItem',
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { value: schema } } } } },
          responses: { '200': { description: 'ok' } },
        },
      },
    },
    ...extra,
  };
}

function clean(out: string): string {
  assert.deepEqual(check(parse(out, 'main.arc')).filter((d) => d.severity === 'error'), []);
  return out;
}

test('a missing operationId and info.title get a usable name', () => {
  const out = clean(adoptOpenapi({
    openapi: '3.0.3',
    paths: {
      '/items': { get: { parameters: [{ name: 'q', in: 'query' }], responses: {} } },
    },
  }));
  assert.match(out, /module service/);
  assert.match(out, /op get__items/);
});

test('parameter names that are empty or start with a digit are renamed', () => {
  const out = clean(adoptOpenapi({
    openapi: '3.0.3',
    info: { title: 'Names', version: '1' },
    paths: {
      '/items': {
        get: {
          operationId: 'list',
          parameters: [
            { name: '', in: 'query', schema: { type: 'string' } },
            { name: '1st', in: 'query', schema: { type: 'integer' } },
          ],
          responses: {},
        },
      },
    },
  }));
  assert.match(out, /op: string\?/);
  assert.match(out, /_1st: int\?/);
});

test('a document without paths and components is still a module', () => {
  const out = clean(adoptOpenapi({ openapi: '3.0.3', info: { title: 'Empty', version: '1' } }));
  assert.match(out, /service Empty/);
});

test('array without items and with a boolean items schema', () => {
  assert.match(clean(adoptOpenapi(doc({ type: 'array', items: true }))), /value: list<string>/);
  assert.match(clean(adoptOpenapi(doc({ type: 'array' }))), /value: list<string>/);
});

test('an object with no properties is an empty record', () => {
  assert.match(clean(adoptOpenapi(doc({ type: 'object', properties: {} }))), /value: \{\}/);
  assert.match(clean(adoptOpenapi(doc({ type: 'object' }))), /value: \{\}/);
});

test('integer exclusiveMaximum true tightens maximum by one', () => {
  assert.match(clean(adoptOpenapi(doc({ type: 'integer', maximum: 10, exclusiveMaximum: true }))), /value: int\(max: 9\)/);
});

test('number exclusiveMinimum zero steps up to the smallest double', () => {
  const out = clean(adoptOpenapi(doc({ type: 'number', exclusiveMinimum: 0 })));
  assert.match(out, /value: number\(min: 0\.0{50,}5\)/);
});

test('number exclusiveMaximum as a number uses the next lower double', () => {
  const out = clean(adoptOpenapi(doc({ type: 'number', exclusiveMaximum: 10 })));
  assert.match(out, /value: number\(max: 9\.999999999999998\)/);
});

test('number exclusiveMaximum true next to maximum uses the next lower double', () => {
  const out = clean(adoptOpenapi(doc({ type: 'number', minimum: 0, maximum: 10, exclusiveMaximum: true })));
  assert.match(out, /value: number\(min: 0, max: 9\.999999999999998\)/);
});

test('negative number exclusiveMinimum steps toward zero', () => {
  const out = clean(adoptOpenapi(doc({ type: 'number', exclusiveMinimum: -10 })));
  assert.match(out, /value: number\(min: -9\.999999999999998\)/);
});

test('an exponent bound is expanded to a literal the language parses', () => {
  // A document states 1e-7 or 1e300; the language has no exponent literal, so
  // emitting String(value) produced A087 and an adopted service that would not
  // compile. The bound stays the same number, written in full.
  assert.match(clean(adoptOpenapi(doc({ type: 'number', maximum: 1e-7 }))), /value: number\(max: 0\.0000001\)/);
  const big = clean(adoptOpenapi(doc({ type: 'number', exclusiveMinimum: 1e300 })));
  assert.match(big, /value: number\(min: 100+2\d*\)/);
  assert.doesNotMatch(big, /number\(min: [^)]*e/);
  // Stepping above Number.MAX_VALUE has no double and no exponent form; the
  // stated bound is kept rather than an unparsable Infinity.
  const max = clean(adoptOpenapi(doc({ type: 'number', exclusiveMinimum: Number.MAX_VALUE })));
  assert.match(max, /value: number\(min: 17976931348623157\d+\)/);
});

test('requestBody with a Swagger-style schema and an empty requestBody', () => {
  const direct = clean(adoptOpenapi({
    openapi: '3.0.3',
    info: { title: 'Direct', version: '1' },
    paths: {
      '/items': {
        post: {
          operationId: 'create',
          requestBody: { schema: { type: 'object', properties: { name: { type: 'string' } } } },
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  }));
  assert.match(direct, /body: \{ name: string\? \}/);
  const bare = clean(adoptOpenapi({
    openapi: '3.0.3',
    info: { title: 'Bare', version: '1' },
    paths: {
      '/items': {
        post: { operationId: 'create', requestBody: {}, responses: { '200': { description: 'ok' } } },
      },
    },
  }));
  assert.match(bare, /body: string/);
});

test('a non-finite bound from an out-of-range number is dropped', () => {
  // JSON.parse('1e400') is Infinity; no double is above it, so the bound
  // carries no information — and Infinity is not a literal the language has.
  assert.match(clean(adoptOpenapi(doc({ type: 'number', minimum: Number.NEGATIVE_INFINITY, maximum: Infinity }))), /value: number\b/);
  assert.match(clean(adoptOpenapi(doc({ type: 'integer', maximum: Infinity }))), /value: int\b/);
  assert.match(clean(adoptOpenapi(doc({ type: 'number', exclusiveMinimum: Infinity }))), /value: number\b/);
});
