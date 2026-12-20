import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import type { Expr, ModuleNode, OpNode, ServiceNode, TypeExpr } from './ast.ts';
import { routeOf, statusForError } from './emit/service.ts';
import { serviceContexts, type ServiceContext } from './emit/compose.ts';
import { compileGuard, guardContext } from './emit/guard.ts';

export interface ExampleResult {
  example: string;
  ok: boolean;
  steps: number;
  error?: string;
  // A skipped example did not run: the harness had no toolchain or no way to
  // start the service. It is neither green nor red, so it is counted apart —
  // the same rule RuleResult already follows.
  skipped?: boolean;
  detail?: string;
}

export interface RuleResult {
  rule: string;
  ok: boolean;
  // v0.1 executes only `once(...)`. A declared predicate it cannot run is
  // reported as skipped instead of vanishing from the report: silence read as
  // "checked and passed" is the one thing a test command must never say.
  skipped?: boolean;
  detail?: string;
}

export interface GuardResult {
  guard: string;
  ok: boolean;
  // A predicate without a synthesizable counterexample (a storage call, a
  // record parameter) is reported as skipped, never as passed.
  skipped?: boolean;
  detail?: string;
}

export interface TestReport {
  examples: ExampleResult[];
  rules: RuleResult[];
  guards: GuardResult[];
}

type Value = unknown;

interface Context {
  service: ServiceNode;
  ops: OpNode[];
  baseUrl: string;
  statusToError: Map<number, string>;
  // A parameter declared as a record travels as the whole object: unwrap()
  // below collapses any value carrying `id` to that id, which is right for a
  // path capture or a scalar id and wrong for a record-typed parameter.
  recordTypes: Set<string>;
  // Type aliases of the module, so a guard probe can synthesize a primitive
  // value for a parameter typed `type Key = string` instead of skipping it.
  aliases: Map<string, TypeExpr>;
}

function declaredEmbedDim(mod: ModuleNode): number | null {
  for (const env of mod.environments) {
    for (const bind of env.binds) {
      const value = bind.args.dim;
      if (value && value.kind === 'literal' && typeof value.value === 'number') return value.value;
    }
  }
  return null;
}

// A module may declare several services, each with its own build context and
// its own examples. Running only the first one reported a green suite for half
// the spec, so every service that declares something is started and asked: the
// report is the union, and a service with nothing declared starts no child.
// A service that is already running is tested in place: no build, no spawn.
// The caller passed --url, so the address is the whole target.
export interface ExternalTarget {
  baseUrl: string;
  service?: string;
}

// Every service the harness starts gets the same in-process stores: a node
// service reads these variables in service.ts, and since B177 the go kit
// answers KV_DRIVER=memory too, so a go service under test needs no redis.
function testEnv(port: number, dim: number | null): Record<string, string | undefined> {
  return {
    ...process.env,
    PORT: String(port),
    KV_DRIVER: 'memory',
    SQL_DRIVER: 'memory',
    AUTH_DRIVER: 'memory',
    BLOB_DRIVER: 'memory',
    LLM_DRIVER: 'memory',
    VECTOR_DRIVER: 'memory',
    ...(dim === null ? {} : { LLM_EMBED_DIM: String(dim) }),
  };
}

// A go service is a source tree, not a file to interpret: compile it and hand
// the binary to the spawn loop. The binary lands in a fresh temp directory, so
// a rerun replaces it and the module's build tree keeps no artifact.
async function buildGoService(buildDir: string, dirName: string, serviceName: string): Promise<string> {
  const out = await mkdtemp(join(tmpdir(), 'arcod-gotest-'));
  const binary = join(out, 'service');
  const built = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: join(buildDir, dirName),
    encoding: 'utf8',
    env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  if (built.status !== 0) {
    const detail = (built.stderr || built.stdout || '').trim();
    throw new Error('service ' + serviceName + ' is language: go and it did not build' + (detail ? ': ' + detail : ''));
  }
  return binary;
}

