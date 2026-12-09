// Constrained scalars. A type can say more than "string": `email`, `url` or a
// declared `enum`. That one declaration has to reach every layer — the OpenAPI
// schema (format/enum), the service boundary (400 instead of a 500 from a body
// that trusted the client) and check() (a default that violates the constraint).
// This module is the single resolver they all read.

import type { ModuleNode, Param, TypeExpr } from './ast.ts';
import { geometryProblem } from './geometry.ts';

// A geometry is a format of text rather than a fourth primitive: it shares the
// column, the schema keyword and the runtime check with email/uri, and the
// type name is the only spelling (there is no `string(format: geometry)`).
export type Format = 'email' | 'uri' | 'geometry';

export interface Constraint {
  format: Format | null;
  enumValues: string[] | null;
}

export const EMPTY_CONSTRAINT: Constraint = { format: null, enumValues: null };

// `email` and `url` are shorthands for `string(format: email)` and
// `string(format: uri)`. Both spellings mean the same thing everywhere.
export const FORMAT_BUILTINS: Record<string, Format> = {
  email: 'email',
  url: 'uri',
  uri: 'uri',
};

export const KNOWN_FORMATS = new Set(['email', 'url', 'uri']);

export function isFormatBuiltin(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(FORMAT_BUILTINS, name);
}

export function isEmpty(constraint: Constraint): boolean {
  return constraint.format === null && constraint.enumValues === null;
}

function formatArgOf(args: { name?: string; value: { kind: string; name?: string } }[]): string | null {
  for (const arg of args) {
    if (arg.name !== 'format') continue;
    if (arg.value.kind === 'ident' && typeof arg.value.name === 'string') return arg.value.name;
    return '';
  }
  return null;
}

// B128: the builtin a declared type finally names, so a use-site refinement
// (`type Slug = string` plus `Slug(max: 12)`) knows what it is refining.
function finalBuiltinName(mod: ModuleNode, name: string): string | null {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    if (seen.has(current)) return null;
    seen.add(current);
    if (current === 'string' || current === 'bytes' || current === 'int'
      || current === 'number' || current === 'float' || current === 'decimal'
      || current === 'geometry' || isFormatBuiltin(current)) return current;
    const decl = mod.types.find((item) => item.name === current);
    if (!decl || decl.type.kind !== 'named') return null;
    current = decl.type.name;
  }
}

// A use site narrows, it never widens: two maxima keep the smaller one, two
// minima the larger, and a missing bound leaves the other side alone.
function narrower(a: number | null, b: number | null, pick: 'min' | 'max'): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return pick === 'min' ? Math.max(a, b) : Math.min(a, b);
}

// Resolve aliases, optionals and unions down to the constraint they carry.
// A union of constrained alternatives is not itself constrained: the caller
// has to pick a variant, and v0.1 does not guess.
export function constraintOf(mod: ModuleNode, type: TypeExpr, depth = 0): Constraint {
  if (depth > 8) return EMPTY_CONSTRAINT;
  switch (type.kind) {
    case 'optional':
      return constraintOf(mod, type.inner, depth + 1);
    case 'union':
      return EMPTY_CONSTRAINT;
    case 'record':
      return EMPTY_CONSTRAINT;
    case 'named': {
      // Own key: the table maps three builtin names, and a plain read answers
      // for a type called toString with the inherited function — it became
      // this type's format.
      const shorthand = isFormatBuiltin(type.name) ? FORMAT_BUILTINS[type.name] : undefined;
      if (shorthand) return { format: shorthand, enumValues: null };
      // geometry is its own builtin: email/url are spellings of string, a
      // geometry is a value the store validates as a shape (B277).
      if (type.name === 'geometry') return { format: 'geometry', enumValues: null };
      if (type.name === 'string') {
        const format = formatArgOf(type.args as { name?: string; value: { kind: string; name?: string } }[]);
        if (format && isFormatBuiltin(format)) return { format: FORMAT_BUILTINS[format], enumValues: null };
        return EMPTY_CONSTRAINT;
      }
      const decl = mod.types.find((item) => item.name === type.name);
      if (decl) {
        // A use site may name a format the declaration left open: `type Text =
        // string` plus `Text(format: email)` (B128).
        const target = finalBuiltinName(mod, type.name);
        if ((target === 'string' || isFormatBuiltin(target ?? '')) && type.args.length > 0) {
          const useSite = formatArgOf(type.args as { name?: string; value: { kind: string; name?: string } }[]);
          if (useSite && isFormatBuiltin(useSite)) return { format: FORMAT_BUILTINS[useSite], enumValues: null };
        }
        const inner = constraintOf(mod, decl.type, depth + 1);
        if (!isEmpty(inner)) return inner;
        return EMPTY_CONSTRAINT;
      }
      const en = mod.enums.find((item) => item.name === type.name);
      if (en) return { format: null, enumValues: en.values.slice() };
      return EMPTY_CONSTRAINT;
    }
    default:
      return EMPTY_CONSTRAINT;
  }
}

