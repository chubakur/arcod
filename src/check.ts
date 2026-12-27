import { Script } from 'node:vm';
import { moduleProblemsFor, resolvedModulesFor, type UsedModules } from './used-modules.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { EnvironmentNode, Expr, Loc, ModuleNode, OpNode, Param, ServiceNode, TypeArg, TypeExpr, UiComponent, UiNode, WorkflowNode } from './ast.ts';
import { templateFor } from './templates.ts';
import { BIND_ARGS, providerImplements } from './providers.ts';
import { builtinRegistry, type ProviderRegistry } from './registry.ts';
import { CAPABILITIES, capabilityFor, storageKind, storageUse } from './capabilities.ts';
import { deployNames, deployProvider } from './deploy.ts';
import { CLOUD_PROVIDERS, MANAGED_PROVIDERS, managedEndpoint, managedResource } from './emit/terraform.ts';
import { baseType, defaultValue, destructiveMigrations, isSqlUse, migrationPlans, migrationsOffSqlUse, readOnlySqlUse, sqlAliasesOf } from './migrate.ts';
import { boundsOf, constraintOf, describeViolation, lengthArg, lengthBoundsOf, unknownFormatOf } from './constraints.ts';
import { isIsoInstant } from './instant.ts';
import { implBodyKeyFor, implBodyName, implBodyPath, implCollisions, implImportBundle, implSignatureProblems, stripBodyImports, topLevelDeclarationSites } from './impl.ts';
import { runtimeTopLevelNames } from './emit/service.ts';
import { PYTHON_KV_IO_METHODS, PYTHON_KV_MISSING_METHODS, PYTHON_QUEUE_IO_METHODS, pythonBodyIoMethods, pythonKvIoSurface, pythonQueueIoSurface, pythonUnsupported } from './emit/python.ts';
import { goUnsupported } from './emit/go.ts';
import { goSignatureProblem, goSourceProblem, pythonSourceProblem } from './syntax.ts';
import { VERSIONS, isKnownVersion } from './versions.ts';
import { uiAssetsPathProblem } from './ui-assets.ts';
import { compileGuard, guardContext } from './emit/guard.ts';
import { UI_KIT_COMPONENTS, UI_KIT_ICONS } from './ui-kit.ts';

const WRITE_OPS = new Set(['set', 'del', 'put', 'push', 'incr', 'decr', 'update', 'write', 'delete']);
// The HTTP methods a route may name. Anything else (or no method at all)
// would silently become GET with path "/" in the emitters.
// ANY answers every method; a path ending in /* takes the rest of the path
// (B207), which is what an API gateway forwards under.
const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'ANY']);
// Delay units a trigger may use; a runner has to convert them to a timer.
const TRIGGER_UNITS = ['ms', 's', 'm', 'h', 'd'];
// B271 — a five-field cron expression for `job ... { cron: "..." }`; the
// check refuses a typo before the runtime has to guess what a field means.
const CRON_FIELDS: Array<[string, number, number]> = [
  ['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12], ['weekday', 0, 7],
];
function cronProblem(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return 'expected 5 fields, got ' + fields.length;
  for (let index = 0; index < 5; index += 1) {
    const [name, min, max] = CRON_FIELDS[index]!;
    for (const part of fields[index]!.split(',')) {
      if (!part) return name + ' has an empty item';
      const [range, step] = part.split('/');
      if (step !== undefined && (!/^[0-9]+$/.test(step) || Number(step) === 0)) return name + ' step must be a positive integer';
      if (range === '*') continue;
      const bounds = range!.split('-');
      if (bounds.length > 2 || bounds.some((item) => !/^[0-9]+$/.test(item))) return name + ' has a bad field ' + JSON.stringify(part);
      const numbers = bounds.map(Number);
      if (numbers.some((value) => value < min || value > max)) return name + ' is out of range ' + min + '-' + max;
      if (numbers.length === 2 && numbers[0]! > numbers[1]!) return name + ' range is backwards';
    }
  }
  return null;
}
// The size units a byte bound may use; the multiplier lives in web/constraints.
const BOUND_SIZE_UNITS = ['b', 'kb', 'mb', 'gb'];
// Type arguments that change what a builtin means. Anything else written in
// the parentheses has no reader in any emitter, so check names it instead of
// letting the author believe a bound was applied (A087).
const BUILTIN_ARG_RULES: Record<string, { named: string[]; positional: number; hint: string }> = {
  string: { named: ['min', 'max', 'format'], positional: 0, hint: 'known arguments: min, max, format' },
  bytes: { named: ['min', 'max'], positional: 0, hint: 'known arguments: min, max' },
  int: { named: ['min', 'max'], positional: 0, hint: 'known arguments: min, max' },
  number: { named: ['min', 'max'], positional: 0, hint: 'known arguments: min, max' },
  float: { named: ['min', 'max'], positional: 0, hint: 'known arguments: min, max' },
  decimal: { named: ['min', 'max'], positional: 0, hint: 'known arguments: min, max' },
  list: { named: [], positional: 1, hint: 'list takes one type argument, e.g. list<Item>' },
  map: { named: [], positional: 2, hint: 'map takes two type arguments, e.g. map<string, int>' },
  // A geometry has no bounds and no format argument: the value is WKT or
  // GeoJSON text, and the whole rule lives in the type (B277).
  geometry: { named: [], positional: 0, hint: 'geometry takes no arguments; the value is WKT or GeoJSON text' },
};
// B128: a declared type refined at the use site. Follow the alias chain to the
// builtin it finally names; a record, an enum, a union or a cycle has no
// scalar to refine and gets A086 instead.
function aliasBuiltinOf(mod: ModuleNode, name: string): string | null {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    if (BUILTIN_TYPE_NAMES.has(current)) return current;
    if (seen.has(current)) return null;
    seen.add(current);
    const decl = mod.types.find((item) => item.name === current);
    if (!decl || decl.type.kind !== 'named') return null;
    current = decl.type.name;
  }
}

// email/url/uri are spellings of string, so a bound on an alias of either is a
// length bound; every other builtin reads its own rule (or none at all).
function aliasArgRule(builtin: string): { named: string[]; positional: number; hint: string } | null {
  const target = builtin === 'email' || builtin === 'url' || builtin === 'uri' ? 'string' : builtin;
  return BUILTIN_ARG_RULES[target] ?? null;
}

export const BUILTIN_TYPE_NAMES = new Set([
  'string', 'bytes', 'int', 'float', 'number', 'bool', 'boolean', 'uuid',
  'json', 'datetime', 'decimal', 'list', 'map', 'void', 'null',
  'email', 'url', 'uri', 'geometry',
]);

const FORBIDDEN_IN_MODEL = ['redis', 'postgres', 'postgresql', 'dynamodb', 'mysql', 'mongodb', 'localhost', '127.0.0.1', 'ollama', 'openai', 'anthropic'];

// A provider word counts only when it stands alone: an identifier such as
// messages_mysql or a path such as docs/redis.md is not a binding, while
// `// redis`, `redis://` and `127.0.0.1:6379` all are.
function mentionsWord(text: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![A-Za-z0-9_])' + escaped + '(?![A-Za-z0-9_])', 'i').test(text);
}

// A003 reads the service block for provider words. A comment is prose, not a
// binding: before B146 the raw slice made `// redis` or `/* postgres */` an
// error. The mask blanks comments and keeps string literals verbatim — a URL
// in a route or a use parameter is code, and a provider host there is still a
// mention.
export function maskComments(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      end = Math.min(end + 1, text.length);
      out += text.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      out += ' ';
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}


export interface CheckOptions {
  environment?: string;
  // Budgets are a design decision, not a prerequisite: a draft may not know
  // its latency or cost yet. Strict mode asks for them explicitly.
  strict?: boolean;
  // Built-ins by default; the CLI passes a registry that also knows plugin
  // manifests, so bindings resolve the same way check and emitters see them.
  registry?: ProviderRegistry;
  // Operation bodies, when the caller has them. They are the only place a body
  // names an entity, so a typo there is checkable only with this evidence.
  impl?: Record<string, string>;
  // The bodies of a `language: python` service live in impl/*.py, not *.mjs;
  // without them check would report W018 for a service whose bodies exist.
  implPython?: Record<string, string>;
  // The Go bodies the build will splice, as <service>/<op> keys: a Go service
  // owns its body in impl/<service>/<op>.go, so W050 must not call it missing
  // because no *.mjs file carries that name (B147). The text travels too:
  // W048 reads a Go body's `if err != nil` (B228), and keys alone made the
  // warning fire on every correct body.
  implGo?: Set<string>;
  implGoBodies?: Record<string, string>;
  // Files in impl/ that the build will not bundle (anything but *.mjs).
  implIgnored?: string[];
  // Directories in impl/ that hold bodies the build never reads: readImpl is
  // one level deep, so impl/ops/totals.mjs is dead weight.
  implIgnoredDirs?: Array<{ name: string; bodies: number }>;
  // The same operation filed twice (impl/totals.mjs and impl/api/totals.mjs):
  // the body map is keyed by operation name, so one of them would never run.
  implDuplicates?: Array<{ op: string; files: string[] }>;
  // impl/lib.mjs: shared helpers bundled once before the bodies, so its names
  // share the top-level namespace with every body.
  implLib?: string;
  // Every *.mjs file under impl/, keyed by its path from impl/ (impl/lib/x.mjs).
  // A body may import one of them, so the graph is checkable before a build.
  implModules?: Record<string, string>;
  // The caller looked at the conventional impl/ locations, even when it found
  // no body. `impl` cannot carry this: a caller with no bodies to offer (ast
  // --check, the examples test) leaves it undefined, and a project that never
  // created impl/ must not look like one that was never inspected.
  implScanned?: boolean;
  // Operations whose body file is impl/<op>.<ext> rather than
  // impl/<service>/<op>.<ext>. A106 needs the layout; names alone cannot say
  // whether a body is ambiguous in a mixed-language module (B134).
  implFlat?: string[];
  // Vendored modules resolved from arcod.lock/arc_modules (B396 slice 4).
  // Without this evidence check keeps A122 for `use module`.
  usedModules?: UsedModules;
}

// An ssr page is rendered from a parameterless GET: that is the only shape a
// server can answer before the browser has said anything.
function ssrDataOp(mod: ModuleNode, ui: UiNode): string | null {
  const svcName = ui.uses[0]?.split('.')[0];
  const svc = mod.services.find((item) => item.name === svcName) ?? mod.services[0];
  if (!svc) return null;
  const wanted = new Set(ui.uses.map((entry) => entry.split('.').pop() ?? entry));
  for (const op of svc.contract) {
    if (op.kind !== 'op' || op.internal || (!op.isPublic && !op.auth)) continue;
    if (wanted.size > 0 && !wanted.has(op.name)) continue;
    const clause = op.clauses.find((item) => item.kind === 'route');
    const value = clause && clause.kind === 'route' ? clause.value : op.name;
    if (!/^GET\s+\/[^\s:]*$/i.test(value)) continue;
    return op.name;
  }
  return null;
}

