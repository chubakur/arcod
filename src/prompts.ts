import { createHash } from 'node:crypto';
import { readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Expr, ModuleNode, OpNode, ServiceNode, TypeExpr } from './ast.ts';
import { buildPlan } from './plan.ts';
import { isGuarded, routeOf } from './emit/service.ts';
import { signatureFor, shortFor, storageKind, storageUse } from './capabilities.ts';
import { opEffects, payloadOf, planBody, planText } from './plan-body.ts';

// The prompt folder is an artifact, so it may only hold the prompts the
// current contract declares. A rerun after an operation is removed must drop
// its <op>.md: a stale task tells the model to write a body for a route that no
// longer exists. Everything that is not Markdown is left alone.
// A multi-service module files its prompts under <service>/, so the keep set is
// a set of relative paths ("posts/ping.md"), not bare names. A stale service
// folder left behind by a removed service is pruned down to nothing; only
// Markdown is ever deleted, and a folder that still holds anything else stays.
export async function prunePromptFiles(dir: string, keep: Iterable<string>): Promise<void> {
  const owned = new Set(keep);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    const rel = entry.name;
    if (entry.isDirectory()) {
      const inside = await readdir(join(dir, rel)).catch(() => [] as string[]);
      for (const name of inside) {
        if (name.endsWith('.md') && !owned.has(rel + '/' + name)) await rm(join(dir, rel, name), { force: true });
      }
      const rest = await readdir(join(dir, rel)).catch(() => null);
      if (rest && rest.length === 0) await rmdir(join(dir, rel)).catch(() => undefined);
      continue;
    }
    if (owned.has(rel) || !rel.endsWith('.md')) continue;
    await rm(join(dir, rel), { force: true });
  }
}

export interface PromptTask {
  id: string;
  service: string;
  op: string;
  file: string;
  prompt: string;
  tokens: number;
  sha256: string;
  unresolved: string[];
}

export interface PromptSet {
  module: string;
  version: string;
  modelHash: string;
  budget: number;
  multiService: boolean;
  tasks: PromptTask[];
  overBudget: string[];
  unresolved: string[];
}

// The same manifest every command that writes prompts produces: `arcod build`
// puts it inside the prompt folder, `arcod prompts` and `arcod make` write it
// as prompts.json. One shape, so the two locations cannot drift.
export function promptManifest(set: PromptSet): Record<string, unknown> {
  return {
    module: set.module,
    version: set.version,
    modelHash: set.modelHash,
    budget: set.budget,
    tasks: set.tasks.map((task) => ({
      id: task.id,
      service: task.service,
      op: task.op,
      file: task.file,
      tokens: task.tokens,
      sha256: task.sha256,
      unresolved: task.unresolved,
    })),
  };
}

// Where a prompt lands inside the prompts folder. One service keeps the
// historical flat <op>.md; several services would collide on a shared
// operation name, so each gets its own folder.
export function promptPath(set: PromptSet, task: PromptTask): string {
  return set.multiService ? task.service + '/' + task.op + '.md' : task.op + '.md';
}

export interface PromptOptions {
  budget?: number;
  format?: 'compact' | 'full';
}

export function estimateTokens(text: string): number {
  // Deliberately simple and stable: 4 characters per token, rounded up.
  return Math.ceil(text.length / 4);
}

export function exprText(expr: Expr): string {
  switch (expr.kind) {
    case 'literal':
      return expr.raw;
    case 'duration':
      return expr.value + expr.unit;
    case 'ident':
      return expr.name;
    case 'member':
      return exprText(expr.object) + '.' + expr.property;
    case 'call':
      return exprText(expr.callee) + '(' + expr.args.map((arg) => (arg.name ? arg.name + ': ' : '') + exprText(arg.value)).join(', ') + ')';
    case 'unary':
      return expr.op + exprText(expr.operand);
    case 'binary':
      return exprText(expr.left) + ' ' + expr.op + ' ' + exprText(expr.right);
    case 'is':
      return exprText(expr.expr) + ' is ' + expr.error;
    case 'list':
      return '[' + expr.items.map(exprText).join(', ') + ']';
    case 'record':
      return '{ ' + expr.fields.map((field) => field.name + ': ' + exprText(field.value)).join(', ') + ' }';
  }
}