// Unknown `format:` names are a model error, never silently ignored.
export function unknownFormatOf(type: TypeExpr): string | null {
  if (type.kind === 'optional') return unknownFormatOf(type.inner);
  if (type.kind !== 'named' || type.name !== 'string') return null;
  const format = formatArgOf(type.args as { name?: string; value: { kind: string; name?: string } }[]);
  if (format === null || format === '') return format === '' ? '' : null;
  return KNOWN_FORMATS.has(format) ? null : format;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The runtime rule, shared by the emitter (which inlines the same expressions
// into the generated service) and the tests. It returns the violated field
// description or null; a missing value is handled by required-ness, not here.
export function describeViolation(constraint: Constraint, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (constraint.enumValues) {
    const allowed = constraint.enumValues;
    if (!allowed.includes(String(value))) return 'must be one of ' + allowed.join(', ');
    return null;
  }
  if (constraint.format === 'email') {
    if (typeof value !== 'string' || !EMAIL.test(value)) return 'must be an email';
    return null;
  }
  if (constraint.format === 'uri') {
    if (typeof value !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i.test(value)) return 'must be a url';
    return null;
  }
  if (constraint.format === 'geometry') {
    const problem = geometryProblem(value);
    return problem === null ? null : 'must be a geometry (WKT or GeoJSON): ' + problem;
  }
  return null;
}

export interface Bounds {
  min: number | null;
  max: number | null;
  // A bound says which values are legal; the type says which of them fit.
  // `int(min: 1)` rejects 1.5 because an integer bound bounds integers, while
  // `number(min: 0.5)` keeps fractional values and only rejects the ones below.
  integer: boolean;
}

// Bounds are contract facts too: adopt keeps `minimum`/`maximum` from an
// OpenAPI document as `int(min:, max:)` or `number(min:, max:)`, so the schema
// and the runtime have to read the same two arguments. Only literal numbers
// count; anything else is A087 at check time.
export function boundsOf(mod: ModuleNode, type: TypeExpr, depth = 0): Bounds {
  const none: Bounds = { min: null, max: null, integer: false };
  if (depth > 8) return none;
  if (type.kind === 'optional') return boundsOf(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return none;
  if (type.name === 'int' || type.name === 'number' || type.name === 'float' || type.name === 'decimal') {
    let min: number | null = null;
    let max: number | null = null;
    for (const arg of type.args) {
      if (arg.value.kind !== 'literal' || typeof arg.value.value !== 'number') continue;
      if (arg.name === 'min') min = arg.value.value;
      if (arg.name === 'max') max = arg.value.value;
    }
    return { min, max, integer: type.name === 'int' };
  }
  const decl = mod.types.find((item) => item.name === type.name);
  if (!decl) return none;
  const inner = boundsOf(mod, decl.type, depth + 1);
  const target = finalBuiltinName(mod, type.name);
  if (target !== 'int' && target !== 'number' && target !== 'float' && target !== 'decimal') return inner;
  let min: number | null = null;
  let max: number | null = null;
  for (const arg of type.args) {
    if (arg.value.kind !== 'literal' || typeof arg.value.value !== 'number') continue;
    if (arg.name === 'min') min = arg.value.value;
    if (arg.name === 'max') max = arg.value.value;
  }
  return {
    min: narrower(inner.min, min, 'min'),
    max: narrower(inner.max, max, 'max'),
    integer: inner.integer,
  };
}

// A string bound is a length, not a numeric limit: `string(min: 3)` is
// minLength 3 in the schema and "at least three characters" at the boundary.
// Same arguments, same resolver, a different meaning.
export const NONE_LENGTHS: { min: number | null; max: number | null } = { min: null, max: null };

// A length argument is a number of characters, and the size units the schema
// publishes (`bytes(max: 8kb)`) mean the same number there: OpenAPI reads
// `8kb` as maxLength 8192, so a runtime that ignored the unit enforced nothing
// on a field the contract promised to bound.
export function lengthArg(value: { kind: string; value?: unknown; unit?: string }): number | null {
  if (value.kind === 'literal' && typeof value.value === 'number') return value.value;
  if (value.kind === 'duration' && typeof value.value === 'number' && typeof value.unit === 'string') {
    const table: Record<string, number> = { b: 1, kb: 1024, mb: 1024 * 1024, gb: 1024 * 1024 * 1024 };
    return value.value * (table[value.unit.toLowerCase()] ?? 1);
  }
  return null;
}

export function lengthBoundsOf(
  mod: ModuleNode,
  type: TypeExpr,
  depth = 0,
): { min: number | null; max: number | null } {
  if (depth > 8) return NONE_LENGTHS;
  if (type.kind === 'optional') return lengthBoundsOf(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return NONE_LENGTHS;
  if (type.name === 'string' || type.name === 'bytes') {
    let min: number | null = null;
    let max: number | null = null;
    for (const arg of type.args) {
      const size = lengthArg(arg.value);
      if (size === null) continue;
      if (arg.name === 'min') min = size;
      if (arg.name === 'max') max = size;
    }
    return { min, max };
  }
  const decl = mod.types.find((item) => item.name === type.name);
  if (!decl) return NONE_LENGTHS;
  const inner = lengthBoundsOf(mod, decl.type, depth + 1);
  const target = finalBuiltinName(mod, type.name);
  if (target !== 'string' && target !== 'bytes') return inner;
  let min: number | null = null;
  let max: number | null = null;
  for (const arg of type.args) {
    const size = lengthArg(arg.value);
    if (size === null) continue;
    if (arg.name === 'min') min = size;
    if (arg.name === 'max') max = size;
  }
  return {
    min: narrower(inner.min, min, 'min'),
    max: narrower(inner.max, max, 'max'),
  };
}

// A length bound names a unit as well as a number: `string(max: 3)` counts
// characters, while `bytes(max: 2kb)` counts the bytes the value occupies. A
// Cyrillic string of 2048 characters is 4096 bytes, so counting code points on
// a bytes field enforced half of what the declaration promised. The unit is
// resolved through aliases, exactly like the bound itself.
export function lengthUnitOf(mod: ModuleNode, type: TypeExpr, depth = 0): 'bytes' | 'characters' {
  if (depth > 8) return 'characters';
  if (type.kind === 'optional') return lengthUnitOf(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return 'characters';
  if (type.name === 'bytes') return 'bytes';
  const decl = mod.types.find((item) => item.name === type.name);
  return decl ? lengthUnitOf(mod, decl.type, depth + 1) : 'characters';
}

// A one-line note for the bounds a contract carries, for the emitters that
// have no keyword to put them in: GraphQL and proto cannot spell maxLength on
// a field, so the generated text says it beside the field instead of dropping
// the refinement the OpenAPI document and the runtime already enforce.
export function boundsNote(mod: ModuleNode, type: TypeExpr): string | null {
  const lengths = lengthBoundsOf(mod, type);
  const numeric = boundsOf(mod, type);
  // A bytes bound is a byte count, and the note is the only place GraphQL and
  // proto carry it: calling it "characters" named a unit the runtime never
  // measured, so a 2048-byte ceiling looked like 2048 letters.
  const unit = lengthUnitOf(mod, type);
  const parts: string[] = [];
  if (lengths.min !== null && lengths.max !== null) parts.push(lengths.min + '..' + lengths.max + ' ' + unit);
  else if (lengths.max !== null) parts.push('up to ' + lengths.max + ' ' + unit);
  else if (lengths.min !== null) parts.push('at least ' + lengths.min + ' ' + unit);
  if (numeric.min !== null && numeric.max !== null) parts.push(numeric.min + '..' + numeric.max);
  else if (numeric.max !== null) parts.push('at most ' + numeric.max);
  else if (numeric.min !== null) parts.push('at least ' + numeric.min);
  return parts.length === 0 ? null : parts.join(', ');
}

export function paramConstraint(mod: ModuleNode, param: Param): Constraint {
  return constraintOf(mod, param.type);
}

// Per-operation table for the generated service: only constrained parameters
// are listed, so an unconstrained service pays nothing at runtime.
export function constraintTable(
  mod: ModuleNode,
  params: Param[],
): Record<string, { format?: Format; enum?: string[]; min?: number; max?: number; integer?: boolean; minLength?: number; maxLength?: number; unit?: 'bytes' }> {
  const table: Record<string, { format?: Format; enum?: string[]; min?: number; max?: number; integer?: boolean; minLength?: number; maxLength?: number; unit?: 'bytes' }> = {};
  for (const param of params) {
    const constraint = paramConstraint(mod, param);
    if (constraint.format) table[param.name] = { format: constraint.format };
    else if (constraint.enumValues) table[param.name] = { enum: constraint.enumValues };
    const bounds = boundsOf(mod, param.type);
    if (bounds.min !== null || bounds.max !== null) {
      table[param.name] = {
        ...(table[param.name] ?? {}),
        ...(bounds.integer ? { integer: true } : {}),
        ...(bounds.min !== null ? { min: bounds.min } : {}),
        ...(bounds.max !== null ? { max: bounds.max } : {}),
      };
    }
    const lengths = lengthBoundsOf(mod, param.type);
    if (lengths.min !== null || lengths.max !== null) {
      table[param.name] = {
        ...(table[param.name] ?? {}),
        ...(lengths.min !== null ? { minLength: lengths.min } : {}),
        ...(lengths.max !== null ? { maxLength: lengths.max } : {}),
        ...(lengthUnitOf(mod, param.type) === 'bytes' ? { unit: 'bytes' as const } : {}),
      };
    }
  }
  return table;
}