export function check(mod: ModuleNode, options: CheckOptions = {}): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const registry = options.registry ?? builtinRegistry();
  const env = options.environment
    ? mod.environments.find((e) => e.name === options.environment)
    : mod.environments[0];
  // A045 — `--env staging` used to fall through to "no environment", and every
  // capability then looked unbound: the report pointed at bindings while the
  // real mistake was the environment name.
  if (options.environment && !env) {
    return [diag('A045', 'error', mod.file, mod.loc, 'environments',
      'unknown environment ' + options.environment,
      mod.environments.length > 0
        ? 'declared: ' + mod.environments.map((item) => item.name).join(', ')
        : 'declare an environment, or drop --env')];
  }

  // A098 — the header names the language version and nothing read it: a spec
  // declaring `@9.9.9` was reported clean, then built with 0.1.0 semantics,
  // while `arcod upgrade` called the same file "unknown language version". A
  // version this compiler does not know means the spec may use rules the
  // emitters do not implement, so check refuses it instead of guessing. An
  // undeclared version stays accepted: the parser defaults to 0.0.0 and there
  // is no `@` token to contradict.
  if (mod.versionLoc && !isKnownVersion(mod.version)) {
    return [diag('A098', 'error', mod.file, mod.versionLoc, 'module.version',
      'unknown language version ' + mod.version,
      'this compiler knows ' + VERSIONS.join(', ') + '; write @' + VERSIONS[VERSIONS.length - 1] +
        ', or upgrade with a tool that knows ' + mod.version)];
  }

  // A122/A152-A155 — `use module` resolves only from arcod.lock and the
  // vendored arc_modules/<name>/<version>/ tree (B396 slice 4). Callers with
  // no resolver evidence (direct check()/LSP) keep A122: reuse has two
  // supported routes. The CLI resolves first and reports a concrete problem
  // or accepts the module.
  const usedModules = options.usedModules;
  for (const use of mod.uses) {
    if (use.what !== 'module') continue;
    if (!usedModules) {
      diags.push(diag('A122', 'error', mod.file, use.loc, 'use.module',
        'use module ' + use.name + ' loads nothing: no compiler or runtime loads modules',
        'reuse a body through the registry (use capability + a plugin package, docs/plugin-registry.md) or through external service + endpoint(url) + io.remote'));
      continue;
    }
    const problems = moduleProblemsFor(usedModules, use);
    for (const problem of problems) {
      // Literal codes keep the public catalogue scan (docs-codes.test.ts)
      // able to see A152-A155; the resolver returns data, check names them.
      const subject = 'use.module';
      if (problem.code === 'A152') {
        diags.push(diag('A152', 'error', mod.file, use.loc, subject, problem.message, problem.hint));
      } else if (problem.code === 'A153') {
        diags.push(diag('A153', 'error', mod.file, use.loc, subject, problem.message, problem.hint));
      } else if (problem.code === 'A154') {
        diags.push(diag('A154', 'error', mod.file, use.loc, subject, problem.message, problem.hint));
      } else {
        diags.push(diag('A155', 'error', mod.file, use.loc, subject, problem.message, problem.hint));
      }
    }
    if (problems.length === 0 && resolvedModulesFor(usedModules, use).length === 0) {
      diags.push(diag('A152', 'error', mod.file, use.loc, 'use.module',
        'use module ' + use.name + ' is not resolved from arcod.lock',
        'vendor it with `arcod deps add <name>@<version> --from <dir>`; see docs/rfc-dependencies.md'));
    }
  }

  // A066 — two declarations of one name are ambiguous: every emitter keys by
  // name, so the second silently replaced the first in the generated service.
  const declaredNames = new Map<string, Loc>();
  const declareOnce = (kind: string, name: string, loc: Loc): void => {
    if (declaredNames.has(kind + ' ' + name)) {
      diags.push(diag('A066', 'error', mod.file, loc, kind + 's.' + name,
        kind + ' ' + name + ' is declared twice', 'rename one of them'));
      return;
    }
    declaredNames.set(kind + ' ' + name, loc);
  };
  for (const decl of mod.types) declareOnce('type', decl.name, decl.loc);
  for (const decl of mod.enums) declareOnce('enum', decl.name, decl.loc);
  for (const decl of mod.errors) declareOnce('error', decl.name, decl.loc);
  for (const decl of mod.services) declareOnce('service', decl.name, decl.loc);
  for (const decl of mod.workflows) declareOnce('workflow', decl.name, decl.loc);
  for (const decl of mod.environments) declareOnce('environment', decl.name, decl.loc);

  // A102 — one name is not merely odd: every generated metadata map is an
  // object literal keyed by name, and a `__proto__` key sets the prototype
  // instead of a property. A field of this name vanished from the published
  // OpenAPI (`properties` lost it, `required` too) while the DDL kept the
  // column and the runtime wrote it, and a *type* of this name crashed
  // `arcod build` with "uniques.some is not a function" after check had said
  // the file was clean. The toolchain cannot carry the name at all, so the
  // file has to stop at check time instead of drifting or crashing later.
  const RESERVED_NAMES = new Set(['__proto__']);
  const reservedName = (kind: string, name: string, loc: Loc, path: string): void => {
    if (!RESERVED_NAMES.has(name)) return;
    diags.push(diag('A102', 'error', mod.file, loc, path,
      kind + ' name ' + name + ' is reserved',
      'generated metadata is keyed by name, so this key disappears from the published schema; rename it (proto, metadata)'));
  };
  for (const decl of mod.types) {
    reservedName('type', decl.name, decl.loc, 'types.' + decl.name);
    if (decl.type.kind !== 'record') continue;
    for (const field of decl.type.fields) {
      reservedName('field', field.name, field.loc, 'types.' + decl.name + '.fields.' + field.name);
    }
  }
  for (const decl of mod.enums) reservedName('enum', decl.name, decl.loc, 'enums.' + decl.name);
  for (const decl of mod.errors) {
    reservedName('error', decl.name, decl.loc, 'errors.' + decl.name);
    for (const field of decl.fields) {
      reservedName('field', field.name, field.loc, 'errors.' + decl.name + '.fields.' + field.name);
    }
  }
  for (const svc of mod.services) {
    reservedName('service', svc.name, svc.loc, 'services.' + svc.name);
    for (const op of svc.contract) {
      reservedName('operation', op.name, op.loc, 'services.' + svc.name + '.contract.' + op.name);
      for (const param of op.params) {
        reservedName('parameter', param.name, param.loc, 'services.' + svc.name + '.contract.' + op.name + '.params.' + param.name);
      }
    }
  }
  for (const ui of mod.uis) reservedName('ui', ui.name, ui.loc, 'uis.' + ui.name);

  for (const svc of mod.services) {
    const opNames = new Set<string>();
    for (const op of svc.contract) {
      if (opNames.has(op.name)) {
        diags.push(diag('A066', 'error', mod.file, op.loc, 'services.' + svc.name + '.ops.' + op.name,
          'operation ' + op.name + ' is declared twice', 'rename one of them'));
      }
      opNames.add(op.name);
      // Two parameters of one name are one key in the request object and two
      // entries in OpenAPI, where the name is what binds the value.
      const paramNames = new Set<string>();
      for (const param of op.params) {
        if (paramNames.has(param.name)) {
          diags.push(diag('A066', 'error', mod.file, param.loc, `services.${svc.name}.contract.${op.name}.params.${param.name}`,
            `parameter ${param.name} is declared twice in ${op.name}`, 'rename one of them'));
        }
        paramNames.add(param.name);
      }
      // A118 — a parameter default is a literal every runtime compiles in: an
      // omitted parameter reads it in Node, Python and Go alike. Anything
      // computed, or a null on a non-'?' parameter, cannot be one value in three
      // runtimes, so it is a contract error and not a build-time guess.
      for (const param of op.params) {
        if (param.default === undefined) continue;
        const resolved = defaultValue(mod, param.type, param.default);
        if (resolved.ok) continue;
        diags.push(diag('A118', 'error', mod.file, param.loc, `services.${svc.name}.contract.${op.name}.params.${param.name}`,
          `default of parameter ${param.name} is invalid: ${resolved.reason}`,
          'use a literal of the parameter type'));
      }
    }
  }

  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    const fieldNames = new Set<string>();
    for (const field of decl.type.fields) {
      if (fieldNames.has(field.name)) {
        diags.push(diag('A066', 'error', mod.file, field.loc, 'types.' + decl.name + '.fields.' + field.name,
          'field ' + field.name + ' is declared twice in ' + decl.name, 'rename one of them'));
      }
      fieldNames.add(field.name);
    }
  }

  // The same rule inside an error body: a second field would overwrite the
  // first in the response, and the first would never be filled.
  for (const decl of mod.errors) {
    const fieldNames = new Set<string>();
    for (const field of decl.fields) {
      if (fieldNames.has(field.name)) {
        diags.push(diag('A066', 'error', mod.file, field.loc, 'errors.' + decl.name + '.fields.' + field.name,
          'field ' + field.name + ' is declared twice in ' + decl.name, 'rename one of them'));
      }
      fieldNames.add(field.name);
    }
  }

  // ...and inside an enum: `enum E { a, b, a }` generated a switch with two
  // arms for the same name, and fmt printed both.
  for (const decl of mod.enums) {
    // A100 — an enum with no values is not a narrow type, it is a type that
    // admits nothing: OpenAPI publishes `"enum": []` (invalid JSON Schema,
    // since the keyword needs at least one element) and the boundary rejects
    // every value with an empty "must be one of " list. Neither failure names
    // the declaration, so the file has to stop at check time.
    if (decl.values.length === 0) {
      diags.push(diag('A100', 'error', mod.file, decl.loc, 'enums.' + decl.name,
        'enum ' + decl.name + ' declares no values',
        'declare at least one value; an empty enum publishes "enum": [] and rejects every value'));
    }
    const seenValues = new Set<string>();
    decl.values.forEach((value, index) => {
      if (seenValues.has(value)) {
        diags.push(diag('A066', 'error', mod.file, decl.valueLocs?.[index] ?? decl.loc, 'enums.' + decl.name,
          'value ' + value + ' is declared twice in ' + decl.name, 'rename one of them'));
      }
      seenValues.add(value);
    });
  }

  // A101 — a chain of bare aliases that never reaches a shape: with
  // `type A = B` and `type B = A`, OpenAPI published `"$ref": "B"` for A and
  // `"$ref": "A"` for B — a model no tool can dereference — and an operation
  // returning A had nothing the service could build. A cycle through a record
  // is a recursive shape, not this: the walk only follows type names, so a
  // record ends it.
  const aliases = new Map(mod.types.map((decl) => [decl.name, decl.type]));
  const reportedCycles = new Set<string>();
  // A name once walked to a shape never needs walking again: without this,
  // a long alias chain (`type A0 = A1` … `type A9999 = int`) cost one full
  // walk per declaration, which turned a 20k-line header into minutes of
  // checking. Every walk now ends at a shape a name already knows, or at a
  // cycle.
  const reachesShape = new Set<string>();
  for (const decl of mod.types) {
    if (reachesShape.has(decl.name)) continue;
    const chain: string[] = [decl.name];
    const onPath = new Map<string, number>([[decl.name, 0]]);
    let current: TypeExpr = decl.type;
    let cycleAt: number | null = null;
    while (current.kind === 'named' && aliases.has(current.name)) {
      const seenAt = onPath.get(current.name);
      if (seenAt !== undefined) {
        cycleAt = seenAt;
        break;
      }
      onPath.set(current.name, chain.length);
      chain.push(current.name);
      current = aliases.get(current.name) as TypeExpr;
    }
    if (cycleAt !== null) {
      const cycle = chain.slice(cycleAt);
      const members = cycle.slice().sort();
      const key = members.join(',');
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key);
        const head = cycle[0];
        const loc = mod.types.find((item) => item.name === head)?.loc ?? decl.loc;
        const path = cycle.join(' -> ') + ' -> ' + head;
        const subject = members.length === 1
          ? 'type ' + members[0] + ' refers to itself'
          : 'types ' + members.join(', ') + ' refer to each other';
        diags.push(diag('A101', 'error', mod.file, loc, 'types.' + head,
          subject + ' and to no shape (' + path + ')',
          'give one of them a record, a builtin or an enum; a cycle of aliases publishes $ref ' + path));
      }
      continue;
    }
    for (const name of chain) reachesShape.add(name);
  }

  // A066 — two examples of one service with the same name: the run reports
  // them by name, so one result would shadow the other.
  for (const svc of mod.services) {
    const exampleNames = new Set<string>();
    for (const example of svc.examples) {
      if (exampleNames.has(example.name)) {
        diags.push(diag('A066', 'error', mod.file, example.loc, 'services.' + svc.name + '.examples.' + example.name,
          'example ' + example.name + ' is declared twice in ' + svc.name, 'rename one of them'));
      }
      exampleNames.add(example.name);
    }
  }

  // A067 — a workflow or step clause written twice: the parser keeps the
  // first value, so the copy would vanish without a word.
  for (const wf of mod.workflows) {
    for (const item of wf.duplicates ?? []) {
      diags.push(diag('A067', 'error', mod.file, item.loc, 'workflows.' + wf.name,
        'clause ' + item.key + ' is declared twice',
        'keep one: the first value is the one that is used'));
    }
    for (const st of wf.steps) {
      for (const item of st.duplicates ?? []) {
        diags.push(diag('A067', 'error', mod.file, item.loc, 'workflows.' + wf.name + '.steps.' + st.name,
          'clause ' + item.key + ' is declared twice',
          'keep one: the first value is the one that is used'));
      }
    }
  }

  // A067 — one operation declares the same clause twice. The AST keeps both,
  // every reader takes the first, and the second silently does nothing.
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      const seenClauses = new Map<string, number>();
      for (const clause of op.clauses) {
        const key = clause.kind === 'onerror' ? 'on error ' + clause.error : clause.kind;
        const first = seenClauses.get(key);
        if (first !== undefined) {
          diags.push(diag('A067', 'error', mod.file, clause.loc, 'services.' + svc.name + '.ops.' + op.name,
            'clause ' + key + ' is declared twice',
            'keep one: the generated service reads the first, so the second never takes effect'));
          continue;
        }
        seenClauses.set(key, clause.loc.offset);
      }
    }
  }


  // W032 — a bind guarantee is a promise written for the reader. Nothing
  // checks it and no adapter enforces it, so a typo would look like a real
  // durability contract; say what it is instead of dropping it.
  for (const environment of mod.environments) {
    for (const bind of environment.binds) {
      if (bind.guarantees.length === 0) continue;
      diags.push(diag('W032', 'warning', mod.file, bind.loc,
        'environments.' + environment.name + '.binds.' + bind.alias,
        'bind guarantees are declarative: ' + bind.guarantees.join(', '),
        'nothing checks or enforces them; keep them for the reader or drop the clause'));
    }
  }

  // A028 — unknown deploy provider; W019 — unknown deploy argument.
  // Every environment is checked, not only the selected one.
  for (const environment of mod.environments) {
    const deploy = environment.deploy;
    if (!deploy) continue;
    const spec = deployProvider(deploy.provider);
    if (!spec) {
      diags.push(diag('A028', 'error', mod.file, deploy.loc, 'environments.' + environment.name + '.deploy',
        'unknown deploy provider ' + deploy.provider, 'available: ' + deployNames().join(', ')));
      continue;
    }
    for (const key of Object.keys(deploy.args)) {
      if (!(key in spec.args)) {
        diags.push(diag('W019', 'warning', mod.file, deploy.loc, 'environments.' + environment.name + '.deploy',
          'provider ' + deploy.provider + ' does not know argument ' + key,
          'known: ' + Object.keys(spec.args).join(', ')));
      }
      // W034 — the same rule as for binds: a deploy argument reaches the
      // manifest as the string '<expr>' when it is not a literal, and the
      // terraform emitter would write that string into the plan.
      const expr = deploy.args[key];
      if (expr.kind === 'literal') continue;
      diags.push(diag('W034', 'warning', mod.file, expr.loc, 'environments.' + environment.name + '.deploy',
        'deploy argument ' + key + ' is not a literal and no emitter reads it',
        'write a string, number or true/false; deploy arguments are static'));
    }
  }

  // A023 — unknown provider; A025 — one alias bound more than once; A026 — a
  // provider requires an argument. Every environment is checked, not only the
  // selected one: a spec that was clean for `dev` used to fail at
  // `deploy --env prod`, long after the merge, on a binding nobody had read.
  for (const environment of mod.environments) {
    const aliases = new Set<string>();
    // One container per host:port, whichever alias reaches it. A085 below.
    const containers = new Map<string, { image: string; alias: string }>();
    // A managed cloud service has one endpoint, so two binds to the same
    // provider in one cloud environment cannot become two clusters: the plan
    // renders one block and the second binding shared it silently. W045 below.
    const managedSeen = new Map<string, string>();
    for (const bind of environment.binds) {
      const subject = `environments.${environment.name}.binds.${bind.alias}`;
      if (bind.provider !== 'local' && aliases.has(bind.alias)) {
        diags.push(diag('A025', 'error', mod.file, bind.loc, subject,
          `alias ${bind.alias} is bound twice`, 'keep a single provider'));
      }
      aliases.add(bind.alias);
      // W034 — a bind argument reaches an emitter as a literal or not at all:
      // `host`, `port`, `expose` and provider options are read from literal
      // expressions, so `redis(host: someName)` fell back to the default host
      // and the container silently talked to the wrong address.
      for (const [key, expr] of Object.entries(bind.args)) {
        if (expr.kind === 'literal') continue;
        diags.push(diag('W034', 'warning', mod.file, expr.loc, subject,
          `bind argument ${key} is not a literal and no emitter reads it`,
          'write a string, number or true/false; provider options are static'));
      }
      // Capabilities any service asks of this alias; two services may share
      // one alias with different capabilities, and a provider has to satisfy
      // every one of them.
      const capabilities = new Map<string, string>();
      for (const item of mod.services) {
        if (item.external) continue;
        for (const use of item.uses) {
          if (use.alias !== bind.alias) continue;
          const short = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
          capabilities.set(short, use.capability);
        }
      }

      // A068 — `local` is the compiler's own runtime: it serves ids and hash
      // and nothing else. Bound to kv/sql/queue it provisions no container,
      // check stayed clean, and the generated service failed on first use with
      // no address to talk to.
      if (bind.provider === 'local') {
        for (const capability of capabilities.keys()) {
          if (capability === 'ids' || capability === 'hash') continue;
          const alternatives = registry.forCapability(capability);
          diags.push(diag('A068', 'error', mod.file, bind.loc, subject,
            `provider local does not serve ${capability}`,
            alternatives.length > 0 ? 'bind one of: ' + alternatives.join(', ') : `no provider declares ${capability}`));
        }
        continue;
      }

      const spec = registry.get(bind.provider);
      if (!spec) {
        diags.push(diag('A023', 'error', mod.file, bind.loc, subject,
          `unknown provider ${bind.provider}`, 'available: ' + registry.names().join(', ')));
        continue;
      }
      for (const required of spec.requires ?? []) {
        if (!(required in bind.args)) {
          diags.push(diag('A026', 'error', mod.file, bind.loc, subject,
            `provider ${bind.provider} requires argument ${required}`,
            `add ${required}: "..." to bind`));
        }
      }

      // A085 — compose and k8s address a provider container by its host, so two
      // binds that pin different images to one host describe two containers
      // with one name: the emitter wrote the key twice, the later manifest won
      // and the other bind talked to an image that was never started.
      {
        const literal = (key: 'host' | 'port' | 'image'): unknown => {
          const expr = bind.args[key];
          return expr && expr.kind === 'literal' ? expr.value : undefined;
        };
        const host = typeof literal('host') === 'string' ? String(literal('host')) : spec.name;
        const port = typeof literal('port') === 'number' ? Number(literal('port')) : spec.port ?? 0;
        const image = typeof literal('image') === 'string' ? String(literal('image')) : spec.image ?? '';
        const key = host + '|' + port;
        const previous = containers.get(key);
        if (previous && previous.image !== image) {
          diags.push(diag('A085', 'error', mod.file, bind.loc, subject,
            'container ' + host + ' is bound to two images',
            'one host is one container: keep ' + previous.image + ' (from ' + previous.alias + ') or ' + image + ', or give the second bind another host'));
        } else if (!previous) {
          containers.set(key, { image, alias: bind.alias });
        }
      }

      // W035 — a provider reads a fixed set of options. An argument it does
      // not know was accepted and dropped: redis(bogus: 1) looked configured
      // and changed nothing. A plugin without an args map is exempt.
      if (spec.options) {
        const allowed = new Set<string>([...BIND_ARGS, ...spec.options]);
        for (const [key, expr] of Object.entries(bind.args)) {
          if (allowed.has(key)) continue;
          diags.push(diag('W035', 'warning', mod.file, expr.loc, subject,
            'provider ' + bind.provider + ' does not read bind argument ' + key,
            'known arguments: ' + [...allowed].sort().join(', ')));
        }
      }

      // W044 — a managed cloud service has no container to address. The
      // terraform plan provisions the cluster and exports its endpoint, so the
      // bind's host, port and expose are container instructions that cannot
      // be honored: a spec that looks configured deploys a service pointed at
      // the compose host name. The plan and this warning name the same gap.
      const cloud = environment.deploy?.provider;
      if (cloud && CLOUD_PROVIDERS.has(cloud)) {
        const kind = managedResource(bind.provider, cloud);
        if (kind) {
          const previous = managedSeen.get(kind);
          if (previous) {
            diags.push(diag('W045', 'warning', mod.file, bind.loc, subject,
              'binds ' + previous + ' and ' + bind.alias + ' both become one managed ' + kind + ' resource',
              'the cloud assigns a single endpoint, so the plan renders one; drop one bind or give the second its own environment'));
          } else {
            managedSeen.set(kind, bind.alias);
          }
        }
        // W046 — a stateful provider the plan cannot provision. mysql and
        // mariadb are in the managed set but have no yandex resource, so the
        // plan used to look complete while creating nothing for the bind: the
        // app would point at a host that does not exist.
        if (MANAGED_PROVIDERS.has(bind.provider) && kind === null) {
          const hint = cloud === 'aws'
            ? 'the aws plan does not render this provider yet; keep ' + bind.provider + ' for docker or give the cloud environment an external host'
            : 'bind postgres for a managed database, or keep ' + bind.provider + ' for docker and give the cloud environment an external host';
          diags.push(diag('W046', 'warning', mod.file, bind.loc, subject,
            'deploy ' + cloud + ' provisions no ' + bind.provider + ' resource: ' + bind.alias + ' would be wired to nothing',
            hint));
        }
        const endpoint = managedEndpoint(cloud, bind.provider);
        if (endpoint) {
          const dropped = ['host', 'port', 'expose'].filter((key) => bind.args[key]?.kind === 'literal');
          if (dropped.length > 0) {
            const where = cloud === 'yandex'
              ? "a cloud environment's k8s manifest reads them from the endpoints Secret"
              : 'the cloud environment reads the exported outputs';
            diags.push(diag('W044', 'warning', mod.file, bind.loc, subject,
              `managed ${bind.provider} assigns its own endpoint: ${dropped.join(', ')} ignored by \`arcod terraform\``,
              `the plan exports ${endpoint.output}_host and ${endpoint.output}_port; ${where}, so keep host/port for docker or drop them`));
          }
        }
      }

      // A084 — `image` pins the container to an exact reference: redis(image:
      // "redis:7.4"). The emitter writes the value straight into the image
      // line, and a spec string may carry \n, so the value has to be a plain
      // reference here — otherwise one binding rewrites the whole compose file.
      if ('image' in bind.args && spec.image) {
        const expr = bind.args.image;
        const value = expr.kind === 'literal' ? expr.value : undefined;
        if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/@:-]*$/.test(value)) {
          diags.push(diag('A084', 'error', mod.file, expr.loc, subject,
            'bind argument image must be an image reference',
            'write image: "redis:7.4" — a repository with an optional tag or digest, no spaces or line breaks'));
        }
      }

      // A077 — `dim` is the declared width of every embedding this binding
      // returns. Non-literal, zero or fractional values used to reach the
      // emitter and produce a service that compared vectors of different
      // widths on the first request; the contract is static, so it is checked
      // here.
      if ('dim' in bind.args && spec.options?.includes('dim')) {
        const expr = bind.args.dim;
        const value = expr.kind === 'literal' ? expr.value : undefined;
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
          diags.push(diag('A077', 'error', mod.file, expr.loc, subject,
            'bind argument dim must be a positive integer',
            'write dim: 768 — the width every vector of this binding must have'));
        }
      }

      // A024 — the provider does not implement the capability the alias is
      // used for; W029 — a plugin adapter nothing can dispatch.
      if (capabilities.size === 0) continue;
      for (const [capability, declared] of capabilities) {
        if (spec.runtime && registry.signaturesFor(capability).length === 0) {
          diags.push(diag('W029', 'warning', mod.file, bind.loc, subject,
            `${bind.provider} ships a runtime adapter but ${capability} declares no signatures`,
            'add signatures to the capability manifest; without them the generated service cannot dispatch the adapter'));
        }
        // A083 — the provider declares the capability, but the generated
        // runtime has no driver for it: the container starts, jobs execute in
        // process and messages vanish on restart. Silence here read as support.
        if (providerImplements(spec, capability) && spec.noRuntime) {
          const usable = registry.forCapability(capability).filter((name) => !registry.get(name)?.noRuntime);
          diags.push(diag('A083', 'error', mod.file, bind.loc, subject,
            `provider ${bind.provider} cannot serve ${capability} at runtime`,
            spec.noRuntime + (usable.length > 0 ? '; bind one of: ' + usable.join(', ') : '')));
          continue;
        }
        // B117: a kv alias bound to redis next to a sql store used to be
        // A094 ("the runtime has one store"); the emitter now splits the two
        // (entity work on sql, the message/TTL pair on redis), so the bind is
        // the way to ask for a TTL cache and no longer an error.
        if (!providerImplements(spec, capability)) {
          const alternatives = registry.forCapability(capability);
          diags.push(diag('A024', 'error', mod.file, bind.loc, subject,
            `${bind.provider} does not implement ${declared}`,
            alternatives.length > 0 ? `available for ${capability}: ` + alternatives.join(', ') : `${capability} has no providers`));
        }
      }
    }
  }

  const bound = new Map<string, string>();
  for (const bind of env?.binds ?? []) bound.set(bind.alias, bind.provider);

  // A059 — a schema default is one value shared by the DDL, the runtime insert
  // and the OpenAPI schema. It must be a static literal of the field's type;
  // anything computed belongs in the operation body, not in the model.
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    for (const field of decl.type.fields) {
      if (!field.default) continue;
      const resolved = defaultValue(mod, field.type, field.default);
      if (!resolved.ok) {
        diags.push(diag('A059', 'error', mod.file, field.loc, `types.${decl.name}.${field.name}`,
          `default of ${field.name} is invalid: ${resolved.reason}`,
          'use a literal that matches the field type'));
        continue;
      }
      // A060 — the default is the right kind of literal but not a legal value
      // of the constrained type: an email default that is not an address, an
      // enum default outside the enum. The runtime would reject the very row
      // the schema itself inserts, so it is a model error, not a warning.
      const constraint = constraintOf(mod, field.type);
      const violation = describeViolation(constraint, resolved.value);
      if (violation) {
        diags.push(diag('A060', 'error', mod.file, field.loc, `types.${decl.name}.${field.name}`,
          `default of ${field.name} violates its type: ${violation}`,
          'pick a value the constrained type accepts'));
      }
      // A string bound is a length: a default shorter than min or longer than
      // max would insert the row the schema promises clients never see.
      const lengths = lengthBoundsOf(mod, field.type);
      if (typeof resolved.value === 'string') {
        const length = [...resolved.value].length;
        const outside = lengths.min !== null && length < lengths.min
          ? 'must be at least ' + lengths.min + ' characters'
          : lengths.max !== null && length > lengths.max
            ? 'must be at most ' + lengths.max + ' characters'
            : null;
        if (outside) {
          diags.push(diag('A060', 'error', mod.file, field.loc, `types.${decl.name}.${field.name}`,
            `default of ${field.name} violates its type: ${outside}`,
            'pick a value inside the declared bounds'));
        }
      }
      // Integer bounds are part of the type too: a default below min or above
      // max would insert the very row the schema promises clients never see.
      const bounds = boundsOf(mod, field.type);
      if (typeof resolved.value === 'number') {
        const outside = bounds.min !== null && resolved.value < bounds.min
          ? 'must be >= ' + bounds.min
          : bounds.max !== null && resolved.value > bounds.max
            ? 'must be <= ' + bounds.max
            : null;
        if (outside) {
          diags.push(diag('A060', 'error', mod.file, field.loc, `types.${decl.name}.${field.name}`,
            `default of ${field.name} violates its type: ${outside}`,
            'pick a value inside the declared bounds'));
        }
      }
    }
  }

  // A061 — an unknown format name would silently degrade to a plain string,
  // so the schema would promise nothing and the runtime would check nothing.
  for (const param of declaredParams(mod)) {
    const unknown = unknownFormatOf(param.type);
    if (unknown !== null) {
      diags.push(diag('A061', 'error', mod.file, param.loc, 'types',
        unknown === ''
          ? 'string(format: ...) needs a format name'
          : `unknown string format ${unknown}`,
        'known formats: email, url'));
    }
  }

  // B128 — a declared type may be refined at the point of use when it names a
  // builtin: `type Slug = string` plus `Slug(max: 40)`. The owner chose this
  // (DECISIONS 2026-11-19): every emitter publishes the bound next to the
  // `$ref`, and check reads the arguments against the builtin's own rule.
  // A086 stays for the case that has no reader anywhere: arguments on a record,
  // an enum or a union, where there is no scalar to refine.
  const declaredTypeNames = new Set([
    ...mod.types.map((decl) => decl.name),
    ...mod.enums.map((decl) => decl.name),
  ]);
  // B396 slice 4: a resolved `use module name` exposes its types and enums
  // under `name.Type`; only the namespace is visible to the importing module,
  // while the vendored declarations stay out of this module's store and DDL.
  if (usedModules) {
    for (const use of mod.uses) {
      if (use.what !== 'module') continue;
      for (const found of resolvedModulesFor(usedModules, use)) {
        for (const decl of [...found.module.types, ...found.module.enums]) {
          declaredTypeNames.add(found.name + '.' + decl.name);
        }
      }
    }
  }
  const typeRoots: TypeExpr[] = [];
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') typeRoots.push(decl.type);
  }
  for (const param of declaredParams(mod)) typeRoots.push(param.type);
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      if (op.returns) typeRoots.push(op.returns);
    }
  }
  for (const wf of mod.workflows) {
    for (const step of wf.steps) {
      for (const param of step.params) typeRoots.push(param.type);
      if (step.returns) typeRoots.push(step.returns);
    }
  }
  const seenRefinements = new Set<string>();
  for (const root of typeRoots) {
    walkTypeExpr(root, (type) => {
      if (type.kind !== 'named' || type.args.length === 0) return;
      if (!declaredTypeNames.has(type.name)) return;
      const key = type.loc.offset + ':' + type.name;
      if (seenRefinements.has(key)) return;
      seenRefinements.add(key);
      // A type that finally names a builtin has a scalar to refine, so the
      // arguments are read the way the builtin's own are (A087 for a typo or a
      // bound that is not a number). Everything else keeps A086: a record, an
      // enum or a union has no bound for an emitter to publish.
      const builtin = aliasBuiltinOf(mod, type.name);
      const rule = builtin === null ? null : aliasArgRule(builtin);
      if (builtin !== null && rule === null) {
        diags.push(diag('A087', 'error', mod.file, type.loc, 'types.' + type.name,
          type.name + ' refines ' + builtin + ', which takes no arguments',
          'drop the arguments: ' + builtin + ' has no bound to refine'));
        return;
      }
      if (builtin !== null && rule !== null) {
        for (const arg of type.args) {
          if (arg.isType) {
            diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
              type.name + ' refines ' + builtin + ', which takes no type argument',
              'drop the argument on the use site and write it on the declaration'));
            continue;
          }
          if (arg.name === undefined || !rule.named.includes(arg.name)) {
            diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
              'unknown argument ' + (arg.name === undefined ? '(positional)' : '"' + arg.name + '"') + ' for ' + type.name
                + ' (it refines ' + builtin + ')',
              'known arguments on ' + type.name + ': ' + rule.named.join(', ')));
            continue;
          }
          if (arg.name === 'min' || arg.name === 'max') {
            const numeric = (arg.value.kind === 'literal' && typeof arg.value.value === 'number') || arg.value.kind === 'duration';
            if (!numeric) {
              diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
                type.name + '(' + arg.name + ':) needs a number',
                'write a literal bound, e.g. ' + type.name + '(max: 80)'));
            }
          }
          if (arg.name === 'format' && builtin === 'string') {
            const written = arg.value.kind === 'literal' ? arg.value.value : arg.value.kind === 'ident' ? arg.value.name : null;
            if (typeof written !== 'string' || written === '') {
              diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
                type.name + '(format: ...) needs a format name',
                'known formats: email, url'));
            } else if (written !== 'email' && written !== 'url' && written !== 'uri') {
              diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
                'unknown string format ' + written + ' on ' + type.name,
                'known formats: email, url'));
            }
          }
        }
        // A090 on the narrowed bound: `type Slug = string(max: 40)` plus
        // `Slug(min: 50)` admits nothing, and each half alone looked fine.
        if (type.args.some((arg) => arg.name === 'min' || arg.name === 'max')) {
          const lengths = lengthBoundsOf(mod, type);
          const numeric = boundsOf(mod, type);
          const empty = lengths.min !== null && lengths.max !== null && lengths.min > lengths.max
            ? lengths
            : numeric.min !== null && numeric.max !== null && numeric.min > numeric.max
              ? numeric
              : null;
          if (empty !== null) {
            const written = mod.source.slice(type.loc.offset, type.loc.end).replace(/\s+/g, ' ');
            diags.push(diag('A090', 'error', mod.file, type.loc, 'types.' + type.name,
              written + ' admits no value',
              'write min no greater than max'));
          }
        }
        return;
      }
      diags.push(diag('A086', 'error', mod.file, type.loc, 'types.' + type.name,
        'arguments on ' + type.name + ' are ignored: ' + type.name + ' is a declared type, not a builtin',
        'write them where ' + type.name + ' is declared, e.g. type ' + type.name + ' = string(min: …)'));
    });
  }

  // A087 — a builtin reads a fixed set of arguments. `string(mx: 80)` or
  // `int(max: 5)` was accepted and dropped: the OpenAPI schema and the runtime
  // both carried no bound, so the model promised a limit it never enforced.
  for (const root of typeRoots) {
    walkTypeExpr(root, (type) => {
      if (type.kind !== 'named' || type.args.length === 0) return;
      if (declaredTypeNames.has(type.name)) return;
      if (!BUILTIN_TYPE_NAMES.has(type.name)) return;
      const rule = BUILTIN_ARG_RULES[type.name];
      if (!rule) {
        diags.push(diag('A087', 'error', mod.file, type.loc, 'types.' + type.name,
          type.name + ' takes no arguments', 'drop them: no emitter reads a refinement here'));
        return;
      }
      let positional = 0;
      for (const arg of type.args) {
        if (arg.isType) {
          positional += 1;
          continue;
        }
        if (arg.name === undefined || !rule.named.includes(arg.name)) {
          diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
            'unknown argument ' + (arg.name === undefined ? '(positional)' : '\"' + arg.name + '\"') + ' for ' + type.name,
            rule.hint));
        }
        if (typeof arg.name === 'string' && rule.named.includes(arg.name) && (arg.name === 'min' || arg.name === 'max')) {
          const numeric = (arg.value.kind === 'literal' && typeof arg.value.value === 'number') || arg.value.kind === 'duration';
          if (!numeric) {
            diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
              type.name + '(' + arg.name + ':) needs a number' + (type.name === 'bytes' ? ' or a duration' : ''),
              type.name === 'int' ? 'write a whole number, e.g. int(max: 100)' : 'write a literal bound, e.g. ' + type.name + '(max: 80)'));
          } else if (type.name === 'int' && !(arg.value.kind === 'literal' && Number.isInteger(arg.value.value))) {
            diags.push(diag('A087', 'error', mod.file, arg.loc, 'types.' + type.name,
              'int(' + arg.name + ':) needs a whole number',
              'the bound of an integer is an integer, e.g. int(max: 100)'));
          } else if (arg.value.kind === 'duration'
            && (TRIGGER_UNITS.includes((arg.value.unit ?? '').toLowerCase())
              || (type.name === 'bytes' && !BOUND_SIZE_UNITS.includes((arg.value.unit ?? '').toLowerCase())))) {
            // A099 — a bound is a count, a size or nothing: bytes(max: 5s)
            // read the 5 and dropped the unit, so check stayed clean, OpenAPI
            // published five bytes and the runtime enforced five bytes. A
            // byte bound with no size unit (bytes(max: 5q)) loses the unit
            // the same way. The time units only mean something to a trigger.
            const unit = arg.value.unit ?? '';
            const time = TRIGGER_UNITS.includes(unit.toLowerCase());
            diags.push(diag('A099', 'error', mod.file, arg.loc, 'types.' + type.name,
              time
                ? 'a ' + arg.name + ' bound is a size, not a time: ' + arg.value.value + unit
                : 'a ' + arg.name + ' bound has no size unit: ' + arg.value.value + unit,
              type.name === 'bytes'
                ? 'write a size, e.g. bytes(max: 64kb), or a plain byte count, e.g. bytes(max: 512)'
                : 'write a plain number, e.g. ' + type.name + '(max: 80)'));
          }
        }
      }
      if (positional !== rule.positional) {
        diags.push(diag('A087', 'error', mod.file, type.loc, 'types.' + type.name,
          type.name + ' takes ' + (rule.positional === 0 ? 'no type arguments' : rule.positional + ' type argument' + (rule.positional === 1 ? '' : 's'))
            + ', got ' + positional,
          rule.hint));
      }
    });
  }

  // A088 — a name that is neither a builtin nor declared in this module. The
  // emitters treated it as `{}` (an OpenAPI schema of anything), so a typo
  // widened the contract to accept whatever the client sent and the field had
  // no type in GraphQL or in the migration.
  const seenUnknownTypes = new Set<string>();
  for (const root of typeRoots) {
    walkTypeExpr(root, (type) => {
      if (type.kind !== 'named') return;
      if (BUILTIN_TYPE_NAMES.has(type.name)) return;
      if (declaredTypeNames.has(type.name)) return;
      const key = type.loc.offset + ':' + type.name;
      if (seenUnknownTypes.has(key)) return;
      seenUnknownTypes.add(key);
      diags.push(diag('A088', 'error', mod.file, type.loc, 'types.' + type.name,
        'unknown type ' + type.name,
        'declare type ' + type.name + ' = … or use a builtin (' + [...BUILTIN_TYPE_NAMES].join(', ') + ')'));
    });
  }

  // A089 — a declaration named after a builtin shadows it. OpenAPI lists the
  // declaration under components while every use site resolves the builtin
  // first: `type int = string` emitted `{"type": "string"}` for `int` and an
  // `integer` for the field of that type, so the contract contradicted itself
  // and the runtime, the migration and GraphQL each picked a different side.
  // One rule — a builtin name is not a declaration site — keeps them in step.
  for (const decl of [...mod.types, ...mod.enums]) {
    if (!BUILTIN_TYPE_NAMES.has(decl.name)) continue;
    diags.push(diag('A089', 'error', mod.file, decl.loc, 'types.' + decl.name,
      'type ' + decl.name + ' shadows a builtin name',
      'rename the declaration, e.g. ' + decl.name.charAt(0).toUpperCase() + decl.name.slice(1) + ', and keep the builtin ' + decl.name + ' for its own meaning'));
  }
  // A090 — a lower bound above its upper bound admits nothing. Every caller
  // gets a 400, A060 rejects every default, and the schema still advertises
  // the type as usable: a typo in one of the two numbers is the whole cause.
  for (const root of typeRoots) {
    walkTypeExpr(root, (type) => {
      if (type.kind !== 'named') return;
      if (type.name !== 'int' && type.name !== 'number' && type.name !== 'float' && type.name !== 'string' && type.name !== 'bytes') return;
      // A size unit is part of the bound: `bytes(min: 2kb, max: 1kb)` is
      // 2048 > 1024 and admits nothing, while the old literal-only read saw
      // neither number and stayed silent. lengthArg() is the same conversion
      // the schema and the boundary use.
      const sizeBound = type.name === 'string' || type.name === 'bytes';
      let min: number | null = null;
      let max: number | null = null;
      for (const arg of type.args) {
        const bound = sizeBound
          ? lengthArg(arg.value as { kind: string; value?: unknown; unit?: string })
          : arg.value.kind === 'literal' && typeof arg.value.value === 'number' ? arg.value.value : null;
        if (bound === null) continue;
        if (arg.name === 'min') min = bound;
        if (arg.name === 'max') max = bound;
      }
      if (min === null || max === null || min <= max) return;
      // Quote what the author wrote when the source is there: converted bytes
      // in the message would not match the line the diagnostic points at.
      const written = mod.source.slice(type.loc.offset, type.loc.end).replace(/\s+/g, ' ');
      const label = written.includes('min:') ? written : type.name + '(min: ' + min + ', max: ' + max + ')';
      diags.push(diag('A090', 'error', mod.file, type.loc, 'types.' + type.name,
        label + ' admits no value',
        'write min no greater than max'));
    });
  }


  for (const svc of mod.services) {
    if (svc.external) continue;
    // The slice is raw source; mask the comments first (B146).
    const sourceSlice = maskComments(mod.source.slice(svc.loc.offset, svc.loc.end));
    const aliases = new Set(svc.uses.map((u) => u.alias));

    // A003 — provider, host or secret mentioned in the model. Match whole
    // words only: `messages_mysql` is a service name, not a binding, and a
    // substring hit would make the name of your own module an error.
    for (const word of FORBIDDEN_IN_MODEL) {
      if (mentionsWord(sourceSlice, word)) {
        diags.push(diag('A003', 'error', mod.file, svc.loc, 'services', `provider or host ${word} mentioned in the model`, 'move the binding into environment'));
      }
    }

    // A002 — capability is not bound. The exception is a kv alias inside a
    // service that stores in sql: that store serves the alias through its
    // arcod_kv table, and demanding a bind for it would force the author to
    // choose between a redis container nobody read (before B117) and a memory
    // driver that quietly lost the shared store (013-billing-dunning hit
    // exactly this). A bind is optional; with redis the alias gets its own
    // TTL store, without one the sql table carries it.
    const servedByStore = (use: { capability: string }) =>
      use.capability === 'kv' && storageKind(svc) === 'sql';
    for (const use of svc.uses) {
      if (!env) {
        diags.push(diag('A002', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`, `capability ${use.capability} is not bound: no environment`, 'add an environment with bind ' + use.alias));
      } else if (!bound.has(use.alias) && !servedByStore(use)) {
        diags.push(diag('A002', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`, `capability ${use.capability} is not bound in environment ${env.name}`, `add bind ${use.alias} -> <provider>`));
      }
    }


    // A076 — a capability a provider declares can still have no effects and
    // no adapter (`uses analytics: olap` with clickhouse bound): the alias was
    // accepted, the container started, and the generated service knew nothing
    // about it. A plugin that ships signatures is the only other owner.
    for (const use of svc.uses) {
      const short = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
      if (capabilityFor(use.capability) !== null) continue;
      if (registry.signaturesFor(short).length > 0) continue;
      diags.push(diag('A076', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
        `capability ${short} has no effects and no adapter`,
        'a provider may declare it, but the generated service has nothing to call; remove the use, follow the provider through io.remote(endpoint), or install a plugin that declares its effects'));
    }

    // W033 — a `uses` parameter is a note for the reader unless an adapter
    // reads it. Today only `ttl` on a storage capability is executed (it sets
    // the record expiry); anything else — say `consistency: strong` — is
    // silently ignored, and silence reads as a guarantee.
    for (const use of svc.uses) {
      const capability = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
      const storage = capability === 'kv' || capability === 'sql';
      // The olap adapter reads both: orderBy is the MergeTree key and ttl is
      // the row lifetime in the ClickHouse DDL, so neither is declarative.
      for (const name of Object.keys(use.params)) {
        if (storage && name === 'ttl') continue;
        // B287/B354: the sql store reads readOnly and migrations in check and
        // in the migration plan; they are executed flags, not notes.
        if (capability === 'sql' && (name === 'readOnly' || name === 'migrations')) continue;
        const olapShape = capability === 'olap' && (name === 'orderBy' || name === 'ttl');
        if (olapShape) continue;
        diags.push(diag('W033', 'warning', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
          `parameter ${name} on uses ${use.alias} is declarative: nothing reads it`,
          storage
            ? 'storage reads ttl and the sql flags readOnly/migrations; move provider options to bind(...)'
            : 'no adapter reads uses parameters; move provider options to bind(...)'));
      }
    }

    // A009 — duplicate alias
    const seen = new Set<string>();
    // An external service is a callable alias without a local capability.
    for (const item of mod.services) if (item.external) seen.add(item.name);
    const externals = new Set(mod.services.filter((item) => item.external).map((item) => item.name));
    for (const use of svc.uses) {
      // `uses Insurer: endpoint` names the same alias the external service
      // already declares: it is a request for that address, not a second
      // resource of the same name (B280). Everything else still collides.
      const endpointOfExternal = externals.has(use.alias)
        && (use.capability === 'endpoint' || use.capability.endsWith('.endpoint'));
      if (!endpointOfExternal && seen.has(use.alias)) {
        diags.push(diag('A009', 'error', mod.file, use.loc, `services.${svc.name}.uses`, `alias ${use.alias} is declared twice`));
      }
      if (!endpointOfExternal) seen.add(use.alias);
    }

    // A156 — one kv store per service. A body reaches kv through a single
    // door (io.get/set/del/counter) and every kit opens one kv client from
    // KV_URL/REDIS_URL or KV_HOST/KV_PORT, so a second kv alias would silently
    // share the first store while its own bind and env vars are ignored. One
    // kv alias beside a sql store is carried (B117): it is served by redis or
    // the arcod_kv table, still a single kv store.
    const kvUses = svc.uses.filter((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
    if (kvUses.length > 1) {
      const first = kvUses[0]!.alias;
      for (const use of kvUses.slice(1)) {
        diags.push(diag('A156', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
          `service ${svc.name} declares ${kvUses.length} kv stores (${kvUses.map((item) => item.alias).join(', ')}): the runtime opens one kv store per service, so ${use.alias} would share ${first}`,
          'keep one kv alias, or split the service in two when the aliases need separate data'));
      }
    }

    // A157 — one queue store per service. Every kit opens a single queue
    // driver (AMQP_URL, KAFKA_BROKERS or QUEUE_REDIS_URL/QUEUE_URL) and puts
    // topics on the wire by bare name, so a second queue alias would share
    // the first driver while its own bind and provider env are ignored.
    const queueUses = svc.uses.filter((use) => use.capability === 'queue' || use.capability.endsWith('.queue'));
    if (queueUses.length > 1) {
      const first = queueUses[0]!.alias;
      for (const use of queueUses.slice(1)) {
        diags.push(diag('A157', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
          `service ${svc.name} declares ${queueUses.length} queue stores (${queueUses.map((item) => item.alias).join(', ')}): the runtime opens one queue client per service, so ${use.alias} would share ${first}`,
          'keep one queue alias, or split the service in two when the aliases need separate brokers'));
      }
    }

    // A158 — one stream broker per service. The pub/sub client is built from
    // STREAM_REDIS_URL alone and channels carry no alias, so a second stream
    // alias would join the first broker (or its in-process hub) and share the
    // channel namespace.
    const streamUses = svc.uses.filter((use) => use.capability === 'stream' || use.capability.endsWith('.stream'));
    if (streamUses.length > 1) {
      const first = streamUses[0]!.alias;
      for (const use of streamUses.slice(1)) {
        diags.push(diag('A158', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
          `service ${svc.name} declares ${streamUses.length} stream stores (${streamUses.map((item) => item.alias).join(', ')}): the runtime opens one stream broker per service, so ${use.alias} would share ${first}`,
          'keep one stream alias, or split the service in two when the aliases need separate brokers'));
      }
    }

    // A159 — one alias for the capabilities whose runtime reads a single env
    // block: blob (S3_ENDPOINT/S3_BUCKET), vector (VECTOR_URL), olap
    // (CLICKHOUSE_URL/OLAP_URL), mail (SMTP_HOST), identity (KEYCLOAK_URL) and
    // llm (LLM_BASE_URL/LLM_MODEL).
    // Compose suffixed the clashing keys with the alias, but no kit reads them,
    // so a second alias would silently share the first client and backend.
    const singleClientEnv: Record<string, string> = {
      blob: 'S3_ENDPOINT/S3_BUCKET',
      vector: 'VECTOR_URL',
      olap: 'CLICKHOUSE_URL/OLAP_URL',
      mail: 'SMTP_HOST',
      identity: 'KEYCLOAK_URL',
      llm: 'LLM_BASE_URL/LLM_MODEL',
    };
    for (const [cap, envName] of Object.entries(singleClientEnv)) {
      const uses = svc.uses.filter((use) => use.capability === cap || use.capability.endsWith('.' + cap));
      if (uses.length < 2) continue;
      const first = uses[0]!.alias;
      for (const use of uses.slice(1)) {
        diags.push(diag('A159', 'error', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`,
          `service ${svc.name} declares ${uses.length} ${cap} stores (${uses.map((item) => item.alias).join(', ')}): the runtime opens one ${cap} client per service (${envName}), so ${use.alias} would share ${first}`,
          `keep one ${cap} alias, or split the service in two when the aliases need separate backends`));
      }
    }

    // B100.2d — A110 (a two-store service is refused) is gone: the generated
    // service opens one client per alias, writes one migration plan per base
    // and names each store in /healthz. What remains is A114: a record without
    // a base in a two-store service, validated below with the store rules.
    const sqlUses = svc.uses.filter((use) => {
      const base = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
      return base === 'sql';
    });
    // B100.1: a service names its stores per entity — `store Task -> archive`.
    // The rule is validated before A114 so a typo (an unknown record, an alias
    // that is not a sql store here) is reported as itself, not swallowed by
    // the two-store refusal. A113 keeps one entity in one base: two rules that
    // disagree are a silent split of one table in two.
    const sqlAliases = sqlUses.map((use) => use.alias);
    const boundEntities = new Map<string, string>();
    for (const rule of svc.rules) {
      if (rule.kind !== 'store') continue;
      const decl = mod.types.find((type) => type.name === rule.entity);
      const record = decl && decl.type.kind === 'record' ? decl : null;
      if (!record) {
        diags.push(diag('A111', 'error', mod.file, rule.loc, `services.${svc.name}.rules.store`,
          `store ${rule.entity} -> ${rule.alias} does not name a record type`,
          'declare type Task = { … } and write store Task -> ' + (sqlAliases[0] ?? 'store')));
        continue;
      }
      if (!sqlAliases.includes(rule.alias)) {
        diags.push(diag('A112', 'error', mod.file, rule.loc, `services.${svc.name}.rules.store`,
          `store ${rule.entity} -> ${rule.alias}: ${rule.alias} is not a sql store of service ${svc.name}`
            + (sqlAliases.length > 0 ? ' (' + sqlAliases.join(', ') + ')' : ''),
          sqlAliases.length > 0
            ? 'name one of the sql aliases this service declares'
            : 'add uses ' + rule.alias + ': sql, or drop the store rule'));
        continue;
      }
      const previous = boundEntities.get(rule.entity);
      if (previous !== undefined && previous !== rule.alias) {
        diags.push(diag('A113', 'error', mod.file, rule.loc, `services.${svc.name}.rules.store`,
          `store ${rule.entity} is bound to ${previous} and to ${rule.alias}: one entity lives in one base`,
          'keep one store rule per entity'));
        continue;
      }
      boundEntities.set(rule.entity, rule.alias);
    }
    // A114 — a two-store service leaves a record without a base. With one
    // sql alias an unbound record defaults to it (the historical shape); with
    // two there is no honest default, and the earlier A110 refusal is gone now
    // that each alias has its own client, plan and probe (B100.2b-2c). The
    // rule fires per record so the message names the one rule to write.
    if (sqlUses.length > 1) {
      for (const decl of mod.types) {
        if (decl.type.kind !== 'record' || boundEntities.has(decl.name)) continue;
        diags.push(diag('A114', 'error', mod.file, decl.loc, 'services.' + svc.name + '.rules.store',
          'record ' + decl.name + ' has no base: service ' + svc.name + ' names ' + sqlUses.length
            + ' sql stores (' + sqlAliases.join(', ') + ')',
          'write store ' + decl.name + ' -> ' + (sqlAliases[0] ?? 'main')
            + '; one store would take it by default, two have no default'));
      }
    }

    // A054 — unique names a field of a record type; A055 — a violation has a
    // declared error to return; A056 — uniqueness needs a store to hold the
    // claim, otherwise the rule would be decoration.
    for (const rule of svc.rules) {
      if (rule.kind !== 'unique') continue;
      const entity = rule.path.split('.')[0];
      const decl = mod.types.find((type) => type.name === entity);
      const record = decl && decl.type.kind === 'record' ? decl.type : null;
      const missing = record
        ? rule.fields.find((name) => !record.fields.some((item) => item.name === name))
        : rule.path;
      if (!record || missing || rule.fields.length === 0) {
        diags.push(diag('A054', 'error', mod.file, rule.loc, `services.${svc.name}.rules.unique`,
          `unique ${rule.path} does not name a field of a record type`,
          'declare type Task = { … } and write unique Task.title'));
        continue;
      }
      // A091 — a unique claim is a key. MySQL cannot index a JSON column at
      // all or a BLOB without a prefix, and Postgres has no equality operator
      // for json, so the migration failed only at apply time. A container or
      // bytes field cannot carry a unique rule; a scalar can.
      const unindexable = rule.fields
        .map((name) => record.fields.find((field) => field.name === name))
        .find((field) => field && ['bytes', 'json', 'list', 'map'].includes(baseType(mod, field.type)));
      if (unindexable) {
        const base = baseType(mod, unindexable.type);
        diags.push(diag('A091', 'error', mod.file, rule.loc, `services.${svc.name}.rules.unique`,
          `unique ${rule.path} names ${unindexable.name}, a ${base} field a key cannot index`,
          'use a scalar field (string, uuid, datetime, int, …): bytes and list/map/json have no unique key'));
      }
      if (!mod.errors.some((item) => item.name === 'Conflict')) {
        diags.push(diag('A055', 'error', mod.file, rule.loc, `services.${svc.name}.rules.unique`,
          `unique ${rule.path} has no declared error for a violation`,
          'add error Conflict; a second record with the same value returns 409'));
      }
      const storage = svc.uses.find((use) => ['kv', 'sql'].some((name) => use.capability === name || use.capability.endsWith('.' + name)));
      if (!storage) {
        diags.push(diag('A056', 'error', mod.file, rule.loc, `services.${svc.name}.rules.unique`,
          `unique ${rule.path} needs a store to keep the claim`,
          'add uses store: kv(…) or uses store: sql(…)'));
      }
    }


    // A064 — an on error expression names a member field the error does not
    // declare; A065 — every declared error field has to be filled by an on
    // error clause, otherwise the response would always omit it.
    for (const decl of mod.errors) {
      if (decl.fields.length === 0) continue;
      const declaredFields = new Set(decl.fields.map((field) => field.name));
      for (const op of svc.contract) {
        if (op.kind !== 'op') continue;
        const handled = op.clauses
          .filter((clause) => clause.kind === 'errors')
          .flatMap((clause) => (clause.kind === 'errors' ? clause.names : []));
        if (!handled.includes(decl.name)) continue;
        const filled = new Set<string>();
        for (const clause of op.clauses) {
          if (clause.kind !== 'onerror' || clause.error !== decl.name) continue;
          walkExpr(clause.expr, (expr) => {
            if (expr.kind === 'ident' && declaredFields.has(expr.name)) filled.add(expr.name);
            if (expr.kind !== 'member') return;
            if (declaredFields.has(expr.property)) {
              filled.add(expr.property);
              return;
            }
            if (expr.object.kind !== 'ident') return;
            diags.push(diag('A064', 'error', mod.file, expr.loc, `services.${svc.name}.contract.${op.name}.onerror`,
              `on error ${decl.name} names ${expr.object.name}.${expr.property}, which ${decl.name} does not declare`,
              'declare the field on the error or fill a declared one'));
          });
        }
        for (const field of decl.fields) {
          if (filled.has(field.name)) continue;
          diags.push(diag('A065', 'error', mod.file, decl.loc, `services.${svc.name}.contract.${op.name}.onerror`,
            `on error ${decl.name} does not fill field ${field.name}`,
            `write on error ${decl.name}: ${field.name} != null`));
        }
      }
    }

    // A062 — an index names a field of a record type, exactly like unique.
    // An index on a missing field would be a migration that fails at deploy
    // time, so it is caught where the model is read.
    for (const rule of svc.rules) {
      if (rule.kind !== 'index') continue;
      const parts = rule.path.split('.');
      const decl = parts.length === 2 ? mod.types.find((type) => type.name === parts[0]) : undefined;
      const fields = rule.fields ?? (parts.length === 2 ? [parts[1]] : []);
      const valid = decl && decl.type.kind === 'record' && fields.length > 0
        && fields.every((name) => decl.type.kind === 'record' && decl.type.fields.some((item) => item.name === name));
      if (!valid) {
        diags.push(diag('A062', 'error', mod.file, rule.loc, `services.${svc.name}.rules.index`,
          `index ${rule.path} does not name a field of a record type`,
          'declare type Task = { … } and write index Task.dueAt or index Task (tenantId, dueAt)'));
      }
    }

    // A150 — a pre/post predicate the emitted runtime cannot evaluate is a
    // comment, not a guard. B394 compiles the subset below into runtime
    // guards; a call, `is`, record literal or unknown name has no honest
    // translation and must be caught here instead of silently staying
    // declarative.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      for (const clause of op.clauses) {
        if (clause.kind !== 'pre' && clause.kind !== 'post') continue;
        const compiled = compileGuard(clause.expr, guardContext(svc, op, clause.kind === 'post'));
        if (compiled.ok) continue;
        diags.push(diag('A150', 'error', mod.file, clause.expr.loc, `services.${svc.name}.contract.${op.name}.${clause.kind}`,
          `${clause.kind} predicate cannot run as a runtime guard: ${compiled.error}`,
          `write a plain predicate over the parameters${clause.kind === 'post' ? ' and result' : ''} (comparisons, logic, arithmetic, storage calls) or enforce it inside the body`));
      }
    }

    // Collect capability calls from every expression in the service
    const uses = collectCapabilityUses(svc, aliases);

    // A022 — once(...) points at an error the operation does not declare
    for (const rule of svc.rules) {
      if (rule.kind !== 'invariant') continue;
      const once = asOnce(rule.expr);
      if (!once) {
        // W040 — the rule parses and the model is clean, but `arcod test` has
        // nothing to run: a typo (`oncee(read, ...)`) or a predicate v0.1 does
        // not execute turned the invariant into a comment. Say it out loud.
        diags.push(diag('W040', 'warning', mod.file, rule.expr.loc, `services.${svc.name}.rules.${rule.name}`,
          `invariant predicate ${exprLabel(rule.expr)} is not executed by arcod test`,
          'write the observation as once(op, by: field, else: Error); other predicates stay declarative'));
        continue;
      }
      if (!once.elseName) continue;
      const op = svc.contract.find((item) => item.kind === 'op' && item.name === once.target);
      if (op && !errorNames(op).includes(once.elseName)) {
        diags.push(diag('A022', 'error', mod.file, rule.loc, `services.${svc.name}.rules.${rule.name}`, `once(..., else: ${once.elseName}) refers to an error that is not in the ${once.target} contract`, 'add the error to errors or fix else'));
      }
    }

    // A081 — a rule names the operation it checks. `arcod test` resolves that
    // name at run time and answers "operation X not found" in the report, far
    // from the rule that has the typo. Declared op names are right here.
    const opNames = new Set(svc.contract.filter((item) => item.kind === 'op').map((item) => item.name));
    for (const rule of svc.rules) {
      if (rule.kind === 'invariant') {
        const once = asOnce(rule.expr);
        if (once && !opNames.has(once.target)) {
          diags.push(diag('A081', 'error', mod.file, rule.loc, `services.${svc.name}.rules.${rule.name}`,
            `once(${once.target}) names no operation of ${svc.name}`,
            'declare the operation in contract or fix the name'));
        }
      } else if (rule.kind === 'atomic' && !opNames.has(rule.name)) {
        diags.push(diag('A081', 'error', mod.file, rule.loc, `services.${svc.name}.rules`,
          `atomic ${rule.name} names no operation of ${svc.name}`,
          'declare the operation in contract or fix the name'));
      }
    }

    // W042 — a rule that needs a record identifier points at an operation with
    // no uuid parameter. The body plan keys takeIf/seen by that parameter, so
    // the rule degrades to nothing: the spec reads as a guarantee, the service
    // never takes or sees anything.
    for (const rule of svc.rules) {
      let target: string | null = null;
      if (rule.kind === 'invariant') target = asOnce(rule.expr)?.target ?? null;
      else if (rule.kind === 'atomic') target = rule.name;
      else continue;
      if (!target) continue;
      const op = svc.contract.find((item) => item.kind === 'op' && item.name === target);
      if (!op || op.params.some((param) => resolvesTo(mod, param.type, 'uuid'))) continue;
      diags.push(diag('W042', 'warning', mod.file, rule.loc, `services.${svc.name}.rules.${rule.name}`,
        `${rule.name} names ${target}, which has no uuid parameter; the rule has nothing to consume`,
        'give the operation an identifier parameter (uuid) or write the guarantee in the body'));
    }

    // A004 — effect used but not allowed; A021 — explicitly denied
    const checkEffect = (alias: string, op: string, loc: Loc) => {
      if (!svc.effects || !isAllowed(svc.effects.allow, alias, op)) {
        diags.push(diag('A004', 'error', mod.file, loc, `services.${svc.name}.effects`, `effect ${alias}.${op} is not allowed`, `add ${alias}.${op} to allow`));
      }
      if (svc.effects && isDenied(svc.effects.deny, alias, op)) {
        diags.push(diag('A021', 'error', mod.file, loc, `services.${svc.name}.effects`, `effect ${alias}.${op} is denied`, `remove ${alias}.${op} from deny or from the code`));
      }
    };

    for (const use of uses) checkEffect(use.alias, use.op, use.loc);

    // A027 — an operation names an effect whose alias it never declared.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      for (const clause of op.clauses) {
        if (clause.kind !== 'effects') continue;
        for (const entry of clause.names) {
          const [alias, name] = entry.split('.');
          if (!seen.has(alias)) {
            diags.push(diag('A027', 'error', mod.file, clause.loc, `services.${svc.name}.ops.${op.name}.effects`,
              'alias ' + alias + ' is not declared in uses', 'add uses ' + alias + ': …'));
            continue;
          }
          checkEffect(alias, name, clause.loc);
        }
      }
    }

    // Effects implied by generated operation semantics (v0.1 convention)
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      for (const effect of requiredEffects(svc, op)) {
        checkEffect(effect.alias, effect.op, op.loc);
      }
    }

    // W048 — an operation names an effect that fails on someone else's side
    // and declares no error covering the refusal. The contract is the only
    // place errors are announced: an undeclared failure leaves the route to
    // the generic catch, where the caller reads 500 {error: Internal} with no
    // status and no message from the far side. The effect list is the body in
    // this language, so the warning anchors on that clause (B63). A warning,
    // not an error: a body may catch the failure and answer a result instead.
    // Jobs are out: a job has no error contract, and its failure lands in the
    // retry/dead-letter path rather than in a response body.
    // A hint may not name an error the module never declared: following it
    // would answer A078. Suggest one the module has, or say both steps.
    const moduleErrors = new Set(mod.errors.map((error) => error.name));
    const covering = FALLIBLE_ERRORS.filter((name) => moduleErrors.has(name));
    const coverHint = covering.length > 0
      ? 'add ' + covering[0] + ' to errors: '
      : 'declare error Unavailable, then add it to errors: ';
    // A Go body answers the failure with `if err != nil`, not a try/catch, so
    // the hint names the shape that language writes.
    const bodyHint = svc.language === 'go'
      ? 'answer the error in the body (if err != nil)'
      : 'catch the failure in the body';
    // W048 is a warning about a failure the route would turn into a 500. A Go
    // body calls `io.Call` and answers the failure with `if err != nil`, so the
    // scan reads that shape too (B228): the call's error is checked, and the
    // branch returns a result instead of the error.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const declared = new Set(errorNames(op));
      if (FALLIBLE_ERRORS.some((name) => declared.has(name))) continue;
      const reported = new Set<string>();
      for (const clause of op.clauses) {
        if (clause.kind !== 'effects') continue;
        for (const entry of clause.names) {
          const [alias, name] = entry.split('.');
          if (!name || reported.has(entry)) continue;
          const label = fallibleEffect(mod, svc, alias, name);
          if (!label) continue;
          // The body may already handle the failure: the hint above offers
          // a catch as the alternative to declaring an error, so a call the
          // body wraps in try/catch is answered, not lost (B219).
          const bodies = svc.language === 'python' ? options.implPython
            // A Go body arrives as text (B228); a caller that hands Go
            // source in `impl` — the check-only tests — still reads.
            : svc.language === 'go' ? (options.implGoBodies ?? options.impl)
            : options.impl;
          if (bodyCatchesEffect(mod, svc, op, bodies, alias, name)) continue;
          reported.add(entry);
          diags.push(diag('W048', 'warning', mod.file, clause.loc, 'services.' + svc.name + '.contract.' + op.name + '.effects',
            op.name + ' calls ' + label + ', which can fail, and declares no error for it',
            coverHint + op.name + ' with an on error handler, or ' + bodyHint));
        }
      }
    }

    // A044 — an allow/deny entry names an effect the capability does not
    // have. A typo (store.gett) used to be accepted and let nothing through,
    // so the guard looked configured while the operation still failed A004.
    if (svc.effects) {
      const aliasFor = new Map(svc.uses.map((use) => [use.alias, use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability]));
      for (const [listName, entries] of [['allow', svc.effects.allow], ['deny', svc.effects.deny]] as const) {
        for (const entry of entries) {
          const [alias, name] = entry.split('.');
          if (!name || name === '*') continue; // native deny (net/fs/exec) has no dot
          // Another service's operation (an external call or a saga step) is
          // an effect too, and it is named Service.op, not alias.effect.
          const target = mod.services.find((item) => item.name === alias);
          if (target && target.contract.some((item) => item.name === name)) continue;
          const capability = aliasFor.get(alias);
          if (!capability) {
            diags.push(diag('A044', 'error', mod.file, svc.effects.loc, 'services.' + svc.name + '.effects.' + listName,
              'effect ' + entry + ' names alias ' + alias + ', which is not declared in uses',
              'declare the capability or fix the alias'));
            continue;
          }
          const spec = capabilityFor(capability);
          if (!spec) continue; // a plugin capability declares its own methods
          // Own key, not `in`: a typo like store.toString used to pass on the
          // inherited Object.prototype member and name no effect at all.
          if (!Object.hasOwn(spec.effects, name)) {
            diags.push(diag('A044', 'error', mod.file, svc.effects.loc, 'services.' + svc.name + '.effects.' + listName,
              'effect ' + entry + ' does not exist in ' + capability,
              'known: ' + Object.keys(spec.effects).join(', ')));
          }
        }
      }
    }

    // A020 — an effect is both allowed and denied
    if (svc.effects) {
      for (const item of svc.effects.allow) {
        if (svc.effects.deny.includes(item)) {
          diags.push(diag('A020', 'error', mod.file, svc.effects.loc, `services.${svc.name}.effects`, `effect ${item} is both in allow and deny`, 'deny wins, remove it from allow'));
        }
      }
    }

    // W016 — deny entries the compiler cannot enforce in v0.1. Native denies
    // (net, fs, exec) are enforced: bodies are validated to have no imports,
    // no require, no raw network — the io capabilities are the only door.
    if (svc.effects) {
      const native = new Set(['net', 'fs', 'exec']);
      const unenforceable = svc.effects.deny.filter((item) => !item.includes('.') && !native.has(item));
      if (unenforceable.length > 0) {
        diags.push(diag('W016', 'warning', mod.file, svc.effects.loc, `services.${svc.name}.effects.deny`, 'deny is not enforced in v0.1: ' + unenforceable.join(', '), 'restrict access at the environment level'));
      }
    }

    // A005 — write call inside an invariant
    for (const rule of svc.rules) {
      if (rule.kind !== 'invariant') continue;
      walkExpr(rule.expr, (expr) => {
        if (expr.kind !== 'call') return;
        const call = asCapabilityCall(expr, aliases);
        if (call && WRITE_OPS.has(call.op)) {
          diags.push(diag('A005', 'error', mod.file, expr.loc, `services.${svc.name}.rules.${rule.name}`, `write call ${call.alias}.${call.op} in an invariant`, 'invariants describe observations, not changes'));
        }
      });
    }

    // W011 — declared capability never used. An effect allow-list entry is
    // also a declaration of use: it names the effects the model expects.
    const usedAliases = new Set(uses.map((u) => u.alias));
    const allowedAliases = new Set(
      (svc.effects?.allow ?? []).map((entry) => entry.split('.')[0]).filter(Boolean),
    );
    for (const use of svc.uses) {
      if (!usedAliases.has(use.alias) && !allowedAliases.has(use.alias) && !mentionsBareAlias(svc, use.alias)) {
        diags.push(diag('W011', 'warning', mod.file, use.loc, `services.${svc.name}.uses.${use.alias}`, `capability ${use.capability} is declared but not used`));
      }
    }

    // A078 — an error name nothing declares. It would reach the emitter as a
    // handler target and an OpenAPI error, so a typo in `errors:` or
    // `on error` would silently invent an error; A007 would then call it
    // "declared but not handled", which is the wrong complaint.
    const declaredErrorNames = new Set(mod.errors.map((error) => error.name));
    for (const op of svc.contract) {
      for (const clause of op.clauses) {
        const names = clause.kind === 'errors' ? clause.names : clause.kind === 'onerror' ? [clause.error] : [];
        for (const name of names) {
          if (declaredErrorNames.has(name)) continue;
          const where = `services.${svc.name}.contract.${op.name}`;
          diags.push(diag('A078', 'error', mod.file, clause.loc, where,
            `unknown error ${name}: no error ${name} is declared`,
            declaredErrorNames.size > 0
              ? 'declared: ' + [...declaredErrorNames].join(', ')
              : 'declare it with `error ' + name + '`'));
        }
      }
    }

    // A119 — `is` names an error (B179). `reply.ok is true` parsed `true` as an
    // error name, so check stayed quiet and the runtime answered "did not get
    // that error": the reader saw a false value instead of a wrong spec.
    for (const example of svc.examples) {
      for (const section of [example.given, example.when, example.then]) {
        for (const stmt of section) {
          walkExpr(stmt.expr, (expr) => {
            if (expr.kind !== 'is' || declaredErrorNames.has(expr.error)) return;
            const value = expr.error === 'true' || expr.error === 'false';
            diags.push(diag('A119', 'error', mod.file, expr.loc, `services.${svc.name}.examples.${example.name}`,
              '`is` names an error; ' + expr.error + (value ? ' is a value' : ' is not a declared error') + ' — use =='));
          });
        }
      }
    }

    // W039 — a handler for an error the contract does not list. Only `errors:`
    // reaches OpenAPI and the generated status map, so the fields filled by
    // `on error` would never be seen by a client.
    for (const op of svc.contract) {
      const listed = new Set(errorNames(op));
      for (const clause of op.clauses) {
        if (clause.kind !== 'onerror') continue;
        if (listed.has(clause.error)) continue;
        diags.push(diag('W039', 'warning', mod.file, clause.loc, `services.${svc.name}.contract.${op.name}.errors`,
          `on error ${clause.error} is not listed in errors: ${op.name}`,
          `add ${clause.error} to errors: or remove the handler`));
      }
    }

    // A007 — declared error is neither handled nor asserted
    const asserted = collectAssertedErrors(svc);
    const handled = collectHandledErrors(svc);
    for (const op of svc.contract) {
      if (op.kind === 'job') continue;
      for (const errorName of errorNames(op)) {
        if (!declaredErrorNames.has(errorName)) continue;
        if (!asserted.has(errorName) && !handled.has(errorName)) {
          diags.push(diag('A007', 'error', mod.file, op.loc, `services.${svc.name}.contract.${op.name}.errors`, `error ${errorName} is declared but not handled`, `add on error ${errorName} or an example with ${errorName}`));
        }
      }
    }

    // W018 — the spec has no body, so one has to come from outside
    const bodies = svc.language === 'python' ? options.implPython : options.impl;
    const templated = svc.contract
      .filter((op) => op.kind === 'op' && templateFor(op.name))
      // A Python body is keyed <service>/<op> when it sits in its service
      // folder, flat <op> otherwise, the same rule the node bodies use (B147).
      // A Go body is impl/<service>/<op>.go, carried as implGo — the same
      // evidence checkMissingImplBodies reads (B180): without it W018 called a
      // body that exists unspecified.
      .filter((op) => !(svc.language === 'go' && options.implGo?.has(svc.name + '/' + op.name) === true))
      .filter((op) => implBodyKeyFor(bodies, svc.name, op.name) === null)
      .map((op) => op.name);
    if (templated.length > 0) {
      diags.push(diag('W018', 'warning', mod.file, svc.loc, `services.${svc.name}`, 'operation bodies are not specified: ' + templated.join(', '), 'arcod impl generates them, build --reference substitutes a demo body, scaffold leaves a TODO'));
    }

    // A050 — a public operation is the external contract; without a route it
    // has no place in HTTP or OpenAPI, which usually means `public` is a typo.
    if (!svc.external) {
      for (const op of svc.contract) {
        if (op.kind !== 'op' || !op.isPublic) continue;
        if (!routeOf(op)) {
          diags.push(diag('A050', 'error', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`, `public operation ${op.name} has no route`, 'add route: "VERB /path" or drop public'));
        }
      }
    }

    // A082 — an operation declares a singleton clause twice. The router,
    // OpenAPI, the auth guard and the generated client all read the first
    // clause, so the second is dead text that reads like a working endpoint
    // (`route`), a second role set (`roles`) or a second owner.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      for (const kind of ['route', 'roles', 'owner'] as const) {
        const clauses = op.clauses.filter((clause) => clause.kind === kind);
        for (const extra of clauses.slice(1)) {
          diags.push(diag('A082', 'error', mod.file, extra.loc, `services.${svc.name}.contract.${op.name}.${kind}`,
            `${op.name} declares a second ${kind} clause; only the first one is emitted`,
            'keep one ' + kind + ' clause per operation'));
        }
      }
    }

    // W047 — a service declares a role no operation names. The vocabulary is
    // real (A047 rejects an undeclared role), so a role nobody uses reads like
    // an access rule that is enforced, and it is not.
    if (svc.roles.length > 0) {
      const named = new Set<string>();
      for (const op of svc.contract) {
        for (const clause of op.clauses) {
          if (clause.kind === 'roles') for (const role of clause.names) named.add(role);
        }
      }
      for (const role of svc.roles) {
        if (named.has(role)) continue;
        diags.push(diag('W047', 'warning', mod.file, svc.rolesLoc ?? svc.loc, `services.${svc.name}.roles`,
          `role ${role} is declared by the service but no operation names it`,
          'drop it, or add roles: ' + role + ' to an operation'));
      }
    }

    // A070 — a route is "METHOD /path". A bare path used to fall through to
    // GET with path "/" in OpenAPI and in the router, so the operation
    // answered a URL nobody wrote.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      // A139 — an internal op is not published. A route clause would promise
      // an http door the emitter refuses to build, and it would leak into the
      // client and OpenAPI, so it is an error rather than a silent drop (B273).
      if (op.internal) {
        if (routeOf(op)) {
          diags.push(diag('A139', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
            'internal operation ' + op.name + ' declares a route, but an internal op is called in-process and is not published',
            'drop the route clause, or drop `internal` to publish the operation'));
        }
        // B392: all three kits emit an internal op body and run it
        // in-process (Node OWN_OPS, Python dispatch, Go callInternal), so
        // A140 is no longer emitted; a route on it is still A139.
        continue;
      }
      const route = routeOf(op);
      if (!route) continue;
      const parts = route.trim().split(/\s+/);
      const wellFormed = parts.length === 2 && ROUTE_METHODS.has((parts[0] ?? '').toUpperCase()) && parts[1].startsWith('/');
      if (!wellFormed) {
        diags.push(diag('A070', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          'route ' + JSON.stringify(route) + ' must be "METHOD /path" with a known method',
          'for example "GET /v1/tasks" or "ANY /gateway/*"'));
        continue;
      }
      // B392: every kit compiles wildcard and ANY routes now (the Node
      // matcher, the Python regex table, the Go ServeMux patterns). A129 stays
      // reserved and is no longer emitted.
      // A132 — `relay: status` promises the transport code is the result's own
      // status field (B207). Only a wildcard route can carry it: a concrete
      // path means the compiler knows the answer, and a relay there would let
      // the body invent a code the contract never published. The field must be
      // numeric, or the runtime has no code to send.
      if (op.clauses.some((clause) => clause.kind === 'relay')) {
        const wildcard = parts[0].toUpperCase() === 'ANY' || parts[1].endsWith('/*');
        if (!wildcard) {
          diags.push(diag('A132', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
            'relay: status on ' + op.name + ' needs a wildcard route, but ' + JSON.stringify(route) + ' names one path',
            'declare route: "ANY /prefix/*", or drop relay: status and declare status: <code>'));
        } else {
          const field = resolvedRecordFields(mod, op.returns)?.find((entry) => entry.name === 'status');
          if (!field || !numericBaseName(mod, field.type)) {
            diags.push(diag('A132', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
              'relay: status reads the result field status, but ' + op.name + ' does not return a record with a numeric status',
              'return a record such as { status: int, body: string }'));
          }
        }
      }
    }

    // A131 — a stream guard is the body the websocket handshake asks before
    // 101 (B210). It carries exactly one string topic and answers bool; it
    // has no route, and it is meaningless unless the service can name an actor
    // and has a stream to guard. One guard per service: two bodies would make
    // the answer depend on declaration order.
    const streamBound = svc.uses.some((use) => use.capability === 'stream' || use.capability.endsWith('.stream'));
    const identityBound = svc.uses.some((use) => use.capability === 'identity' || use.capability.endsWith('.identity'));
    const guards = svc.contract.filter((op) => op.kind === 'op' && op.streamGuard);
    for (const [index, op] of guards.entries()) {
      const where = 'services.' + svc.name + '.contract.' + op.name;
      if (!streamBound) {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'stream guard ' + op.name + ' is declared but service ' + svc.name + ' does not use stream',
          'add uses stream: stream, or drop the stream modifier'));
      }
      if (!identityBound) {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'stream guard ' + op.name + ' is declared but service ' + svc.name + ' cannot name an actor',
          'add uses auth: identity; the handshake answers 401 before the guard'));
      }
      if (index > 0) {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'service ' + svc.name + ' declares more than one stream guard',
          'keep one auth stream op: the handshake asks exactly one body'));
      }
      const param = op.params[0];
      if (op.params.length !== 1 || !param || param.type.kind !== 'named' || param.type.name !== 'string') {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'stream guard ' + op.name + ' must take exactly one topic: string',
          'write auth stream op ' + op.name + '(topic: string) -> bool'));
      }
      if (!op.returns || op.returns.kind !== 'named' || op.returns.name !== 'bool') {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'stream guard ' + op.name + ' must answer bool',
          'write auth stream op ' + op.name + '(topic: string) -> bool; false refuses the join'));
      }
      if (routeOf(op)) {
        diags.push(diag('A131', 'error', mod.file, op.loc, where,
          'stream guard ' + op.name + ' cannot declare an http route',
          'drop the route: the guard runs in the websocket handshake'));
      }
    }

    // A133 — the python kit carries no identity: its handlers never ask for an
    // actor, so `auth op`, roles and owner would build a service that answers
    // everyone while the model says otherwise (B223). The Go kit verifies the
    // bearer token by JWKS since B305, so only python is refused here now.
    const kitLanguage = (svc.language ?? 'node').toLowerCase();
    if (kitLanguage === 'python') {
      for (const op of svc.contract) {
        if (op.kind !== 'op') continue;
        const roles = op.clauses.find((clause) => clause.kind === 'roles');
        const owner = op.clauses.find((clause) => clause.kind === 'owner');
        if (!op.auth && !roles && !owner) continue;
        diags.push(diag('A133', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          'operation ' + op.name + ' needs an actor or a role, but service ' + svc.name + ' is language: ' + kitLanguage + ' and that kit carries no identity',
          'keep the guarded operation in a node or go service, or drop auth/roles/owner'));
      }
    }

    // A092 — /healthz and /metrics are answered by the runtime itself: the
    // probe and the scrape run before the router, so a declared route at that
    // path is never reached (the HEAD /healthz in the suite was answered by
    // the built-in probe, not by the operation). Name it instead of shadowing.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const parts = route.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const path = parts[1];
      if (path !== '/healthz' && path !== '/metrics') continue;
      diags.push(diag('A092', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
        'route ' + JSON.stringify(route) + ' is answered by the runtime ' + (path === '/healthz' ? 'health probe' : 'metrics endpoint') + ' before the router',
        'declare another path; the ' + (path === '/healthz' ? 'probe' : 'scrape') + ' stays at ' + path));
    }

    // A095 — a query parameter is one string on the wire: the service reads
    // searchParams.get(name), so a repeated name loses every value but the
    // first, and the harness sends String(value). A list or a map in a route
    // without a body therefore cannot round-trip, and the body receives a
    // string where the contract promised a list.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const parts = route.trim().split(/\s+/);
      if (parts.length !== 2) continue;
      const method = parts[0].toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') continue;
      const captures = new Set(Array.from(parts[1].matchAll(/:([A-Za-z0-9_]+)/g)).map((match) => match[1]));
      for (const param of op.params) {
        if (captures.has(param.name)) continue;
        const shape = containerShape(mod, param.type);
        if (!shape) continue;
        diags.push(diag('A095', 'error', mod.file, param.loc, 'services.' + svc.name + '.contract.' + op.name + '.' + param.name,
          'query parameter ' + param.name + ' is a ' + shape + ', and ' + method + ' has no body',
          'send it in a POST body, or narrow the parameter to one scalar'));
      }
    }

    // A097 — a declared success status has to be a body-carrying 2xx. A
    // 4xx/5xx written as `status` would turn a successful call into an error,
    // and 204/205 has no body while every handler of this runtime builds one.
    // A named outcome (B94) is one answer the body may pick, so its code obeys
    // the same rule, names and codes are unique, and at most one outcome is
    // unnamed (that one is the default).
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const declared = op.clauses.find((clause) => clause.kind === 'status');
      if (!declared || declared.kind !== 'status') continue;
      const where = 'services.' + svc.name + '.contract.' + op.name;
      const names = new Map<string, number>();
      const codes = new Map<number, string | null>();
      let anonymous = 0;
      for (const outcome of declared.outcomes) {
        const label = outcome.name ? 'outcome ' + outcome.name + ' (' + outcome.value + ')' : 'status ' + outcome.value;
        if (outcome.value < 200 || outcome.value > 299) {
          diags.push(diag('A097', 'error', mod.file, declared.loc, where,
            label + ' is not a success code',
            'a declared status names the answer of a successful call: write a 2xx, e.g. status: 200'));
        } else if (outcome.value === 204 || outcome.value === 205) {
          diags.push(diag('A097', 'error', mod.file, declared.loc, where,
            label + ' has no body, and this runtime always answers with one',
            'use status: 200 for an action that returns a result'));
        }
        if (outcome.name) {
          if (names.has(outcome.name)) {
            diags.push(diag('A097', 'error', mod.file, declared.loc, where,
              'outcome name ' + outcome.name + ' is declared twice',
              'give each outcome of the operation its own name, e.g. status: created 201, existed 200'));
          }
          names.set(outcome.name, outcome.value);
        } else {
          anonymous += 1;
        }
        const previous = codes.get(outcome.value);
        if (previous !== undefined || codes.has(outcome.value)) {
          diags.push(diag('A097', 'error', mod.file, declared.loc, where,
            'status ' + outcome.value + ' is declared twice (' + (previous ?? 'unnamed') + ' and ' + (outcome.name ?? 'unnamed') + ')',
            'named outcomes answer different codes: the body picks one by name, so two names for one code cannot be told apart'));
        }
        codes.set(outcome.value, outcome.name);
      }
      if (anonymous > 1) {
        diags.push(diag('A097', 'error', mod.file, declared.loc, where,
          'the status clause declares ' + anonymous + ' unnamed outcomes',
          'at most one outcome may be unnamed (it is the default); name the rest: status: created 201, existed 200'));
      }
    }

    // A097 — the same clause on a job answers nobody: a job is consumed from a
    // queue, never requested, so the status would be read by no client.
    for (const op of svc.contract) {
      if (op.kind !== 'job') continue;
      const declared = op.clauses.find((clause) => clause.kind === 'status');
      if (!declared || declared.kind !== 'status') continue;
      diags.push(diag('A097', 'error', mod.file, declared.loc, 'services.' + svc.name + '.jobs.' + op.name,
        'status ' + declared.outcomes.map((outcome) => outcome.value).join('/') + ' on job ' + op.name + ' answers no HTTP call',
        'drop it: a job is consumed from a queue, not requested; a status belongs to an operation'));
    }

    // A108 — a file answer belongs to an http operation and carries text or
    // bytes. On a job the clause answers nobody, and on a record-returning
    // operation the runtime would stringify the record into the download, so
    // the client reads `[object Object]` where the contract promised a file.
    for (const op of svc.contract) {
      const declared = op.clauses.find((clause) => clause.kind === 'file');
      if (!declared || declared.kind !== 'file') continue;
      const where = 'services.' + svc.name + (op.kind === 'job' ? '.jobs.' : '.contract.') + op.name;
      if (op.kind !== 'op') {
        diags.push(diag('A108', 'error', mod.file, declared.loc, where,
          'a file answer on ' + op.name + ' answers no HTTP call',
          'drop it: a job is consumed from a queue, not requested; a file belongs to an operation'));
        continue;
      }
      const returns = op.returns;
      const textual = returns !== null
        && (resolvesTo(mod, returns, 'string') || resolvesTo(mod, returns, 'bytes'));
      if (!textual) {
        diags.push(diag('A108', 'error', mod.file, declared.loc, where,
          'file: sends the body of ' + op.name + ', which does not return string or bytes',
          'declare the operation as -> bytes (or -> string) and return the file from the body'));
      }
    }

    // A071 — every :name in the route has to be an operation parameter. A
    // typo (:tid instead of id) captures a value nobody reads and leaves the
    // argument unbound, and the runtime has nothing to report.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const path = route.trim().split(/\s+/)[1] ?? "";
      const names = path.split("/").filter((segment) => segment.startsWith(":")).map((segment) => segment.slice(1));
      if (names.length === 0) continue;
      for (const name of names) {
        if (op.params.some((param) => param.name === name)) continue;
        diags.push(diag('A071', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          'route parameter :' + name + ' is not an argument of ' + op.name,
          'rename the path segment or declare ' + name + ' as a parameter'));
      }
    }

    // A074 — a query string or fragment in a route path. The router matches
    // url.pathname, which never carries either, so "GET /v1/x?limit=10" is a
    // URL nobody can request; the client's ?limit=10 belongs in a parameter.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const path = route.trim().split(/\s+/)[1] ?? '';
      const mark = path.includes('?') ? '?' : path.includes('#') ? '#' : null;
      if (mark === null) continue;
      diags.push(diag('A074', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
        'route ' + JSON.stringify(route) + ' carries a query string or fragment: the router matches the path only',
        'declare the value as a parameter instead of ' + mark));
    }

    // A075 — an OpenAPI-style {name} capture in a route. Arcod spells a
    // capture :name, so a hand-copied path is a literal segment with braces:
    // the declared parameter is never bound and the operation answers a URL
    // nobody meant to expose.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const path = route.trim().split(/\s+/)[1] ?? '';
      const braces = path.split('/').filter((segment) => /^\{[^{}]+\}$/.test(segment));
      if (braces.length === 0) continue;
      const name = braces[0].slice(1, -1);
      diags.push(diag('A075', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
        'route ' + JSON.stringify(route) + ' uses OpenAPI capture syntax {' + name + '}: arcod spells it :' + name,
        'write :' + name + ' — `arcod adopt` converts an OpenAPI document for you'));
    }

    // A072 — the same :name twice in one route. matchRoute assigns captures
    // in segment order, so the last segment wins and the earlier value is read
    // by nobody: "/v1/locks/:name/:name" matches "/v1/locks/a/b" and the body
    // sees name = "b". A two-segment key needs two names, and a repeated one
    // is almost always a copy-paste slip in the route.
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op);
      if (!route) continue;
      const path = route.trim().split(/\s+/)[1] ?? "";
      const seen = new Set<string>();
      const reported = new Set<string>();
      for (const segment of path.split("/")) {
        if (!segment.startsWith(":")) continue;
        const name = segment.slice(1);
        if (!seen.has(name)) { seen.add(name); continue; }
        if (reported.has(name)) continue;
        reported.add(name);
        diags.push(diag('A072', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          'route parameter :' + name + ' appears twice in ' + JSON.stringify(route),
          'keep one segment: the router binds the last capture, so the earlier one is dropped'));
      }
    }

    // A069 — two operations of one service answer the same method and path.
    // The generated router keeps the first and the second is unreachable, and
    // nothing else would report it. The method is compared case-insensitively,
    // and the path is compared the way matchRoute reads it: empty segments are
    // dropped ("/v1/x/" and "/v1/x" are one route) and a capture is a position,
    // not a name ("/v1/t/:id" and "/v1/t/:tid" are one route). Static segments
    // stay case-sensitive: /v1/x and /v1/X are two different routes.
    if (!svc.external) {
      const routes = new Map<string, string>();
      for (const op of svc.contract) {
        if (op.kind !== 'op') continue;
        const route = routeOf(op);
        if (!route) continue;
        const parts = route.trim().split(/\s+/);
        const pathKey = '/' + parts.slice(1).join(' ').split('/')
          .filter((segment) => segment.length > 0)
          .map((segment) => (segment.startsWith(':') ? ':' : segment))
          .join('/');
        const key = (parts[0] ?? '').toUpperCase() + ' ' + pathKey;
        const first = routes.get(key);
        if (first !== undefined) {
          diags.push(diag('A069', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
            svc.name + '.' + op.name + ' answers the same route as ' + svc.name + '.' + first + ': ' + route,
            'give one of them a distinct method or path, or use one parameter name for the same segment'));
          continue;
        }
        routes.set(key, op.name);
      }
    }

    // A073 — a literal route declared after a matching capture route never
    // runs: matchRoute walks ROUTES in declaration order and a capture segment
    // accepts anything, so "GET /v1/t/:id" answers "/v1/t/new" before the
    // literal operation is even compared. A069 cannot see it because the two
    // patterns are different; the operation just answers nothing, ever.
    if (!svc.external) {
      const ordered: Array<{ op: string; method: string; segments: string[] }> = [];
      for (const op of svc.contract) {
        if (op.kind !== 'op') continue;
        const route = routeOf(op);
        if (!route) continue;
        const parts = route.trim().split(/\s+/);
        const method = (parts[0] ?? '').toUpperCase();
        const segments = parts.slice(1).join(' ').split('/').filter((segment) => segment.length > 0);
        const shadow = ordered.find((prev) =>
          prev.method === method &&
          prev.segments.length === segments.length &&
          prev.segments.every((segment, i) => segment.startsWith(':') || segment === segments[i]) &&
          segments.some((segment, i) => !segment.startsWith(':') && prev.segments[i].startsWith(':')));
        if (shadow) {
          diags.push(diag('A073', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
            svc.name + '.' + op.name + ' can never run: ' + svc.name + '.' + shadow.op + ' answers the same requests first: ' + route,
            'declare the literal route before the capture route, or give it a segment the capture cannot match'));
        }
        ordered.push({ op: op.name, method, segments });
      }
    }

    // Access control: `auth`, `roles:` and `owner:` are enforced by the
    // generated runtime before the body runs, so the model has to be sound.
    const identityAliases = svc.uses
      .filter((use) => use.capability === 'identity' || use.capability.endsWith('.identity'))
      .map((use) => use.alias);
    const rolesClause = (op: OpNode) => op.clauses.find((c) => c.kind === 'roles');
    const ownerClause = (op: OpNode) => op.clauses.find((c) => c.kind === 'owner');
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const roles = rolesClause(op);
      const owner = ownerClause(op);
      const guarded = op.auth || roles || owner;

      // A046 — a guarded operation needs an actor source
      if (guarded && identityAliases.length === 0) {
        diags.push(diag('A046', 'error', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`,
          `operation ${op.name} is guarded but the service has no identity capability`, 'add uses auth: identity — tokens are verified by the provider, roles come from the token'));
      }

      // A047 — a role must exist in the service role vocabulary
      if (roles && roles.kind === 'roles') {
        for (const role of roles.names) {
          if (!svc.roles.includes(role)) {
            diags.push(diag('A047', 'error', mod.file, roles.loc, `services.${svc.name}.contract.${op.name}.roles`,
              `role ${role} is not declared by the service`, 'add roles: ' + role + ' to ' + svc.name + ' or fix the typo'));
          }
        }
      }

      // A048 — a public operation must not require an actor
      if (op.isPublic) {
        if (roles || owner) {
          diags.push(diag('A048', 'error', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`,
            `public operation ${op.name} requires an actor`, 'declare it `auth op` or drop the roles/owner clause'));
        } else {
          const clause = op.clauses.find((c) => c.kind === 'effects');
          const names = clause && clause.kind === 'effects' ? clause.names : [];
          const usesActor = names.some((entry) => identityAliases.includes(entry.split('.')[0]));
          if (usesActor) {
            diags.push(diag('A048', 'error', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`,
              `public operation ${op.name} uses the actor and stays public by accident`, 'declare it `auth op`; resource-level visibility checks stay in the body'));
          }
        }
      }

      // A049 — owner must name a real parameter
      if (owner && owner.kind === 'owner' && !op.params.some((param) => param.name === owner.param)) {
        diags.push(diag('A049', 'error', mod.file, owner.loc, `services.${svc.name}.contract.${op.name}.owner`,
          `owner references unknown parameter ${owner.param}`, 'use one of: ' + op.params.map((param) => param.name).join(', ')));
      }
    }

    // B271 — a periodic job is owned by the runtime: every is a positive
    // duration with a known unit, cron is five valid fields, one schedule per
    // job, and only a job may carry either.
    for (const op of svc.contract) {
      const schedules = op.clauses.filter((clause) => clause.kind === 'every' || clause.kind === 'cron');
      if (schedules.length === 0) continue;
      const where = 'services.' + svc.name + (op.kind === 'job' ? '.jobs.' : '.contract.') + op.name;
      if (op.kind !== 'job') {
        for (const clause of schedules) {
          diags.push(diag('A146', 'error', mod.file, clause.loc, where,
            'only a job can declare a schedule, not ' + op.kind + ' ' + op.name,
            'make it a job or drop every/cron'));
        }
        continue;
      }
      if (schedules.length > 1) {
        diags.push(diag('A146', 'error', mod.file, schedules[1]!.loc, where,
          'job ' + op.name + ' declares more than one schedule',
          'keep one of every: <duration> or cron: "<expr>"'));
      }
      const clause = schedules[0]!;
      if (clause.kind === 'every') {
        if (!TRIGGER_UNITS.includes(clause.unit)) {
          diags.push(diag('A146', 'error', mod.file, clause.loc, where,
            'every: unknown duration unit ' + JSON.stringify(clause.unit), 'use ' + TRIGGER_UNITS.join(', ')));
        } else if (!(clause.value > 0)) {
          diags.push(diag('A146', 'error', mod.file, clause.loc, where,
            'every: ' + clause.value + clause.unit + ' is not a positive interval', 'the interval must be greater than zero'));
        }
      } else {
        const problem = cronProblem(clause.value);
        if (problem) {
          diags.push(diag('A146', 'error', mod.file, clause.loc, where, 'cron: ' + problem,
            'cron: "0 3 * * *" — five fields: minute hour day month weekday'));
        }
      }
    }

    // W017 — jobs are parsed but not executable in v0.1, unless a queue
    // consumer or a schedule is declared: `job ... { on: alias.topic }` and
    // `job ... { every: 30s }` run for real.
    for (const op of svc.contract) {
      if (op.kind !== 'job') continue;
      if (op.clauses.some((clause) => clause.kind === 'consume' || clause.kind === 'every' || clause.kind === 'cron')) continue;
      diags.push(diag('W017', 'warning', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`, `job ${op.name} is not executed in v0.1`, 'no state model or selection condition; TTL is a provider guarantee'));
    }

    // Queue consumers: `on: alias.topic` turns a job into a consumer the
    // runtime starts and stops with the service. The wiring lives here, in
    // the model, so the body stays a plain function of the message.
    for (const op of svc.contract) {
      const consume = op.clauses.find((clause) => clause.kind === 'consume');
      const retry = op.clauses.find((clause) => clause.kind === 'retry');
      if (op.kind !== 'job' && consume) {
        diags.push(diag('A051', 'error', mod.file, consume.loc, `services.${svc.name}.contract.${op.name}`,
          `only a job can consume a queue, not ${op.kind} ${op.name}`, 'make it a job or drop the on: clause'));
        continue;
      }
      if (!consume) {
        const scheduled = op.clauses.some((clause) => clause.kind === 'every' || clause.kind === 'cron');
        if (retry && !scheduled) {
          diags.push(diag('A053', 'error', mod.file, retry.loc, `services.${svc.name}.contract.${op.name}`,
            `retry on ${op.name} has no effect without on: alias.topic`, 'add a queue consumer or drop retry'));
        }
        continue;
      }
      const source = consume.kind === 'consume' ? consume.source : '';
      const [alias] = source.split('.');
      const use = svc.uses.find((item) => item.alias === alias);
      const cap = use && (use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability);
      if (!use || cap !== 'queue') {
        diags.push(diag('A052', 'error', mod.file, consume.loc, `services.${svc.name}.contract.${op.name}`,
          `consumer source ${source} is not a declared queue`, 'add uses ' + alias + ': queue to ' + svc.name));
      }
    }

    // A063 — an example argument that cannot match the parameter
    checkExampleArguments(mod, svc, diags);

    // W012 — operation without examples
    const mentioned = collectMentionedOps(svc);
    for (const op of svc.contract) {
      if (op.kind === 'job') continue;
      if (!mentioned.has(op.name)) {
        diags.push(diag('W012', 'warning', mod.file, op.loc, `services.${svc.name}.contract.${op.name}`, `operation ${op.name} has no examples`));
      }
    }

    // W013 — no budget (strict mode only). Omitting budget is legitimate:
    // the language has `unknown` precisely for undecided numbers.
    if (!svc.budget && options.strict) {
      diags.push(diag('W013', 'warning', mod.file, svc.loc, `services.${svc.name}`, 'budget is not set (optional)', 'add budget with latency or cost once requirements are known'));
    }

    // A008 — budget metric without a comparison
    for (const item of svc.budget?.items ?? []) {
      const needsMetric = item.key === 'latency' || item.key === 'cost';
      const hasComparison = item.op !== null || (item.expr.kind === 'binary' && ['<=', '<', '>=', '>', '=='].includes(item.expr.op));
      if (needsMetric && !hasComparison) {
        diags.push(diag('A008', 'error', mod.file, item.loc, `services.${svc.name}.budget.${item.key}`, 'budget without a metric or unit'));
      }
    }

    // A010 — ordering cycle
    for (const rule of svc.rules) {
      if (rule.kind !== 'ordering') continue;
      const cycle = findCycle(rule.pairs);
      if (cycle) {
        diags.push(diag('A010', 'error', mod.file, rule.loc, `services.${svc.name}.rules.ordering`, 'cycle in ordering: ' + cycle.join(' -> ')));
      }
    }
  }

  // A040 — one module builds one page: a second ui is silently unreachable,
  // so it is an error while the emitters still read uis[0].
  if (mod.uis.length > 1) {
    for (const extra of mod.uis.slice(1)) {
      diags.push(diag('A040', 'error', mod.file, extra.loc, 'ui.' + extra.name,
        'only one ui is emitted per module; ' + mod.uis[0].name + ' is the page',
        'merge this ui into ' + mod.uis[0].name + ' or split the module'));
    }
  }

  // A018 — ui references an operation that does not exist
  for (const ui of mod.uis) {
    const assetsMode = ui.assets !== null;
    // A147 — a custom page names a directory inside the project and does not
    // mix in clauses that belong to the generated layouts. A typo or an
    // absolute path would otherwise build a page that silently ignores it.
    if (assetsMode) {
      const problem = uiAssetsPathProblem(ui.assets ?? '');
      if (problem) {
        diags.push(diag('A147', 'error', mod.file, ui.clauseLocs?.assets ?? ui.loc, 'ui.' + ui.name + '.assets',
          'ui assets: ' + problem,
          'use a relative directory inside the project, for example "web" or "frontend/dist"'));
      }
      const written = (key: string): boolean => Object.hasOwn(ui.clauseLocs ?? {}, key);
      const generated: Array<[string, boolean]> = [
        ['layout', written('layout')],
        ['render', written('render')],
        ['locale', written('locale')],
        ['locales', written('locales')],
        ['theme', written('theme')],
        ['history', ui.history !== null],
        ['send', ui.send !== null],
        ['start', ui.start !== null],
        ['join', ui.join !== null],
        ['state', ui.state !== null],
        ['advance', ui.advance !== null],
      ];
      for (const [key, present] of generated) {
        if (!present) continue;
        diags.push(diag('A147', 'error', mod.file, ui.clauseLocs?.[key] ?? ui.loc, 'ui.' + ui.name + '.' + key,
          'assets is a custom page; ' + key + ' is only read by generated pages',
          'remove ' + key + ' or drop assets'));
      }
      if (ui.slides.length > 0) {
        diags.push(diag('A147', 'error', mod.file, ui.slides[0]!.loc, 'ui.' + ui.name + '.slides',
          'assets is a custom page; slides are only rendered by generated pages',
          'remove the slides or drop assets'));
      }
      if (ui.screens.length > 0) {
        diags.push(diag('A147', 'error', mod.file, ui.screens[0]!.loc, 'ui.' + ui.name + '.screens',
          'assets is a custom page; screens are only rendered by generated pages',
          'remove the screens or drop assets'));
      }
      if (ui.route !== '/') {
        diags.push(diag('A147', 'error', mod.file, ui.clauseLocs?.route ?? ui.loc, 'ui.' + ui.name + '.route',
          'a custom assets page is served at /; route: ' + ui.route + ' would be ignored',
          'use route: "/" or drop route'));
      }
    }
    // Component screens are their own page mode: validate them before the
    // layout clauses below, which do not apply to a screen page.
    checkUiScreens(mod, ui, diags);
    // A042 — slides are a presentation feature. Any other layout drops them,
    // so the author's text never reaches the browser; say so at the slides.
    if (!assetsMode && ui.screens.length === 0 && ui.slides.length > 0 && ui.layout !== 'presentation') {
      diags.push(diag('A042', 'error', mod.file, ui.slides[0].loc, 'ui.' + ui.name + '.slides',
        'slides are only rendered by layout: presentation',
        'add layout: presentation or move the text into the page'));
    }
    // W030 — ssr without a first screen to render is a page that only looks
    // server-rendered: nothing can be fetched without input at request time.
    if (!assetsMode && ui.screens.length === 0 && ui.render === 'ssr' && (ui.layout === null || ui.layout === 'forms') && !ssrDataOp(mod, ui)) {
      diags.push(diag('W030', 'warning', mod.file, ui.loc, 'ui.' + ui.name,
        'render: ssr has no first-screen data: no public GET operation takes no path parameter',
        'add a parameterless GET operation or use render: static'));
    }
    if (ui.impl !== 'spa') {
      diags.push(diag('A019', 'error', mod.file, ui.loc, 'ui.' + ui.name, 'ui kind ' + ui.impl + ' is not supported in v0.1', 'use kind: spa'));
    }
    // A043 — every layout reads its own clauses. A clause written for another
    // layout used to parse and be ignored, so the page lost the author's link
    // between the markup and an operation without a word.
    const layoutClauses: Array<[keyof UiNode & ('history' | 'send' | 'start' | 'join' | 'state' | 'advance'), string[]]> = [
      ['history', ['chat']], ['send', ['chat']],
      ['start', ['chat', 'presentation']],
      ['join', ['presentation']], ['state', ['presentation']], ['advance', ['presentation']],
    ];
    for (const [key, layouts] of layoutClauses) {
      const ref = ui[key];
      if (assetsMode || !ref || layouts.includes(ui.layout ?? 'forms')) continue;
      const loc = ui.clauseLocs?.[key] ?? ui.loc;
      diags.push(diag('A043', 'error', mod.file, loc, 'ui.' + ui.name + '.' + key,
        key + ' is only read by layout: ' + layouts.join(' or '),
        'add layout: ' + layouts[0] + ' or remove the clause'));
    }
    // A036 — a chat layout must say which operation is the transcript and
    // which one sends a message; the page is not allowed to guess by name.
    if (!assetsMode && ui.layout === 'chat') {
      for (const key of ['history', 'send'] as const) {
        const ref = ui[key];
        if (!ref) {
          diags.push(diag('A036', 'error', mod.file, ui.loc, 'ui.' + ui.name,
            'layout: chat requires ' + key + ': Service.op',
            'specify the operation that ' + (key === 'history' ? 'reads history' : 'sends a message')));
          continue;
        }
        const [svcName, opName] = ref.split('.');
        const target = mod.services.find((item) => item.name === svcName);
        const op = target?.contract.find((item) => item.name === opName && item.kind === 'op' && item.isPublic);
        if (!target || !op) {
          diags.push(diag('A036', 'error', mod.file, ui.loc, 'ui.' + ui.name,
            ref + ' is not a public operation of the module', 'history/send must reference a public op'));
        }
      }
      if (ui.start) {
        const [svcName, opName] = ui.start.split('.');
        const target = mod.services.find((item) => item.name === svcName);
        const op = target?.contract.find((item) => item.name === opName && item.kind === 'op' && item.isPublic);
        if (!target || !op) {
          diags.push(diag('A036', 'error', mod.file, ui.loc, 'ui.' + ui.name,
            ui.start + ' is not a public operation of the module', 'start creates a dialogue and returns its id'));
        }
      }
    }

    // A040 — a presentation has two audiences (host and guests); each
    // capability must name its operation instead of guessing.
    if (!assetsMode && ui.layout === 'presentation') checkPresentation(mod, ui, diags);

    for (const ref of ui.uses) {
      const parts = ref.split('.');
      const svc = mod.services.find((item) => item.name === parts[0]);
      const op = svc?.contract.find((item) => item.name === parts[1] && item.kind === 'op');
      if (!svc || !op) {
        diags.push(diag('A018', 'error', mod.file, ui.loc, 'ui.' + ui.name + '.uses', 'ui references a nonexistent operation ' + ref));
      } else if (!routeOf(op)) {
        diags.push(diag('A018', 'error', mod.file, ui.loc, 'ui.' + ui.name + '.uses', 'operation ' + ref + ' without a route cannot be called from ui'));
      }
    }
  }

  // A007 also applies to errors declared at module level but never used anywhere.
  const allText = mod.source;
  for (const err of mod.errors) {
    const mentions = allText.split(err.name).length - 1;
    if (mentions <= 1) {
      diags.push(diag('W015', 'warning', mod.file, err.loc, `errors.${err.name}`, `error ${err.name} is declared but never used`));
    }
  }

  checkExternalServices(mod, diags);
  checkWorkflows(mod, diags, options);
  checkSagas(mod, diags);
  checkTransactionalOps(mod, diags);
  checkSharedSqlBase(mod, diags);
  checkEntityLiterals(mod, diags, options.impl);
  checkWhereOperators(mod, diags, options.impl);
  checkEndpointCalls(mod, diags, options.impl, env);
  checkDigestCalls(mod, diags, options.impl, options.implPython);
  checkBlobSignCalls(mod, diags, options.impl, options.implPython, env, registry);
  checkOlapRawSql(mod, diags, options.impl);
  checkSqlInterpolation(mod, diags, options.impl);
  checkImplCollisions(mod, diags, options.impl, options.implLib);
  checkImplBodySyntax(mod, diags, options.impl, options.implLib);
  checkImplSyntaxProbes(mod, diags, options.implPython, options.implGoBodies);
  const importedDirs = new Set(checkImplImports(mod, diags, options.impl, options.implLib, options.implModules));
  checkImplSignatures(mod, diags, options.impl);
  checkImplEffects(mod, diags, options.impl);
  checkOrphanImplBodies(mod, diags, options.impl);
  checkIgnoredImplBodies(mod, diags, options.implIgnored);
  checkIgnoredImplDirs(mod, diags, options.implIgnoredDirs, importedDirs);
  checkMissingImplBodies(mod, diags, options.impl, options.implScanned, options.implGo, options.implPython);
  checkServiceLanguage(mod, diags);
  checkPythonUnsupported(mod, diags);
  checkGoUnsupported(mod, diags);
  checkQueueBrokerRuntime(mod, diags, registry);
  checkPythonKvBodies(mod, diags, options.implPython);
  checkPythonMixedIoBodies(mod, diags, options.implPython);
  checkPythonQueueBodies(mod, diags, options.implPython);
  checkImplLanguage(mod, diags, options.impl, options.implFlat);
  checkPublishVerb(mod, diags, options.impl);
  checkQueuePayloadShape(mod, diags, options.impl);
  checkStatusOutcomeLiterals(mod, diags, options.impl);
  checkDuplicateImplBodies(mod, diags, options.implDuplicates);

  return sortDiagnostics(diags);
}