export function typeText(type: TypeExpr): string {
  switch (type.kind) {
    case 'optional':
      return typeText(type.inner) + '?';
    case 'union':
      return type.variants.map(typeText).join(' | ');
    case 'record':
      return '{ ' + type.fields
        .map((field) => field.name + ': ' + typeText(field.type) + (field.default ? ' = ' + exprText(field.default) : ''))
        .join(', ') + ' }';
    case 'named': {
      if (type.args.length === 0) return type.name;
      const args = type.args.map((arg) =>
        (arg.name ? arg.name + ': ' : '') + (arg.isType ? typeText(arg.value as TypeExpr) : exprText(arg.value as Expr)),
      );
      return type.name + '(' + args.join(', ') + ')';
    }
  }
}

// Wire types are what the body sees: identifiers and text payloads are strings.
const WIRE: Record<string, string> = {
  uuid: 'string',
  bytes: 'string',
  // A geometry reaches the body as its WKT/GeoJSON text (B277).
  geometry: 'string',
  string: 'string',
  number: 'number',
  boolean: 'boolean',
};

export function wireType(type: TypeExpr, named: Map<string, TypeExpr>): string {
  if (type.kind === 'optional') return wireType(type.inner, named) + ' | null';
  if (type.kind === 'union') return type.variants.map((item) => wireType(item, named)).join(' | ');
  if (type.kind === 'record') {
    return '{ ' + type.fields.map((field) => field.name + ': ' + wireType(field.type, named)).join(', ') + ' }';
  }
  // The remaining TypeExpr kind is 'named'.
  if (type.name === 'list') {
    const element = type.args[0];
    return 'list<' + (element && element.isType ? wireType(element.value as TypeExpr, named) : 'string') + '>';
  }
  if (type.name === 'map') return 'map<string, string>';
  const base = named.get(type.name);
  if (base) return wireType(base, named);
  // hasOwn first: an undeclared type named `toString` would otherwise answer
  // Object.prototype.toString, and the prompt would describe the field with
  // that function's source text.
  return Object.hasOwn(WIRE, type.name) ? WIRE[type.name] : 'string';
}

function aliasMap(svc: ServiceNode): Array<[string, string]> {
  return svc.uses.map((use) => [use.alias + '.', 'io.'] as [string, string]);
}

function contractText(expr: Expr, svc: ServiceNode): string {
  let text = exprText(expr);
  for (const [from, to] of aliasMap(svc)) text = text.split(from).join(to);
  return text;
}

// The Python facade is an arcodio instance, not the Node io object: the kv
// effects the capability table spells load/save/del are get/set/delete there
// (del is a keyword), and they are synchronous. A prompt that named io.save
// would hand the model a method that does not exist.
const PYTHON_IO: Record<string, { full: string; short: string }> = {
  load: { full: 'get(id: string) -> any | null', short: 'get(id) -> record | null' },
  save: { full: 'set(id: string, record: any) -> void', short: 'set(id, record)' },
  del: { full: 'delete(id: string) -> bool', short: 'delete(id) -> bool' },
  has: { full: 'has(id: string) -> bool', short: 'has(id) -> bool' },
};

function pythonIoName(signature: string, mode: 'full' | 'short' = 'short'): string {
  const name = signature.slice(0, signature.indexOf('('));
  return PYTHON_IO[name]?.[mode] ?? signature;
}

