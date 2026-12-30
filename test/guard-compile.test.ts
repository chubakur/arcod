// compileGuard/compileGuardPython/compileGuardGo are the predicate compiler
// behind pre:/post: runtime guards (B394). The service tests in
// contract-runtime-guards.test.ts drive a few predicates end to end; these
// unit tests cover the rest of the expression subset and every refusal so an
// unsupported construct fails at check time instead of compiling badly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { compileGuard, compileGuardGo, compileGuardPython, guardContext, type GuardContext } from '../src/emit/guard.ts';
import type { Expr, OpNode, ServiceNode } from '../src/ast.ts';

function moduleWith(predicate: string, kind: 'pre' | 'post' = 'pre'): { svc: ServiceNode; op: OpNode; expr: Expr } {
  const src = [
    'module guards @0.1.0 {}',
    'type Receipt = { id: string }',
    'error Invalid',
    'service S : http {',
    '  uses store: kv',
    '  uses db: sql',
    '  contract {',
    '    public op run(amount: int, id: string, ok: bool, tags: list<string>) -> Receipt {',
    '      route: "POST /v1/run"',
    '      errors: Invalid',
    '      ' + kind + ': ' + predicate,
    '    }',
    '  }',
    '}',
  ].join('\n');
  const mod = parse(src, 'main.arc');
  const svc = mod.services[0];
  const op = svc.contract[0];
  assert.ok(op.kind === 'op');
  const clause = op.clauses.find((item) => item.kind === kind);
  assert.ok(clause && clause.kind === kind, 'the clause parsed: ' + predicate);
  return { svc, op, expr: clause.expr };
}

function ctxOf(predicate: string, kind: 'pre' | 'post' = 'pre'): { ctx: GuardContext; expr: Expr } {
  const { svc, op, expr } = moduleWith(predicate, kind);
  return { ctx: guardContext(svc, op, kind === 'post'), expr };
}

const syntheticCtx: GuardContext = {
  params: new Set(['tags', 'id', 'x', 'store', 'db']),
  result: true,
  storageAliases: new Set(['store', 'db']),
  storageKinds: new Map([['store', 'kv'], ['db', 'sql']]),
};

function asExpr(value: unknown): Expr {
  return value as Expr;
}

test('the three compilers translate logic, arithmetic, lists and storage calls', () => {
  const combos: Array<[string, 'pre' | 'post', string, string, string]> = [
    ['amount > 0 && amount < 10', 'pre',
      '((input.amount > 0) && (input.amount < 10))',
      '((values.get("amount") > 0) and (values.get("amount") < 10))',
      '(gTruth(gCmp(">", in["amount"], 0)) && gTruth(gCmp("<", in["amount"], 10)))'],
    ['!ok', 'pre', '(!(input.ok))', '(not values.get("ok"))', '(!gTruth(in["ok"]))'],
    ['-amount < 0', 'pre', '((-(input.amount)) < 0)', '((-values.get("amount")) < 0)', 'gCmp("<", gNeg(in["amount"]), 0)'],
    ['tags[0] == "a"', 'pre', '((input.tags)[0] === "a")', '((values.get("tags"))[0] == "a")', 'gEq(gIndex(in["tags"], 0), "a")'],
    ['tags in ["a", "b"]', 'pre', '(["a", "b"]).includes(input.tags)', '(values.get("tags") in ["a", "b"])', 'gIn(in["tags"], []any{"a", "b"})'],
    ['store.has(id)', 'pre', '(await io.has(input.id))', 'IO.has(values.get("id"))', 'gKVHas(io, in["id"])'],
    ['db.has(id)', 'pre', '(await io.has(input.id))', 'IO.has(values.get("id"))', 'gSQLHas(io, in["id"])'],
    ['amount + 1 == 2', 'pre', '((input.amount + 1) === 2)', '((values.get("amount") + 1) == 2)', 'gEq(gMath("+", in["amount"], 1), 2)'],
    ['amount != 7', 'pre', '(input.amount !== 7)', '(values.get("amount") != 7)', '(!gEq(in["amount"], 7))'],
    ['null == null', 'pre', '(null === null)', '(None == None)', 'gEq(nil, nil)'],
    ['true', 'pre', 'true', 'True', 'true'],
    ['result.id != null', 'post', '((result).id !== null)', '(_gfield(result, "id") != None)', '(!gEq(gField(result, "id"), nil))'],
  ];
  for (const [predicate, kind, js, py, go] of combos) {
    const { ctx, expr } = ctxOf(predicate, kind);
    assert.deepEqual(compileGuard(expr, ctx), { ok: true, code: js }, 'js: ' + predicate);
    assert.deepEqual(compileGuardPython(expr, ctx), { ok: true, code: py }, 'python: ' + predicate);
    assert.deepEqual(compileGuardGo(expr, ctx), { ok: true, code: go }, 'go: ' + predicate);
  }
});