// Two impl/*.mjs bodies are concatenated into one module, so a helper declared
// in both files is a SyntaxError that only the container sees. The build already
// refused it; the check has the same bodies in hand, so it names both files
// before anyone starts a build.
export function checkImplCollisions(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined, lib?: string): void {
  if (!impl && !lib) return;
  const files: Record<string, string> = { ...(impl ?? {}) };
  if (lib) files.lib = lib;
  for (const collision of implCollisions(files)) {
    diags.push(
      diag('A093', 'error', collision.file, { ...mod.loc, line: collision.line, endLine: collision.line }, 'impl.' + collision.op,
        'duplicate top-level name "' + collision.name + '" in ' + collision.firstFile + ' and ' + collision.file,
        'rename one of them, or keep the shared helper in one body and pass it in'),
    );
  }
  // A body lands in the generated service's top-level scope, beside the
  // template's own bindings, so `const METRICS` is a SyntaxError the container
  // reports after a successful build (B140). Only the names the template
  // actually declares are refused; the list moves with the template.
  const runtime = new Set(runtimeTopLevelNames());
  for (const key of Object.keys(impl ?? {}).sort()) {
    const op = implBodyName(key);
    const file = implBodyPath(key);
    const seen = new Set<string>();
    for (const site of topLevelDeclarationSites(impl![key])) {
      const effective = site.name === op ? 'impl' + op.charAt(0).toUpperCase() + op.slice(1) : site.name;
      if (!runtime.has(effective) || seen.has(effective)) continue;
      seen.add(effective);
      diags.push(
        diag('A093', 'error', file, { ...mod.loc, line: site.line, endLine: site.line }, 'impl.' + op,
          'top-level name "' + site.name + '" is already bound by the generated runtime',
          'rename it; the runtime owns ' + effective + ' at module scope'),
      );
    }
  }
}

