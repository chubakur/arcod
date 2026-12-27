// An ISO instant's zone offset may move it to another UTC day: 00:30+03:00 is
// the 30th where it was written and the 29th in UTC. isIsoInstant compared the
// written day with the UTC day, so every early-morning positive offset and every
// late-night negative one was refused as "impossible" (A059 on a valid default).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { canonicalInstant, isIsoInstant, utcDateTime } from '../src/instant.ts';

test('an instant whose offset crosses midnight is valid and keeps its moment', () => {
  assert.equal(isIsoInstant('2026-11-30T00:30:00+03:00'), true);
  assert.equal(canonicalInstant('2026-11-30T00:30:00+03:00'), '2026-11-29T21:30:00Z');
  assert.equal(isIsoInstant('2026-11-30T23:30:00-05:00'), true);
  assert.equal(canonicalInstant('2026-11-30T23:30:00-05:00'), '2026-12-01T04:30:00Z');
  // MySQL spelling converts the offset too, never strips it.
  assert.equal(utcDateTime('2026-11-30T00:30:00+03:00'), '2026-11-29 21:30:00');
});

test('an impossible calendar day stays refused, offset or not', () => {
  assert.equal(isIsoInstant('2026-02-30T12:00:00+03:00'), false);
  assert.equal(isIsoInstant('2026-02-29T12:00:00Z'), false, '2026 is not a leap year');
  assert.equal(isIsoInstant('2026-13-01T12:00:00Z'), false);
  assert.equal(canonicalInstant('2026-02-30T12:00:00+03:00'), null);
});

test('a default with a crossing offset passes check and is published in UTC', () => {
  const source = [
    'module m @0.1.0 {',
    '}',
    '',
    'type Event = {',
    '  id: uuid,',
    '  at: datetime = "2026-11-30T00:30:00+03:00"',
    '}',
    '',
    'service Events : http {',
    '  contract {',
    '    public op one(id: uuid) -> Event {',
    '      route: "GET /v1/events/:id"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const mod = parse(source, 'offset.arc');
  const errors = check(mod).filter((item) => item.severity === 'error');
  assert.deepEqual(errors, []);
  const doc = emitOpenapi(mod) as {
    components: { schemas: Record<string, { properties: Record<string, { default?: unknown }> }> };
  };
  assert.equal(doc.components.schemas.Event.properties.at.default, '2026-11-29T21:30:00Z');
});

// B165: Date.parse accepts 24:00 and rolls it into the next day, but the
// runtime field validator refuses any hour past 23. A default written 24:00
// passed check and was published as the next day while the same string in a
// body answered 400; the gate now refuses it too.
test('hour 24 is not a time of day', () => {
  assert.equal(isIsoInstant('2026-11-30T24:00:00Z'), false);
  assert.equal(canonicalInstant('2026-11-30T24:00:00Z'), null);
  assert.equal(isIsoInstant('2026-11-30T23:59:59Z'), true);
  const source = [
    'module m @0.1.0 {',
    '}',
    'type Event = {',
    '  id: uuid,',
    '  at: datetime = "2026-11-30T24:00:00Z"',
    '}',
    '',
    'service Events : http {',
    '  contract {',
    '    public op one(id: uuid) -> Event {',
    '      route: "GET /v1/events/:id"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const errors = check(parse(source, 'hour24.arc')).filter((item) => item.severity === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.code, 'A059');
});

test('an offset without a colon is the same zone as the colon spelling', () => {
  // ISO 8601 allows +0300 beside +03:00; the parser accepts the bare form,
  // and the canonical instant must move the clock the same three hours.
  assert.equal(isIsoInstant('2026-11-30T00:30:00+0300'), true);
  assert.equal(canonicalInstant('2026-11-30T00:30:00+0300'), '2026-11-29T21:30:00Z');
  assert.equal(canonicalInstant('2026-11-30T23:30:00-0500'), '2026-12-01T04:30:00Z');
  assert.equal(utcDateTime('2026-11-30T00:30:00+0300'), '2026-11-29 21:30:00');
});

test('the instant readers refuse malformed text and keep the millisecond spelling', () => {
  // Not an ISO instant at all: shape check fails before parsing.
  assert.equal(isIsoInstant('tomorrow'), false);
  assert.equal(canonicalInstant('tomorrow'), null);
  assert.equal(utcDateTime('tomorrow'), null);
  // Seconds are optional in the grammar; the absent second is zero.
  assert.equal(isIsoInstant('2026-01-01T12:00Z'), true);
  assert.equal(canonicalInstant('2026-01-01T12:00Z'), '2026-01-01T12:00:00Z');
  // An out-of-range offset passes the shape but names no moment.
  assert.equal(isIsoInstant('2026-01-01T12:00:00+99:99'), false);
  assert.equal(canonicalInstant('2026-01-01T12:00:00+99:99'), null);
  // A non-zero millisecond is kept; a zero one is dropped.
  assert.equal(canonicalInstant('2026-01-01T12:00:00.123Z'), '2026-01-01T12:00:00.123Z');
  assert.equal(utcDateTime('2026-01-01T12:00:00.123Z'), '2026-01-01 12:00:00.123');
  assert.equal(canonicalInstant('2026-01-01T00:00:00.000Z'), '2026-01-01T00:00:00Z');
});