function ioLines(svc: ServiceNode, mod?: ModuleNode): string[] {
  const allowed = svc.effects?.allow ?? [];
  const capabilityOf = new Map(svc.uses.map((use) => [use.alias, use.capability]));
  const lines: string[] = [];
  const seen = new Set<string>();
  const push = (signature: string, op: string) => {
    if (seen.has(op)) return;
    seen.add(op);
    lines.push('io.' + signature);
  };

  for (const entry of allowed) {
    const [alias, op] = entry.split('.');
    if (!alias || !op) continue;
    const external = mod?.services.find((item) => item.external && item.name === alias);
    if (external) {
      // The address lives in the environment, the route in the contract.
      push('remote(' + JSON.stringify(alias) + ', ' + JSON.stringify(op) + ', input) -> { status, body }', alias + '.' + op);
      continue;
    }
    const capability = capabilityOf.get(alias) ?? alias;
    const found = signatureFor(capability, op);
    const signature = found && svc.language === 'python' ? pythonIoName(found, 'full') : found;
    push(signature ?? op + '(...) — no signature registered', op);
  }

  const kv = svc.uses.find((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
  if (kv) {
    const atomic = svc.rules.some((rule) => rule.kind === 'atomic');
    if (atomic) push(signatureFor('kv', 'takeIf')!, 'takeIf');
    push(signatureFor('kv', 'seen')!, 'seen');
  }
  return lines;
}

function storageLines(svc: ServiceNode, guarded: boolean): string[] {
  const storage = storageUse(svc);
  if (!storage) return [];
  // A Python sql service has no key layout and no { b, h } envelope: io is the
  // arcodsql client, and a prompt that taught arcodio.set would hand the model
  // a method the build refuses (B108.8).
  if (svc.language === 'python' && storageKind(svc) === 'sql') {
    return [
      'io owns table names, column names and the dialect: pass an entity and a record, never SQL text.',
      'every value travels as a %s parameter: never build a statement from a value.',
      'fetch(entity, id) -> dict | null; insert(entity, record) -> dict; update(entity, id, patch) -> dict; remove(entity, id) -> bool.',
      'find(entity, {where, order, limit, cursor}) -> {items, next}; count(entity, {where}) -> int; aggregate(entity, {field, op, where}) -> number | null.',
      'updateWhere(entity, where, patch) -> {updated, record}: one statement carries the condition and the step, so {inc: n} never loses a race.',
      'a row that is not there on update raises NotFound; a duplicate unique value raises Conflict.',
      'the kv surface rides the same client: get(id) -> payload | None; set(id, value); delete(id) -> bool; has(id) -> bool; seen(id) -> bool; scan() -> list<{id, b}>.',
      'takeIf(id, value) -> bool is one transaction: it compares the value get returned and answers False when another request took it.',
    ];
  }
  const lines = ['io owns key layout, prefixes and TTL: pass ids, never keys.',
    'the provider behind io is the environment\'s choice: do not name one.'];
  if (svc.language === 'python') {
    lines.push('stored value = the payload itself: arcodio.set wraps it as { b, h: null } and get returns the payload back.');
  } else if (guarded) {
    lines.push('stored value = JSON { b: string, h: string | null }', 'h is a salted password hash, null when the message is open.');
  } else {
    lines.push('stored value = the message text as is.');
  }
  return lines;
}

function taskFor(mod: ModuleNode, svc: ServiceNode, op: OpNode, guarded: boolean): PromptTask {
  const fence = '```';
  const plan = buildPlan(mod);
  const planTask = plan.tasks.find((task) => task.kind === 'implement' && task.service === svc.name && task.op === op.name);
  const named = new Map(mod.types.map((decl) => [decl.name, decl.type]));
  const id = planTask?.id ?? 'impl.' + svc.name + '.' + op.name;
  const route = routeOf(op) ?? '';
  const errors = op.clauses
    .filter((clause) => clause.kind === 'errors')
    .flatMap((clause) => (clause.kind === 'errors' ? clause.names : []));

  const inputFields = op.params.map((param) => param.name + ': ' + wireType(param.type, named));
  const resultWire = op.returns ? wireType(op.returns, named) : 'void';
  const returns = errors.length
    ? '{ result: ' + resultWire + ' } | { error: ' + errors.map((name) => '"' + name + '"').join(' | ') + ' }'
    : '{ result: ' + resultWire + ' }';

  const contract = op.clauses
    .map((clause) => {
      if (clause.kind === 'pre') return 'pre: ' + contractText(clause.expr, svc);
      if (clause.kind === 'post') return 'post: ' + contractText(clause.expr, svc);
      if (clause.kind === 'onerror') return 'on error ' + clause.error + ': ' + contractText(clause.expr, svc);
      return '';
    })
    .filter(Boolean);

  const bodyPlan = planBody(mod, svc, op);

  // Only the rules that concern this operation: a create prompt must not
  // carry read's invariants.
  const opWord = new RegExp('\\b' + op.name + '\\b');
  const rules = svc.rules
    .map((rule) =>
      rule.kind === 'invariant'
        ? 'invariant ' + rule.name + ': ' + contractText(rule.expr, svc)
        : rule.kind === 'atomic'
          ? 'atomic ' + rule.name + ' { ' + rule.steps.join('; ') + ' }'
          : '',
    )
    .filter((text) => text && opWord.test(text));

  // The signature, the error contract and the answer fence follow the
  // service's language: a Python body is spliced into main.py as a top-level
  // function, so it must be a def returning the value; imports are limited to
  // the stdlib allow-list (B202), which the build moves to the header.
  const python = svc.language === 'python';
  const lines = [
    '# Task ' + id,
    'module ' + mod.name + '@' + mod.version,
    'service ' + svc.name,
    'operation ' + op.name + ' (http)',
    'route ' + route,
    '',
    'Write exactly one file: ' + implPath(mod, svc, op),
    python
      ? 'It is one top-level def and nothing else. No imports: main.py already imports json, os, re and sys.'
      : 'It exports one function and nothing else. No imports.',
    '',
    '## Signature',
    python ? 'def ' + op.name + '(input, io):' : 'export async function ' + op.name + '(input, io) { /* ... */ }',
    'input: { ' + inputFields.join(', ') + ' }',
    python
      ? 'returns: ' + resultWire + (errors.length ? '; raise ' + errors.map((name) => 'ArcError("' + name + '")').join(' or ') + ' for a declared error' : '') + outcomeSuffix(op)
      : 'returns: ' + returns + outcomeSuffix(op),
    '',
  ];

  if (contract.length > 0) lines.push('## Contract', ...contract.map((item) => '- ' + item), '');
  if (rules.length > 0) lines.push('## Rules of the service', ...rules.map((item) => '- ' + item), '');

  const io = ioLines(svc, mod);
  // B207: a body behind a wildcard route routes by the request itself, so the
  // prompt names the helper the runtime already provides; a Python body cannot
  // call it, and check refuses such a route (A129).
  if (!python && svc.contract.some((item) => {
    if (item.kind !== 'op') return false;
    const written = routeOf(item);
    if (!written) return false;
    const parts = written.trim().split(/\s+/);
    return parts[0]?.toUpperCase() === 'ANY' || (parts[1] ?? '').endsWith('/*');
  })) {
    io.push('request() -> { method, path, suffix, query, headers } | null (the served request; null in a job)');
  }
  lines.push('## io (use only these)', ...(io.length > 0 ? io.map((item) => '- ' + item) : ['- (none)']), '');

  const storage = storageLines(svc, guarded);
  if (storage.length > 0) lines.push('## Storage', ...storage.map((item) => '- ' + item), '');

  const constraints = [
    '- Do not write HTTP, statuses or headers: the compiler owns them.',
    python
      ? '- Return the result value directly; raise ArcError("Name") for a declared error.'
      : '- Return { error: "Name" } for declared errors; return { result } on success.',
    '- Keep the body under 40 lines. No comments except a one-line summary.',
    ...outcomeNote(op),
  ];
  if (op.auth || op.clauses.some((clause) => clause.kind === 'owner')) {
    constraints.push('- The runtime enforces auth and owner: guards before the body runs: do not re-check them.');
  }
  lines.push(
    '## Constraints',
    ...constraints,
    '',
    '## Output',
    'Reply with exactly one ' + fence + (python ? 'python' : 'js') + ' block containing the whole file, and nothing else.',
    '',
  );

  const prompt = lines.join('\n');
  return {
    id,
    service: svc.name,
    op: op.name,
    file: implPath(mod, svc, op),
    prompt,
    tokens: estimateTokens(prompt),
    sha256: createHash('sha256').update(prompt).digest('hex'),
    unresolved: bodyPlan.unresolved,
  };
}

// An operation with named successful answers (B94) chooses one by name, and a
// generated body can only do that if the prompt shows the names. The suffix
// rides on the out type; the note says which name answers which code.
function statusOutcomes(op: OpNode): Array<{ name: string; code: number }> {
  const declared = op.clauses.find((clause) => clause.kind === 'status');
  if (!declared || declared.kind !== 'status') return [];
  return declared.outcomes.filter((outcome) => outcome.name !== null)
    .map((outcome) => ({ name: outcome.name as string, code: outcome.value }));
}

function outcomeSuffix(op: OpNode): string {
  const names = statusOutcomes(op);
  if (names.length === 0) return '';
  return ', status: ' + names.map((item) => "'" + item.name + "'").join(' | ');
}

function outcomeNote(op: OpNode): string[] {
  const names = statusOutcomes(op);
  if (names.length === 0) return [];
  return ['- Answer status: ' + names.map((item) => '"' + item.name + '" (' + item.code + ')').join(' or ') + ' to choose the successful answer; without it the first declared outcome answers.'];
}

export function buildPrompts(mod: ModuleNode, options: PromptOptions = {}): PromptSet {
  // Every internal service gets its prompts: a module may hold several, and
  // taking the first silently left the others without a task for the model.
  const services = mod.services.filter((svc) => !svc.external);
  if (services.length === 0) throw new Error('no service to build prompts for');
  const budget = options.budget ?? 1600;
  const format = options.format ?? 'compact';
  const tasks = services
    .flatMap((svc) => {
      const guarded = isGuarded(svc);
      return svc.contract
        .filter((op) => op.kind === 'op')
        .map((op) => (format === 'full' ? taskFor(mod, svc, op, guarded) : compactTask(mod, svc, op, guarded)));
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    module: mod.name,
    version: mod.version,
    modelHash: buildPlan(mod).modelHash,
    budget,
    multiService: services.length > 1,
    tasks,
    overBudget: tasks.filter((task) => task.tokens > budget).map((task) => task.id),
    unresolved: tasks
      .filter((task) => task.unresolved.length > 0)
      .map((task) => task.id + ': ' + task.unresolved.join('; ')),
  };
}

function numberArg(value: Expr | TypeExpr): number | null {
  if (value.kind === 'literal' && typeof value.value === 'number') return value.value;
  if (value.kind === 'duration') {
    const unit = value.unit.toLowerCase();
    const scale = unit === 'kb' ? 1024 : unit === 'mb' ? 1024 * 1024 : unit === 's' ? 1000 : 1;
    return value.value * scale;
  }
  return null;
}

function limitComment(type: TypeExpr, named: Map<string, TypeExpr>): string {
  let current: TypeExpr = type.kind === 'optional' ? type.inner : type;
  let name: string | null = null;
  const mins: Array<Expr | TypeExpr> = [];
  const maxs: Array<Expr | TypeExpr> = [];
  // Follow the alias chain: a use site narrows the declaration (`Slug(min: 4)`
  // against `type Slug = string(max: 9)`), so both levels contribute.
  for (let depth = 0; depth < 10 && current.kind === 'named'; depth += 1) {
    name = current.name;
    for (const arg of current.args) {
      if (arg.name === 'min') mins.push(arg.value);
      if (arg.name === 'max') maxs.push(arg.value);
    }
    const next = named.get(current.name);
    if (!next) break;
    current = next;
  }
  if (name === null || current.kind !== 'named') return '';
  if (mins.length === 0 && maxs.length === 0) return '';
  const minValues = mins.map(numberArg).filter((value): value is number => value !== null);
  const maxValues = maxs.map(numberArg).filter((value): value is number => value !== null);
  const lo = minValues.length > 0 ? Math.max(...minValues) : null;
  const hi = maxValues.length > 0 ? Math.min(...maxValues) : null;
  // A bound written as an identifier has no number to print; an empty
  // `/*  chars */` would read as a limit the contract does not have.
  if (lo === null && hi === null) return '';
  const unit = name === 'bytes' ? 'bytes' : 'chars';
  const left = lo === null ? '' : String(lo);
  const right = hi === null ? '' : String(hi);
  return ' /* ' + (lo === null ? right : right ? left + '..' + right : '>=' + left) + ' ' + unit + ' */';
}

function compactTask(mod: ModuleNode, svc: ServiceNode, op: OpNode, guarded: boolean): PromptTask {
  const plan = buildPlan(mod);
  const planTask = plan.tasks.find((task) => task.kind === 'implement' && task.service === svc.name && task.op === op.name);
  const id = planTask?.id ?? 'impl.' + svc.name + '.' + op.name;
  const named = new Map(mod.types.map((decl) => [decl.name, decl.type]));
  const capabilityOf = new Map(svc.uses.map((use) => [use.alias, use.capability]));
  const bodyPlan = planBody(mod, svc, op);

  const input = op.params
    .map((param) => param.name + ': ' + wireType(param.type, named) + limitComment(param.type, named))
    .join(', ');
  const errors = op.clauses
    .filter((clause) => clause.kind === 'errors')
    .flatMap((clause) => (clause.kind === 'errors' ? clause.names : []));
  const resultWire = op.returns ? wireType(op.returns, named) : 'void';
  const result = errors.length
    ? '{ result: ' + resultWire + ' } | { error: ' + errors.map((name) => '"' + name + '"').join(' | ') + ' }'
    : '{ result: ' + resultWire + ' }';

  // The body's shape is the language's: a Python body is a plain function
  // returning the value and raising ArcError, not a JS function returning a
  // tagged object. The file path already names the language (B108.7).
  const python = svc.language === 'python';
  // The error names are what the body raises: a generic "Name" teaches the
  // model to raise a class that main.py cannot map to a status.
  const raised = errors.map((name) => 'ArcError("' + name + '")').join(' or ');
  const pythonSignature = 'def ' + op.name + '(input, io): return the result value'
    + (raised ? '; raise ' + raised + ' for a declared error' : '');
  const lines = python
    ? [pythonSignature, 'in: { ' + input + ' }', 'out: ' + resultWire + outcomeSuffix(op), ...outcomeNote(op)]
    : ['export async function ' + op.name + '(input, io)', 'in: { ' + input + ' }', 'out: ' + result + outcomeSuffix(op), ...outcomeNote(op)];

  for (const clause of op.clauses) {
    // "result != null" is a tautology of the generated model: noise for the body.
    if (clause.kind === 'post' && exprText(clause.expr) === 'result != null') continue;
    if (clause.kind === 'post') lines.push('post: ' + contractText(clause.expr, svc));
    else if (clause.kind === 'pre') lines.push('pre: ' + contractText(clause.expr, svc));
    else if (clause.kind === 'onerror') lines.push('on ' + clause.error + ': ' + contractText(clause.expr, svc));
  }

  const opWord = new RegExp('\\b' + op.name + '\\b');
  const usesKv = svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
  for (const rule of svc.rules) {
    if (rule.kind === 'atomic') {
      if (!opWord.test(rule.name)) continue;
      // The body must not implement get+del itself: takeIf is the atomic step.
      lines.push('atomic: ' + (usesKv ? 'takeIf(id, expected)' : rule.steps.join('; ')));
      continue;
    }
    if (rule.kind !== 'invariant') continue;
    const text = contractText(rule.expr, svc);
    if (!opWord.test(text)) continue;
    lines.push(text);
  }

  // A call into somebody else's service has no capability signature: the alias
  // names an `external service`, and the body reaches it through io.remote.
  // Looking the alias up in the capability table answered null, so the line
  // vanished and the model never saw the call the contract requires.
  const externals = new Set(mod.services.filter((item) => item.external).map((item) => item.name));
  const io = opEffects(mod, svc, op, guarded)
    .map(([alias, name]) => {
      if (externals.has(alias)) {
        return 'remote(' + JSON.stringify(alias) + ', ' + JSON.stringify(name) + ', input) -> { status, body }';
      }
      const signature = shortFor(capabilityOf.get(alias) ?? alias, name);
      return signature ? (python ? pythonIoName(signature) : signature) : null;
    })
    .filter((item): item is string => Boolean(item));
  if (io.length > 0) {
    const label = python
      ? (storageKind(svc) === 'sql' ? 'arcodsql client, sync methods' : 'arcodio facade, sync methods')
      : 'all methods are async: await them';
    lines.push('io (' + label + '): ' + io.join('; '));
  }
  // B92.2: the response of a file operation is the body, so the model must
  // return bytes or one string and never wrap them in { id, content }.
  const fileClause = op.clauses.find((clause) => clause.kind === 'file');
  if (fileClause && fileClause.kind === 'file') {
    lines.push('file: the body is the download, served as ' + fileClause.contentType
      + ' with filename ' + JSON.stringify(fileClause.filename)
      + ' — return bytes (Uint8Array) or one string, never a record and never JSON.stringify');
  }

  if (usesKv) {
    const stored = payloadOf(mod, op);
    const shape = stored.length === 0
      ? 'string'
      : stored.length === 1
        ? typeText(stored[0].type)
        : '{' + stored.map((param) => param.name + ': ' + typeText(param.type)).join(', ') + '}';
    // arcodio.set wraps the payload itself and get unwraps it, so a Python
    // prompt asks for the payload, not the Node envelope { b, h }.
    lines.push(
      python
        ? 'record: ' + shape + ' (io.set stores it, io.get returns it)'
        : guarded
          ? 'record: {b: ' + shape + ', h: string|null}; h = password hash or null'
          : 'record: {b: ' + shape + ', h: null}',
    );
  }

  // The procedure is derived from the model by the planner, not written per
  // operation name: effects, rules (once/atomic) and error clauses decide it.
  // It is written in JavaScript ({ result } / { error }), so a Python prompt
  // does not carry it: teaching a def to return a JS envelope is worse than
  // leaving the return shape to the signature line above.
  if (bodyPlan.steps.length > 0 && !python) lines.push('steps: ' + planText(bodyPlan));

  if (op.auth || op.clauses.some((clause) => clause.kind === 'owner')) {
    lines.push('guards: the runtime already rejected anonymous (401) and non-owner (403) callers; do not re-check auth or ownership in the body');
  }

  const prompt = lines.join('\n') + '\n';
  return {
    id,
    service: svc.name,
    op: op.name,
    file: implPath(mod, svc, op),
    prompt,
    tokens: estimateTokens(prompt),
    sha256: createHash('sha256').update(prompt).digest('hex'),
    unresolved: bodyPlan.unresolved,
  };
}

// Bodies of a multi-service module live in per-service folders: a shared
// operation name would otherwise overwrite the other service's body. One
// service keeps the historical flat impl/<op>.mjs.
function implPath(mod: ModuleNode, svc: ServiceNode, op: OpNode): string {
  const multi = mod.services.filter((item) => !item.external).length > 1;
  const ext = svc.language === 'python' ? '.py' : '.mjs';
  return multi ? 'impl/' + svc.name + '/' + op.name + ext : 'impl/' + op.name + ext;
}

export function formatPrompts(set: PromptSet): string {
  const lines = [
    'prompts: ' + set.tasks.length + ' (model ' + set.modelHash + ')',
    'budget: ' + set.budget + ' tokens',
  ];
  for (const task of set.tasks) {
    const mark = task.tokens > set.budget ? ' over-budget' : '';
    const where = set.multiService ? task.service + '  ' : '';
    lines.push('  ' + where + task.id + '  ' + task.tokens + ' tokens  ' + task.sha256.slice(0, 12) + mark);
    for (const item of task.unresolved) lines.push('    unresolved: ' + item);
  }
  return lines.join('\n');
}