// B257: a Node body is spliced into the generated service as module top level,
// so a top-level `return` or an unclosed brace is a SyntaxError the container
// reports after a build (and build refuses it since B252 with a `node --check`).
// check has the same text in hand, so it parses it as a script after the
// emitter's own export rewrite and names the file and line before a build.
// A body that imports a module used to be skipped whole -- implImportBundle
// rewrites its imports into a chunk -- but the rewrite is only line-neutral
// statement removal, so stripBodyImports removes exactly those statements and
// parses the rest (B261): a broken brace under an import no longer waits for
// the build. A shape the bundler refuses stays with A109.
export function checkImplBodySyntax(
  mod: ModuleNode,
  diags: Diagnostic[],
  impl: Record<string, string> | undefined,
  lib?: string,
): void {
  // impl/lib.mjs is spliced beside the bodies and shares their top-level
  // namespace, so it parses under the same rules.
  const bodies: Record<string, string> = { ...(impl ?? {}) };
  if (typeof lib === 'string') bodies.lib = lib;
  for (const key of Object.keys(bodies).sort()) {
    const source = bodies[key];
    if (typeof source !== 'string') continue;
    // An import statement is illegal in a script; strip exactly what the
    // bundler strips. null means a shape the bundler refuses, already A109.
    const prepared = stripBodyImports(source);
    if (prepared === null) continue;
    // A096 already says a default export is dropped by the bundler; parsing it
    // here would report the same line twice with a worse message.
    if (/^[ \t]*export[ \t]+default\b/m.test(prepared)) continue;
    const text = prepared
      .replace(/^[ \t]*export[ \t]+(?=(?:async[ \t]+)?(?:function|class|const|let|var)[ \t])/gm, '')
      .replace(/^[ \t]*export[ \t]*\{[^}]*\}[ \t]*;?[ \t]*$/gm, '');
    const file = implBodyPath(key);
    try {
      new Script(text, { filename: file });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A body may legitimately read `await` at top level, which a script
      // rejects; that shape is left to the build, which parses a module.
      if (/await is only valid/.test(message)) continue;
      const at = /^.*?:(\d+)$/m.exec(String(error instanceof Error ? error.stack : ''));
      const line = at ? Number(at[1]) : 1;
      diags.push(
        diag('A136', 'error', file, { ...mod.loc, line, endLine: line }, 'impl.' + key,
          file + ' does not parse: ' + message,
          /Unexpected end of input/.test(message)
            ? 'close the brace: the file ends inside a block; build refuses the same text with node --check'
            : 'fix the JavaScript; build refuses the same text with node --check'),
      );
    }
  }
}

// B257 covers a Node body; a Python or Go body is spliced into main.py/ops.go
// the same way, and check used to read only its `def`/`func` signature, so a
// body that does not parse surfaced at build (B255, B256) or, worse, at
// container start. The host's parser is the judge, and both probes are
// optional: a host without python3 or gofmt skips them, as build does. A body
// is filed under its service and flat for a one-service module, so the same
// text arrives twice; it is probed once and named by its first key.
export function checkImplSyntaxProbes(
  mod: ModuleNode,
  diags: Diagnostic[],
  implPython?: Record<string, string>,
  implGo?: Record<string, string>,
): void {
  // A one-service module files the same body flat (impl/ping.py) and under
  // its service (impl/Py/ping.py). The flat key is the file that exists — the
  // service alias is the loader's duplicate — so it is probed first and names
  // the diagnostic, whatever the service is called.
  const flatFirst = ([a]: [string, unknown], [b]: [string, unknown]) =>
    Number(a.includes('/')) - Number(b.includes('/')) || a.localeCompare(b);
  const seen = new Set<string>();
  for (const [key, source] of Object.entries(implPython ?? {}).sort(flatFirst)) {
    if (typeof source !== 'string' || seen.has(source)) continue;
    seen.add(source);
    const file = implBodyPath(key, '.py');
    const problem = pythonSourceProblem(source, file);
    if (!problem) continue;
    diags.push(
      diag('A137', 'error', file, { ...mod.loc, line: problem.line, endLine: problem.line }, 'impl.' + key,
        file + ' is not valid Python: ' + problem.message,
        'fix the Python; build refuses the same text when it splices main.py'),
    );
  }
  seen.clear();
  for (const [key, source] of Object.entries(implGo ?? {}).sort(flatFirst)) {
    if (typeof source !== 'string' || seen.has(source)) continue;
    seen.add(source);
    const file = implBodyPath(key, '.go');
    const problem = goSourceProblem(source, file);
    if (problem) {
      diags.push(
        diag('A138', 'error', file, { ...mod.loc, line: problem.line, endLine: problem.line }, 'impl.' + key,
          file + ' is not valid Go: ' + problem.message,
          'fix the Go; build refuses the same text when it splices ops.go'),
      );
      continue;
    }
    const stale = goSignatureProblem(source);
    if (!stale) continue;
    diags.push(
      diag('A145', 'error', file, { ...mod.loc, line: stale.line, endLine: stale.line }, 'impl.' + key,
        file + ' declares func op' + stale.name + ' with ' + stale.params +
          ' arguments; expected func op' + stale.name +
          '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error)',
        'add the third parameter actor *arcodio.Actor (B305 migration); build refuses the same signature'),
    );
  }
}

// A body file is keyed by the operation it implements: impl/totals.mjs is the
// body of totals. The emitter only bundles a body whose name is in the service
// contract, so impl/total.mjs (a typo) was loaded, sandbox-checked and then
// dropped, while totals answered 501 NotImplemented at request time and the
// author believed the body was in use. A file that names nothing is dead
// weight, so it is a warning that lists the names the contract declares.
export function checkOrphanImplBodies(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  const declared = new Set<string>();
  for (const svc of mod.services) for (const op of svc.contract) declared.add(op.name);
  for (const name of Object.keys(impl).sort()) {
    // A nested body (Api/stats) implements the operation its last segment
    // names; the folder only says which service owns it (B147).
    if (declared.has(implBodyName(name))) continue;
    diags.push(
      diag('W049', 'warning', implBodyPath(name), { ...mod.loc, line: 1, col: 1, endLine: 1, endCol: 1 }, 'impl.' + name,
        implBodyPath(name) + ' matches no operation',
        declared.size > 0
          ? 'name the file after the operation it implements: ' + [...declared].sort().join(', ')
          : 'this module declares no operations, so no body file is bundled'),
    );
  }
}

