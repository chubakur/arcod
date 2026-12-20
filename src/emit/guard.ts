// Runtime guards for `pre:`/`post:` contract clauses (B394).
//
// A predicate that only reaches the prompt is a comment: the generated service
// has to evaluate it before the body (pre) and on the result (post). The
// compiler turns the contract expression into a host-language expression for
// the subset every runtime can evaluate without guessing: literals, the
// operation's parameters, `result` in post, member access, arithmetic,
// comparisons, logic, lists for `in`, and storage capability calls
// (`store.has(id)`) that map one-to-one onto the io adapter. Everything else
// is reported by check (A150) instead of quietly staying declarative.
import type { Expr, OpNode, ServiceNode } from '../ast.ts';

// The storage capability methods the emitted io adapter answers directly:
// kv and sql share this surface (get/set/has/del/seen/takeIf/scan for both,
// the entity calls for sql). A call to any other capability would need the
// prefixed adapter name, which lives in the emitter, not in a predicate.
const STORAGE_GUARD_METHODS = new Set([
  'get', 'set', 'del', 'has', 'seen', 'takeIf', 'scan', 'counter', 'claim', 'release',
  'insert', 'fetch', 'update', 'updateWhere', 'remove', 'find', 'count', 'aggregate', 'incr',
]);

export interface GuardContext {
  params: Set<string>;
  // `result` exists only in a postcondition: a precondition runs before a
  // result and a predicate that names it would read undefined.
  result: boolean;
  // Aliases whose methods the runtime io adapter answers by the same name.
  storageAliases: Set<string>;
  // Which adapter each alias belongs to: kv (io.KV) or sql (io.StoreX).
  storageKinds: Map<string, 'kv' | 'sql'>;
}

export function guardContext(svc: ServiceNode, op: OpNode, post: boolean): GuardContext {
  const storageAliases = new Set(
    svc.uses
      .filter((use) => use.capability === 'kv' || use.capability.endsWith('.kv')
        || use.capability === 'sql' || use.capability.endsWith('.sql'))
      .map((use) => use.alias),
  );
  const storageKinds = new Map<string, 'kv' | 'sql'>();
  for (const use of svc.uses) {
    if (storageAliases.has(use.alias)) {
      storageKinds.set(use.alias, use.capability === 'sql' || use.capability.endsWith('.sql') ? 'sql' : 'kv');
    }
  }
  return { params: new Set(op.params.map((param) => param.name)), result: post, storageAliases, storageKinds };
}

export type GuardCompile = { ok: true; code: string } | { ok: false; error: string };

function fail(error: string): GuardCompile {
  return { ok: false, error };
}

function property(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? '.' + name : '[' + JSON.stringify(name) + ']';
}