test('a storage call maps the python delete spelling and both go storage kinds', () => {
  const del = moduleWith('store.del(id)').expr;
  assert.deepEqual(compileGuardPython(del, syntheticCtx), { ok: true, code: 'IO.delete(values.get("id"))' });
  const sqlGet = moduleWith('db.get(id)').expr;
  assert.deepEqual(compileGuardGo(sqlGet, syntheticCtx), { ok: true, code: 'gSQLGet(io, in["id"])' });
  const sqlHas = moduleWith('db.has(id)').expr;
  assert.deepEqual(compileGuardGo(sqlHas, syntheticCtx), { ok: true, code: 'gSQLHas(io, in["id"])' });
});

test('index access refuses a bad object, a bad index and a missing index in all three flavours', () => {
  const tags = asExpr({ kind: 'ident', name: 'tags' });
  const missing = asExpr({ kind: 'ident', name: 'missing' });
  const zero = asExpr({ kind: 'literal', value: 0 });
  const indexCall = (object: Expr, args: Expr[]): Expr => asExpr({
    kind: 'call',
    callee: { kind: 'member', object, property: '[]' },
    args: args.map((value) => ({ value })),
  });
  const cases: Array<[Expr, RegExp]> = [
    [indexCall(missing, [zero]), /unknown name missing/],
    [indexCall(tags, [missing]), /unknown name missing/],
    [indexCall(tags, []), /index access without an index/],
  ];
  for (const [expr, pattern] of cases) {
    for (const compiled of [
      compileGuard(expr, syntheticCtx),
      compileGuardPython(expr, syntheticCtx),
      compileGuardGo(expr, syntheticCtx),
    ]) {
      assert.equal(compiled.ok, false);
      if (!compiled.ok) assert.match(compiled.error, pattern);
    }
  }
});

test('every compiler refuses the predicates check rejects (A150)', () => {
  const refused: Array<[string, 'pre' | 'post', RegExp]> = [
    ['result != null', 'pre', /result is only available in a post condition/],
    ['missing > 0', 'pre', /unknown name missing/],
    ['len(amount) > 0', 'pre', /calls are not evaluated/],
    ['store.nope(id)', 'pre', /has no direct runtime guard binding/],
    ['store.has(key: id)', 'pre', /named argument key is not supported/],
  ];
  for (const [predicate, kind, pattern] of refused) {
    const { ctx, expr } = ctxOf(predicate, kind);
    for (const compiled of [
      compileGuard(expr, ctx),
      compileGuardPython(expr, ctx),
      compileGuardGo(expr, ctx),
    ]) {
      assert.equal(compiled.ok, false, 'refused: ' + predicate);
      if (!compiled.ok) assert.match(compiled.error, pattern, predicate);
    }
  }
  const badObject = asExpr({ kind: 'member', object: { kind: 'ident', name: 'missing' }, property: 'x' });
  assert.equal(compileGuard(badObject, syntheticCtx).ok, false);
  assert.equal(compileGuardPython(badObject, syntheticCtx).ok, false);
  assert.equal(compileGuardGo(badObject, syntheticCtx).ok, false);
});

test('Go refuses an unsupported storage helper or arity; all refuse odd expression kinds', () => {
  const scan = moduleWith('store.scan(id)').expr;
  assert.deepEqual(compileGuardGo(scan, syntheticCtx), {
    ok: false, error: 'storage call store.scan has no direct runtime guard binding in Go',
  });
  const twoArgs = moduleWith('store.has(id)').expr;
  const withTwo = asExpr({
    kind: 'call',
    callee: asExpr({ kind: 'member', property: 'has', object: { kind: 'ident', name: 'store' } }),
    args: [{ value: { kind: 'ident', name: 'id' } }, { value: { kind: 'literal', value: 1 } }],
  });
  assert.deepEqual(compileGuardGo(withTwo, syntheticCtx), {
    ok: false, error: 'storage call store.has expects one argument in a Go guard',
  });
  assert.equal(compileGuard(asExpr({ kind: 'call', callee: asExpr({ kind: 'member', property: '[]', object: { kind: 'ident', name: 'tags' } }), args: [] }), syntheticCtx).ok, false);
  const special = compileGuard(asExpr({ kind: 'member', object: { kind: 'ident', name: 'result' }, property: 'a-b' }), syntheticCtx);
  assert.deepEqual(special, { ok: true, code: '(result)["a-b"]' });
  for (const odd of [
    { kind: 'is', name: 'Invalid' },
    { kind: 'record', fields: [] },
    { kind: 'duration', value: 5, unit: 's' },
    { kind: 'unary', op: '~', operand: { kind: 'ident', name: 'x' } },
    { kind: 'binary', op: '**', left: { kind: 'ident', name: 'x' }, right: { kind: 'literal', value: 2 } },
    { kind: 'weird' },
  ]) {
    assert.equal(compileGuard(asExpr(odd), syntheticCtx).ok, false, 'js odd: ' + odd.kind);
    assert.equal(compileGuardPython(asExpr(odd), syntheticCtx).ok, false, 'py odd: ' + odd.kind);
    assert.equal(compileGuardGo(asExpr(odd), syntheticCtx).ok, false, 'go odd: ' + odd.kind);
  }
  assert.ok(twoArgs);
});