// `language:` decides which emitter generates the service, so an unknown
// value or one on an external service is refused here: a typo silently
// generated Node for a Go service, and an external declaration has no emitter
// to choose.
const LANGUAGES = ['node', 'go', 'python'];

export function checkServiceLanguage(mod: ModuleNode, diags: Diagnostic[]): void {
  for (const svc of mod.services) {
    if (!svc.language) continue;
    const loc = svc.languageLoc ?? svc.loc;
    if (svc.external) {
      diags.push(
        diag('A104', 'error', mod.file, loc, 'services.' + svc.name + '.language',
          'service ' + svc.name + ' is external: language: does not apply',
          'drop the clause: an external service describes someone else\'s API and is not generated'),
      );
      continue;
    }
    if (!LANGUAGES.includes(svc.language)) {
      diags.push(
        diag('A103', 'error', mod.file, loc, 'services.' + svc.name + '.language',
          'unknown language \"' + svc.language + '\" in service ' + svc.name,
          'supported languages: ' + LANGUAGES.join(', ')),
      );
    }
  }
}

// A160 — the RabbitMQ and Kafka queue drivers live only in the Node kit.
// The Go and Python queue clients speak the Redis list protocol
// (QUEUE_REDIS_URL/KV_URL/REDIS_URL), so a Go or Python service whose queue
// alias is bound to rabbitmq or kafka starts, passes check and then loses every
// message: Go answers ErrNoQueue and Python opens no queue connection. Name
// the bind before a build writes a service that cannot talk to its broker.
export function checkQueueBrokerRuntime(mod: ModuleNode, diags: Diagnostic[], registry: ProviderRegistry): void {
  for (const environment of mod.environments) {
    const binds = new Map(environment.binds.map((bind) => [bind.alias, bind]));
    for (const svc of mod.services) {
      if (svc.external) continue;
      const language = svc.language ?? 'node';
      if (language !== 'go' && language !== 'python') continue;
      for (const use of svc.uses) {
        const capability = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
        if (capability !== 'queue') continue;
        const bind = binds.get(use.alias);
        if (!bind) continue;
        const spec = registry.get(bind.provider);
        if (!spec || !providerImplements(spec, 'queue')) continue;
        // Redis is the one queue driver the Go and Python kits carry.
        if (spec.name === 'redis') continue;
        diags.push(diag('A160', 'error', mod.file, use.loc, 'services.' + svc.name + '.uses.' + use.alias,
          'service ' + svc.name + ' is language: ' + language + ', but the ' + language + ' queue client speaks Redis; ' +
            bind.provider + ' in ' + environment.name + ' cannot deliver its jobs or publishes',
          'bind ' + use.alias + ' -> redis(), or keep the service in node; see docs/parity-matrix.md'));
      }
    }
  }
}

// The Go twin of A115 (B224): a feature the kit refuses at build time was
// invisible to `check`, so the editor stayed silent until a build ran. The
// mysql-vs-postgres store is left to the build: `check` sees no environment,
// and goUnsupported's default dialect would refuse a postgres store that the
// build carries. Every other refusal is a property of the kit, not the bind.
export function checkGoUnsupported(mod: ModuleNode, diags: Diagnostic[]): void {
  for (const svc of mod.services) {
    if (svc.external || svc.language !== 'go') continue;
    for (const missing of goUnsupported(mod, svc).filter((name) => !name.startsWith('store: '))) {
      // "wait for the next Go slice" is honest for a capability the kit is
      // growing into. It is not for llm: the kit has no chat/embed call, and
      // no slice would add half of one, so the hint sends the author to the
      // only carried answer. A call to another service is no longer refused —
      // arcodio.Call carries it since B227.
      const permanent = missing === 'llm';
      diags.push(
        diag('A134', 'error', mod.file, svc.languageLoc ?? svc.loc, 'services.' + svc.name,
          'service ' + svc.name + ' is language: go, but the Go kit does not carry ' + missing + ' yet',
          permanent
            ? 'keep the service in node: the Go kit carries no llm, and a body cannot make one; see docs/parity-matrix.md'
            : 'keep the service in node or wait for the next Go slice; see docs/parity-matrix.md'),
      );
    }
  }
}

// The body extension follows the service language: readImpl bundles *.mjs,
// so a Go service with an .mjs body would run Node code under a Go label, and
// a flat impl/*.mjs in a module that mixes languages cannot say which service
// a body belongs to.
const LANG_EXT: Record<string, string> = { node: '.mjs', go: '.go', python: '.py' };

export function checkImplLanguage(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined, implFlat?: string[]): void {
  if (!impl) return;
  const internal = mod.services.filter((svc) => !svc.external);
  const languages = new Set(internal.map((svc) => svc.language ?? 'node'));
  // Only a body that sits directly in impl/ is ambiguous in a mixed module:
  // impl/Api/createSample.mjs names its service, impl/createSample.mjs does
  // not. Without the layout this list held every body and reported a flat
  // file that was never there (B134, issue #69).
  const flat = (implFlat ?? []).sort();
  if (flat.length > 0 && languages.size > 1) {
    for (const op of flat) {
      diags.push(
        diag('A106', 'error', 'impl/' + op + '.mjs', { ...mod.loc, line: 1, col: 1, endLine: 1, endCol: 1 }, 'impl.' + op,
          'flat impl/' + op + '.mjs in a module with services in ' + [...languages].sort().join(' and '),
          'put each body under impl/<service>/<op> with the extension of its language (.mjs, .go, .py)'),
      );
    }
    return;
  }
  for (const svc of internal) {
    const language = svc.language ?? 'node';
    if (language === 'node') continue;
    for (const op of svc.contract) {
      // The body may be flat or filed under this service's folder; either way
      // an .mjs body for a Go/Python service is Node code under another label
      // (B147: the folder must not hide it either).
      const key = implBodyKeyFor(impl, svc.name, op.name);
      if (key === null) continue;
      diags.push(
        diag('A105', 'error', implBodyPath(key), op.loc, 'services.' + svc.name + '.ops.' + op.name,
          'service ' + svc.name + ' is language ' + language + ', but ' + implBodyPath(key) + ' is a node body',
          'name the body impl/' + svc.name + '/' + op.name + (LANG_EXT[language] ?? '.mjs') + ' for the ' + language + ' emitter'),
      );
    }
  }
}

// The other half of W049: the typo file is refused as an orphan, and the
// operation it was meant for used to say nothing at all. An operation with no
// bundled body answers 501 NotImplemented at request time, which reads like a
// server bug from the client's side. An external service describes someone
// else's API and a saga job is orchestrated by its steps, so neither owns a
// body here.
export function checkMissingImplBodies(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined, implScanned?: boolean, implGo?: Set<string>, implPython?: Record<string, string>): void {
  const needsBody = (svc: ServiceNode): number =>
    svc.contract.filter((op) => !op.clauses.some((clause) => clause.kind === 'saga')).length;
  // A Go body is spliced from impl/<service>/<op>.go, so the *.mjs map cannot
  // see it; the caller passes the keys it found (B147).
  const hasGoBody = (svc: ServiceNode, op: OpNode): boolean =>
    implGo?.has(svc.name + '/' + op.name) === true || implGo?.has(op.name) === true;
  // A108/A106: a module with services in more than one language may not keep
  // a flat impl/<op>.<ext> body (A106), so every missing-body hint below must
  // name the service folder instead of teaching a layout check then refuses.
  const mixedLanguages = new Set(
    mod.services.filter((svc) => !svc.external).map((svc) => svc.language ?? 'node'),
  ).size > 1;
  if (!impl) {
    // No body at all is a different silence from a half-filled impl/: one
    // warning per service says the project has not started, instead of one
    // warning per operation for a directory that does not exist yet.
    if (!implScanned) return;
    for (const svc of mod.services) {
      if (svc.external || needsBody(svc) === 0) continue;
      // A python service reads impl/<service>/<op>.py; the same per-service
      // split as go, with the extension the python kit actually loads.
      if (svc.language === 'python') {
        const bodyless = svc.contract.filter((op) => !op.clauses.some((clause) => clause.kind === 'saga')
          && implBodyKeyFor(implPython, svc.name, op.name) === null);
        if (bodyless.length === 0) continue;
        if (bodyless.length === needsBody(svc)) {
          diags.push(
            diag('W052', 'warning', mod.file, svc.loc, 'services.' + svc.name,
              'service ' + svc.name + ' has no body in impl/',
              'add impl/' + svc.name + '/<operation>.py for each operation, or its routes answer 501 NotImplemented'),
          );
        } else {
          for (const op of bodyless) {
            diags.push(
              diag('W050', 'warning', mod.file, op.loc, 'services.' + svc.name + '.ops.' + op.name,
                'operation ' + op.name + ' has no body in impl/',
                'add impl/' + svc.name + '/' + op.name + '.py, or the route answers 501 NotImplemented'),
            );
          }
        }
        continue;
      }
      // "No *.mjs body" is not "no body" for a Go service: issue #69 had a Go
      // service with every body in impl/<service>/<op>.go called body-less.
      // Count its own files; a partly filled one gets the per-operation W050.
      if (svc.language === 'go') {
        const bodyless = svc.contract.filter((op) => !op.clauses.some((clause) => clause.kind === 'saga') && !hasGoBody(svc, op));
        if (bodyless.length === 0) continue;
        const goHint = (op: OpNode) => 'add impl/' + svc.name + '/' + op.name + '.go, or the route answers 501 NotImplemented';
        if (bodyless.length === needsBody(svc)) {
          diags.push(
            diag('W052', 'warning', mod.file, svc.loc, 'services.' + svc.name,
              'service ' + svc.name + ' has no body in impl/',
              'add impl/' + svc.name + '/<operation>.go for each operation, or its routes answer 501 NotImplemented'),
          );
        } else {
          for (const op of bodyless) {
            diags.push(
              diag('W050', 'warning', mod.file, op.loc, 'services.' + svc.name + '.ops.' + op.name,
                'operation ' + op.name + ' has no body in impl/', goHint(op)),
            );
          }
        }
        continue;
      }
      diags.push(
        diag('W052', 'warning', mod.file, svc.loc, 'services.' + svc.name,
          'service ' + svc.name + ' has no body in impl/',
          (mixedLanguages
            ? 'add impl/' + svc.name + '/<operation>.mjs for each operation, or its routes answer 501 NotImplemented'
            : 'add impl/<operation>.mjs for each operation, or its routes answer 501 NotImplemented')),
      );
    }
    return;
  }
  for (const svc of mod.services) {
    if (svc.external) continue;
    for (const op of svc.contract) {
      if (svc.language === 'python') {
        if (implBodyKeyFor(implPython, svc.name, op.name) !== null) continue;
        if (op.clauses.some((clause) => clause.kind === 'saga')) continue;
        diags.push(
          diag('W050', 'warning', mod.file, op.loc, 'services.' + svc.name + '.ops.' + op.name,
            'operation ' + op.name + ' has no body in impl/',
            'add impl/' + svc.name + '/' + op.name + '.py, or the route answers 501 NotImplemented'),
        );
        continue;
      }
      // A file that exists but holds nothing is reported by A096 ("declares no
      // function"), which already names that file. Saying "add impl/x.mjs"
      // next to it sends the author to a file they are looking at.
      // Own key, not `in`: an operation named toString has a body only when
      // impl/toString.mjs exists, not because Object.prototype has one. A body
      // under this service's folder answers this service alone (B147).
      if (implBodyKeyFor(impl, svc.name, op.name) !== null) continue;
      if (svc.language === 'go' && hasGoBody(svc, op)) continue;
      if (op.clauses.some((clause) => clause.kind === 'saga')) continue;
      // The hint names a file the build will read: a Go service reads
      // impl/<service>/<op>.go (a flat .mjs would be A105), and a mixed-language
      // module refuses a flat body outright (A106).
      const hintBody = svc.language === 'go'
        ? 'add impl/' + svc.name + '/' + op.name + '.go'
        : mixedLanguages
          ? 'add impl/' + svc.name + '/' + op.name + '.mjs'
          : 'add impl/' + op.name + '.mjs';
      diags.push(
        diag('W050', 'warning', mod.file, op.loc, 'services.' + svc.name + '.ops.' + op.name,
          'operation ' + op.name + ' has no body in impl/',
          hintBody + ', or the route answers 501 NotImplemented'),
      );
    }
  }
}

// B97.2: a body may import a relative module inside impl/ (owner decision
// 2026-11-24). The build refuses a missing file, a cycle and an import that
// leaves impl/; check says the same before a build starts, naming the file that
// wrote the import, because the author's next move is to edit that file.
export function checkImplImports(
  mod: ModuleNode,
  diags: Diagnostic[],
  impl: Record<string, string> | undefined,
  lib: string | undefined,
  modules: Record<string, string> | undefined,
): string[] {
  if (!impl || !modules) return [];
  const bundle = implImportBundle(impl, lib, (rel) => (Object.hasOwn(modules, rel) ? modules[rel] : null));
  for (const problem of bundle.problems) {
    // The shared file is spliced as it is, so its import is not a resolution
    // problem to fix but a statement that cannot live there at all.
    const hint = problem.file === 'impl/lib.mjs'
      ? 'move the shared code into impl/lib.mjs itself: the file is spliced into the service and cannot import'
      : 'imports resolve inside impl/ and only .mjs files: fix the specifier or the imported module';
    const line = problem.line ?? 1;
    diags.push(
      diag('A109', 'error', problem.file, { ...mod.loc, line, col: 1, endLine: line, endCol: 1 }, 'impl.',
        problem.message,
        hint),
    );
  }
  // Directories the bundle actually read: impl/lib/tokenize.mjs makes impl/lib/
  // a module folder, not a folder of bodies nobody reads (W051).
  const used = new Set<string>();
  for (const path of bundle.modules) {
    const parts = path.split('/');
    if (parts.length > 2) used.add(parts[1]);
  }
  return [...used];
}

// readImpl lists impl/ but bundles only *.mjs, so a body saved as impl/totals.js
// was dropped without a word: check saw no body for totals, and the only hint was
// a 501 at request time. The file is not the body the build reads, so this is a
// warning that names it and the extension the build accepts.
export function checkIgnoredImplBodies(mod: ModuleNode, diags: Diagnostic[], ignored: string[] | undefined): void {
  if (!ignored) return;
  for (const file of ignored) {
    // .py is the Python kit's body extension (B108), not a misplaced .mjs.
    if (file.endsWith('.py') && mod.services.some((svc) => !svc.external && svc.language === 'python')) continue;
    // Notes and data living in impl/ (a README, a fixture) are not bodies saved
    // under the wrong extension: only code extensions warn, or `arcod new`
    // would greet every fresh project with a warning about its own README.
    if (!/\.(js|cjs|ts|mts|cts|jsx|tsx)$/.test(file)) continue;
    // A file inside a service folder names that folder: impl/Store/create.js
    // is renamed in place, not moved up (which would make it the body of every
    // service).
    const folder = file.includes('/') ? file.slice(0, file.indexOf('/')) : null;
    // B155: the hint names the extension the owning language reads. Renaming a
    // Go body ledger.js to <operation>.mjs named a file the Go build never
    // reads; a flat .js in a one-language module has the same problem.
    const owner = folder ? mod.services.find((item) => !item.external && item.name === folder) : undefined;
    const languages = new Set(mod.services.filter((item) => !item.external).map((item) => item.language ?? 'node'));
    const onlyLanguage = languages.size === 1 ? [...languages][0] : null;
    const language = owner ? (owner.language ?? 'node') : folder ? 'node' : (onlyLanguage ?? 'node');
    const ext = LANG_EXT[language] ?? '.mjs';
    // A flat body is refused outright when the module builds more than one
    // language (A106): the hint must send the author to the service folder,
    // the same layout W052 asks for, not to impl/<op>.mjs.
    const mixed = languages.size > 1;
    const target = folder
      ? 'impl/' + folder + '/<operation>' + ext
      : mixed
        ? 'impl/<service>/<operation>' + ext
        : 'impl/<operation>' + ext;
    const reason = mixed && !folder
      ? 'this module builds more than one language, so each body lives under its service folder'
      : 'the build reads only ' + ext + ' bodies';
    diags.push(
      diag('W051', 'warning', 'impl/' + file, { ...mod.loc, line: 1, col: 1, endLine: 1, endCol: 1 }, 'impl.' + file,
        'impl/' + file + ' is not a ' + ext + ' body and is not bundled',
        'rename it to ' + target + ': ' + reason),
    );
  }
}

// A body is keyed by its operation name, so two files for one operation cannot
// both be bundled: the build refuses the pair, and check names it before a
// build starts. Per-service folders make the pair easy to create by accident
// (impl/api/totals.mjs plus a leftover impl/totals.mjs), so the file that would
// be shadowed is named, not just the operation.
export function checkDuplicateImplBodies(mod: ModuleNode, diags: Diagnostic[], duplicates: Array<{ op: string; files: string[] }> | undefined): void {
  if (!duplicates) return;
  for (const item of duplicates) {
    diags.push(
      diag('A107', 'error', item.files[0], { ...mod.loc, line: 1, col: 1, endLine: 1, endCol: 1 }, 'impl.' + item.op,
        'operation ' + item.op + ' has two bodies: ' + item.files.join(' and '),
        'keep one body per operation: the build keys bodies by operation name, so the second file would never run'),
    );
  }
}

// The same silence one level down: readImpl lists impl/ and reads files, so a
// body filed under a subdirectory (impl/ops/totals.mjs, or the shared helper
// library issue #39 asked for) is never bundled and never named. W050 does not
// cover it either: with no top-level body the map is empty and every operation
// stays quiet. The directory is the evidence, so it is named with the number of
// bodies inside it.
export function checkIgnoredImplDirs(mod: ModuleNode, diags: Diagnostic[], dirs: Array<{ name: string; bodies: number }> | undefined, imported: Set<string> = new Set()): void {
  if (!dirs) return;
  // The hint must name the extension this module actually builds: a go or
  // python service cannot load a .mjs body, so "move it up as <op>.mjs" would
  // send the author to a file the very next warning (W052) calls missing.
  const languages = new Set(
    mod.services.filter((svc) => !svc.external).map((svc) => svc.language ?? 'node'),
  );
  const sole = languages.size === 1 ? [...languages][0] : null;
  const hint = sole === 'go'
    ? 'this module builds go bodies: the go kit reads impl/<service>/<operation>.go, not a .mjs file'
    : sole === 'python'
      ? 'this module builds python bodies: the build reads impl/<operation>.py, not a .mjs file'
      : languages.size > 1
        ? 'move each body under impl/<service>/ and keep the extension its service reads (.mjs for node, .go for go, .py for python)'
        : 'move each body up to impl/ and name it after its operation: impl/<operation>.mjs (shared code goes in impl/lib.mjs)';
  for (const dir of dirs) {
    // A body may import a module from this folder (B97): then its files are
    // bundled, and saying they are never read would be false.
    if (imported.has(dir.name)) continue;
    diags.push(
      diag('W051', 'warning', 'impl/' + dir.name + '/', { ...mod.loc, line: 1, col: 1, endLine: 1, endCol: 1 }, 'impl.' + dir.name,
        'impl/' + dir.name + '/ holds ' + dir.bodies + (dir.bodies === 1 ? ' .mjs body' : ' .mjs bodies') + ' the build never reads',
        hint),
    );
  }
}

// The emitter bundles a body as `async function impl<Op>(input, io)` and calls
// it with (input, io). A body written as `function totals(io)` is valid JS and
// passes build, then answers 500 `io.aggregate is not a function` at request
// time because the single parameter is the input (issue #34). The build reads
// the same bodies, so the check names the file before a container starts.
// A body chooses its successful answer by naming a declared outcome (B94).
// The name is a string literal the compiler could otherwise only meet at
// runtime, where a typo answers 500; the declared outcomes are the vocabulary,
// so a miss is an error here with the literal, its line and the declared names.
const STATUS_OUTCOME = /\bstatus\s*:\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1/g;

// B138 (issue #70): the scan used to read the whole body, so a record field
// named status — any { status: 'registered' } the body stores — was read as an
// outcome and A097 fired on a body that answers correctly. An outcome is the
// status of the envelope the body returns, and only at its top level.
type Span = { text: string; start: number };

// Skips a quoted string starting at index; returns the index just past it.
function skipString(source: string, index: number): number {
  const quote = source[index];
  let cursor = index + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) return cursor + 1;
    cursor += 1;
  }
  return cursor;
}

function objectLiteralAt(source: string, open: number): Span | null {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"' || char === "'" || char === String.fromCharCode(96)) {
      index = skipString(source, index) - 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { text: source.slice(open, index + 1), start: open };
    }
  }
  return null;
}

// The object literals a body actually returns: the one after return, and one
// assigned to a name that a return statement hands back (the envelope variable).
function returnedEnvelopes(source: string): Span[] {
  const out: Span[] = [];
  const returned = new Set<string>();
  for (const match of source.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*;/g)) returned.add(match[1]);
  for (const match of source.matchAll(/\breturn\s*\{/g)) {
    const literal = objectLiteralAt(source, match.index + match[0].length - 1);
    if (literal) out.push(literal);
  }
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)) {
    if (!returned.has(match[1])) continue;
    const literal = objectLiteralAt(source, match.index + match[0].length - 1);
    if (literal) out.push(literal);
  }
  return out;
}

// Top-level status entries of an envelope, as offsets into the body source.
function envelopeStatuses(source: string, envelope: Span): Array<{ name: string; at: number }> {
  const out: Array<{ name: string; at: number }> = [];
  const text = envelope.text;
  const entries: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let start = 1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'" || char === String.fromCharCode(96)) {
      index = skipString(text, index) - 1;
      continue;
    }
    if (char === '{' || char === '[' || char === '(') depth += 1;
    else if (char === '}' || char === ']' || char === ')') depth -= 1;
    else if (char === ',' && depth === 1) {
      entries.push({ start, end: index });
      start = index + 1;
    }
  }
  entries.push({ start, end: text.length - 1 });
  for (const entry of entries) {
    const segment = text.slice(entry.start, entry.end);
    const match = segment.match(/^\s*status\s*:\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (!match) continue;
    const name = match[2];
    out.push({ name, at: envelope.start + entry.start + match[0].length - name.length - 1 });
  }
  return out;
}

// B281: in Node, `io.publish` is the live websocket stream and
// `io.queuePublish` is the queue; in Python the single `io.publish` is the
// queue. A body that publishes a queue topic with the live verb loses the
// message silently: the job never starts, and nothing reaches the dead
// letter. The spec names both sides -- `on: events.<topic>` consumes, a
// `<alias>.publish` whose alias is a stream declares live -- so a literal
// topic is checkable without running the service.
const NODE_PUBLISH_CALL = /\bio\.(publish|queuePublish)\(\s*(['"])([^'"\\\n]+)\2/g;

function capabilityOf(use: { capability: string }): string {
  return use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
}

export function checkPublishVerb(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  // Every queue topic a job consumes, with the `alias.topic` the hint quotes.
  const queueTopic = new Map<string, string>();
  for (const svc of mod.services) {
    if (svc.external) continue;
    const queueAliases = new Set(svc.uses.filter((use) => capabilityOf(use) === 'queue').map((use) => use.alias));
    for (const op of svc.contract) {
      if (op.kind !== 'job') continue;
      for (const clause of op.clauses) {
        if (clause.kind !== 'consume') continue;
        const dot = clause.source.indexOf('.');
        if (dot < 0) continue;
        if (!queueAliases.has(clause.source.slice(0, dot))) continue;
        queueTopic.set(clause.source.slice(dot + 1), clause.source);
      }
    }
  }

  for (const svc of mod.services) {
    if (svc.external || (svc.language ?? 'node') !== 'node') continue;
    const streamAliases = new Set(svc.uses.filter((use) => capabilityOf(use) === 'stream').map((use) => use.alias));
    const declaresLivePublish = (names: readonly string[]): boolean => names.some((name) => {
      const match = name.match(/^([A-Za-z_][A-Za-z0-9_]*)\.publish$/);
      return match !== null && streamAliases.has(match[1]);
    });
    for (const op of svc.contract) {
      if (op.kind !== 'op' && op.kind !== 'job') continue;
      const key = implBodyKeyFor(impl, svc.name, op.name);
      if (key === null) continue;
      const source = impl[key];
      if (typeof source !== 'string') continue;
      // The operation's own effects win; the service allow-list is the
      // fallback for an operation that declares none.
      const own = op.clauses.flatMap((clause) => (clause.kind === 'effects' ? clause.names : []));
      const live = declaresLivePublish(own.length > 0 ? own : svc.effects?.allow ?? []);
      for (const match of source.matchAll(NODE_PUBLISH_CALL)) {
        const verb = match[1];
        const topic = match[3];
        const line = source.slice(0, match.index ?? 0).split('\n').length;
        const at = { ...mod.loc, line, endLine: line };
        const what = 'services.' + svc.name + '.contract.' + op.name + '.io.' + verb;
        if (verb === 'publish' && queueTopic.has(topic)) {
          diags.push(diag('W056', 'warning', implBodyPath(key), at, what,
            'io.publish("' + topic + '") reaches the live stream, but a job consumes it from the queue (on: ' + queueTopic.get(topic) + ')',
            'use io.queuePublish(topic, message): io.publish only reaches websocket subscribers'));
        } else if (verb === 'queuePublish' && live && !queueTopic.has(topic)) {
          diags.push(diag('W056', 'warning', implBodyPath(key), at, what,
            'io.queuePublish("' + topic + '") sends to the queue, but the effects declare a live stream publish; no job consumes a queue message',
            'use io.publish(topic, message) for a live topic, or declare events.publish and a job on: events.' + topic));
        }
      }
    }
  }
}

// B296 (issue #140): a literal `io.queuePublish('<topic>', { ... })` is the
// only place a publisher writes its payload down, and `job <name>(<params>)`
// is the only place the consumer does. consumerInput hands the body just the
// declared names, so an extra key is dropped and the message is acked: the job
// ran, the field is gone, nothing failed. The check reads both literals while
// the body is in hand; a payload variable says nothing and stays quiet.
const QUEUE_PUBLISH_OPEN = /\bio\.queuePublish\s*\(/g;

// The balanced `{...}` that starts at `open`, with strings and nested
// brackets honoured. NaN when the object never closes (a broken body is A136's
// job, not this check's).
function queueLiteralText(source: string, open: number): { text: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') i += 1;
        i += 1;
      }
      if (i >= source.length) return null;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1;
      if (depth === 0) return { text: source.slice(open, i + 1), end: i };
    }
  }
  return null;
}

// Top-level keys of an object literal, or null when the shape is not knowable
// (a spread, a computed key, a method call). A key that survives is a name the
// consumer will look for.
export function queueLiteralKeys(literal: string): string[] | null {
  const body = literal.slice(1, -1);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < body.length && body[i] !== quote) {
        if (body[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  const keys: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (text.length === 0) continue;
    if (text.startsWith('...')) return null;
    const named = /^(?:([A-Za-z_$][A-Za-z0-9_$]*)|'([^']*)'|"([^"]*)")\s*:/.exec(text);
    if (named) {
      keys.push(named[1] ?? named[2] ?? named[3]!);
      continue;
    }
    const shorthand = /^[A-Za-z_$][A-Za-z0-9_$]*$/.exec(text);
    if (shorthand) {
      keys.push(text);
      continue;
    }
    return null;
  }
  return keys;
}

export function checkQueuePayloadShape(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  const jobs = new Map<string, { name: string; alias: string; params: string[] }>();
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      if (op.kind !== 'job') continue;
      for (const clause of op.clauses) {
        if (clause.kind !== 'consume') continue;
        const dot = clause.source.indexOf('.');
        if (dot < 0) continue;
        const topic = clause.source.slice(dot + 1);
        if (jobs.has(topic)) continue;
        jobs.set(topic, { name: op.name, alias: clause.source, params: op.params.map((param) => param.name) });
      }
    }
  }
  if (jobs.size === 0) return;

  for (const svc of mod.services) {
    if (svc.external || (svc.language ?? 'node') !== 'node') continue;
    for (const op of svc.contract) {
      if (op.kind !== 'op' && op.kind !== 'job') continue;
      const key = implBodyKeyFor(impl, svc.name, op.name);
      if (key === null) continue;
      const source = impl[key];
      if (typeof source !== 'string') continue;
      for (const match of source.matchAll(QUEUE_PUBLISH_OPEN)) {
        const open = (match.index ?? 0) + match[0].length;
        let i = open;
        while (i < source.length && /\s/.test(source[i]!)) i += 1;
        const quote = source[i];
        if (quote !== "'" && quote !== '"') continue;
        let topic = '';
        i += 1;
        while (i < source.length && source[i] !== quote) {
          if (source[i] === '\\') i += 1;
          topic += source[i] ?? '';
          i += 1;
        }
        if (i >= source.length) continue;
        i += 1;
        while (i < source.length && /\s/.test(source[i]!)) i += 1;
        if (source[i] !== ',') continue;
        i += 1;
        while (i < source.length && /\s/.test(source[i]!)) i += 1;
        if (source[i] !== '{') continue;
        const literal = queueLiteralText(source, i);
        if (literal === null) continue;
        const keys = queueLiteralKeys(literal.text);
        if (keys === null) continue;
        const job = jobs.get(topic);
        if (!job) continue;
        const line = source.slice(0, match.index ?? 0).split('\n').length;
        const at = { ...mod.loc, line, endLine: line };
        const what = 'services.' + svc.name + '.contract.' + op.name + '.io.queuePublish';
        const extra = keys.filter((name) => !job.params.includes(name));
        const missing = job.params.filter((name) => !keys.includes(name));
        if (extra.length === 0 && missing.length === 0) continue;
        const parts: string[] = [];
        if (extra.length > 0) parts.push('the payload carries ' + extra.map((name) => JSON.stringify(name)).join(', ') + ' beyond the declared parameters');
        if (missing.length > 0) parts.push('job ' + job.name + ' declares ' + missing.map((name) => JSON.stringify(name)).join(', ') + ' that the payload does not carry');
        diags.push(diag('W057', 'warning', implBodyPath(key), at, what,
          'io.queuePublish("' + topic + '") and the job on ' + job.alias + ' disagree: ' + parts.join('; ') + '; the consumer reads only its parameters and acks the message',
          'send exactly ' + (job.params.length > 0 ? job.params.map((name) => name).join(', ') : 'nothing (the job declares no parameters)') + ', or declare the field on job ' + job.name));
      }
    }
  }
}

export function checkStatusOutcomeLiterals(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const declared = op.clauses.find((clause) => clause.kind === 'status');
      if (!declared || declared.kind !== 'status') continue;
      const named = declared.outcomes.filter((outcome) => outcome.name).map((outcome) => outcome.name as string);
      if (named.length === 0) continue;
      const bodyKey = implBodyKeyFor(impl, svc.name, op.name);
      if (bodyKey === null) continue;
      const source = impl[bodyKey];
      if (typeof source !== 'string') continue;
      // Only the envelope the body returns names an outcome: a record field
      // called status (issue #70) is data, not an answer, and a status nested
      // in result is the record's own.
      for (const envelope of returnedEnvelopes(source)) {
        for (const found of envelopeStatuses(source, envelope)) {
          const name = found.name;
          if (named.includes(name)) continue;
          const line = source.slice(0, found.at).split(String.fromCharCode(10)).length;
          diags.push(diag('A097', 'error', implBodyPath(bodyKey), { ...mod.loc, line, endLine: line }, 'services.' + svc.name + '.contract.' + op.name + '.' + name,
            'operation ' + op.name + ' answers outcome "' + name + '", which its status clause does not declare',
            'declare it in the clause or use one of: ' + named.join(', ')));
        }
      }
    }
  }
}

// A004 (body half) — a body calls io.<method> that effects { allow … } never
// names. The
// effects gate grew up around the model (pre/post/atomic/examples); the body
// is the code that actually runs, so a call there is the one that needs the
// declaration. The read family of a store stays covered by the `uses store`
// line itself — an audit of the examples (B121) found io.get/fetch/seen/takeIf
// written without a matching allow, and demanding them would turn honest
// examples red. A write, a mail send or a queue publish still needs allow.
// No effects block means no gate to compare with here: A004 already reports
// the model side, and older examples predate the block.
const BODY_READ_EFFECTS = new Set([
  'get', 'load', 'fetch', 'has', 'scan', 'seen', 'takeIf', 'find', 'count', 'aggregate',
  // io.new is the runtime's uuid, not a capability the service must declare:
  // every body may mint an identifier (examples/onetimemessage does).
  'new',
]);

