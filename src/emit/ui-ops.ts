// The HTTP shape of a public operation as the generated pages see it. Shared
// by the forms page and the component page emitters, so both send requests the
// same way and both render a field from the same contract facts.
import type { ModuleNode, OpNode, Param, TypeExpr } from '../ast.ts';
import { boundsOf, constraintOf } from '../constraints.ts';

export interface UiParam {
  name: string;
  kind: 'text' | 'textarea' | 'number' | 'bool' | 'json' | 'select';
  where: 'path' | 'query' | 'body';
  optional: boolean;
  max: number | null;
  min: number | null;
  // A decimal is a number the API accepts; only int refuses a fraction.
  integer: boolean;
  options: string[];
  format: 'email' | 'uri' | null;
}

export interface UiOp {
  name: string;
  method: string;
  path: string;
  params: UiParam[];
  returns: string;
}

function expand(mod: ModuleNode, type: TypeExpr, depth = 0): TypeExpr {
  if (type.kind !== 'named') return type;
  const decl = mod.types.find((item) => item.name === type.name);
  if (!decl || depth > 8) return type;
  return expand(mod, decl.type, depth + 1);
}

function numberValue(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const expr = value as { kind?: string; value?: unknown; unit?: string };
  if (expr.kind === 'literal' && typeof expr.value === 'number') return expr.value;
  if (expr.kind === 'duration' && typeof expr.value === 'number') {
    const unit = (expr.unit ?? '').toLowerCase();
    if (unit === 'kb') return expr.value * 1024;
    if (unit === 'mb') return expr.value * 1024 * 1024;
    if (unit === 'gb') return expr.value * 1024 * 1024 * 1024;
    return expr.value;
  }
  return null;
}

function maxOf(type: TypeExpr): number | null {
  if (type.kind !== 'named') return null;
  const arg = type.args.find((item) => item.name === 'max');
  return arg ? numberValue(arg.value) : null;
}

export function uiParam(mod: ModuleNode, param: Param, where: 'path' | 'query' | 'body'): UiParam {
  const resolved = expand(mod, param.type);
  const optional = param.type.kind === 'optional' || resolved.kind === 'optional';
  let kind: UiParam['kind'] = 'text';
  let max: number | null = null;
  // The constraint resolver is the same one OpenAPI and the service boundary
  // read, so the dropdown cannot drift from what the API accepts.
  const constraint = constraintOf(mod, param.type);
  const enumValues = constraint.enumValues;
  const options = enumValues ? enumValues.slice() : [];
  // A geometry has no HTML input type: the form shows it as a text field and
  // the server refuses what is not WKT or GeoJSON (B277).
  const format = constraint.format === 'geometry' ? null : constraint.format;
  const bounds = boundsOf(mod, param.type);
  let min: number | null = null;
  let integer = false;

  if (options.length > 0) {
    kind = 'select';
  } else if (resolved.kind === 'record') {
    kind = 'json';
  } else if (resolved.kind === 'named') {
    if (resolved.name === 'list' || resolved.name === 'map' || resolved.name === 'json') kind = 'json';
    else if (resolved.name === 'bool') kind = 'bool';
    // decimal is a JSON number with a fractional part: OpenAPI publishes it as
    // type: number, and the runtime parses it as a number. Leaving it out of
    // this branch made it a text field that sent a quoted string where the
    // contract says number.
    else if (resolved.name === 'int' || resolved.name === 'float' || resolved.name === 'number' || resolved.name === 'decimal') {
      kind = 'number';
      min = bounds.min;
      max = bounds.max;
      integer = bounds.integer;
    }
    else if (resolved.name === 'bytes' || resolved.name === 'string') {
      // Both refinements carry a character limit; only bytes is large enough
      // to need a textarea, a string limit is a plain maxlength attribute.
      max = maxOf(resolved);
      kind = resolved.name === 'bytes' && max !== null && max > 512 ? 'textarea' : 'text';
    }
  }

  return { name: param.name, kind, where, optional, max, min, integer, options, format };
}

export function routeOfOp(op: OpNode): { method: string; path: string } {
  const clause = op.clauses.find((item) => item.kind === 'route');
  const value = clause && clause.kind === 'route' ? clause.value : op.name;
  const [method, path] = value.split(/\s+/);
  return { method: (method || 'GET').toUpperCase(), path: path || '/' };
}

export function describeOp(mod: ModuleNode, op: OpNode): UiOp {
  const route = routeOfOp(op);
  const segments = route.path.split('/');
  const pathNames = segments.filter((item) => item.startsWith(':')).map((item) => item.slice(1));
  // HEAD is body-less too: its parameters belong in the query string.
  const readsQuery = route.method === 'GET' || route.method === 'DELETE' || route.method === 'HEAD';
  const params = op.params.map((param) => {
    const where = pathNames.includes(param.name) ? 'path' : readsQuery ? 'query' : 'body';
    return uiParam(mod, param, where);
  });
  const returns = op.returns ? op.returns.kind : 'void';
  return { name: op.name, method: route.method, path: route.path, params, returns };
}