export function compileGuard(expr: Expr, ctx: GuardContext): GuardCompile {
  switch (expr.kind) {
    case 'literal':
      return { ok: true, code: JSON.stringify(expr.value) };
    case 'ident': {
      if (expr.name === 'result') {
        return ctx.result
          ? { ok: true, code: 'result' }
          : fail('result is only available in a post condition; a pre condition sees the parameters');
      }
      if (ctx.params.has(expr.name)) return { ok: true, code: 'input' + property(expr.name) };
      const known = [...ctx.params].sort().join(', ') || 'none';
      return fail('unknown name ' + expr.name + ' (parameters: ' + known + (ctx.result ? ', result' : '') + ')');
    }
    case 'member': {
      const object = compileGuard(expr.object, ctx);
      if (!object.ok) return object;
      return { ok: true, code: '(' + object.code + ')' + property(expr.property) };
    }
    case 'call': {
      const callee = expr.callee;
      // a[0] parses as a call of member "[]": index access, not a call.
      if (callee.kind === 'member' && callee.property === '[]') {
        const object = compileGuard(callee.object, ctx);
        if (!object.ok) return object;
        const index = expr.args[0];
        if (!index) return fail('index access without an index');
        const compiled = compileGuard(index.value, ctx);
        if (!compiled.ok) return compiled;
        return { ok: true, code: '(' + object.code + ')[' + compiled.code + ']' };
      }
      if (callee.kind === 'member' && callee.object.kind === 'ident' && ctx.storageAliases.has(callee.object.name)) {
        const alias = callee.object.name;
        if (!STORAGE_GUARD_METHODS.has(callee.property)) {
          return fail('storage call ' + alias + '.' + callee.property + ' has no direct runtime guard binding');
        }
        const args: string[] = [];
        for (const arg of expr.args) {
          if (arg.name) return fail('named argument ' + arg.name + ' is not supported in a guard call');
          const compiled = compileGuard(arg.value, ctx);
          if (!compiled.ok) return compiled;
          args.push(compiled.code);
        }
        // The guard function is async, so await is valid here and nowhere else.
        return { ok: true, code: '(await io' + property(callee.property) + '(' + args.join(', ') + '))' };
      }
      return fail('calls are not evaluated by runtime guards; only storage calls (' + [...ctx.storageAliases].sort().join(', ') + ') are');
    }
    case 'unary': {
      if (expr.op !== '!' && expr.op !== '-') return fail('unary operator ' + expr.op + ' is not supported');
      const operand = compileGuard(expr.operand, ctx);
      if (!operand.ok) return operand;
      return { ok: true, code: '(' + expr.op + '(' + operand.code + '))' };
    }
    case 'binary': {
      const left = compileGuard(expr.left, ctx);
      if (!left.ok) return left;
      const right = compileGuard(expr.right, ctx);
      if (!right.ok) return right;
      const op = expr.op === '==' ? '===' : expr.op === '!=' ? '!==' : expr.op;
      if (op === 'in') return { ok: true, code: '(' + right.code + ').includes(' + left.code + ')' };
      if (!['===', '!==', '<', '>', '<=', '>=', '&&', '||', '+', '-', '*', '/', '%'].includes(op)) {
        return fail('operator ' + expr.op + ' is not supported');
      }
      return { ok: true, code: '(' + left.code + ' ' + op + ' ' + right.code + ')' };
    }
    case 'list': {
      const items: string[] = [];
      for (const item of expr.items) {
        const compiled = compileGuard(item, ctx);
        if (!compiled.ok) return compiled;
        items.push(compiled.code);
      }
      return { ok: true, code: '[' + items.join(', ') + ']' };
    }
    case 'is':
      return fail('`is` names an error and is not a boolean guard; use ==');
    case 'record':
      return fail('record literals are not evaluated in guards');
    case 'duration':
      return fail('duration literals are not evaluated in guards');
    default:
      return fail('unsupported expression');
  }
}

// Python flavour of the same predicate. The Python kit's io methods are sync
// and most storage names match the contract (del is spelled delete).
const PYTHON_STORAGE_METHODS: Record<string, string> = {
  get: 'get', set: 'set', del: 'delete', has: 'has', seen: 'seen', takeIf: 'takeIf',
  scan: 'scan', counter: 'counter', claim: 'claim', release: 'release', insert: 'insert',
  fetch: 'fetch', update: 'update', updateWhere: 'updateWhere', remove: 'remove',
  find: 'find', count: 'count', aggregate: 'aggregate', incr: 'incr',
};