const BODY_IO_CALL = /\bio\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

// The runtime method a capability signature names, when it differs from the
// model-level effect key: mail's effect is `send` and the body calls
// `io.mailSend`; kv's effect is `get` but the signature first names `load`, and
// both io forms exist. The effect key itself is kept as an alias of the
// derived name so a body may use either spelling.
function ioMethodFor(effect: string, signature: string): string {
  const match = signature.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
  return match ? match[1]! : effect;
}

interface IOMethodOwner {
  alias: string;
  effect: string;
}

// Every io method any capability can declare, so a body that calls mailSend
// while the service declares no mail gets A027 instead of silence.
const IO_METHOD_CAPABILITY = new Map<string, Set<string>>();
for (const [capability, spec] of Object.entries(CAPABILITIES)) {
  for (const [effect, signature] of Object.entries(spec.effects)) {
    for (const name of new Set([ioMethodFor(effect, signature), effect])) {
      const caps = IO_METHOD_CAPABILITY.get(name) ?? new Set<string>();
      caps.add(capability);
      IO_METHOD_CAPABILITY.set(name, caps);
    }
  }
}

export function checkImplEffects(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  for (const svc of mod.services) {
    if (svc.external || !svc.effects) continue;
    // io.<method> belongs to the one use that declares the method. Two stores
    // that both declare `set` make the binding ambiguous, and a guess would
    // blame the wrong alias; the model names the store in that case.
    const owners = new Map<string, IOMethodOwner[]>();
    for (const use of svc.uses) {
      const base = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
      const spec = capabilityFor(base);
      if (!spec) continue;
      for (const [effect, signature] of Object.entries(spec.effects)) {
        for (const method of new Set([ioMethodFor(effect, signature), effect])) {
          const list = owners.get(method) ?? [];
          if (!list.some((owner) => owner.alias === use.alias && owner.effect === effect)) {
            list.push({ alias: use.alias, effect });
          }
          owners.set(method, list);
        }
      }
    }
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      // A plain object inherits toString and friends: an operation by that
      // name has no body, and the prototype is not one. The body belongs to
      // this service's folder first, the flat file second (B147).
      const bodyKey = implBodyKeyFor(impl, svc.name, op.name);
      if (bodyKey === null) continue;
      const body = impl[bodyKey];
      if (!body) continue;
      const seen = new Set<string>();
      for (const match of body.matchAll(BODY_IO_CALL)) {
        const method = match[1]!;
        if (BODY_READ_EFFECTS.has(method) || seen.has(method)) continue;
        const list = owners.get(method) ?? [];
        const line = body.slice(0, match.index).split('\n').length;
        const loc = { ...mod.loc, line, col: 1, endLine: line, endCol: 1 };
        if (list.length === 0) {
          // A027 (body half) — the method exists in some capability, but this
          // service declares no use of it: the call is a typo or a missing
          // capability, not a body that forgot an allow entry.
          const caps = IO_METHOD_CAPABILITY.get(method);
          if (!caps || caps.size !== 1) continue;
          const capability = [...caps][0]!;
          seen.add(method);
          diags.push(diag('A027', 'error', implBodyPath(bodyKey), loc, 'impl.' + op.name,
            'body calls io.' + method + ', but the service declares no uses of ' + capability,
            'add uses <alias>: ' + capability + ' or remove the call'));
          continue;
        }
        if (list.length !== 1) continue;
        const { alias, effect } = list[0]!;
        if (isAllowed(svc.effects.allow, alias, effect)) continue;
        seen.add(method);
        if (isDenied(svc.effects.deny, alias, effect)) {
          diags.push(diag('A021', 'error', implBodyPath(bodyKey), loc, 'impl.' + op.name,
            'body calls io.' + method + ' (' + alias + '.' + effect + '), which the service denies',
            'remove ' + alias + '.' + effect + ' from deny or stop calling it in the body'));
        } else {
          diags.push(diag('A004', 'error', implBodyPath(bodyKey), loc, 'impl.' + op.name,
            'body calls io.' + method + ' (' + alias + '.' + effect + '), which effects { allow … } does not name',
            'add ' + alias + '.' + effect + ' to allow, or remove the call'));
        }
      }
    }
  }
}

export function checkImplSignatures(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  for (const problem of implSignatureProblems(impl)) {
    diags.push(
      diag('A096', 'error', problem.file, { ...mod.loc, line: problem.line, col: 1, endLine: problem.line, endCol: 1 },
        'impl.' + problem.op, problem.message, problem.hint),
    );
  }
}

// A body names an entity by a string literal, and the runtime answers an
// unknown one with a 500 only when the request arrives. The declared record
// types are the vocabulary, so a typo is a warning here with the literal, its
// body file and every name the store actually knows.
const ENTITY_CALL = /\bio\.(?:insert|fetch|update|remove|find)\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1/g;

export function checkEntityLiterals(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  const records = new Map(mod.types.filter((decl) => decl.type.kind === 'record').map((decl) => [decl.name, decl]));
  const entities = [...records.keys()];
  if (entities.length === 0) return;
  for (const op of Object.keys(impl).sort()) {
    for (const match of impl[op].matchAll(ENTITY_CALL)) {
      const name = match[2];
      const line = impl[op].slice(0, match.index).split('\n').length;
      if (!records.has(name)) {
        diags.push(diag('W036', 'warning', 'impl/' + op + '.mjs', { ...mod.loc, line, endLine: line }, 'impl.' + op,
          'unknown entity "' + name + '"; declared: ' + entities.join(', '),
          'rename the literal to a declared record type'));
        continue;
      }
      // W037 — insert needs a key. A record type without `id` looks legal in
      // the spec but every insert of it is a 400 at runtime, so the check
      // names the type and the field before the request is ever sent.
      if (!match[0].startsWith('io.insert')) continue;
      const decl = records.get(name)!;
      if (decl.type.kind === 'record' && !decl.type.fields.some((field) => field.name === 'id')) {
        diags.push(diag('W037', 'warning', 'impl/' + op + '.mjs', { ...mod.loc, line, endLine: line }, 'impl.' + op,
          'insert ' + name + ': the type has no id field',
          'add id: string (or a uuid) to the record, or give io.insert a natural key'));
      }
    }
  }
}

// W038 — `where` is a mini-language of names, and an unknown operator used to
// be dropped silently: `{ nextAt: { before: now } }` returned every row and
// looked like a working filter. The body is JS, so the check reads the literal
// the same way it reads entity names: find `where: {`, match its braces, then
// read the nested field conditions.
const WHERE_OPERATORS = new Set(['eq', 'ne', 'in', 'contains', 'intersects', 'gt', 'gte', 'lt', 'lte']);

function whereObjectEnd(text: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

export function checkWhereOperators(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  const newline = String.fromCharCode(10);
  for (const op of Object.keys(impl).sort()) {
    const text = impl[op];
    for (const found of text.matchAll(/\bwhere\s*:\s*\{/g)) {
      const open = (found.index ?? 0) + found[0].length - 1;
      const body = text.slice(open + 1, whereObjectEnd(text, open));
      for (const field of body.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{([^{}]*)\}/g)) {
        const cond = field[2];
        for (const operator of cond.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g)) {
          const name = operator[1];
          if (WHERE_OPERATORS.has(name)) continue;
          const offset = open + 1 + (field.index ?? 0) + (operator.index ?? 0);
          const line = text.slice(0, offset).split(newline).length;
          diags.push(diag('W038', 'warning', 'impl/' + op + '.mjs', { ...mod.loc, line, endLine: line }, 'impl.' + op,
            'unknown where operator "' + name + '"',
            'where operators are eq, ne, in, contains, gt, gte, lt, lte'));
        }
      }
    }
  }
}

