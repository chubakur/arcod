// Branches of the constraint readers the example-driven tests do not reach:
// geometry and alias use-site formats, enum types, non-named types, narrowing
// an alias on both sides, size-unit fallbacks, optional/union length units,
// bounds notes for every bound shape and a constraint with no format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import {
  boundsNote,
  boundsOf,
  constraintOf,
  constraintTable,
  describeViolation,
  lengthArg,
  lengthBoundsOf,
  lengthUnitOf,
  unknownFormatOf,
} from '../src/constraints.ts';
import type { Param } from '../src/ast.ts';

const EMPTY = { format: null, enumValues: null };

function params(source: string): { mod: ReturnType<typeof parse>; byName: (name: string) => Param } {
  const mod = parse(source, 'c.arc');
  const op = mod.services[0]!.contract[0]!;
  assert.ok(op.kind === 'op');
  const byName = (name: string) => op.params.find((param) => param.name === name)!;
  return { mod, byName };
}

test('constraintOf: geometry, string format, alias format, nested alias, enum and non-named types', () => {
  const { mod, byName } = params(`module c @0.1.0 {}
type G = geometry
type Text = string
type Contact = email
type Pair = { a: string }
enum Color { red, blue }
service S : http { contract { public op p(a: G, b: Text(format: email), c: Contact, d: Color, e: Pair, f: string(format: email), g: string(format: ""), h: geometry, i: Ghost) -> string { route: "GET /v1/p" } } }
`);
  assert.deepEqual(constraintOf(mod, byName('a').type), { format: 'geometry', enumValues: null });
  assert.deepEqual(constraintOf(mod, byName('b').type), { format: 'email', enumValues: null });
  assert.deepEqual(constraintOf(mod, byName('c').type), { format: 'email', enumValues: null });
  assert.deepEqual(constraintOf(mod, byName('d').type), { format: null, enumValues: ['red', 'blue'] });
  assert.deepEqual(constraintOf(mod, byName('e').type), EMPTY);
  assert.deepEqual(constraintOf(mod, byName('f').type), { format: 'email', enumValues: null });
  assert.deepEqual(constraintOf(mod, byName('g').type), EMPTY, 'an empty format is not a format');
  assert.deepEqual(constraintOf(mod, byName('h').type), { format: 'geometry', enumValues: null });
  assert.deepEqual(constraintOf(mod, byName('i').type), EMPTY, 'an unknown type has no constraint');
});

test('unknownFormatOf: optional recursion, empty, known and unknown formats', () => {
  const { mod, byName } = params(`module c @0.1.0 {}
service S : http { contract { public op p(a: string(format: email), b: string(format: phone)?, c: string(format: ""), d: string(format: email)?) -> string { route: "GET /v1/p" } } }
`);
  assert.equal(unknownFormatOf(byName('a').type), null);
  assert.equal(unknownFormatOf(byName('b').type), 'phone');
  assert.equal(unknownFormatOf(byName('c').type), '');
  assert.equal(unknownFormatOf(byName('d').type), null);
});

test('boundsOf narrows an alias on both sides and ignores non-literal arguments', () => {
  const { mod, byName } = params(`module c @0.1.0 {}
type N = number(min: 1, max: 10)
type A = int(min: 2)
type B = int
type U = string | number
type R = { a: string }
service S : http { contract { public op p(q: N(min: 5, max: 7), r: A(min: 3, max: nope), s: B(max: 7), t: int(min: nope), u: U, v: R) -> string { route: "GET /v1/p" } } }
`);
  assert.deepEqual(boundsOf(mod, byName('q').type), { min: 5, max: 7, integer: false });
  assert.deepEqual(boundsOf(mod, byName('r').type), { min: 3, max: null, integer: true });
  assert.deepEqual(boundsOf(mod, byName('s').type), { min: null, max: 7, integer: true });
  assert.deepEqual(boundsOf(mod, byName('t').type), { min: null, max: null, integer: true });
  assert.deepEqual(boundsOf(mod, byName('u').type), { min: null, max: null, integer: false });
  assert.deepEqual(boundsOf(mod, byName('v').type), { min: null, max: null, integer: false });
});

test('lengthArg reads size units and rejects other arguments', () => {
  assert.equal(lengthArg({ kind: 'literal', value: 4 }), 4);
  assert.equal(lengthArg({ kind: 'literal', value: '4' }), null);
  assert.equal(lengthArg({ kind: 'duration', value: 2, unit: 'kb' }), 2048);
  assert.equal(lengthArg({ kind: 'duration', value: 2, unit: 'pb' }), 2, 'an unknown unit falls back to one byte');
  assert.equal(lengthArg({ kind: 'duration', value: '2', unit: 'kb' }), null);
  assert.equal(lengthArg({ kind: 'ident' }), null);
});

test('lengthBoundsOf and lengthUnitOf follow aliases, optionals and non-named types', () => {
  const { mod, byName } = params(`module c @0.1.0 {}
type Box = bytes
type U = string | number
service S : http { contract { public op p(a: Box(max: 2kb, min: nope), b: Box?, c: U, d: string(min: nope, max: 3)) -> string { route: "GET /v1/p" } } }
`);
  assert.deepEqual(lengthBoundsOf(mod, byName('a').type), { min: null, max: 2048 });
  assert.deepEqual(lengthBoundsOf(mod, byName('b').type), { min: null, max: null });
  assert.deepEqual(lengthBoundsOf(mod, byName('c').type), { min: null, max: null });
  assert.deepEqual(lengthBoundsOf(mod, byName('d').type), { min: null, max: 3 });
  assert.equal(lengthUnitOf(mod, byName('a').type), 'bytes');
  assert.equal(lengthUnitOf(mod, byName('b').type), 'bytes');
  assert.equal(lengthUnitOf(mod, byName('c').type), 'characters');
  assert.equal(lengthUnitOf(mod, byName('d').type), 'characters');
});

test('boundsNote spells every length and numeric bound shape', () => {
  const mod = parse(`module c @0.1.0 {}
type L = string(min: 2, max: 5)
type M = string(max: 5)
type I = int(min: 1, max: 9)
type J = int(max: 9)
type K = int(min: 1)
type Plain = string
`, 'c.arc');
  const type = (name: string) => mod.types.find((item) => item.name === name)!.type;
  assert.equal(boundsNote(mod, type('L')), '2..5 characters');
  assert.equal(boundsNote(mod, type('M')), 'up to 5 characters');
  assert.equal(boundsNote(mod, type('I')), '1..9');
  assert.equal(boundsNote(mod, type('J')), 'at most 9');
  assert.equal(boundsNote(mod, type('K')), 'at least 1');
  assert.equal(boundsNote(mod, type('Plain')), null);
});

test('describeViolation without a format or enum passes every value', () => {
  assert.equal(describeViolation({ format: null, enumValues: null }, 'anything'), null);
});

test('constraintTable mixes format, enum, bounds and lengths on separate params', () => {
  const { mod, byName } = params(`module c @0.1.0 {}
enum Color { red, blue }
service S : http { contract { public op p(a: string(format: email), b: Color, c: int(max: 4), d: string(min: 2), e: bytes(max: 1kb)) -> string { route: "GET /v1/p" } } }
`);
  const op = mod.services[0]!.contract[0]!;
  assert.ok(op.kind === 'op');
  assert.deepEqual(constraintTable(mod, op.params), {
    a: { format: 'email' },
    b: { enum: ['red', 'blue'] },
    c: { integer: true, max: 4 },
    d: { minLength: 2 },
    e: { maxLength: 1024, unit: 'bytes' },
  });
  assert.ok(byName('a'));
});
