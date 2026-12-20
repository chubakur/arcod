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
}

export function guardContext(svc: ServiceNode, op: OpNode, post: boolean): GuardContext {
  const storageAliases = new Set(
    svc.uses
      .filter((use) => use.capability === 'kv' || use.capability.endsWith('.kv')
        || use.capability === 'sql' || use.capability.endsWith('.sql'))
      .map((use) => use.alias),
  );
  return { params: new Set(op.params.map((param) => param.name)), result: post, storageAliases };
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