// W053 — a body that writes an absolute URL is asking for a host the binding
// does not own. The adapter answers Forbidden before a byte leaves the
// service, so the request fails on every call. The literal is visible while the
// body is in hand, so name it at check time; a computed path stays a runtime
// guarantee. An alias the environment does not bind is the same story one step
// earlier: it answers Unavailable and no host exists to reach, and a literal
// method outside the adapter's set answers Invalid on every call.
const ENDPOINT_CALL = /\bio\.call\(\s*(['\"])([A-Za-z_$][A-Za-z0-9_$-]*)\1\s*,\s*(['\"])([A-Za-z]+)\3\s*,\s*(['\"])([^'\"\n]*)\5/g;

// A123 (B204): digest/hmac take the algorithm as their first argument, and a
// typo like "md5" or "sha-256" would otherwise reach the runtime and answer
// Invalid on every call. The literal is visible while the body is in hand, so
// check names it; a computed algorithm stays a runtime Invalid. The same scan
// names a body that calls either method without `uses ...: hash`.
const DIGEST_CALL = /\bio\.(digest|hmac)\(\s*(['\"])([^'\"\n]*)\2/g;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENDPOINT_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

export function checkEndpointCalls(
  mod: ModuleNode,
  diags: Diagnostic[],
  impl: Record<string, string> | undefined,
  env: EnvironmentNode | undefined,
): void {
  if (!impl || !env) return;
  const endpoints = new Set(env.binds.filter((bind) => bind.provider === 'endpoint').map((bind) => bind.alias));
  for (const op of Object.keys(impl).sort()) {
    // A generated body carries escaped quotes ("api"), a hand-written body does
    // not. A backslash before a quote means nothing in a path, so drop those
    // first; offsets shift by at most a character and lines do not move.
    const text = impl[op].replace(/\\(['"])/g, '$1');
    for (const match of text.matchAll(ENDPOINT_CALL)) {
      const alias = match[2];
      const path = match[6];
      const line = text.slice(0, match.index).split(String.fromCharCode(10)).length;
      const loc = { ...mod.loc, line, endLine: line };
      const where = 'impl/' + op + '.mjs';
      if (!endpoints.has(alias)) {
        diags.push(diag('W053', 'warning', where, loc, 'impl.' + op,
          'io.call names endpoint "' + alias + '", which environment ' + env.name + ' does not bind' +
            (endpoints.size > 0 ? '; bound: ' + [...endpoints].sort().join(', ') : ''),
          'bind ' + alias + ' -> endpoint(url: "https://...") in environment ' + env.name));
        continue;
      }
      if (!ENDPOINT_METHODS.has(String(match[4]).toUpperCase())) {
        diags.push(diag('W053', 'warning', where, loc, 'impl.' + op,
          'io.call method "' + match[4] + '" is not supported; the adapter answers Invalid',
          'use GET, POST, PUT, PATCH, DELETE or HEAD'));
        continue;
      }
      if (path.startsWith('//') || URL_SCHEME.test(path)) {
        diags.push(diag('W053', 'warning', where, loc, 'impl.' + op,
          'io.call path "' + path + '" leaves the bound host; the runtime answers Forbidden',
          'name only the path, e.g. /v1/hook: the binding owns scheme and host'));
      } else if (!path.startsWith('/')) {
        diags.push(diag('W053', 'warning', where, loc, 'impl.' + op,
          'io.call path "' + path + '" must start with /',
          'write /v1/hook; the bound base URL supplies scheme and host'));
      }
    }
  }
}

const DIGEST_ALGOS = new Set(['sha256', 'sha512']);

export function checkDigestCalls(
  mod: ModuleNode,
  diags: Diagnostic[],
  impl: Record<string, string> | undefined,
  implPython?: Record<string, string>,
): void {
  if (!impl && !implPython) return;
  for (const svc of mod.services) {
    if (svc.external) continue;
    const hashUse = svc.uses.find((use) => use.capability === 'hash' || use.capability.endsWith('.hash'));
    const variants = [
      { bodies: impl, ext: '.mjs' },
      { bodies: implPython, ext: '.py' },
    ];
    for (const variant of variants) {
      const bodies = variant.bodies;
      if (!bodies) continue;
      for (const op of svc.contract) {
        if (op.kind !== 'op' && op.kind !== 'job') continue;
        const key = implBodyKeyFor(bodies, svc.name, op.name);
        if (key === null) continue;
        const source = bodies[key];
        if (typeof source !== 'string') continue;
        const text = source.replace(/\\(['"])/g, '$1');
        const where = implBodyPath(key, variant.ext);
        const blamed = new Set<string>();
        for (const match of text.matchAll(DIGEST_CALL)) {
          const method = match[1];
          const algo = match[3];
          const line = text.slice(0, match.index).split(String.fromCharCode(10)).length;
          const loc = { ...mod.loc, line, endLine: line };
          if (!hashUse) {
            if (blamed.has('use')) continue;
            blamed.add('use');
            diags.push(diag('A123', 'error', where, loc, 'impl.' + op.name + '.' + method,
              `io.${method} needs a hash capability, and service ${svc.name} does not declare one`,
              'add uses <alias>: hash and bind it to local'));
            continue;
          }
          if (DIGEST_ALGOS.has(algo.toLowerCase())) continue;
          if (blamed.has('algo:' + algo)) continue;
          blamed.add('algo:' + algo);
          diags.push(diag('A123', 'error', where, loc, 'impl.' + op.name + '.' + method,
            `io.${method} algorithm "${algo}" is not supported; the runtime answers Invalid`,
            'use sha256 or sha512'));
        }
      }
    }
  }
}

// A125/A126/A127 (B206): a `transactional op` promises that every store effect of
// the body lands in one SQL transaction. Only a sql store can open one, so the
// clause on a kv service (or on a service with no store) is an error rather
// than a no-op that looks atomic. A transactional body that declares no store
// write wraps nothing, and a silent gate is worse than a warning: it also
// serializes every other request for nothing.
const TX_WRITE_METHODS = new Set(['insert', 'update', 'updateWhere', 'incr', 'remove', 'set', 'del', 'takeIf', 'append']);

export function checkTransactionalOps(mod: ModuleNode, diags: Diagnostic[]): void {
  for (const svc of mod.services) {
    if (svc.external) continue;
    const store = storageKind(svc) === 'sql' ? storageUse(svc) : null;
    for (const op of svc.contract) {
      if (!op.transactional) continue;
      if (!store) {
        diags.push(diag('A125', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          `transactional op ${op.name} needs a sql store, and service ${svc.name} does not declare one`,
          'add uses <alias>: sql and bind it to a database, or drop transactional from the op'));
        continue;
      }
      // B392: all three kits open a transaction for a transactional op
      // (Node on its store, Python on its thread-local SQL connection, Go on
      // a pinned postgres connection via BeginTx), so no language is refused.
      // B218: the service block is the base list and the operation clause
      // narrows it — an op that writes what the service already allows does
      // not have to repeat the names. An explicit `effects: none` stays empty
      // (it is an empty allow-list, not a missing clause), and a `deny` on the
      // service keeps its veto over a name the op lists.
      const effects = op.clauses.find((clause) => clause.kind === 'effects');
      const own = effects && effects.kind === 'effects' ? effects.names : null;
      const allowed = new Set<string>(
        own === null
          ? svc.effects?.allow ?? []
          : own.length === 0
            ? []
            : [...(svc.effects?.allow ?? []), ...own],
      );
      for (const denied of svc.effects?.deny ?? []) allowed.delete(denied);
      const writes = [...allowed].filter((name) => {
        const [alias, method] = name.split('.');
        return alias === store.alias && TX_WRITE_METHODS.has(method);
      });
      if (writes.length === 0) {
        diags.push(diag('A126', 'warning', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          `transactional op ${op.name} declares no write to ${store.alias}: the transaction would wrap nothing`,
          `list the writes in effects (e.g. ${store.alias}.insert) or drop transactional`));
      }
      // A128: an own operation called by the saga runner or the failure hook
      // runs as a bare body (OWN_OPS in the emitted service), not through the
      // request path that opens the transaction. A transactional op named
      // there would silently run outside one — the word would lie about
      // atomicity — and taking the gate inside the job's shared hold would
      // wait on itself. Both are errors, not warnings.
      const inProcess: string[] = [];
      for (const saga of svc.sagas) {
        for (const step of saga.steps) {
          if (step.call === op.name) inProcess.push('step ' + saga.name + '.' + step.name);
          if (step.compensate === op.name) inProcess.push('compensation of ' + saga.name + '.' + step.name);
        }
      }
      for (const other of svc.contract) {
        const failure = other.clauses.find((clause) => clause.kind === 'failure');
        if (failure && failure.kind === 'failure' && failure.op === op.name) {
          inProcess.push('failure hook of ' + other.name);
        }
      }
      if (inProcess.length > 0) {
        diags.push(diag('A128', 'error', mod.file, op.loc, 'services.' + svc.name + '.contract.' + op.name,
          `transactional op ${op.name} is called in-process by ${inProcess.join(', ')}: the runner calls the body directly, so no transaction opens`,
          `call it over http (call: ${svc.name}.${op.name}) or keep its writes in one non-transactional body`));
      }
    }
  }
}

// A141 — two sql services of one module write to the same bound database.
// A sql alias is module-wide: every service that declares `uses store: sql`
// reaches the one database the environment binds that alias to. Each service
// still gets its own plan, numbered from 0001, and every table is created with
// IF NOT EXISTS: when both plans claim the same table with different DDL the
// first service to boot wins the shape and the second one's rules (a unique
// key, an index, a column) never reach the database. The ledger is keyed by
// service now (B279), so the failure is silent rather than a checksum crash;
// check names the table and both owners before anything starts.
export function checkSharedSqlBase(mod: ModuleNode, diags: Diagnostic[]): void {
  interface SqlOwner { svc: ServiceNode; loc: Loc }
  interface Dependent extends SqlOwner { readOnly: boolean }
  const owners = new Map<string, Dependent[]>();
  const readers = new Map<string, Dependent[]>();
  for (const svc of mod.services) {
    if (svc.external) continue;
    for (const use of svc.uses) {
      if (!isSqlUse(use)) {
        // B287/B354: `readOnly` and `migrations` are sql store options. On any
        // other capability they would be words the compiler drops, and the
        // service would look constrained while still owning its own writes.
        for (const option of ['readOnly', 'migrations'] as const) {
          const flag = use.params[option];
          if (!flag) continue;
          const sample = option === 'readOnly' ? 'readOnly: true' : 'migrations: false';
          diags.push(diag('A142', 'error', mod.file, flag.loc, 'services.' + svc.name + '.uses.' + use.alias,
            `${option} is a sql store option, and ${use.alias} is ${use.capability}`,
            'declare it on the sql store that shares the database: uses store: sql(' + sample + ')'));
        }
        continue;
      }
      for (const option of ['readOnly', 'migrations'] as const) {
        const flag = use.params[option];
        if (!flag) continue;
        if (flag.kind !== 'literal' || typeof flag.value !== 'boolean') {
          diags.push(diag('A142', 'error', mod.file, flag.loc, 'services.' + svc.name + '.uses.' + use.alias,
            `${option} needs true or false: the compiler cannot tell what a computed value means`,
            `write ${option}: ${option === 'readOnly' ? 'true' : 'false'} (or ${option === 'readOnly' ? 'false' : 'true'}) and keep the decision in the source`));
        }
      }
      if (use.params.readOnly && use.params.migrations
        && use.params.readOnly.kind === 'literal' && use.params.readOnly.value === true
        && use.params.migrations.kind === 'literal' && use.params.migrations.value === false) {
        diags.push(diag('A142', 'error', mod.file, use.params.migrations.loc, 'services.' + svc.name + '.uses.' + use.alias,
          'readOnly: true and migrations: false are two different promises: one forbids writes, the other allows them without DDL',
          'keep readOnly: true for a reader, or migrations: false for a writer that shares another plan'));
      }
      const dependent = readOnlySqlUse(use) || migrationsOffSqlUse(use);
      const list = (dependent ? readers : owners).get(use.alias);
      if (list) list.push({ svc, loc: use.loc, readOnly: readOnlySqlUse(use) });
      else (dependent ? readers : owners).set(use.alias, [{ svc, loc: use.loc, readOnly: readOnlySqlUse(use) }]);
    }
  }
  // A reader or a service without its own migrations that no writer feeds is
  // pointing at tables nobody creates: it fails on the first query, so the
  // compiler says it here.
  for (const [alias, list] of readers) {
    if (owners.has(alias)) continue;
    for (const reader of list) {
      diags.push(diag('A143', 'error', mod.file, reader.loc, 'services.' + reader.svc.name + '.uses.' + alias,
        reader.readOnly
          ? `${reader.svc.name} reads database ${alias} read-only, but no service in this module writes it`
          : `${reader.svc.name} uses database ${alias} with migrations: false, but no service in this module writes it`,
        'make one service on ' + alias + ' its writer (uses store: sql) or bind a different alias'));
    }
  }
  // A144 — a read-only use still carries write effects in its declarations.
  // The flag empties the plan and takes the migrations away, but it does not
  // take the verb away: the body stays free to call insert, the database role
  // may still allow it, and a table the reader was never given would change
  // shape behind the writer's back. The declaration is the part check can see,
  // so it names it before the flag becomes a promise the module cannot keep.
  const SQL_WRITE_METHODS = new Set(['insert', 'set', 'del', 'takeIf', 'update', 'updateWhere', 'remove', 'incr']);
  for (const svc of mod.services) {
    if (svc.external) continue;
    const readOnly = new Set(
      svc.uses.filter((use) => isSqlUse(use) && readOnlySqlUse(use)).map((use) => use.alias),
    );
    if (readOnly.size === 0) continue;
    const seen = new Set<string>();
    const report = (alias: string, method: string, loc: Loc, path: string) => {
      const name = alias + '.' + method;
      if (seen.has(name)) return;
      seen.add(name);
      diags.push(diag('A144', 'error', mod.file, loc, path,
        svc.name + ' reads database ' + alias + ' read-only but declares the write ' + name + ': the flag empties the plan, not the verb',
        'drop ' + name + ' from effects and from the body, or make this service a writer with uses ' + alias + ': sql'));
    };
    const allow = svc.effects?.allow ?? [];
    for (let i = 0; i < allow.length; i++) {
      const [alias, method] = allow[i]!.split('.');
      if (!alias || !method || !readOnly.has(alias) || !SQL_WRITE_METHODS.has(method)) continue;
      report(alias, method, svc.effects?.nameLocs?.allow[i] ?? svc.effects!.loc, 'services.' + svc.name + '.uses.' + alias);
    }
    for (const op of svc.contract) {
      const clause = op.clauses.find((entry) => entry.kind === 'effects');
      if (!clause || clause.kind !== 'effects') continue;
      for (const name of clause.names) {
        const [alias, method] = name.split('.');
        if (!alias || !method || !readOnly.has(alias) || !SQL_WRITE_METHODS.has(method)) continue;
        report(alias, method, clause.loc, 'services.' + svc.name + '.contract.' + op.name + '.effects');
      }
    }
  }
  for (const [alias, list] of owners) {
    // The tables a plan in this base creates, with the service that wrote the
    // DDL. A service with several sql aliases has one plan per alias; with a
    // single alias it keeps the unnamed plan, which is the same base.
    const tables = new Map<string, { up: string; svc: ServiceNode }>();
    for (const owner of list) {
      const aliases = sqlAliasesOf(owner.svc);
      const entry = migrationPlans(mod, owner.svc).find((plan) => (aliases.length <= 1 ? plan.alias === null : plan.alias === alias));
      if (!entry) continue;
      for (const migration of entry.plan.migrations) {
        for (const hit of destructiveMigrations({ service: owner.svc.name, migrations: [migration] })) {
          diags.push(diag('A149', 'error', mod.file, owner.loc, 'services.' + owner.svc.name + '.uses.' + alias,
            'migration ' + migration.version + ' ' + migration.name + ' uses destructive DDL (' + hit.kind + '): ' + hit.statement.split('\n')[0],
            hit.hint));
        }
        const first = tables.get(migration.name);
        if (!first) {
          tables.set(migration.name, { up: migration.up, svc: owner.svc });
          continue;
        }
        if (first.svc.name === owner.svc.name) continue;
        if (first.up === migration.up) continue;
        // A table with two authors is only fine when both agree to the byte;
        // otherwise the later CREATE TABLE IF NOT EXISTS is a no-op.
        diags.push(diag('A141', 'error', mod.file, owner.loc, 'services.' + owner.svc.name + '.uses.' + alias,
          'table ' + migration.name + ' is created by both ' + first.svc.name + ' and ' + owner.svc.name + ' on database ' + alias + ', and their plans disagree on its shape',
          'a sql alias is one database: keep ' + migration.name + ' in one service, give the other a separate sql alias and binding, or make the two plans agree'));
      }
    }
    // B287: a read-only service names tables it does not create. Each one must
    // be in the writer's plan, with the same shape: the reader's bodies were
    // written against its own entity declarations, and a missing column fails
    // at the first query rather than at build.
    for (const reader of readers.get(alias) ?? []) {
      const aliases = sqlAliasesOf(reader.svc);
      const entry = migrationPlans(mod, reader.svc, { ignoreReadOnly: true })
        .find((plan) => (aliases.length <= 1 ? plan.alias === null : plan.alias === alias));
      if (!entry) continue;
      for (const migration of entry.plan.migrations) {
        const writer = tables.get(migration.name);
        if (!writer) {
          diags.push(diag('A143', 'error', mod.file, reader.loc, 'services.' + reader.svc.name + '.uses.' + alias,
            reader.readOnly
              ? 'table ' + migration.name + ' is read by ' + reader.svc.name + ' but no writer on ' + alias + ' creates it'
              : 'table ' + migration.name + ' is used by ' + reader.svc.name + ' with migrations: false but no writer on ' + alias + ' creates it',
            'add ' + migration.name + ' to the writer service on ' + alias + ', or stop naming it in ' + reader.svc.name));
          continue;
        }
        // The shape itself is not compared: a record type is module-wide, so
        // both plans describe the same columns, and the reader's DDL is never
        // applied. Only the set of tables decides, and that set is what A141
        // already guards between two writers.
      }
    }
  }
}

// W054 — raw SQL is the honest escape hatch, but it is spelled in ClickHouse's
// dialect and the query leaves the model: the DDL, the typed calls and the
// record fields can no longer be kept in step with it. The typed append/select
// keep that guarantee, so the trade is named at check time instead of at the
// first 500 (B95.4 left this warning for B95.5).
// A124 (B205): blobSign asks the bound store for a presigned URL. Only a
// bucket that signs URLs can answer; a blob provider without `presign` would
// accept the call and fail while a browser is already uploading. The binding
// is in hand at check time, so the diagnostic names the provider here.
const BLOB_SIGN_CALL = /\bio\.blobSign\s*\(/;

export function checkBlobSignCalls(
  mod: ModuleNode,
  diags: Diagnostic[],
  impl: Record<string, string> | undefined,
  implPython: Record<string, string> | undefined,
  env: EnvironmentNode | undefined,
  registry: ProviderRegistry,
): void {
  if ((!impl && !implPython) || !env) return;
  for (const svc of mod.services) {
    if (svc.external) continue;
    const blobUses = svc.uses.filter((use) => {
      const short = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
      return short === 'blob';
    });
    const signers: string[] = [];
    for (const use of blobUses) {
      const bind = env.binds.find((entry) => entry.alias === use.alias);
      const spec = bind ? registry.get(bind.provider) : null;
      if (spec?.presign) signers.push(use.alias);
    }
    const firstBind = blobUses.length > 0
      ? env.binds.find((entry) => entry.alias === blobUses[0].alias)
      : undefined;
    const variants = [
      { bodies: impl, ext: '.mjs' },
      { bodies: implPython, ext: '.py' },
    ];
    for (const variant of variants) {
      const bodies = variant.bodies;
      if (!bodies) continue;
      for (const op of svc.contract) {
        if (op.kind !== 'op' && op.kind !== 'job') continue;
        const key = implBodyKeyFor(bodies, svc.name, op.name);
        if (key === null) continue;
        const source = bodies[key];
        if (typeof source !== 'string') continue;
        const text = source.replace(/\\(['"])/g, '$1');
        const at = text.search(BLOB_SIGN_CALL);
        if (at < 0) continue;
        const line = text.slice(0, at).split(String.fromCharCode(10)).length;
        const loc = { ...mod.loc, line, endLine: line };
        const where = implBodyPath(key, variant.ext);
        if (blobUses.length === 0) {
          diags.push(diag('A124', 'error', where, loc, 'impl.' + op.name + '.blobSign',
            `io.blobSign needs a blob capability, and service ${svc.name} does not declare one`,
            'add uses <alias>: blob and bind it to a bucket that signs URLs'));
          continue;
        }
        if (signers.length > 0) continue;
        const provider = firstBind ? firstBind.provider : 'nothing';
        diags.push(diag('A124', 'error', where, loc, 'impl.' + op.name + '.blobSign',
          `io.blobSign cannot be served by ${blobUses[0].alias}: provider ${provider} does not sign URLs`,
          firstBind
            ? `bind ${blobUses[0].alias} -> s3(...), or upload through the service`
            : `bind ${blobUses[0].alias} -> s3(...) in environment ${env.name}`));
      }
    }
  }
}

const OLAP_SQL_CALL = /\bio\.olapSql\s*\(/;
const OLAP_SQL_CALL_ALL = /\bio\.olapSql\s*\(/g;

export function checkOlapRawSql(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  const servesOlap = mod.services.some((svc) =>
    svc.uses.some((use) => use.capability === 'olap' || use.capability.endsWith('.olap')));
  if (!servesOlap) return;
  for (const op of Object.keys(impl).sort()) {
    const text = impl[op];
    const match = OLAP_SQL_CALL.exec(text);
    if (!match) continue;
    const line = text.slice(0, match.index).split('\n').length;
    diags.push(diag('W054', 'warning', 'impl/' + op + '.mjs', { ...mod.loc, line, endLine: line }, 'impl.' + op,
      'io.olapSql sends raw SQL, which ties this body to ClickHouse',
      'use io.olapAppend/io.olapSelect for model-checked shapes; io.olapSql is for read-only ClickHouse-specific queries'));
  }
}

// B213: io.olapSql(sql, params) is the raw-SQL door, and its second argument is
// the binding: the adapter sends the values beside the statement, never inside
// it. A statement glued together from untrusted text — `${input.id}` in a
// template literal, `'...' + input.id`, a request header or the actor claim —
// bypasses that binding, so check names the line before a reviewer has to spot
// it. A literal statement, or a constant fragment in the text, stays clean.
const SQL_UNTRUSTED = /(\binput\s*[.[]|\brequest\s*\(\s*\)|\bio\s*\.\s*actor\s*\()/;

// The first argument of a call, with nested parentheses, strings and template
// literals kept whole: a statement may hold commas inside a literal, and a
// naive split would cut it at the first one.
export function sqlCallFirstArgument(text: string, start: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let at = start; at < text.length; at += 1) {
    const ch = text[at];
    if (quote) {
      if (ch === '\\') { at += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return text.slice(start, at);
      depth -= 1;
      continue;
    }
    if (ch === ',' && depth === 0) return text.slice(start, at);
  }
  return null;
}

export function sqlInterpolatesUntrusted(argument: string): boolean {
  // Only a template literal interpolates: the same characters inside a plain
  // quoted string are text, and the adapter sends them as text.
  let inTemplate = false;
  for (let at = 0; at < argument.length; at += 1) {
    const ch = argument[at];
    if (ch === '\\') { at += 1; continue; }
    if (ch === '`') { inTemplate = !inTemplate; continue; }
    if (!inTemplate || ch !== '$' || argument[at + 1] !== '{') continue;
    const end = argument.indexOf('}', at + 2);
    const inner = end === -1 ? argument.slice(at + 2) : argument.slice(at + 2, end);
    if (SQL_UNTRUSTED.test(inner)) return true;
    at = end === -1 ? argument.length : end;
  }
  // A concatenation is the other way a value lands inside the text: every term
  // is in the same argument, so naming an untrusted source beside a + is the
  // evidence. Two literals joined with + stay clean.
  return argument.includes('+') && SQL_UNTRUSTED.test(argument);
}

export function checkSqlInterpolation(mod: ModuleNode, diags: Diagnostic[], impl: Record<string, string> | undefined): void {
  if (!impl) return;
  for (const op of Object.keys(impl).sort()) {
    const text = impl[op];
    for (const match of text.matchAll(OLAP_SQL_CALL_ALL)) {
      const argument = sqlCallFirstArgument(text, match.index + match[0].length);
      if (argument === null || !sqlInterpolatesUntrusted(argument)) continue;
      const line = text.slice(0, match.index).split('\n').length;
      diags.push(diag('A130', 'error', 'impl/' + op + '.mjs', { ...mod.loc, line, endLine: line }, 'impl.' + op + '.olapSql',
        'io.olapSql builds its statement from untrusted input; the value becomes SQL',
        "pass the value beside the statement: io.olapSql('SELECT … WHERE id = {id:String}', { id: input.id })"));
    }
  }
}

// Workflows are graphs, so the interesting checks are structural: names,
// edges, cycles and whether every input port has exactly one producer.
// Mirrors the emitter: a workflow runs when its trigger is a clock (cron,
// after a duration, at an instant) or manual, and every step calls an operation of one
// local node service whose impl body exists. The runner is emitted only in
// impl mode, so a spec checked without bodies keeps the warning.
function workflowExecutable(mod: ModuleNode, wf: WorkflowNode, options: CheckOptions): boolean {
  const trigger = wf.trigger;
  if (!trigger || !['cron', 'after', 'at', 'manual', 'event'].includes(trigger.kind)) return false;
  let afterJob: string | null = null;
  if (trigger.kind === 'after') {
    const only = trigger.args.length === 1 ? trigger.args[0] : null;
    if (!only) return false;
    if (only.value.kind === 'ident') afterJob = only.value.name;
    else if (only.value.kind !== 'duration') return false;
  }
  if (trigger.kind === 'at') {
    const only = trigger.args.length === 1 ? trigger.args[0] : null;
    if (!only || only.value.kind !== 'literal' || typeof only.value.value !== 'string') return false;
  }
  if (trigger.kind === 'event') {
    const only = trigger.args.length === 1 ? trigger.args[0] : null;
    if (!only || only.value.kind !== 'literal' || typeof only.value.value !== 'string' || only.value.value.length === 0) return false;
  }
  let owner: ServiceNode | null = null;
  for (const step of wf.steps) {
    if (!step.call) return false;
    const dot = step.call.indexOf('.');
    if (dot < 0) return false;
    const serviceName = step.call.slice(0, dot);
    const opName = step.call.slice(dot + 1);
    if (!owner) {
      owner = mod.services.find((svc) => svc.name === serviceName && !svc.external) ?? null;
      if (!owner || (owner.language ?? 'node') !== 'node') return false;
      if (afterJob !== null && !owner.contract.some((item) => item.kind === 'job' && item.name === afterJob)) return false;
    }
    if (owner.name !== serviceName) return false;
    const op = owner.contract.find((item) => item.kind === 'op' && item.name === opName);
    if (!op) return false;
    if (!options.impl || implBodyKeyFor(options.impl, owner.name, opName) === null) return false;
  }
  if (trigger.kind === 'event') {
    if (!owner || !owner.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue'))) return false;
  }
  return wf.steps.length > 0;
}

// B395: the built-in runner is emitted only for Node services. A workflow
// whose steps call a Go or Python operation is refused at build time instead
// of silently landing in the manifest as a W022 warning.
function workflowNonNodeService(mod: ModuleNode, wf: WorkflowNode): { name: string; language: string } | null {
  for (const step of wf.steps) {
    const call = step.call;
    if (!call) continue;
    const dot = call.indexOf('.');
    if (dot < 0) continue;
    const svc = mod.services.find((item) => item.name === call.slice(0, dot) && !item.external);
    if (!svc) continue;
    const language = svc.language ?? 'node';
    if (language !== 'node') return { name: svc.name, language };
  }
  return null;
}

function checkWorkflows(mod: ModuleNode, diags: Diagnostic[], options: CheckOptions): void {
  const knownOps = new Set<string>();
  for (const svc of mod.services) {
    for (const op of svc.contract) knownOps.add(svc.name + '.' + op.name);
  }
  // B396 slice 4: a resolved module exposes its public ops as
  // name.Service.op; a workflow may call one without W023.
  if (options.usedModules) {
    for (const use of mod.uses) {
      if (use.what !== 'module') continue;
      for (const found of resolvedModulesFor(options.usedModules, use)) {
        for (const svc of found.module.services) {
          if (svc.external) continue;
          for (const op of svc.contract) {
            if (op.kind === 'op' && op.isPublic) knownOps.add(found.name + '.' + svc.name + '.' + op.name);
          }
        }
      }
    }
  }

  for (const wf of mod.workflows) {
    const path = 'workflows.' + wf.name;

    const nonNode = workflowNonNodeService(mod, wf);
    if (nonNode) {
      diags.push(diag('A151', 'error', mod.file, wf.loc, path,
        'workflow calls ' + nonNode.language + ' service ' + nonNode.name + '; the built-in runner is Node-only',
        'move the workflow steps to a Node service, or run the workflow in an external engine'));
    }

    // W022 — the emitted Node runner drives workflows whose trigger is
    // cron/after/at and whose steps all call implemented ops of one local
    // node service. Anything else is still a declaration only, like job W017.
    if (!nonNode && !workflowExecutable(mod, wf, options)) {
      diags.push(diag('W022', 'warning', mod.file, wf.loc, path,
        'workflow is described but not executed in v0.1',
        'the graph lands in the deploy.<env>.json manifest; execution arrives with the runner'));
    }

    // A033 — a graph without a start is dead weight.
    if (!wf.trigger) {
      diags.push(diag('A033', 'error', mod.file, wf.loc, path, 'workflow without a trigger',
        'add trigger cron("...") | event(...) | manual | after 30s | at("2026-11-18T12:00:05Z")'));
    } else if (!['cron', 'event', 'manual', 'after', 'at'].includes(wf.trigger.kind)) {
      diags.push(diag('A033', 'error', mod.file, wf.trigger.loc, path + '.trigger',
        'unknown trigger ' + wf.trigger.kind, 'cron, event, manual, after, at'));
    } else if (wf.trigger.kind === 'cron' && wf.trigger.args.length === 0) {
      diags.push(diag('A033', 'error', mod.file, wf.trigger.loc, path + '.trigger',
        'cron without an expression', 'cron("0 3 * * *", tz: "Europe/Moscow")'));
    } else if (wf.trigger.kind === 'at') {
      // A034 — a one-shot start is only useful with a real instant. The
      // manifest carries it verbatim, so a typo would reach a runner and
      // schedule nothing; reject it at the door while the spec is in hand.
      const only = wf.trigger.args.length === 1 ? wf.trigger.args[0] : null;
      if (!only || only.name) {
        diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
          'at needs exactly one positional instant',
          'trigger at("2026-11-18T12:00:05Z") or trigger at(2026-11-18T12:00:05Z)'));
      } else if (only.value.kind !== 'literal' || typeof only.value.value !== 'string') {
        diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
          'at expects an ISO-8601 instant, got ' + valueLabel(only.value),
          'trigger at("2026-11-18T12:00:05Z")'));
      } else if (!isIsoInstant(only.value.value)) {
        diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
          'at(' + JSON.stringify(only.value.value) + ') is not an ISO-8601 instant with a time zone',
          'use YYYY-MM-DDTHH:MM:SSZ or YYYY-MM-DDTHH:MM:SS+HH:MM'));
      }
    } else if (wf.trigger.kind === 'after') {
      // A034 — a delay needs a positive duration; `after Job` (wait for a
      // job) stays valid and is checked by W023-style name lookup elsewhere.
      const only = wf.trigger.args.length === 1 ? wf.trigger.args[0] : null;
      if (!only) {
        diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
          'after needs exactly one job name or duration',
          'trigger after 30s | trigger after Cleanup'));
      } else if (only.value.kind === 'duration') {
        if (!TRIGGER_UNITS.includes(only.value.unit)) {
          diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
            'unknown duration unit ' + JSON.stringify(only.value.unit),
            'use ' + TRIGGER_UNITS.join(', ')));
        } else if (!(only.value.value > 0)) {
          diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
            'after ' + only.value.value + only.value.unit + ' is not a positive delay',
            'the delay must be greater than zero'));
        }
      } else if (only.value.kind !== 'ident' && only.value.kind !== 'member') {
        diags.push(diag('A034', 'error', mod.file, wf.trigger.loc, path + '.trigger',
          'after expects a duration or a job name, got ' + valueLabel(only.value),
          'trigger after 30s | trigger after Cleanup'));
      }
    }

    const byName = new Map<string, (typeof wf.steps)[number]>();
    for (const step of wf.steps) {
      // A032 — two steps with the same name make edges ambiguous.
      if (byName.has(step.name)) {
        diags.push(diag('A032', 'error', mod.file, step.loc, path + '.steps.' + step.name,
          'step ' + step.name + ' is declared twice'));
      }
      byName.set(step.name, step);

      // W023 — call points at an operation the module does not declare.
      if (step.call && !knownOps.has(step.call)) {
        diags.push(diag('W023', 'warning', mod.file, step.loc, path + '.steps.' + step.name,
          'call ' + step.call + ' is not declared in the module',
          'the step body must be an operation of this module or of an imported module'));
      }
      if (!step.call) {
        diags.push(diag('W024', 'warning', mod.file, step.loc, path + '.steps.' + step.name,
          'step without call: the body has to be generated from the contract',
          'specify call: Service.op to reuse an existing body'));
      }

      for (const need of step.needs) {
        if (need === step.name) {
          diags.push(diag('A030', 'error', mod.file, step.loc, path + '.steps.' + step.name,
            'step ' + step.name + ' depends on itself'));
          continue;
        }
        // A029 — edge to a step that does not exist.
        if (!byName.has(need) && !wf.steps.some((item) => item.name === need)) {
          diags.push(diag('A029', 'error', mod.file, step.loc, path + '.steps.' + step.name,
            'needs references an unknown step ' + need));
        }
      }
    }

    // A030 — a cycle means no step can ever start.
    const cycle = findStepCycle(wf.steps.map((step) => [step.name, step.needs] as const));
    if (cycle) {
      diags.push(diag('A030', 'error', mod.file, wf.loc, path,
        'cycle in the graph: ' + cycle.join(' → '), 'dependencies must form a DAG'));
    }

    for (const step of wf.steps) {
      for (const param of step.params) {
        const type = namedType(param.type);
        if (!type) continue;
        const producers = wf.steps.filter((item) =>
          step.needs.includes(item.name) && item.returns !== null && namedType(item.returns) === type);
        // A031 — every input port needs exactly one producer among the steps it waits for.
        if (producers.length === 0) {
          diags.push(diag('A031', 'error', mod.file, param.loc, path + '.steps.' + step.name + '.' + param.name,
            'port ' + param.name + ': ' + type + ' is not produced by any of the needs',
            step.needs.length ? 'add a step to needs that returns ' + type : 'add needs with a step that returns ' + type));
        } else if (producers.length > 1) {
          diags.push(diag('A031', 'error', mod.file, param.loc, path + '.steps.' + step.name + '.' + param.name,
            'port ' + param.name + ': ' + type + ' is produced by several steps (' + producers.map((item) => item.name).join(', ') + ')',
            'keep a single producer in needs'));
        }
      }
    }

    // W020 — skipping a step silently starves the steps that read its port.
    for (const step of wf.steps) {
      if (step.onFail !== 'skip') continue;
      const consumers = wf.steps.filter((item) => item.needs.includes(step.name));
      if (consumers.length > 0) {
        diags.push(diag('W020', 'warning', mod.file, step.loc, path + '.steps.' + step.name,
          'onFail: skip, but these steps depend on it: ' + consumers.map((item) => item.name).join(', '),
          'dependent steps will be skipped; use onFail: stop if that is not intended'));
      }
    }
  }
}

// Sagas are executed by the runtime, so the checks are about resolvability:
// every step's call and compensate must point at a real operation — an own op
// (unqualified name) or an external service op (qualified). A job's 'saga:'
// clause must name a declared saga.
function checkSagas(mod: ModuleNode, diags: Diagnostic[]): void {
  const knownOps = new Set<string>();
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      knownOps.add(svc.name + '.' + op.name);
    }
  }

  for (const svc of mod.services) {
    if (svc.external) continue;
    const sagaNames = new Set(svc.sagas.map((s) => s.name));
    for (const saga of svc.sagas) {
      const path = 'services.' + svc.name + '.sagas.' + saga.name;
      // Unqualified = own op, qualified = external service op.
      const qualify = (name: string): string => name.includes('.') ? name : svc.name + '.' + name;
      for (const step of saga.steps) {
        if (!step.call) {
          diags.push(diag('A057', 'error', mod.file, step.loc, path + '.steps.' + step.name,
            'a saga step needs a call', 'add call: <op> or call: <Service>.<op>'));
        } else if (!knownOps.has(qualify(step.call))) {
          diags.push(diag('A057', 'error', mod.file, step.loc, path + '.steps.' + step.name,
            'saga step calls unknown operation ' + step.call,
            'an unqualified name must be an own op; a qualified one an external service op'));
        }
        if (step.compensate && !knownOps.has(qualify(step.compensate))) {
          diags.push(diag('A057', 'error', mod.file, step.loc, path + '.steps.' + step.name,
            'saga step compensates with unknown operation ' + step.compensate,
            'the compensation must reference an existing operation'));
        }
      }
    }
    for (const op of svc.contract) {
      if (op.kind !== 'job') continue;
      const sagaClause = op.clauses.find((c) => c.kind === 'saga');
      if (sagaClause && sagaClause.kind === 'saga' && !sagaNames.has(sagaClause.name)) {
        diags.push(diag('A058', 'error', mod.file, sagaClause.loc, 'services.' + svc.name + '.contract.' + op.name,
          'job runs undeclared saga ' + sagaClause.name, 'declare saga ' + sagaClause.name + ' in this service'));
      }
      // B149: the failure hook is the saga's only observable end, so a hook
      // that names nothing (or a job with no saga to fail) is an error, not a
      // silent no-op at 3am when the saga compensates.
      const failureClause = op.clauses.find((c) => c.kind === 'failure');
      if (failureClause && failureClause.kind === 'failure') {
        if (!sagaClause) {
          diags.push(diag('A116', 'error', mod.file, failureClause.loc, 'services.' + svc.name + '.contract.' + op.name,
            'on failure is only for a job that runs a saga', 'add saga: <name> to this job, or drop the hook'));
        } else if (!knownOps.has(svc.name + '.' + failureClause.op)) {
          diags.push(diag('A117', 'error', mod.file, failureClause.loc, 'services.' + svc.name + '.contract.' + op.name,
            'on failure names unknown operation ' + failureClause.op,
            'the hook is an own operation of ' + svc.name + ' taking step and error'));
        }
      }
    }
  }
}

// External services are described, not generated: only routes matter, and a
// missing address turns a call into a runtime failure, so it is reported here.
function checkExternalServices(mod: ModuleNode, diags: Diagnostic[]): void {
  const env = mod.environments[0];
  const bound = new Map<string, string>();
  for (const bind of env?.binds ?? []) bound.set(bind.alias, bind.provider);

  for (const svc of mod.services) {
    if (!svc.external) continue;
    const path = 'services.' + svc.name;

    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      // A037 — an operation without a route cannot be called remotely.
      if (!routeOf(op)) {
        diags.push(diag('A037', 'error', mod.file, op.loc, path + '.contract.' + op.name,
          'an external service operation has no route', 'route: "POST /v1/..." describes the call'));
      }
    }

    // A038 — nothing is generated for an external service, so local-only
    // declarations would be silently ignored.
    for (const use of svc.uses) {
      diags.push(diag('A038', 'error', mod.file, use.loc, path + '.uses',
        'external service does not use capabilities', 'uses describes what we build, not what we call'));
    }
    if (svc.effects) {
      diags.push(diag('A038', 'error', mod.file, svc.effects.loc, path + '.effects',
        'external service does not declare effects', 'effects belong to the service that calls it'));
    }

    // A039 — the address binding must be an endpoint, not a provisioned provider.
    for (const [alias, provider] of bound) {
      if (alias === svc.name && provider !== 'endpoint') {
        diags.push(diag('A039', 'error', mod.file, svc.loc, path,
          svc.name + ' is bound to ' + provider + ', not to endpoint',
          'an external service is described by its address: bind ' + svc.name + ' -> endpoint(url: "...")'));
      }
    }

    // W026 — used by a local service but not bound: the call will fail at runtime.
    const used = mod.services.some((item) => !item.external && (
      (item.effects?.allow ?? []).some((entry) => entry.startsWith(svc.name + '.')) ||
      item.contract.some((op) => op.clauses.some((clause) =>
        clause.kind === 'effects' && clause.names.some((entry) => entry.startsWith(svc.name + '.'))))
    ));
    if (used && !bound.has(svc.name)) {
      diags.push(diag('W026', 'warning', mod.file, svc.loc, path,
        'external service ' + svc.name + ' is not bound in the environment',
        'add bind ' + svc.name + ' -> endpoint(url: "...")'));
    }
  }
}

// Every place a type expression can appear as a field of the model. Used by
// checks that care about the type itself rather than the layer it sits in.
function declaredParams(mod: ModuleNode): Param[] {
  const params: Param[] = [];
  for (const decl of mod.types) {
    if (decl.type.kind === 'record') params.push(...decl.type.fields);
  }
  for (const err of mod.errors) params.push(...err.fields);
  for (const svc of mod.services) {
    for (const op of svc.contract) {
      if (op.kind === 'op') params.push(...op.params);
    }
  }
  return params;
}

function namedType(type: { kind: string; name?: string }): string | null {
  return type.kind === 'named' && typeof type.name === 'string' ? type.name : null;
}

// The container a type expression resolves to, following an alias: `list<T>` and
// `map<K, V>` are one string in a query dict, and `type Tags = list<string>`
// is the same shape under another name.
const CONTAINER_TYPES = new Set(['list', 'map']);

function containerShape(mod: ModuleNode, type: TypeExpr, depth = 0): string | null {
  if (depth > 8) return null;
  if (type.kind === 'optional') return containerShape(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return null;
  if (CONTAINER_TYPES.has(type.name)) return type.name;
  const decl = mod.types.find((entry) => entry.name === type.name);
  return decl ? containerShape(mod, decl.type, depth + 1) : null;
}

// A relay reads `status` off its own result, so the checker has to see the
// fields the body promised: the return type is usually an alias such as
// `type Receipt = { status: int, body: string }`.
function resolvedRecordFields(mod: ModuleNode, type: TypeExpr | null, depth = 0): Param[] | null {
  if (!type || depth > 8) return null;
  if (type.kind === 'optional') return resolvedRecordFields(mod, type.inner, depth + 1);
  if (type.kind === 'record') return type.fields;
  if (type.kind !== 'named') return null;
  const decl = mod.types.find((entry) => entry.name === type.name);
  return decl ? resolvedRecordFields(mod, decl.type, depth + 1) : null;
}

const NUMERIC_TYPE_NAMES = new Set(['int', 'number', 'float', 'decimal']);

function numericBaseName(mod: ModuleNode, type: TypeExpr, depth = 0): string | null {
  if (depth > 8) return null;
  if (type.kind === 'optional') return numericBaseName(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return null;
  if (NUMERIC_TYPE_NAMES.has(type.name)) return type.name;
  const decl = mod.types.find((entry) => entry.name === type.name);
  return decl ? numericBaseName(mod, decl.type, depth + 1) : null;
}

function walkTypeExpr(type: TypeExpr, fn: (type: TypeExpr) => void): void {
  fn(type);
  if (type.kind === 'optional') walkTypeExpr(type.inner, fn);
  else if (type.kind === 'union') for (const variant of type.variants) walkTypeExpr(variant, fn);
  else if (type.kind === 'record') for (const field of type.fields) walkTypeExpr(field.type, fn);
  else if (type.kind === 'named') for (const arg of type.args) if (arg.isType) walkTypeExpr(arg.value as TypeExpr, fn);
}

function findStepCycle(edges: ReadonlyArray<readonly [string, string[]]>): string[] | null {
  const graph = new Map<string, string[]>();
  for (const [name, needs] of edges) graph.set(name, [...needs]);
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 1) {
        return [...stack.slice(stack.indexOf(next)), next];
      }
      if (!state.has(next)) {
        const found = dfs(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of graph.keys()) {
    if (!state.has(node)) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

function diag(code: string, severity: 'error' | 'warning', file: string, loc: Loc, path: string, message: string, hint?: string): Diagnostic {
  return {
    code, severity, message, file, path, hint,
    range: { line: loc.line, col: loc.col, endLine: loc.endLine, endCol: loc.endCol },
  };
}

function sortDiagnostics(diags: Diagnostic[]): Diagnostic[] {
  return diags.sort((a, b) =>
    a.file.localeCompare(b.file) || a.range.line - b.range.line || a.range.col - b.range.col || a.code.localeCompare(b.code));
}

// A predicate as a reader would write it back: `oncee(...)`, `read`, or a
// neutral phrase for shapes with no short name. Used in diagnostics only.
// Mirrors plan-body's resolveType: follow user type aliases to the builtin a
// parameter finally names. Optional wrapping is transparent.
function resolvesTo(mod: ModuleNode, type: TypeExpr, builtin: string): boolean {
  let current: TypeExpr = type;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current.kind === 'optional') { current = current.inner; continue; }
    if (current.kind !== 'named') return false;
    const name: string = current.name;
    if (name === builtin) return true;
    const decl = mod.types.find((item) => item.name === name);
    if (!decl) return false;
    current = decl.type;
  }
  return false;
}

function exprLabel(expr: Expr): string {
  if (expr.kind === 'call' && expr.callee.kind === 'ident') return expr.callee.name + '(...)';
  if (expr.kind === 'ident') return expr.name;
  return 'this expression';
}

export function asOnce(expr: Expr): { target: string; elseName: string | null } | null {
  if (expr.kind !== 'call' || expr.callee.kind !== 'ident' || expr.callee.name !== 'once') return null;
  const target = expr.args[0]?.value;
  if (!target || target.kind !== 'ident') return null;
  const elseArg = expr.args.find((arg) => arg.name === 'else');
  const elseName = elseArg && elseArg.value.kind === 'ident' ? elseArg.value.name : null;
  return { target: target.name, elseName };
}

// A148 — a screen page is composed from the shared kit. Every component,
// property and operation reference is checked here so a typo fails at check
// time instead of rendering an empty slot in the browser.
const SCREEN_FIELDS = new Set(['Input', 'Textarea', 'Select', 'Checkbox']);

function uiOpRef(mod: ModuleNode, ref: string): { op: OpNode | null; route: string | null; callable: boolean } {
  const parts = ref.split('.');
  const svc = mod.services.find((item) => item.name === parts[0]);
  const op = svc?.contract.find((item) => item.name === parts[1] && item.kind === 'op') ?? null;
  const route = op ? routeOf(op) : null;
  return { op, route, callable: Boolean(op && route && (op.isPublic || op.auth)) };
}

function checkScreenOpRef(
  mod: ModuleNode,
  ref: string,
  location: string,
  loc: Loc,
  diags: Diagnostic[],
  suggestion: string,
): boolean {
  const found = uiOpRef(mod, ref);
  if (!found.op) {
    diags.push(diag('A018', 'error', mod.file, loc, location,
      'ui references a nonexistent operation ' + ref, suggestion));
    return false;
  }
  if (!found.route) {
    diags.push(diag('A018', 'error', mod.file, loc, location,
      'operation ' + ref + ' without a route cannot be called from ui', suggestion));
    return false;
  }
  if (!found.callable) {
    diags.push(diag('A148', 'error', mod.file, loc, location,
      'operation ' + ref + ' is not public; the page cannot call it',
      'mark it public op or point the screen at a public operation'));
    return false;
  }
  return true;
}

function checkUiComponent(mod: ModuleNode, ui: UiNode, component: UiComponent, diags: Diagnostic[]): void {
  const where = 'ui.' + ui.name + '.screens';
  const spec = UI_KIT_COMPONENTS[component.name];
  if (!spec) {
    const known = Object.keys(UI_KIT_COMPONENTS).sort().join(', ');
    diags.push(diag('A148', 'error', mod.file, component.loc, where,
      'unknown component ' + component.name + '; expected one of ' + known,
      'use a component from the shared kit or declare assets for a hand-written page'));
    return;
  }
  for (const [key, prop] of Object.entries(component.props)) {
    const def = spec.props[key];
    if (!def) {
      const allowed = Object.keys(spec.props).sort();
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        'component ' + component.name + ' has no property ' + JSON.stringify(key) +
          (allowed.length > 0 ? '; expected ' + allowed.join(', ') : '; it takes no properties'),
        'remove the property or rename it'));
      continue;
    }
    const text = String(prop.value);
    if (def.type === 'string' && prop.type !== 'string') {
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        component.name + '.' + key + ' requires a quoted string', 'wrap the value in quotes'));
    } else if (def.type === 'number' && prop.type !== 'number') {
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        component.name + '.' + key + ' requires a number', 'write a number such as 1 or 20'));
    } else if (def.type === 'boolean' && typeof prop.value !== 'boolean') {
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        component.name + '.' + key + ' requires true or false', 'write true or false'));
    } else if (def.type === 'enum' && def.values && !def.values.includes(text)) {
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        component.name + '.' + key + ' must be one of ' + def.values.join(', '), 'pick one of the listed values'));
    } else if (def.type === 'icon' && !UI_KIT_ICONS[text]) {
      diags.push(diag('A148', 'error', mod.file, prop.loc, where,
        'unknown icon ' + JSON.stringify(text) + '; expected one of ' + Object.keys(UI_KIT_ICONS).sort().join(', '),
        'use an icon from the built-in set'));
    } else if (def.type === 'op') {
      if (prop.type !== 'ident' || !text.includes('.')) {
        diags.push(diag('A148', 'error', mod.file, prop.loc, where,
          component.name + '.' + key + ' requires an operation reference like Service.op',
          'write Service.operation'));
      } else {
        checkScreenOpRef(mod, text, where, prop.loc, diags, 'point at a public operation with a route');
      }
    }
  }
  for (const [key, def] of Object.entries(spec.props)) {
    if (def.required && !Object.hasOwn(component.props, key)) {
      diags.push(diag('A148', 'error', mod.file, component.loc, where,
        'component ' + component.name + ' requires property ' + JSON.stringify(key),
        'add ' + key + ': ... inside ' + component.name));
    }
  }
  if (component.name === 'Heading' && component.props.level && component.props.level.type === 'number') {
    const level = Number(component.props.level.value);
    if (!Number.isInteger(level) || level < 1 || level > 6) {
      diags.push(diag('A148', 'error', mod.file, component.props.level.loc, where,
        'Heading.level must be a whole number from 1 to 6', 'use level 1, 2, 3 or 4'));
    }
  }
  if (component.name === 'Grid' && component.props.cols && component.props.cols.type === 'number') {
    const cols = Number(component.props.cols.value);
    if (!Number.isInteger(cols) || cols < 1 || cols > 6) {
      diags.push(diag('A148', 'error', mod.file, component.props.cols.loc, where,
        'Grid.cols must be a whole number from 1 to 6', 'use cols 1-6'));
    }
  }
  if (component.name === 'Select' && component.props.options && component.props.options.type === 'string') {
    const options = String(component.props.options.value).split(',').map((item) => item.trim());
    if (options.some((item) => item === '')) {
      diags.push(diag('A148', 'error', mod.file, component.props.options.loc, where,
        'Select.options has an empty entry; options is value=Label separated by commas',
        'write options: "a=Alpha, b=Beta"'));
    }
  }
  if (component.name === 'Each' && component.props.as) {
    const alias = String(component.props.as.value);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
      diags.push(diag('A148', 'error', mod.file, component.props.as.loc, where,
        'Each.as must be a plain identifier such as item or p', 'use a name without dots or spaces'));
    }
  }
  const children = component.children;
  if (spec.children === 'none' && children.length > 0) {
    diags.push(diag('A148', 'error', mod.file, children[0]!.loc, where,
      'component ' + component.name + ' takes no nested components', 'remove the nested block'));
  }
  if (spec.children === 'fields') {
    for (const child of children) {
      if (!SCREEN_FIELDS.has(child.name)) {
        diags.push(diag('A148', 'error', mod.file, child.loc, where,
          'Form accepts only input components (Input, Textarea, Select, Checkbox), got ' + child.name,
          'move the block outside the Form or use an input component'));
      }
    }
  }
  for (const child of children) checkUiComponent(mod, ui, child, diags);
}

function checkUiScreens(mod: ModuleNode, ui: UiNode, diags: Diagnostic[]): void {
  if (ui.screens.length === 0) return;
  // A147 already names the clash when assets is present: the custom directory
  // is the page, so screen-specific diagnostics would only repeat it.
  if (ui.assets !== null) return;
  const where = 'ui.' + ui.name + '.screens';
  if (ui.layout !== null) {
    diags.push(diag('A148', 'error', mod.file, ui.clauseLocs?.layout ?? ui.loc, where,
      'screens build their own page; layout: ' + ui.layout + ' is not used',
      'remove layout: ' + ui.layout));
  }
  if (ui.slides.length > 0) {
    diags.push(diag('A148', 'error', mod.file, ui.slides[0]!.loc, where,
      'screens cannot be combined with slides; slides belong to layout: presentation',
      'remove one of them'));
  }
  if (ui.render !== 'static') {
    diags.push(diag('A148', 'error', mod.file, ui.clauseLocs?.render ?? ui.loc, where,
      'screens are static pages; render: ssr is not supported',
      'remove render: ssr'));
  }
  if (ui.locales) {
    diags.push(diag('A148', 'error', mod.file, ui.clauseLocs?.locales ?? ui.loc, where,
      'screens carry their own labels; locales is only read by the generated form page',
      'remove locales or use locale'));
  }
  const names = new Set<string>();
  for (const screen of ui.screens) {
    const at = 'ui.' + ui.name + '.screens.' + screen.name;
    if (names.has(screen.name)) {
      diags.push(diag('A148', 'error', mod.file, screen.loc, at,
        'duplicate screen name ' + screen.name, 'give each screen a unique name'));
    }
    names.add(screen.name);
    if (screen.blocks.length === 0) {
      diags.push(diag('A148', 'error', mod.file, screen.loc, at,
        'screen ' + screen.name + ' has no components', 'add at least one component such as Stack { ... }'));
    }
    if (screen.every !== null && (!Number.isInteger(screen.every) || screen.every < 250)) {
      diags.push(diag('A148', 'error', mod.file, screen.clauseLocs.every ?? screen.loc, at + '.every',
        'screen every must be at least 250 milliseconds', 'use a value like every: 3000'));
    }
    if (screen.data !== null) {
      const loc = screen.clauseLocs.data ?? screen.loc;
      if (checkScreenOpRef(mod, screen.data, at + '.data', loc, diags, 'point data at a public GET operation')) {
        const found = uiOpRef(mod, screen.data);
        const method = ((found.route ?? 'GET').split(/\s+/)[0] || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          diags.push(diag('A148', 'error', mod.file, loc, at + '.data',
            'screen data must be a GET operation; ' + screen.data + ' is ' + method,
            'choose a GET operation or drop data'));
        }
      }
    }
    for (const block of screen.blocks) checkUiComponent(mod, ui, block, diags);
  }
}

function checkPresentation(
  mod: ModuleNode,
  ui: UiNode,
  diags: Diagnostic[],
): void {
  const where = 'ui.' + ui.name;
  const has = (ref: string | null): boolean => {
    if (!ref) return false;
    const [svcName, opName] = ref.split('.');
    const svc = mod.services.find((item) => item.name === svcName);
    const op = svc?.contract.find((item) => item.name === opName && item.kind === 'op' && item.isPublic);
    if (!op) {
      diags.push(diag('A018', 'error', mod.file, ui.loc, where, 'ui references a nonexistent operation ' + ref));
      return false;
    }
    // The operation exists but has no route: the page cannot call it, and
    // calling it "nonexistent" would send the reader looking for a typo.
    if (!routeOf(op)) {
      diags.push(diag('A018', 'error', mod.file, ui.loc, where, 'operation ' + ref + ' without a route cannot be called from ui'));
      return false;
    }
    return true;
  };

  const requirement: Record<string, string> = {
    start: 'creates the session and returns its code',
    join: 'joins a participant by code',
    state: 'returns the current slide, counters and comments',
    advance: 'switches the slide (host only)',
  };
  for (const key of ['start', 'join', 'state', 'advance'] as const) {
    if (!ui[key]) {
      diags.push(diag('A040', 'error', mod.file, ui.loc, where,
        'layout: presentation requires ' + key + ': Service.op',
        'specify the operation that ' + requirement[key]));
    } else {
      has(ui[key]);
    }
  }

  if (ui.slides.length === 0) {
    diags.push(diag('A041', 'error', mod.file, ui.loc, where, 'the presentation has no slides',
      'add slide "Title" { ... }'));
  }

  // W028 — a presentation without stream still works, but the page has to
  // poll, and the presenter sees every answer one interval late.
  const hostRef = ui.start;
  const hostSvc = hostRef ? mod.services.find((item) => item.name === hostRef.split('.')[0]) : undefined;
  const streams = Boolean(hostSvc && hostSvc.uses.some((use) => use.capability === 'stream' || use.capability.endsWith('.stream')));
  if (!streams && hostSvc) {
    diags.push(diag('W028', 'warning', mod.file, ui.loc, where,
      'presentation without stream: the page polls state every 1.5 s',
      'add uses stream: stream in ' + hostSvc.name + ' and bind stream -> websocket() in environment'));
  }
}