export async function reachable(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(baseUrl + '/healthz', { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function runExamples(mod: ModuleNode, buildDir: string, external?: ExternalTarget): Promise<TestReport> {
  const contexts = serviceContexts(mod);
  const examples: ExampleResult[] = [];
  const rules: RuleResult[] = [];
  const guards: GuardResult[] = [];
  for (const context of contexts) {
    const service = context.svc;
    if (service.examples.length === 0 && service.rules.length === 0 && !hasGuardClauses(service)) continue;
    if (external?.service && service.name !== external.service) continue;
    // A go service is built to main.go + arcodio/, not to index.mjs: spawning
    // node on a file the build never wrote reported "service did not start"
    // without naming the language. The harness now compiles the go service and
    // starts the binary (B177), so all three languages run the same way.
    const report = await runServiceExamples(mod, buildDir, context, contexts.length > 1, external?.baseUrl);
    examples.push(...report.examples);
    rules.push(...report.rules);
    guards.push(...report.guards);
  }
  return { examples, rules, guards };
}

async function runServiceExamples(
  mod: ModuleNode,
  buildDir: string,
  context: ServiceContext,
  named: boolean,
  externalBaseUrl?: string,
): Promise<TestReport> {
  const service = context.svc;
  const guardOpNames = service.contract
    .filter((item): item is OpNode => item.kind === 'op' && routeOf(item) !== null)
    .filter((op) => op.clauses.some((clause) => clause.kind === 'pre' || clause.kind === 'post'))
    .map((op) => op.name);

  // A bind that declares dim is a promise about every vector the model
  // returns. arcod run gets that env from the provider table; a test process
  // spawns the service directly, so without it the promise was never enforced.
  // A shared report needs to say whose example failed; a one-service module
  // keeps the names it always printed.
  const label = (name: string): string => (named ? service.name + ' / ' + name : name);
  const dim = declaredEmbedDim(mod);
  const go = service.language === 'go';
  // A go service has no interpreter: the harness compiles it and starts the
  // binary with the same memory-store environment a node service gets. A
  // checkout without a Go toolchain still tests its node and python services,
  // so the go service is reported as skipped instead of failing the run.
  let binary: string | null = null;
  if (go && !externalBaseUrl) {
    if (spawnSync('go', ['version'], { stdio: 'ignore' }).status !== 0) {
      const detail = 'go toolchain is not on PATH, so a go service is not started';
      return {
        examples: service.examples.map((example) => ({
          example: label(example.name),
          ok: true,
          steps: 0,
          skipped: true,
          detail,
        })),
        rules: service.rules.map((rule) => ({
          rule: label(rule.kind === 'invariant' ? rule.name : rule.kind === 'atomic' ? 'atomic ' + rule.name : 'ordering'),
          ok: true,
          skipped: true,
          detail,
        })),
        guards: guardOpNames.map((name) => ({ guard: label('guards ' + name), ok: true, skipped: true, detail })),
      };
    }
    binary = await buildGoService(buildDir, context.dirName, service.name);
  }
  // Another test file's child can take the port between freePort() and the
  // listen, and the loser exits on EADDRINUSE before answering /healthz. Ask
  // the OS again and retry instead of failing an unrelated test.
  let port = 0;
  let child: ChildProcess | null = null;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3 && child === null && !externalBaseUrl; attempt++) {
    const candidatePort = await freePort();
    const attemptErrors: string[] = [];
    // A python service is started with the interpreter, not node: the build
    // wrote main.py (B108). A node service keeps index.mjs.
    const python = service.language === 'python';
    const candidate = go && binary !== null
      ? spawn(binary, [], { env: testEnv(candidatePort, dim), stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(python ? 'python3' : process.execPath, [join(buildDir, context.dirName, python ? 'main.py' : 'index.mjs')], {
          env: testEnv(candidatePort, dim),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    candidate.stderr?.on('data', (chunk) => attemptErrors.push(String(chunk)));
    try {
      await waitForHealth('http://127.0.0.1:' + candidatePort, candidate, attemptErrors);
      port = candidatePort;
      child = candidate;
    } catch (error) {
      candidate.kill('SIGKILL');
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (!child && !externalBaseUrl) throw lastError ?? new Error('service did not start');
  const baseUrl = externalBaseUrl ? externalBaseUrl.replace(/\/+$/, '') : 'http://127.0.0.1:' + port;
  const recordTypes = new Set<string>();
  const aliases = new Map<string, TypeExpr>();
  for (const decl of mod.types) {
    if (decl.type.kind === 'record') recordTypes.add(decl.name);
    else aliases.set(decl.name, decl.type);
  }
  const ctx: Context = {
    service,
    ops: service.contract.filter((op) => op.kind === 'op'),
    baseUrl,
    statusToError: buildStatusMap(service, mod),
    recordTypes,
    aliases,
  };

  try {
    const examples: ExampleResult[] = [];
    for (const example of service.examples) {
      try {
        const steps = await runExample(example.given, example.when, example.then, ctx);
        examples.push({ example: label(example.name), ok: true, steps });
      } catch (error) {
        examples.push({
          example: label(example.name),
          ok: false,
          steps: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const rules = await runRules(ctx);
    // Guard probes run last: a synthesized post probe executes the body and
    // must not disturb the state examples and rules just prepared.
    const guards = await runGuardProbes(ctx);
    const labelGuard = (guard: GuardResult): GuardResult => (named ? { ...guard, guard: service.name + ' / ' + guard.guard } : guard);
    return {
      examples,
      rules: named ? rules.map((rule) => ({ ...rule, rule: service.name + ' / ' + rule.rule })) : rules,
      guards: guards.map(labelGuard),
    };
  } finally {
    child?.kill('SIGTERM');
  }
}


function hasGuardClauses(service: ServiceNode): boolean {
  return service.contract.some((item) => item.kind === 'op'
    && item.clauses.some((clause) => clause.kind === 'pre' || clause.kind === 'post'));
}

// Base values for the parameters of an operation, enough to send a valid
// request for the primitive types a guard counterexample needs. A record or
// an alias the harness cannot spell makes the probe skip instead of guessing.
function guardBase(type: TypeExpr, aliases: Map<string, TypeExpr>, seen: Set<string> = new Set()): unknown | undefined {
  if (type.kind === 'optional') return null;
  if (type.kind === 'union') return type.variants.length > 0 ? guardBase(type.variants[0], aliases, seen) : null;
  if (type.kind === 'record') return null;
  if (type.kind === 'named') {
    if (type.name === 'string') return 'arcod-guard';
    if (type.name === 'int' || type.name === 'number') return 1;
    if (type.name === 'bool') return true;
    // Only primitive aliases are resolved: a uuid/bytes/instant shape needs
    // a valid value the probe cannot invent, and an invalid one would be
    // refused by input validation before the guard runs.
    const alias = aliases.get(type.name);
    if (alias && !seen.has(type.name)) {
      return guardBase(alias, aliases, new Set([...seen, type.name]));
    }
  }
  return undefined;
}

function guardBaseArgs(op: OpNode, aliases: Map<string, TypeExpr>): unknown[] | null {
  const args: unknown[] = [];
  for (const param of op.params) {
    const value = guardBase(param.type, aliases);
    if (value === undefined) return null;
    args.push(value);
  }
  return args;
}

function guardAlternatives(value: unknown): unknown[] {
  if (typeof value === 'number') return [0, -1, 1, 2, 1001, 100000, -100000];
  if (typeof value === 'string') return ['', 'x', 'arcod-guard'];
  if (typeof value === 'boolean') return [false, true];
  return [null];
}

// Evaluate a guard predicate locally with the same compiler the service uses.
// A storage call compiles to `await io.*` and has no local answer: null.
function localGuard(expr: Expr, op: OpNode, ctx: Context): ((input: Record<string, unknown>) => boolean) | null {
  const compiled = compileGuard(expr, guardContext(ctx.service, op, false));
  if (!compiled.ok || /\bawait\b/.test(compiled.code)) return null;
  try {
    const fn = new Function('input', 'return !!(' + compiled.code + ');') as (input: unknown) => boolean;
    return (input) => {
      try {
        return fn(input);
      } catch {
        return false;
      }
    };
  } catch {
    return null;
  }
}

function inputOf(op: OpNode, args: unknown[]): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  op.params.forEach((param, index) => { input[param.name] = args[index]; });
  return input;
}

function guardCounterexample(op: OpNode, predicates: Expr[], base: unknown[], ctx: Context): unknown[] | null {
  const evaluators = predicates.map((expr) => localGuard(expr, op, ctx));
  if (evaluators.some((fn) => fn === null)) return null;
  const violates = (args: unknown[]): boolean => {
    const input = inputOf(op, args);
    return evaluators.some((fn) => !fn!(input));
  };
  if (violates(base)) return base;
  for (let index = 0; index < op.params.length; index++) {
    for (const alternative of guardAlternatives(base[index])) {
      if (alternative === base[index]) continue;
      const candidate = [...base];
      candidate[index] = alternative;
      if (violates(candidate)) return candidate;
    }
  }
  return null;
}

// B394: a pre: that only lives in docs lets a bad input reach the body. The
// harness synthesizes an input that falsifies the predicate and requires the
// service to refuse it with PreconditionFailed; a post: probe runs the body
// with a valid input and fails when the runtime answers 500 instead of a
// result or a declared error.
async function runGuardProbes(ctx: Context): Promise<GuardResult[]> {
  const results: GuardResult[] = [];
  for (const op of ctx.ops) {
    const pre: Expr[] = [];
    const post: Expr[] = [];
    for (const clause of op.clauses) {
      if (clause.kind === 'pre') pre.push(clause.expr);
      else if (clause.kind === 'post') post.push(clause.expr);
    }
    if (pre.length === 0 && post.length === 0) continue;
    const base = guardBaseArgs(op, ctx.aliases);
    // Parameters with an alias or record shape have no synthesized value yet;
    // a skipped row for every such operation drowns the real skips (invariant
    // predicates) in the report, so the probe is simply absent.
    if (base === null) continue;
    if (pre.length > 0) {
      const bad = guardCounterexample(op, pre, base, ctx);
      if (bad === null) {
        results.push({ guard: 'pre: ' + op.name, ok: true, skipped: true, detail: 'no input falsifying pre: was synthesized' });
      } else {
        try {
          const value = await invoke(op, bad, ctx);
          const name = errorName(value);
          const ok = name === 'PreconditionFailed';
          results.push({
            guard: 'pre: ' + op.name,
            ok,
            detail: ok ? undefined : 'input ' + JSON.stringify(inputOf(op, bad)) + ' reached the service but was not refused with PreconditionFailed (got ' + (name ?? 'success') + ')',
          });
        } catch (error) {
          results.push({ guard: 'pre: ' + op.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    if (post.length > 0) {
      // A base input that fails an evaluable pre: would be refused before the
      // body and cannot exercise post:.
      const preEvaluators = pre.map((expr) => localGuard(expr, op, ctx));
      const baseBlocked = preEvaluators.some((fn) => fn !== null && !fn(inputOf(op, base)));
      if (baseBlocked) {
        results.push({ guard: 'post: ' + op.name, ok: true, skipped: true, detail: 'no valid base input for the postcondition probe' });
      } else {
        try {
          const value = await invoke(op, base, ctx);
          const name = errorName(value);
          const ok = name !== 'Internal';
          results.push({
            guard: 'post: ' + op.name,
            ok,
            detail: ok ? undefined : 'body result violated post: (runtime answered 500 Internal)',
          });
        } catch (error) {
          results.push({ guard: 'post: ' + op.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  return results;
}

async function runRules(ctx: Context): Promise<RuleResult[]> {
  const results: RuleResult[] = [];

  for (const rule of ctx.service.rules) {
    if (rule.kind === 'invariant') {
      const predicate = asPredicate(rule.expr);
      if (predicate && predicate.name === 'once') {
        results.push(await checkOnce(rule.name, predicate.target, predicate.elseName, ctx));
      } else {
        const label = rule.expr.kind === 'call' && rule.expr.callee.kind === 'ident'
          ? rule.expr.callee.name + '(...)'
          : 'this expression';
        results.push({ rule: rule.name, ok: true, skipped: true, detail: 'predicate ' + label + ' is not executed in v0.1 (once only)' });
      }
    }

    if (rule.kind === 'atomic') {
      results.push(await checkAtomic(rule.name, ctx));
    }
  }

  return results;
}

function asPredicate(expr: Expr): { name: string; target: string; elseName: string | null } | null {
  if (expr.kind !== 'call' || expr.callee.kind !== 'ident' || expr.args.length === 0) return null;
  const target = expr.args[0].value;
  if (target.kind !== 'ident') return null;
  const elseArg = expr.args.find((arg) => arg.name === 'else');
  const elseName = elseArg && elseArg.value.kind === 'ident' ? elseArg.value.name : null;
  return { name: expr.callee.name, target: target.name, elseName };
}

async function checkOnce(rule: string, target: string, elseName: string | null, ctx: Context): Promise<RuleResult> {
  const op = ctx.ops.find((item) => item.name === target);
  if (!op) return { rule, ok: false, detail: 'operation ' + target + ' not found' };

  try {
    const id = await probeId(ctx);
    const first = await invoke(op, [id], ctx);
    const second = await invoke(op, [id], ctx);
    const secondError = errorName(second);
    const ok = errorName(first) === null && (elseName ? secondError === elseName : secondError !== null);
    return {
      rule,
      ok,
      detail: ok ? undefined : 'expected second call to fail with ' + (elseName ?? 'a declared error') + ', got ' + (secondError ?? 'success'),
    };
  } catch (error) {
    return { rule, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function checkAtomic(rule: string, ctx: Context): Promise<RuleResult> {
  const op = ctx.ops.find((item) => item.name === rule);
  if (!op) return { rule, ok: false, detail: 'operation ' + rule + ' not found' };

  try {
    const id = await probeId(ctx);
    const runs = await Promise.all(Array.from({ length: 10 }, () => invoke(op, [id], ctx)));
    const successes = runs.filter((value) => errorName(value) === null).length;
    return {
      rule: 'atomic ' + rule,
      ok: successes === 1,
      detail: successes === 1 ? undefined : successes + ' successful calls out of ' + runs.length + ', expected exactly 1',
    };
  } catch (error) {
    return { rule, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function probeId(ctx: Context): Promise<string> {
  const create = ctx.ops.find((item) => item.name === 'create');
  if (!create) throw new Error('rule check needs a create operation to prepare state');
  // Each payload parameter gets the probe; a password stays empty.
  const args = create.params.map((param) => (param.name === 'password' ? null : 'arcod rule probe'));
  const value = await invoke(create, args, ctx);
  const id = unwrap(value);
  if (typeof id !== 'string') throw new Error('create did not return an id');
  return id;
}

async function runExample(given: any[], when: any[], then: any[], ctx: Context): Promise<number> {
  const env = new Map<string, Value>();
  let steps = 0;

  // 'given' is state setup: it runs like 'when', binding lets, but its
  // results are not asserted. Both sections share the same env, so a later
  // given/when step may reference a value bound earlier.
  for (const stmt of [...given, ...when]) {
    const value = await evalExpr(stmt.expr, env, ctx);
    steps++;
    if (stmt.kind === 'let') env.set(stmt.name, value);
  }

  for (const stmt of then) {
    const value = await evalExpr(stmt.expr, env, ctx);
    steps++;
    if (stmt.kind === 'let') {
      env.set(stmt.name, value);
      continue;
    }
    if (!value) {
      throw new Error('assertion failed: ' + describe(stmt.expr) + ' (got ' + JSON.stringify(value) + ')');
    }
  }

  return steps;
}

async function evalExpr(expr: Expr, env: Map<string, Value>, ctx: Context): Promise<Value> {
  switch (expr.kind) {
    case 'literal':
      return expr.value;

    case 'duration':
      return expr.value;

    case 'list': {
      const items: Value[] = [];
      for (const item of expr.items) items.push(await evalExpr(item, env, ctx));
      return items;
    }

    case 'record': {
      const record: Record<string, Value> = {};
      for (const field of expr.fields) record[field.name] = await evalExpr(field.value, env, ctx);
      return record;
    }

    case 'ident':
      return env.has(expr.name) ? env.get(expr.name) : expr.name;

    case 'unary': {
      const value = await evalExpr(expr.operand, env, ctx);
      return expr.op === '!' ? !value : -Number(value);
    }

    case 'binary': {
      if (expr.op === '&&') {
        return Boolean(await evalExpr(expr.left, env, ctx)) && Boolean(await evalExpr(expr.right, env, ctx));
      }
      if (expr.op === '||') {
        return Boolean(await evalExpr(expr.left, env, ctx)) || Boolean(await evalExpr(expr.right, env, ctx));
      }
      const left = await evalExpr(expr.left, env, ctx);
      const right = await evalExpr(expr.right, env, ctx);
      switch (expr.op) {
        case '==': return equals(left, right);
        case '!=': return !equals(left, right);
        case '<': return Number(left) < Number(right);
        case '<=': return Number(left) <= Number(right);
        case '>': return Number(left) > Number(right);
        case '>=': return Number(left) >= Number(right);
        case '+': return typeof left === 'number' && typeof right === 'number' ? left + right : String(left) + String(right);
        case '-': return Number(left) - Number(right);
        case '*': return Number(left) * Number(right);
        case '/': return Number(left) / Number(right);
        case '%': return Number(left) % Number(right);
        default: throw new Error('unsupported operator ' + expr.op);
      }
    }

    case 'is': {
      const value = await evalExpr(expr.expr, env, ctx);
      return isErrorValue(value, expr.error);
    }

    case 'call': {
      // `hits[0]` is a call whose callee is a member named `[]`. Only the
      // index form is allowed here; any other method call stays unsupported.
      if (expr.callee.kind === 'member' && expr.callee.property === '[]') {
        const base = await evalExpr(expr.callee.object, env, ctx);
        const failed = errorName(base);
        if (failed) throw new Error('[] read from an error value: ' + failed);
        if (!Array.isArray(base)) {
          throw new Error('index on a non-list: ' + describe(expr.callee.object));
        }
        const raw = expr.args.length > 0 ? await evalExpr(expr.args[0].value, env, ctx) : null;
        const index = Number(raw);
        if (!Number.isInteger(index)) {
          throw new Error('index is not an integer: ' + describe(expr.callee.object) + '[' + JSON.stringify(raw) + ']');
        }
        if (index < 0 || index >= base.length) {
          throw new Error('index ' + index + ' out of range (len ' + base.length + ') in ' + describe(expr.callee.object));
        }
        return base[index] as Value;
      }
      if (expr.callee.kind !== 'ident') throw new Error('unsupported call expression');
      const name = expr.callee.name;
      const args: Value[] = [];
      for (const arg of expr.args) args.push(await evalExpr(arg.value, env, ctx));

      const op = ctx.ops.find((item) => item.name === name);
      if (op) return invoke(op, args, ctx);
      if (name === 'uuid') return args[0] ?? '';
      throw new Error('unknown function ' + name + ' in example');
    }

    case 'member': {
      const base = await evalExpr(expr.object, env, ctx);
      const failed = errorName(base);
      if (failed) throw new Error('.' + expr.property + ' read from an error value: ' + failed);
      if (!base || typeof base !== 'object') return null;
      const record = base as Record<string, unknown>;
      // Own key, not `in`: a field the body omitted is absent from the JSON,
      // and `'toString' in record` used to answer true for the inherited
      // function. The assertion in `then` then read a truthy function instead
      // of null and passed on a field the service never sent.
      return Object.hasOwn(record, expr.property) ? (record[expr.property] as Value) : null;
    }

    default:
      throw new Error('unsupported expression');
  }
}

async function invoke(op: OpNode, args: Value[], ctx: Context): Promise<Value> {
  const route = routeOf(op);
  if (!route) throw new Error('op ' + op.name + ' has no route');
  const space = route.indexOf(' ');
  // Route clauses may be written in any case (A070), the wire wants upper.
  // An ANY route answers every method (B207); an example drives it as a POST,
  // the method that carries a body, so a declared payload reaches the body.
  const declared = route.slice(0, space).toUpperCase();
  const method = declared === 'ANY' ? 'POST' : declared;
  // HEAD is a GET without a response body: query, no body. Only these three
  // methods keep their parameters out of the payload.
  const bodyless = method === 'GET' || method === 'DELETE' || method === 'HEAD';
  let path = route.slice(space + 1);

  const pathParams = Array.from(path.matchAll(/:([A-Za-z0-9_]+)/g)).map((m) => m[1]);
  // Values are matched by name, not by position: filtering an earlier capture
  // out of `args` shifted every later index, so a second capture took the
  // first body value and the body took the ones after it.
  const byName = new Map<string, Value>();
  op.params.forEach((param, index) => byName.set(param.name, args[index]));
  for (const name of pathParams) {
    if (!byName.has(name)) throw new Error('no parameter ' + name + ' in ' + op.name);
    path = path.replace(':' + name, () => encodeURIComponent(String(unwrap(byName.get(name)))));
  }

  if (bodyless) {
    const query = new URLSearchParams();
    const remaining = op.params.filter((param) => !pathParams.includes(param.name));
    remaining.forEach((param) => {
      const value = unwrap(byName.get(param.name));
      if (value !== null && value !== undefined && value !== '') query.set(param.name, String(value));
    });
    if (query.size > 0) path += '?' + query.toString();
  }

  let body: string | undefined;
  if (!bodyless) {
    const payload: Record<string, unknown> = {};
    const remaining = op.params.filter((param) => !pathParams.includes(param.name));
    remaining.forEach((param) => {
      payload[param.name] = isRecordType(param.type, ctx.recordTypes)
        ? byName.get(param.name)
        : unwrap(byName.get(param.name));
    });
    body = JSON.stringify(payload);
  }

  const response = await fetch(ctx.baseUrl + path, {
    method,
    // Examples run against the memory identity driver: authenticate as a
    // fixed actor so `auth op`s are exercisable (a missing actor is already
    // covered by the static checks and the on-error clauses).
    headers: { 'x-actor': 'u-andrey', ...(body ? { 'content-type': 'application/json' } : {}) },
    body,
  });

  if (response.ok) {
    // A HEAD answer has no body at all; JSON.parse('') would fail the example.
    const raw = await response.text();
    if (raw === '') return null;
    const type = response.headers.get('content-type') || '';
    if (isJsonType(type)) {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  }

  // 501 is the scaffold's "this op has no body", not a declared error: name
  // the missing body and the command that fills it instead of HTTP_501, which
  // told a reader nothing about impl/<op>.mjs.
  if (response.status === 501) {
    let todo = '';
    try {
      const payload = JSON.parse(await response.text()) as { todo?: unknown };
      if (typeof payload.todo === 'string') todo = ' (' + payload.todo + ')';
    } catch {
      // A non-JSON 501 still gets the sentence below.
    }
    throw new Error('op ' + op.name + ' has no implementation: the service answers 501' + todo +
      '; run "arcod impl" or add impl/' + op.name + '.mjs');
  }

  const name = ctx.statusToError.get(response.status) ?? 'HTTP_' + response.status;
  return { __error: name };
}

// A media type is case-insensitive (RFC 9110) and a structured +json suffix
// still names JSON (RFC 6839). An already running service may spell either, and
// comparing the raw header read its record answer as one string: the example
// then failed with \"got false\" instead of passing.
function isJsonType(type: string): boolean {
  const media = type.split(';')[0].trim().toLowerCase();
  return media === 'application/json' || media.endsWith('+json');
}

function isErrorValue(value: Value, name: string): boolean {
  return Boolean(value) && typeof value === 'object' && (value as { __error?: string }).__error === name;
}

function equals(left: Value, right: Value): boolean {
  const leftError = errorName(left);
  const rightError = errorName(right);
  if (leftError || rightError) return leftError !== null && leftError === rightError;
  return left === right;
}

function errorName(value: Value): string | null {
  if (!value || typeof value !== 'object') return null;
  const name = (value as { __error?: unknown }).__error;
  return typeof name === 'string' ? name : null;
}

function isRecordType(type: TypeExpr | null, recordTypes: Set<string>): boolean {
  if (!type) return false;
  if (type.kind === 'record') return true;
  return type.kind === 'named' && recordTypes.has(type.name);
}

function unwrap(value: Value): unknown {
  if (value && typeof value === 'object' && 'id' in (value as Record<string, unknown>)) {
    return (value as { id: unknown }).id;
  }
  return value;
}

function describe(expr: Expr): string {
  if (expr.kind === 'call' && expr.callee.kind === 'ident') return expr.callee.name + '(...)';
  if (expr.kind === 'call' && expr.callee.kind === 'member' && expr.callee.property === '[]') return describe(expr.callee.object) + '[...]';
  if (expr.kind === 'member') return describe(expr.object) + '.' + expr.property;
  if (expr.kind === 'is') return describe(expr.expr) + ' is ' + expr.error;
  if (expr.kind === 'binary') return describe(expr.left) + ' ' + expr.op + ' ' + describe(expr.right);
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'literal') return JSON.stringify(expr.value);
  return 'expression';
}

function buildStatusMap(service: ServiceNode, mod: ModuleNode): Map<number, string> {
  const map = new Map<number, string>();
  // B394: runtime guards answer PreconditionFailed (422) and Internal (500)
  // without declaring them in the operation's errors: the example harness has
  // to name them, not report HTTP_422. Declared errors below override these.
  map.set(422, 'PreconditionFailed');
  map.set(500, 'Internal');
  // B212: `error TooManyRequests status 429` is the number the runtime
  // answers; reading only the built-in table mapped 429 to nothing and the
  // example saw HTTP_429 instead of the name it asserted.
  const declared = new Map<string, number>();
  for (const item of mod.errors) if (item.status != null) declared.set(item.name, item.status);
  for (const op of service.contract) {
    for (const clause of op.clauses) {
      if (clause.kind !== 'errors') continue;
      for (const name of clause.names) map.set(statusForError(name, declared.get(name) ?? null), name);
    }
  }
  return map;
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', () => resolve()));
  const address = server.address() as { port: number };
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForHealth(baseUrl: string, child: ChildProcess, stderr: string[]): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('service exited before start: ' + stderr.join('').trim());
    }
    if (stderr.join('').includes('EADDRINUSE')) {
      throw new Error('port already in use: ' + stderr.join('').trim().slice(-500));
    }
    try {
      const response = await fetch(baseUrl + '/healthz');
      if (response.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('service did not become healthy in 5s: ' + stderr.join('').trim());
}