function pyLiteral(value: string | number | boolean | null): string {
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

export function compileGuardPython(expr: Expr, ctx: GuardContext): GuardCompile {
  switch (expr.kind) {
    case 'literal':
      return { ok: true, code: pyLiteral(expr.value) };
    case 'ident': {
      if (expr.name === 'result') {
        return ctx.result ? { ok: true, code: 'result' } : fail('result is only available in a post condition');
      }
      if (ctx.params.has(expr.name)) return { ok: true, code: 'values.get(' + JSON.stringify(expr.name) + ')' };
      const known = [...ctx.params].sort().join(', ') || 'none';
      return fail('unknown name ' + expr.name + ' (parameters: ' + known + (ctx.result ? ', result' : '') + ')');
    }
    case 'member': {
      const object = compileGuardPython(expr.object, ctx);
      if (!object.ok) return object;
      return { ok: true, code: '_gfield(' + object.code + ', ' + JSON.stringify(expr.property) + ')' };
    }
    case 'call': {
      const callee = expr.callee;
      if (callee.kind === 'member' && callee.property === '[]') {
        const object = compileGuardPython(callee.object, ctx);
        if (!object.ok) return object;
        const index = expr.args[0];
        if (!index) return fail('index access without an index');
        const compiled = compileGuardPython(index.value, ctx);
        if (!compiled.ok) return compiled;
        return { ok: true, code: '(' + object.code + ')[' + compiled.code + ']' };
      }
      if (callee.kind === 'member' && callee.object.kind === 'ident' && ctx.storageAliases.has(callee.object.name)) {
        const method = PYTHON_STORAGE_METHODS[callee.property];
        if (!method) return fail('storage call ' + callee.object.name + '.' + callee.property + ' has no direct runtime guard binding');
        const args: string[] = [];
        for (const arg of expr.args) {
          if (arg.name) return fail('named argument ' + arg.name + ' is not supported in a guard call');
          const compiled = compileGuardPython(arg.value, ctx);
          if (!compiled.ok) return compiled;
          args.push(compiled.code);
        }
        return { ok: true, code: 'IO.' + method + '(' + args.join(', ') + ')' };
      }
      return fail('calls are not evaluated by runtime guards; only storage calls (' + [...ctx.storageAliases].sort().join(', ') + ') are');
    }
    case 'unary': {
      if (expr.op !== '!' && expr.op !== '-') return fail('unary operator ' + expr.op + ' is not supported');
      const operand = compileGuardPython(expr.operand, ctx);
      if (!operand.ok) return operand;
      return { ok: true, code: expr.op === '!' ? '(not ' + operand.code + ')' : '(-' + operand.code + ')' };
    }
    case 'binary': {
      const left = compileGuardPython(expr.left, ctx);
      if (!left.ok) return left;
      const right = compileGuardPython(expr.right, ctx);
      if (!right.ok) return right;
      if (expr.op === '&&') return { ok: true, code: '(' + left.code + ' and ' + right.code + ')' };
      if (expr.op === '||') return { ok: true, code: '(' + left.code + ' or ' + right.code + ')' };
      if (expr.op === 'in') return { ok: true, code: '(' + left.code + ' in ' + right.code + ')' };
      const op = expr.op === '==' ? '==' : expr.op === '!=' ? '!=' : expr.op;
      if (!['==', '!=', '<', '>', '<=', '>=', '+', '-', '*', '/', '%'].includes(op)) {
        return fail('operator ' + expr.op + ' is not supported');
      }
      return { ok: true, code: '(' + left.code + ' ' + op + ' ' + right.code + ')' };
    }
    case 'list': {
      const items: string[] = [];
      for (const item of expr.items) {
        const compiled = compileGuardPython(item, ctx);
        if (!compiled.ok) return compiled;
        items.push(compiled.code);
      }
      return { ok: true, code: '[' + items.join(', ') + ']' };
    }
    case 'is':
      return fail('`is` names an error and is not a boolean guard; use ==');
    case 'record':
      return fail('record literals are not evaluated in guards');
    case 'duration':
      return fail('duration literals are not evaluated in guards');
    default:
      return fail('unsupported expression');
  }
}

// Go flavour: predicates over `any` boxes, evaluated by g* helpers emitted
// with the service. kv calls go through io.KV (Has/Get/GetValue/Counter), sql
// through io.StoreHas/io.StoreGet; any other method has no binding and the
// predicate stays uncompiled.
const KV_GUARD_HELPERS: Record<string, string> = {
  has: 'gKVHas', get: 'gKVGet', counter: 'gKVCounter',
};
const SQL_GUARD_HELPERS: Record<string, string> = {
  has: 'gSQLHas', get: 'gSQLGet',
};
export function compileGuardGo(expr: Expr, ctx: GuardContext): GuardCompile {
  const bin = (left: string, right: string, op: string): string => {
    if (op === '&&') return '(gTruth(' + left + ') && gTruth(' + right + '))';
    if (op === '||') return '(gTruth(' + left + ') || gTruth(' + right + '))';
    if (op === '==') return 'gEq(' + left + ', ' + right + ')';
    if (op === '!=') return '(!gEq(' + left + ', ' + right + '))';
    if (op === 'in') return 'gIn(' + left + ', ' + right + ')';
    if (op === '<' || op === '>' || op === '<=' || op === '>=') return 'gCmp(' + JSON.stringify(op) + ', ' + left + ', ' + right + ')';
    if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') return 'gMath(' + JSON.stringify(op) + ', ' + left + ', ' + right + ')';
    return '';
  };
  switch (expr.kind) {
    case 'literal':
      return { ok: true, code: expr.value === null ? 'nil' : JSON.stringify(expr.value) };
    case 'ident': {
      if (expr.name === 'result') return ctx.result ? { ok: true, code: 'result' } : fail('result is only available in a post condition');
      if (ctx.params.has(expr.name)) return { ok: true, code: 'in[' + JSON.stringify(expr.name) + ']' };
      const known = [...ctx.params].sort().join(', ') || 'none';
      return fail('unknown name ' + expr.name + ' (parameters: ' + known + (ctx.result ? ', result' : '') + ')');
    }
    case 'member': {
      const object = compileGuardGo(expr.object, ctx);
      if (!object.ok) return object;
      return { ok: true, code: 'gField(' + object.code + ', ' + JSON.stringify(expr.property) + ')' };
    }
    case 'call': {
      const callee = expr.callee;
      if (callee.kind === 'member' && callee.property === '[]') {
        const object = compileGuardGo(callee.object, ctx);
        if (!object.ok) return object;
        const index = expr.args[0];
        if (!index) return fail('index access without an index');
        const compiled = compileGuardGo(index.value, ctx);
        if (!compiled.ok) return compiled;
        return { ok: true, code: 'gIndex(' + object.code + ', ' + compiled.code + ')' };
      }
      // Storage capability calls map onto the Go IO facade: kv answers
      // through io.KV (Has/Get/GetValue/Counter), sql through io.StoreX.
      if (callee.kind === 'member' && callee.object.kind === 'ident' && ctx.storageAliases.has(callee.object.name)) {
        const kind = ctx.storageKinds.get(callee.object.name) ?? 'kv';
        const method = callee.property;
        const args: string[] = [];
        for (const arg of expr.args) {
          if (arg.name) return fail('named argument ' + arg.name + ' is not supported in a guard call');
          const compiled = compileGuardGo(arg.value, ctx);
          if (!compiled.ok) return compiled;
          args.push(compiled.code);
        }
        const helper = kind === 'sql' ? SQL_GUARD_HELPERS[method] : KV_GUARD_HELPERS[method];
        if (!helper) return fail('storage call ' + callee.object.name + '.' + method + ' has no direct runtime guard binding in Go');
        if (args.length !== 1) return fail('storage call ' + callee.object.name + '.' + method + ' expects one argument in a Go guard');
        return { ok: true, code: helper + '(io, ' + args[0] + ')' };
      }
      return fail('calls are not evaluated by the Go runtime guard yet');
    }
    case 'unary': {
      if (expr.op !== '!' && expr.op !== '-') return fail('unary operator ' + expr.op + ' is not supported');
      const operand = compileGuardGo(expr.operand, ctx);
      if (!operand.ok) return operand;
      return { ok: true, code: expr.op === '!' ? '(!gTruth(' + operand.code + '))' : 'gNeg(' + operand.code + ')' };
    }
    case 'binary': {
      const left = compileGuardGo(expr.left, ctx);
      if (!left.ok) return left;
      const right = compileGuardGo(expr.right, ctx);
      if (!right.ok) return right;
      const code = bin(left.code, right.code, expr.op);
      return code ? { ok: true, code } : fail('operator ' + expr.op + ' is not supported');
    }
    case 'list': {
      const items: string[] = [];
      for (const item of expr.items) {
        const compiled = compileGuardGo(item, ctx);
        if (!compiled.ok) return compiled;
        items.push(compiled.code);
      }
      return { ok: true, code: '[]any{' + items.join(', ') + '}' };
    }
    case 'is':
      return fail('`is` names an error and is not a boolean guard; use ==');
    case 'record':
      return fail('record literals are not evaluated in guards');
    case 'duration':
      return fail('duration literals are not evaluated in guards');
    default:
      return fail('unsupported expression');
  }
}