function routeOf(op: OpNode): string | null {
  const clause = op.clauses.find((item) => item.kind === 'route');
  return clause && clause.kind === 'route' ? clause.value : null;
}

// The emitter merges every `errors:` clause on an operation (flatMap below in
// emit/service.ts), so check has to see the same list. Reading only the first
// clause made check report W039/A007/A078 for an error declared in the second
// one — diagnostics the generated service would never agree with.
function errorNames(op: OpNode): string[] {
  return op.clauses.flatMap((clause) => (clause.kind === 'errors' ? clause.names : []));
}

function isAllowed(allow: string[], alias: string, op: string): boolean {
  return allow.includes(alias + '.' + op) || allow.includes(alias + '.*');
}

function isDenied(deny: string[], alias: string, op: string): boolean {
  return deny.includes(alias + '.' + op) || deny.includes(alias + '.*') || deny.includes(alias);
}

// Errors that cover a failure on the far side of an effect: the service is
// unavailable, the provider throttles, or the caller is not allowed there.
const FALLIBLE_ERRORS = ['Unavailable', 'RateLimited', 'Forbidden'];

// An effect that fails on someone else's side. llm.chat and llm.embed call a
// model endpoint, and an external service is a call over the network; both can
// refuse with a status the generated runtime would otherwise turn into 500.
// Storage is deliberately out: any bind may be remote (a host argument says
// nothing about reachability), so warning on store.set would fire on nearly
// every write and drown the cases a reader cannot predict.
function fallibleEffect(mod: ModuleNode, svc: ServiceNode, alias: string, op: string): string | null {
  if (mod.services.some((item) => item.external && item.name === alias)) return alias + '.' + op;
  const use = svc.uses.find((item) => item.alias === alias);
  if (!use) return null;
  const capability = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
  if (capability === 'llm' && (op === 'chat' || op === 'embed')) return alias + '.' + op;
  return null;
}

// W048 reads a body, not only the clause, because "catch the failure in the
// body" is its own hint: a body that wraps every call to the fallible effect
// in try/catch answers the failure with a result, and the warning would be
// asking for work already done. A bounded JS scanner is enough: bodies are
// machine-written modules, not arbitrary programs, and a wrong read only keeps
// a warning (never hides a real one): a call is covered only when the scanner
// sees it inside a try block that owns a catch.

function isJsWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

// A quoted string or template literal, from its opening quote to just past its
// closing one. Escapes are skipped so an escaped quote does not end it early.
function skipJsLiteral(text: string, at: number): number {
  const quote = text[at];
  let index = at + 1;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\') { index += 2; continue; }
    if (ch === quote) return index + 1;
    index += 1;
  }
  return text.length;
}

// The index of the brace that closes the one at `open`, or -1. Comments and
// literals are skipped: a `}` inside a string does not close a block.
function matchingBrace(text: string, open: number): number {
  let depth = 0;
  let at = open;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === '/' && text[at + 1] === '/') {
      const nl = text.indexOf('\n', at);
      at = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      at = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { at = skipJsLiteral(text, at); continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return at;
    }
    at += 1;
  }
  return -1;
}

// Python handles a failure with try/except at one indentation, and the block
// ends where the indentation drops back. A `try:` that owns only a `finally`
// lets the failure through, so it is not a handler.
export function pythonTryBodyRanges(text: string): Array<[number, number]> {
  const lines: Array<{ value: string; start: number; indent: number }> = [];
  let offset = 0;
  for (const value of text.split('\n')) {
    const indent = value.length - value.trimStart().length;
    lines.push({ value, start: offset, indent });
    offset += value.length + 1;
  }
  const ranges: Array<[number, number]> = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (!/^try\s*:\s*(#.*)?$/.test(line.value.trim())) continue;
    let end = at + 1;
    let last = at;
    while (end < lines.length) {
      const next = lines[end]!;
      if (next.value.trim() === '') { end += 1; continue; }
      if (next.indent <= line.indent) break;
      last = end;
      end += 1;
    }
    if (last === at) continue;
    let after = end;
    while (after < lines.length && lines[after]!.value.trim() === '') after += 1;
    const handler = lines[after];
    if (!handler || handler.indent !== line.indent || !/^except\b/.test(handler.value.trim())) continue;
    ranges.push([line.start + line.value.length, handler.start]);
  }
  return ranges;
}

// The [start, end) spans of every `try { … } catch` block body. A `finally`
// without a catch is not a handler: the failure still leaves the body. A call
// inside the catch block is itself unguarded, so only the try body is a span.
export function tryCatchBodyRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let at = 0;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === '/' && text[at + 1] === '/') {
      const nl = text.indexOf('\n', at);
      at = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      at = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { at = skipJsLiteral(text, at); continue; }
    if (ch === 't' && text.startsWith('try', at) && !isJsWordChar(text[at - 1]) && !isJsWordChar(text[at + 3])) {
      let brace = at + 3;
      while (brace < text.length && /\s/.test(text[brace]!)) brace += 1;
      if (text[brace] === '{') {
        const end = matchingBrace(text, brace);
        if (end !== -1) {
          let after = end + 1;
          while (after < text.length && /\s/.test(text[after]!)) after += 1;
          if (text.startsWith('catch', after) && !isJsWordChar(text[after + 5])) ranges.push([brace + 1, end]);
          at = end + 1;
          continue;
        }
      }
    }
    at += 1;
  }
  return ranges;
}

// A quoted string literal at or after `at` (whitespace before it is skipped),
// as its value and the index just past the closing quote. Null when the
// argument is not a plain literal: a variable there means the scanner cannot
// say which service or operation the call names.
function readStringLiteral(text: string, at: number): { value: string; end: number } | null {
  let index = at;
  while (index < text.length && /\s/.test(text[index]!)) index += 1;
  const quote = text[index];
  if (quote !== "'" && quote !== '"') return null;
  index += 1;
  let value = '';
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '\\') { value += text[index + 1] ?? ''; index += 2; continue; }
    if (ch === quote) return { value, end: index + 1 };
    value += ch;
    index += 1;
  }
  return null;
}

const REMOTE_CALL = /\bio\.remote\s*\(/g;
// A Go body reaches another service through io.Call("Service", "op", in).
const GO_CALL = /\bio\.Call\s*\(/g;
const LLM_CALL: Record<string, RegExp> = { chat: /\bio\.chat\s*\(/g, embed: /\bio\.embed\s*\(/g };

// The body indexes where the effect is called. An external service is called
// through io.remote('Service', 'op', …) with two literals; llm.chat and
// llm.embed are plain io methods. Null when the shape is unknown, so the
// warning stays: a guess could hide a failure the body never handles.
function effectCallSites(mod: ModuleNode, svc: ServiceNode, alias: string, name: string, body: string): number[] | null {
  const sites: number[] = [];
  if (mod.services.some((item) => item.external && item.name === alias)) {
    const pattern = svc.language === 'go' ? GO_CALL : REMOTE_CALL;
    pattern.lastIndex = 0;
    for (const match of body.matchAll(pattern)) {
      const start = match.index! + match[0].length;
      const first = readStringLiteral(body, start);
      if (!first || first.value !== alias) continue;
      let at = first.end;
      while (at < body.length && /\s/.test(body[at]!)) at += 1;
      if (body[at] !== ',') continue;
      const second = readStringLiteral(body, at + 1);
      if (!second || second.value !== name) continue;
      sites.push(match.index!);
    }
    return sites;
  }
  const use = svc.uses.find((item) => item.alias === alias);
  if (!use) return null;
  const capability = use.capability.includes('.') ? use.capability.split('.').pop()! : use.capability;
  const pattern = capability === 'llm' ? LLM_CALL[name] : undefined;
  if (!pattern) return null;
  pattern.lastIndex = 0;
  for (const match of body.matchAll(pattern)) sites.push(match.index!);
  return sites;
}

// The index of the paren that closes the one at `open`, or -1. Strings and
// comments are skipped so a `)` inside a literal does not close the call.
function matchingParen(text: string, open: number): number {
  let depth = 0;
  let at = open;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === '/' && text[at + 1] === '/') {
      const nl = text.indexOf('\n', at);
      at = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      at = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { at = skipJsLiteral(text, at); continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
    at += 1;
  }
  return -1;
}

// A handler that answers the failure with a result and a nil error:
// `return 502, nil`, `return nil, nil`. `return nil, err` passes the failure
// on unchanged — the same 500 W048 is about — so it does not count.
function goReturnsResult(block: string): boolean {
  return /\breturn\b[^\n]*,\s*nil\s*(?:\/\/[^\n]*)?$/m.test(block);
}

// A Go body raises a failure as a second result and answers it with
// `if err != nil { … }`. The call counts as handled when its own error is
// checked in that shape and the branch returns a result, not the error:
// `answer, err := io.Call(...)` followed by `if err != nil { return 502, nil }`.
// `answer, _ := io.Call(...)` throws the error away, and `return nil, err`
// leaves the handler to answer 500, so neither is a handler.
function goCallSiteHandled(body: string, callAt: number): boolean {
  let headStart = callAt;
  while (headStart > 0 && ';\n{}'.indexOf(body[headStart - 1]!) === -1) headStart -= 1;
  const head = body.slice(headStart, callAt);
  const init = /^\s*if\s+/.test(head);
  const assign = /^\s*(?:if\s+|var\s+)?([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*))?\s*:?=\s*$/.exec(head);
  if (!assign) return false;
  const errName = assign[2];
  if (!errName || errName === '_') return false;
  const open = body.indexOf('(', callAt);
  if (open === -1) return false;
  const close = matchingParen(body, open);
  if (close === -1) return false;
  if (init) {
    // `if answer, err := io.Call(...); err != nil { … }` checks the call's own
    // error in the same statement.
    const guarded = /^\s*;\s*([A-Za-z_]\w*)\s*!=\s*nil\s*\{/.exec(body.slice(close + 1));
    if (!guarded || guarded[1] !== errName) return false;
    const brace = close + 1 + guarded[0].lastIndexOf('{');
    const end = matchingBrace(body, brace);
    if (end === -1) return false;
    return goReturnsResult(body.slice(brace + 1, end));
  }
  // Otherwise the check is the next statement; blank lines and line comments
  // may sit between the call and it.
  let at = close + 1;
  while (at < body.length) {
    const nl = body.indexOf('\n', at);
    const line = body.slice(at, nl === -1 ? body.length : nl);
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('//')) { at = nl === -1 ? body.length : nl + 1; continue; }
    const guarded = /^if\s+([A-Za-z_]\w*)\s*!=\s*nil\s*\{/.exec(trimmed);
    if (!guarded || guarded[1] !== errName) return false;
    const brace = at + line.indexOf('{', line.indexOf('if'));
    const end = matchingBrace(body, brace);
    if (end === -1) return false;
    return goReturnsResult(body.slice(brace + 1, end));
  }
  return false;
}

// True when the operation's body calls the effect at least once and every such
// call sits inside a try that owns a catch. No call, no body, or a body the
// scanner cannot read keeps the warning.
function bodyCatchesEffect(mod: ModuleNode, svc: ServiceNode, op: OpNode, impl: Record<string, string> | undefined, alias: string, name: string): boolean {
  if (!impl) return false;
  const key = implBodyKeyFor(impl, svc.name, op.name);
  if (key === null) return false;
  const body = impl[key];
  if (!body) return false;
  const sites = effectCallSites(mod, svc, alias, name, body);
  if (!sites || sites.length === 0) return false;
  if (svc.language === 'go') return sites.every((at) => goCallSiteHandled(body, at));
  const ranges = svc.language === 'python' ? pythonTryBodyRanges(body) : tryCatchBodyRanges(body);
  if (ranges.length === 0) return false;
  return sites.every((at) => ranges.some(([start, end]) => at > start && at < end));
}

function requiredEffects(svc: ServiceNode, op: OpNode): Array<{ alias: string; op: string }> {
  const kv = storageUse(svc)?.alias;
  const ids = svc.uses.find((use) => use.capability === 'ids' || use.capability.endsWith('.ids'))?.alias;
  const out: Array<{ alias: string; op: string }> = [];
  // An explicit effects list is the author's answer; guessing on top of it only
  // produced phantom requirements (create demanded store.set even when the body
  // used store.insert).
  if (op.clauses.some((clause) => clause.kind === 'effects')) return out;

  if (op.name === 'create') {
    if (kv) out.push({ alias: kv, op: 'set' });
    if (ids) out.push({ alias: ids, op: 'new' });
  }

  if (op.name === 'read' && kv && !svc.rules.some((rule) => rule.kind === 'atomic' && rule.name === op.name)) {
    out.push({ alias: kv, op: 'get' }, { alias: kv, op: 'del' });
  }

  return out;
}

export function walkExpr(expr: Expr, fn: (expr: Expr) => void): void {
  fn(expr);
  switch (expr.kind) {
    case 'member': walkExpr(expr.object, fn); break;
    case 'call':
      walkExpr(expr.callee, fn);
      for (const arg of expr.args) walkExpr(arg.value, fn);
      break;
    case 'list': for (const item of expr.items) walkExpr(item, fn); break;
    case 'record': for (const field of expr.fields) walkExpr(field.value, fn); break;
    case 'unary': walkExpr(expr.operand, fn); break;
    case 'binary': walkExpr(expr.left, fn); walkExpr(expr.right, fn); break;
    case 'is': walkExpr(expr.expr, fn); break;
    default: break;
  }
}

interface CapCall { alias: string; op: string; loc: Loc }

function asCapabilityCall(expr: Expr, aliases: Set<string>): CapCall | null {
  if (expr.kind !== 'call' || expr.callee.kind !== 'member' || expr.callee.object.kind !== 'ident') return null;
  const alias = expr.callee.object.name;
  if (!aliases.has(alias)) return null;
  // Parser represents a[0] as a call of member "[]" (see parser, index).
  // A list element is not a capability effect, but a local variable that
  // happens to share an alias name used to demand files.[] from allow.
  if (expr.callee.property === '[]') return null;
  return { alias, op: expr.callee.property, loc: expr.loc };
}

function collectCapabilityUses(svc: ServiceNode, aliases: Set<string>): CapCall[] {
  const out: CapCall[] = [];
  const visit = (expr: Expr) => {
    walkExpr(expr, (e) => {
      const call = asCapabilityCall(e, aliases);
      if (call) out.push(call);
    });
  };
  for (const op of svc.contract) {
    for (const clause of op.clauses) {
      if (clause.kind === 'pre' || clause.kind === 'post' || clause.kind === 'onerror') visit(clause.expr);
    }
  }
  for (const rule of svc.rules) {
    if (rule.kind === 'invariant') visit(rule.expr);
    if (rule.kind === 'atomic') {
      const kvAliases = [...aliases].filter((alias) =>
        svc.uses.some((use) => use.alias === alias && (use.capability === 'kv' || use.capability.endsWith('.kv'))));
      for (const step of rule.steps) {
        const parts = step.split('.');
        if (parts.length === 2 && aliases.has(parts[0])) {
          out.push({ alias: parts[0], op: parts[1], loc: rule.loc });
        } else if (kvAliases.length === 1) {
          out.push({ alias: kvAliases[0], op: step, loc: rule.loc });
        }
      }
    }
  }
  for (const example of svc.examples) {
    for (const section of [example.given, example.when, example.then]) {
      for (const stmt of section) visit(stmt.kind === 'let' ? stmt.expr : stmt.expr);
    }
  }
  return out;
}

function mentionsBareAlias(svc: ServiceNode, alias: string): boolean {
  let found = false;
  const visit = (expr: Expr) => walkExpr(expr, (e) => {
    if (e.kind === 'call' && e.callee.kind === 'ident' && e.callee.name === alias) found = true;
  });
  for (const op of svc.contract) {
    for (const clause of op.clauses) {
      // A consume clause is a use too: the job consumes that queue and the
      // runtime wires it, so the alias never appears in an expression. Missing
      // this made W011 call a declared queue unused on every consumer job
      // (issue #69).
      if (clause.kind === 'consume' && clause.source.split('.')[0] === alias) return true;
      if (clause.kind === 'pre' || clause.kind === 'post' || clause.kind === 'onerror') visit(clause.expr);
    }
  }
  for (const example of svc.examples) {
    for (const section of [example.given, example.when, example.then]) {
      for (const stmt of section) visit(stmt.expr);
    }
  }
  return found;
}

function collectAssertedErrors(svc: ServiceNode): Set<string> {
  const out = new Set<string>();
  for (const example of svc.examples) {
    for (const section of [example.given, example.when, example.then]) {
      for (const stmt of section) {
        walkExpr(stmt.expr, (e) => {
          if (e.kind === 'is') out.add(e.error);
        });
      }
    }
  }
  return out;
}

function collectHandledErrors(svc: ServiceNode): Set<string> {
  const out = new Set<string>();
  for (const op of svc.contract) {
    for (const clause of op.clauses) {
      if (clause.kind === 'onerror') out.add(clause.error);
    }
  }
  return out;
}

// A063 — an example passes a literal the parameter can never accept. Examples
// are executed by arcod test, but a wrong-shaped literal should be a
// diagnostic where it is written, not a confusing runtime failure.
function checkExampleArguments(mod: ModuleNode, svc: ServiceNode, diags: Diagnostic[]): void {
  const ops = new Map(svc.contract.map((op) => [op.name, op]));
  for (const example of svc.examples) {
    for (const stmt of [...example.given, ...example.when, ...example.then]) {
      const call = stmt.expr;
      if (call.kind !== 'call' || call.callee.kind !== 'ident') continue;
      const op = ops.get(call.callee.name);
      if (!op) {
        // A081 — `uuid(...)` is the one builtin an example may call; any other
        // name that is not an operation is a typo only `arcod test` would
        // report, as "unknown function" after the service has already started.
        if (call.callee.name !== 'uuid') {
          diags.push(diag('A081', 'error', mod.file, call.loc, 'services.' + svc.name + '.examples.' + example.name,
            `example ${example.name}: ${call.callee.name} is not an operation of ${svc.name}`,
            'call a declared operation, or uuid(...) for a literal id'));
        }
        continue;
      }
      const where = 'services.' + svc.name + '.contract.' + op.name;
      // A080 — the call and the operation disagree on how many arguments there
      // are. `arcod test` invokes by position, so an extra argument is simply
      // dropped and a missing one arrives as undefined: both are silent unless
      // the count is checked here. A trailing parameter with a default or an
      // optional type may be omitted.
      if (call.args.length > op.params.length) {
        diags.push(diag('A080', 'error', mod.file, call.loc, where,
          `example ${example.name}: ${op.name} takes ${op.params.length} argument(s), the call passes ${call.args.length}`,
          'an example call names every parameter by position; extra arguments are dropped'));
      } else {
        // W041 — a missing required argument. It may be deliberate (an example
        // that tests a missing body), so it is a warning, not an error; but the
        // call sends undefined and the reader should know before `arcod test`
        // turns it into a confusing 400.
        const missing = op.params.slice(call.args.length).find((param) => !param.default && param.type.kind !== 'optional');
        if (missing) {
          diags.push(diag('W041', 'warning', mod.file, call.loc, where,
            `example ${example.name}: ${op.name} is missing argument ${missing.name}, which arcod test sends as undefined`,
            'pass a value, or keep the omission if the example tests a missing field'));
        }
      }
      call.args.forEach((arg, index) => {
        const param = op.params[index];
        if (!param) return;
        const problem = exampleMismatch(param.type, arg.value, mod);
        if (!problem) return;
        diags.push(diag('A063', 'error', mod.file, arg.loc, where,
          'example ' + example.name + ': argument ' + (index + 1) + ' of ' + op.name + ': ' + problem));
      });
    }
  }
}

function typeLabel(type: TypeExpr): string {
  if (type.kind === 'named') {
    const args = type.args.filter((arg) => arg.isType).map((arg) => typeLabel(arg.value as TypeExpr));
    return type.name + (args.length > 0 ? '<' + args.join(', ') + '>' : '');
  }
  if (type.kind === 'optional') return typeLabel(type.inner) + '?';
  if (type.kind === 'union') return type.variants.map((variant) => typeLabel(variant)).join(' | ');
  return 'record';
}

function valueLabel(expr: Expr): string {
  if (expr.kind === 'literal') return expr.value === null ? 'null' : JSON.stringify(expr.value);
  if (expr.kind === 'list') return 'a list';
  if (expr.kind === 'record') return 'a record';
  if (expr.kind === 'duration') return 'a duration';
  return 'a computed value';
}

// Returns a complaint ("Member.age expects int, got "old"") or null. The label
// walks into the value, so the message points at the leaf that is wrong.
// Follow declared aliases to the type that actually judges an example value:
// a builtin name, a record shape, an enum name, or null when the chain ends
// in a name somebody else reports on (or loops).
function exampleTarget(mod: ModuleNode, type: TypeExpr): TypeExpr | null {
  let cur: TypeExpr = type;
  const seen = new Set<string>();
  while (cur.kind === 'named') {
    const name = cur.name;
    if (BUILTIN_TYPE_NAMES.has(name)) return cur;
    if (mod.enums.some((item) => item.name === name) || seen.has(name)) return cur;
    seen.add(name);
    const decl = mod.types.find((item) => item.name === name);
    if (!decl) return null;
    cur = decl.type;
  }
  return cur.kind === 'record' ? cur : null;
}

function exampleMismatch(type: TypeExpr, expr: Expr, mod: ModuleNode, label = ''): string | null {
  const at = label ? label + ' ' : '';
  if (type.kind === 'optional') {
    if (expr.kind === 'literal' && expr.value === null) return null;
    return exampleMismatch(type.inner, expr, mod, label);
  }
  if (type.kind === 'union') {
    for (const variant of type.variants) if (exampleMismatch(variant, expr, mod, label) === null) return null;
    return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
  }
  if (expr.kind === 'list') {
    if (type.kind !== 'named' || type.name !== 'list') return at + 'expects ' + typeLabel(type) + ', got a list';
    const element = type.args[0];
    if (!element || !element.isType) return null;
    for (let index = 0; index < expr.items.length; index++) {
      const inner = exampleMismatch(element.value as TypeExpr, expr.items[index], mod, typeLabel(type) + '[' + index + ']');
      if (inner) return inner;
    }
    return null;
  }
  if (expr.kind === 'record') {
    // Only a record shape can judge a record literal (direct, inline or
    // through an alias); an unknown name is somebody else's diagnostic.
    const target = type.kind === 'record' ? type : exampleTarget(mod, type);
    if (!target || target.kind !== 'record') return null;
    const named = type.kind === 'named' ? type.name : typeLabel(type);
    for (const field of expr.fields) {
      const param = target.fields.find((item) => item.name === field.name);
      if (!param) return named + ' has no field ' + field.name;
      const inner = exampleMismatch(param.type, field.value, mod, named + '.' + field.name);
      if (inner) return inner;
    }
    return null;
  }
  if (expr.kind !== 'literal') return null;
  if (expr.value === null) return at + 'expects ' + typeLabel(type) + ', got null';
  if (type.kind === 'record') return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
  if (type.kind !== 'named') return null;
  if (type.name === 'list') return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
  const target = exampleTarget(mod, type);
  if (!target) return null;
  if (target.kind === 'record') return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
  if (target.kind !== 'named') return null;
  if (mod.enums.some((item) => item.name === target.name)) {
    const values = mod.enums.find((item) => item.name === target.name)!.values;
    if (!values.includes(String(expr.value))) return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
    return null;
  }
  const kind = typeof expr.value;
  const name = target.name.toLowerCase();
  const wants = name === 'string' || name === 'uuid' || name === 'url' || name === 'email' || name === 'datetime' ? 'string'
    : name === 'int' || name === 'number' || name === 'float' || name === 'decimal' ? 'number'
    : name === 'bool' ? 'boolean'
    : null;
  if (wants === null || kind === wants) return null;
  return at + 'expects ' + typeLabel(type) + ', got ' + valueLabel(expr);
}

function collectMentionedOps(svc: ServiceNode): Set<string> {
  const out = new Set<string>();
  const visit = (expr: Expr) => walkExpr(expr, (e) => {
    if (e.kind === 'call' && e.callee.kind === 'ident') out.add(e.callee.name);
  });
  for (const example of svc.examples) {
    for (const section of [example.given, example.when, example.then]) {
      for (const stmt of section) visit(stmt.expr);
    }
  }
  return out;
}

function findCycle(pairs: Array<[string, string]>): string[] | null {
  const graph = new Map<string, string[]>();
  for (const [a, b] of pairs) {
    if (!graph.has(a)) graph.set(a, []);
    graph.get(a)!.push(b);
  }
  const state = new Map<string, number>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 1) return stack.slice(stack.indexOf(next)).concat(next);
      if (!state.has(next)) {
        const found = dfs(next);
        if (found) return found;
      }
    }
    state.set(node, 2);
    stack.pop();
    return null;
  };

  for (const node of graph.keys()) {
    if (!state.has(node)) {
      const found = dfs(node);
      if (found) return found;
    }
  }
  return null;
}

// B182: a Python kv body used to reach io names arcodio.py never defines —
// io.load, io.save, io.takeIf, io.seen, io.scan and the entity family — and
// the service answered 500 only when that line ran. check names the method
// with the file and line before a build, the same way A115 names a missing
// capability. The sql kit keeps its own effect table (PYTHON_SQL_EFFECTS), so
// this gate is the kv door only.
export function checkPythonKvBodies(
  mod: ModuleNode,
  diags: Diagnostic[],
  implPython: Record<string, string> | undefined,
): void {
  if (!implPython) return;
  for (const svc of mod.services) {
    if (svc.external || svc.language !== 'python') continue;
    if (storageKind(svc) !== 'kv') continue;
    for (const op of svc.contract) {
      if (op.kind !== 'op' && op.kind !== 'job') continue;
      const key = implBodyKeyFor(implPython, svc.name, op.name);
      if (key === null) continue;
      const source = implPython[key];
      if (typeof source !== 'string') continue;
      const blamed = new Set<string>();
      for (const call of pythonBodyIoMethods(source)) {
        if (!PYTHON_KV_MISSING_METHODS.has(call.method) || blamed.has(call.method)) continue;
        blamed.add(call.method);
        diags.push(
          diag('A120', 'error', implBodyPath(key, '.py'), { ...mod.loc, line: call.line, endLine: call.line },
            'services.' + svc.name + '.contract.' + op.name + '.io.' + call.method,
            'the Python kv kit does not carry io.' + call.method + '; a kv body may call ' + pythonKvIoSurface(),
            'keep this body in node, or wait for the next Python slice'),
        );
      }
    }
  }
}

// B203: with sql and kv in one service the kit has two doors — io.sql.<method>
// and io.kv.<method> — because the same word (get/set/insert/fetch) exists on
// both stores. A body that calls the bare name used to be the A115 refusal for
// the whole service; the pair is carried now, so the blame moves to the calls
// that actually are ambiguous, with the two spellings in the fix. Only store
// words are blamed: io.new/io.publish belong to one kit each and stay bare.
export function checkPythonMixedIoBodies(
  mod: ModuleNode,
  diags: Diagnostic[],
  implPython: Record<string, string> | undefined,
): void {
  if (!implPython) return;
  for (const svc of mod.services) {
    if (svc.external || svc.language !== 'python') continue;
    if (storageKind(svc) !== 'sql') continue;
    const hasKv = svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
    if (!hasKv) continue;
    for (const op of svc.contract) {
      if (op.kind !== 'op' && op.kind !== 'job') continue;
      const key = implBodyKeyFor(implPython, svc.name, op.name);
      if (key === null) continue;
      const source = implPython[key];
      if (typeof source !== 'string') continue;
      const blamed = new Set<string>();
      for (const call of pythonBodyIoMethods(source)) {
        if (!PYTHON_KV_IO_METHODS.includes(call.method) || blamed.has(call.method)) continue;
        blamed.add(call.method);
        diags.push(
          diag('A135', 'error', implBodyPath(key, '.py'), { ...mod.loc, line: call.line, endLine: call.line },
            'services.' + svc.name + '.contract.' + op.name + '.io.' + call.method,
            'io.' + call.method + ' is ambiguous in a service with sql and kv; the Python kit carries io.sql.' + call.method + ' and io.kv.' + call.method,
            'write io.sql.' + call.method + ' for the sql store or io.kv.' + call.method + ' for the kv alias, or split the service in two'),
        );
      }
    }
  }
}

// B198: a queue body that calls a name the Python facade does not define was
// green in check and 500 (or an AttributeError into the dead letter) at run
// time. The Python queue service has exactly one io surface, so any io call
// outside it — a typo like io.publsh, or a Node spelling the kit lacks
// (queueDead, cancelJob, signal) — is named here with its file and line. The
// gate is deliberately limited to services whose only capability is the queue:
// with kv or sql in play the surface is the union of several kits, and the
// next slice widens it.
export function checkPythonQueueBodies(
  mod: ModuleNode,
  diags: Diagnostic[],
  implPython: Record<string, string> | undefined,
): void {
  if (!implPython) return;
  for (const svc of mod.services) {
    if (svc.external || svc.language !== 'python') continue;
    let queueOnly = svc.uses.length > 0;
    for (const use of svc.uses) {
      const key = use.capability.includes('.') ? use.capability.split('.').pop() : use.capability;
      if (key !== 'queue') {
        queueOnly = false;
        break;
      }
    }
    if (!queueOnly) continue;
    for (const op of svc.contract) {
      if (op.kind !== 'op' && op.kind !== 'job') continue;
      const key = implBodyKeyFor(implPython, svc.name, op.name);
      if (key === null) continue;
      const source = implPython[key];
      if (typeof source !== 'string') continue;
      const blamed = new Set<string>();
      for (const call of pythonBodyIoMethods(source)) {
        if (PYTHON_QUEUE_IO_METHODS.includes(call.method)) continue;
        if (call.method === 'actor' || call.method === 'users' || call.method === 'remote') continue;
        if (blamed.has(call.method)) continue;
        blamed.add(call.method);
        diags.push(
          diag('A121', 'error', implBodyPath(key, '.py'), { ...mod.loc, line: call.line, endLine: call.line },
            'services.' + svc.name + '.contract.' + op.name + '.io.' + call.method,
            'the Python queue kit does not carry io.' + call.method + '; a queue body may call ' + pythonQueueIoSurface(),
            'use the name the facade declares, or keep this body in node'),
        );
      }
    }
  }
}

// B143: the build refuses a Python feature the kit does not carry, but that
// refusal used to arrive only at `build --impl`. check has the same service in
// hand, so it names the feature with the same words before a build starts.
export function checkPythonUnsupported(mod: ModuleNode, diags: Diagnostic[]): void {
  for (const svc of mod.services) {
    if (svc.external || svc.language !== 'python') continue;
    const loc = svc.languageLoc ?? svc.loc;
    for (const missing of pythonUnsupported(mod, svc)) {
      // Point at the clause that asks for the feature: a `uses mail: mail`
      // line is a better address than the service header. A job is carried
      // since B143, so its line must not be blamed for another feature.
      const alias = missing.startsWith('uses ') ? missing.slice('uses '.length).split(':')[0]!.trim() : null;
      const use = alias === null ? undefined : svc.uses.find((item) => item.alias === alias);
      // B203: sql with kv is no longer a refusal — the kit carries io.sql and
      // io.kv, and a bare store word in a body is A135, not a missing feature.
      diags.push(
        diag('A115', 'error', mod.file, use?.loc ?? loc, 'services.' + svc.name,
          'service ' + svc.name + ' is language: python, but the Python kit does not carry ' + missing + ' yet',
          'keep the service in node or wait for the next Python slice; see docs/parity-matrix.md'),
      );
    }
  }
}
