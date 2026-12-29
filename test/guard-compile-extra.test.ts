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

test('guard compilers translate ||, comparisons, math and modulo', () => {
  const combos: Array<[string, string, string, string]> = [
    ['amount > 0 || ok', '((input.amount > 0) || input.ok)', '((values.get("amount") > 0) or values.get("ok"))', '(gTruth(gCmp(">", in["amount"], 0)) || gTruth(in["ok"]))'],
    ['amount >= 1', '(input.amount >= 1)', '(values.get("amount") >= 1)', 'gCmp(">=", in["amount"], 1)'],
    ['amount < 5', '(input.amount < 5)', '(values.get("amount") < 5)', 'gCmp("<", in["amount"], 5)'],
    ['amount <= 5', '(input.amount <= 5)', '(values.get("amount") <= 5)', 'gCmp("<=", in["amount"], 5)'],
    ['amount * 2 > 1', '((input.amount * 2) > 1)', '((values.get("amount") * 2) > 1)', 'gCmp(">", gMath("*", in["amount"], 2), 1)'],
    ['amount / 2 > 1', '((input.amount / 2) > 1)', '((values.get("amount") / 2) > 1)', 'gCmp(">", gMath("/", in["amount"], 2), 1)'],
    ['amount % 2 == 0', '((input.amount % 2) === 0)', '((values.get("amount") % 2) == 0)', 'gEq(gMath("%", in["amount"], 2), 0)'],
    ['amount - 1 == 0', '((input.amount - 1) === 0)', '((values.get("amount") - 1) == 0)', 'gEq(gMath("-", in["amount"], 1), 0)'],
  ];
  for (const [predicate, js, py, go] of combos) {
    const { ctx, expr } = ctxOf(predicate);
    assert.deepEqual(compileGuard(expr, ctx), { ok: true, code: js }, 'js: ' + predicate);
    assert.deepEqual(compileGuardPython(expr, ctx), { ok: true, code: py }, 'py: ' + predicate);
    assert.deepEqual(compileGuardGo(expr, ctx), { ok: true, code: go }, 'go: ' + predicate);
  }
});

test('a guard inside a list or nested call propagates the inner refusal', () => {
  for (const predicate of ['tags in [amount, missing]', 'store.has(missing)', 'tags[missing] == "a"']) {
    const { ctx, expr } = ctxOf(predicate);
    for (const compiled of [compileGuard(expr, ctx), compileGuardPython(expr, ctx), compileGuardGo(expr, ctx)]) {
      assert.equal(compiled.ok, false, predicate);
      if (!compiled.ok) assert.match(compiled.error, /unknown name missing/);
    }
  }
});

test('guardContext keeps only kv and sql aliases as storage', () => {
  const src = [
    'module guards @0.1.0 {}',
    'type Receipt = { id: string }',
    'service S : http {',
    '  uses store: kv',
    '  uses db: sql',
    '  uses files: blob',
    '  uses mq: queue',
    '  contract {',
    '    public op run(id: string) -> Receipt {',
    '      route: "POST /v1/run"',
    '      pre: id != null',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const mod = parse(src, 'main.arc');
  const svc = mod.services[0];
  const op = svc.contract[0];
  assert.ok(op.kind === 'op');
  const ctx = guardContext(svc, op, false);
  assert.deepEqual([...ctx.storageAliases].sort(), ['db', 'store']);
  assert.deepEqual([...ctx.storageKinds.entries()].sort(), [['db', 'sql'], ['store', 'kv']]);
});

test('go refuses a storage method its facade has no helper for, by kind', () => {
  const sqlScan = ctxOf('db.scan(id)');
  assert.deepEqual(compileGuardGo(sqlScan.expr, sqlScan.ctx), {
    ok: false, error: 'storage call db.scan has no direct runtime guard binding in Go',
  });
  const kvDel = ctxOf('store.del(id)');
  assert.deepEqual(compileGuardGo(kvDel.expr, kvDel.ctx), {
    ok: false, error: 'storage call store.del has no direct runtime guard binding in Go',
  });
  // Zero arguments also fails the arity check.
  const { ctx } = ctxOf('store.has(id)');
  const zero = { kind: 'call', callee: { kind: 'member', property: 'has', object: { kind: 'ident', name: 'store' } }, args: [] } as unknown as Expr;
  assert.deepEqual(compileGuardGo(zero, ctx), {
    ok: false, error: 'storage call store.has expects one argument in a Go guard',
  });
});

test('a guard on a parameterless op names the empty parameter list', () => {
  const src = [
    'module guards @0.1.0 {}',
    'type Receipt = { id: string }',
    'service S : http {',
    '  contract {',
    '    public op run() -> Receipt {',
    '      route: "POST /v1/run"',
    '      pre: missing == 1',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const mod = parse(src, 'main.arc');
  const op = mod.services[0].contract[0];
  assert.ok(op.kind === 'op');
  const clause = op.clauses.find((item) => item.kind === 'pre');
  assert.ok(clause && clause.kind === 'pre');
  const ctx = guardContext(mod.services[0], op, false);
  for (const compiled of [compileGuard(clause.expr, ctx), compileGuardPython(clause.expr, ctx), compileGuardGo(clause.expr, ctx)]) {
    assert.equal(compiled.ok, false);
    if (!compiled.ok) assert.match(compiled.error, /\(parameters: none\)/);
  }
});
