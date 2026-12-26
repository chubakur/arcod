// The Go port kit (B107): a generated service answers the same contract as the
// Node emitter, but in Go. The contract parts — routes, input kinds, success
// status — are read from the contract IR, so a fix there reaches both languages
// and the two emitters cannot drift into two contracts.
import type { ModuleNode, OpNode, ServiceNode } from '../ast.ts';
import { compileGuardGo, guardContext } from './guard.ts';
import { contractOps, successOutcomes, successStatus, type ContractOp, type ParamDefault } from './contract.ts';
import { bodyLimits, bytesParamOf, messageForError, routeOf, statusForError } from './service.ts';
import { endpointEnv } from '../providers.ts';
import { goModulePath } from './arcodio.ts';
import { storageUse } from '../capabilities.ts';

// Features the first Go kit does not carry. It refuses by name instead of
// emitting a service that silently answers half the contract: a store-less
// skeleton that returns 404 for a declared op is worse than a build error.
export function goUnsupported(mod: ModuleNode, svc: ServiceNode, dialect: 'mysql' | 'postgres' = 'mysql'): string[] {
  const names: string[] = [];
  // The Go kit carries one sql client (mysql.go/pg.go read MYSQL_URL or
  // DATABASE_URL): a second sql alias would have its tables and migrations
  // generated but every write would land in the first base. The Python kit
  // refuses the same shape (A115); check names it here as A134.
  const sqlUses = svc.uses.filter((use) => use.capability === 'sql' || use.capability.endsWith('.sql'));
  const sqlAlias = sqlUses[0]?.alias;
  for (const use of svc.uses) {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    if (capability === 'sql') {
      if (use.alias !== sqlAlias) names.push('uses ' + use.alias + ': sql');
      continue;
    }
    // kv is carried by the arcodio facade, sql by the hand-written clients:
    // pg.go for postgres (B144) and mysql.go for mysql (B392).
    if (use.alias === 'store') {
      const carried = capability === 'kv' || capability === 'olap' || capability === 'sql';
      if (!carried) names.push('store: ' + capability);
      continue;
    }
    // llm is the one capability with no Go counterpart at all: the kit has no
    // chat/embed call, so a declared model endpoint would be a service that
    // answers without ever asking.
    if (capability === 'llm') names.push('llm');
    // stream is carried by arcodio/stream.go since B392: /ws handshake, topic
    // hub and io.Publish.
    // queue is carried whole (B107.5b publishes, B111.2 consumes): a job op
    // runs in the consumer loop of main.go.
    if (capability === 'graphql') names.push('graphql');

    // files/blob is carried by arcodio/blob.go (B144): a body reads an
    // object by key, and a job no longer needs the file inside the message.
  }
  if (mod.uis.length > 0) names.push('ui page');
  // B392: sagas are carried in-process: the job consumer calls runSaga over
  // callInternal, retries a step, compensates completed steps in reverse and
  // runs the failure hook.
  // A call to another service is carried by arcodio.Call since B227: the
  // emitter writes the route table, the body names the service and the
  // operation, and the answer keeps the far side's status (B173). A service
  // that declares no external call leaves the table empty and pays nothing.
  return [...new Set(names)];
}

// A service with `uses auth: identity` carries the identity runtime in its
// own file (arcodio/identity.go, B305): handlers verify the bearer token by
// JWKS and pass the actor to the body.
export function goIdentityBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'identity' || capability.endsWith('.identity');
  });
}

// A blob-bound Go service gets the object store in its own file
// (arcodio/blob.go). The alias the spec uses is `files`; the capability is
// `blob` (or the older `files` name), and both mean the same store.
export function goBlobBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'blob' || capability === 'files' || use.alias === 'files';
  });
}

// A vector-bound Go service gets the pgvector adapter in its own file
// (arcodio/vector.go) beside pg.go (B392): same table, validation and score
// as the Node and Python adapters.
export function goVectorBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'vector';
  });
}

// A stream-bound Go service gets the websocket server in its own file
// (arcodio/stream.go, B392): /ws handshake, topic hub and io.Publish.
export function goStreamBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'stream';
  });
}

// An olap-bound Go service gets the ClickHouse client in its own file
// (arcodio/olap.go, B275): the table list comes from the model, so the kit
// validates a record against the same columns the generated DDL creates.
export function goOlapBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'olap';
  });
}

// A sql-bound Go service gets the postgres client in its own file
// (arcodio/pg.go, B144). Only postgres is carried: the dialect the build
// resolved decides whether a sql service builds at all.
export function goSqlBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'sql';
  });
}

// A mail-bound Go service gets the SMTP client in its own file
// (arcodio/mail.go, B275): the same letter shape and the same relay settings
// as the Node runtime.
export function goMailBound(svc: ServiceNode): boolean {
  return svc.uses.some((use) => {
    const capability = use.capability.replace(/^arcod\.std\./, '');
    return capability === 'mail' || use.alias === 'mail';
  });
}

// A queue-bound Go service gets the queue half in its own file
// (arcodio/queue.go): publishing from a body, and the receive/requeue/dead
// calls the consumer loop makes. A service that only declares a job consumes
// a queue without naming the capability, so the jobs count too.
export function goQueueBound(svc: ServiceNode): boolean {
  if (goJobs(svc).length > 0) return true;
  return svc.uses.some(
    (use) => use.capability.replace(/^arcod\.std\./, '') === 'queue' || use.alias === 'queue',
  );
}

// goOutboxActive says the Go service carries both a sql store and a queue
// capability: its publishes go through arcod_outbox and main starts the relay
// loop, the same condition Node's outboxActive and Python's OutboxIo use.
export function goOutboxActive(svc: ServiceNode): boolean {
  return goSqlBound(svc) && svc.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue'));
}

// goOutboxOps names the operations whose declared effects write a fact and
// publish an event: like Node's outboxOps, their handler wraps the body in one
// transaction so the row and the event commit or roll back together.
export function goOutboxOps(svc: ServiceNode): Set<string> {
  const out = new Set<string>();
  if (!goOutboxActive(svc)) return out;
  const store = storageUse(svc)?.alias;
  const queue = svc.uses.find((use) => use.capability === 'queue' || use.capability.endsWith('.queue'))?.alias;
  if (!store || !queue) return out;
  const writes = new Set([store + '.insert', store + '.update', store + '.updateWhere', store + '.incr', store + '.remove', store + '.set', store + '.del', store + '.takeIf']);
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const effects = op.clauses.find((clause) => clause.kind === 'effects');
    if (!effects || effects.kind !== 'effects') continue;
    const names = effects.names;
    if (names.some((name) => writes.has(name)) && names.some((name) => name === queue + '.publish')) out.add(op.name);
  }
  return out;
}

// One consumer per queue-backed job. The topic, the parameters and the retry
// budget come from the contract, so a Node and a Go service on the same spec
// consume identically; only the loop around them differs.
export interface GoJob {
  name: string;
  topic: string;
  params: string[];
  retry: number;
  // A job that declares `-> Type` promises a result; a bare job's nil is
  // success (B114), exactly as in the Node runtime.
  declaresResult: boolean;
  // B392: a job with `saga:` has no body; its consumer calls runSaga.
  saga: string | null;
  failure: string | null;
}

export function goJobs(svc: ServiceNode): GoJob[] {
  const jobs: GoJob[] = [];
  for (const op of svc.contract) {
    if (op.kind !== 'job') continue;
    const consume = op.clauses.find((clause) => clause.kind === 'consume');
    if (!consume || consume.kind !== 'consume') continue;
    const retry = op.clauses.find((clause) => clause.kind === 'retry');
    const sagaClause = op.clauses.find((clause) => clause.kind === 'saga');
    const failureClause = op.clauses.find((clause) => clause.kind === 'failure');
    jobs.push({
      name: op.name,
      // 'queue.orders.created' is alias plus topic; the wire key carries the
      // topic alone, as in the Node runtime.
      topic: consume.source.split('.').slice(1).join('.'),
      params: op.params.map((param) => param.name),
      retry: retry && retry.kind === 'retry' ? retry.value : 3,
      declaresResult: op.returns !== null,
      saga: sagaClause && sagaClause.kind === 'saga' ? sagaClause.name : null,
      failure: failureClause && failureClause.kind === 'failure' ? failureClause.op : null,
    });
  }
  return jobs;
}

export interface GoSchedule {
  name: string;
  everyMs: number;
  cron: string | null;
}

// B271: scheduled jobs are owned by the runtime like queue consumers; the
// handler is the same op<Name> body function.
export function goSchedules(svc: ServiceNode): GoSchedule[] {
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const out: GoSchedule[] = [];
  for (const op of svc.contract) {
    if (op.kind !== 'job') continue;
    const every = op.clauses.find((clause) => clause.kind === 'every');
    const cron = op.clauses.find((clause) => clause.kind === 'cron');
    if (!every && !cron) continue;
    out.push({
      name: op.name,
      everyMs: every && every.kind === 'every' ? every.value * (units[every.unit] ?? 0) : 0,
      cron: cron && cron.kind === 'cron' ? cron.value : null,
    });
  }
  return out;
}

function goString(value: string): string {
  return JSON.stringify(value);
}

// A Go struct tag is a backtick string, and a backtick inside this file's
// template-literal source would close it: build the character instead.
const backtick = String.fromCharCode(96);

function pascal(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('');
}

function handlerName(name: string): string {
  return 'handle' + pascal(name);
}

// The parameter names of a job, as a Go slice literal.
function paramsLiteral(params: string[]): string {
  return '[]string{' + params.map(goString).join(', ') + '}';
}

// Two routes that differ only in the name of their capture — '/v1/items/:id'
// and '/v1/items/:key' — are distinct to check but one Go 1.22 pattern, and
// ServeMux panics on the duplicate at startup. The build names them instead.
export function goPatternCollisions(mod: ModuleNode, svc: ServiceNode): string[] {
  const seen = new Map<string, { display: string; names: string[] }>();
  for (const op of contractOps(mod, svc.contract)) {
    if (!op.route) continue;
    // B392: a wildcard route registers the ServeMux subtree pattern; its
    // shape is the one Go compares, not the literal '*'. The base pattern is
    // shared with an exact route of the same path on purpose (main keeps the
    // exact one), so only the subtree pattern is compared here.
    const path = op.route.path.endsWith('/*')
      ? (op.route.path.length > 2 ? goPattern(op.route.path.slice(0, -2)) : '') + '/{arcodRest...}'
      : goPattern(op.route.path);
    const display = op.route.method + ' ' + path;
    // The wildcard name does not affect matching, so '{id}' and '{key}' are the
    // same pattern to ServeMux even though the text differs.
    const shape = display.replace(/\{[^}]*\}/g, '{}');
    const entry = seen.get(shape) ?? { display, names: [] };
    entry.names.push(op.name);
    seen.set(shape, entry);
  }
  return [...seen.values()]
    .filter((entry) => entry.names.length > 1)
    .map((entry) => entry.display + ' is ' + entry.names.join(' and '));
}

// ':id' is Go 1.22's '{id}'; a literal segment keeps its text.
function goPattern(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '{' + segment.slice(1) + '}' : segment))
    .join('/');
}

// B392: the ServeMux patterns one route registers. A wildcard route answers
// its base path and every path below it (the subtree pattern captures the
// remainder in PathValue("arcodRest")), and ANY carries no method prefix, so
// ServeMux accepts every verb. A concrete route stays one METHOD pattern.
function goRoutePatterns(method: string, path: string): string[] {
  const verb = method.toUpperCase();
  const prefix = verb === 'ANY' ? '' : verb + ' ';
  if (!path.endsWith('/*')) return [prefix + goPattern(path)];
  const base = path.slice(0, -2);
  if (base === '') return [prefix + '/{arcodRest...}'];
  return [prefix + goPattern(base), prefix + goPattern(base) + '/{arcodRest...}'];
}

function kindsLiteral(op: ContractOp): string {
  const entries = Object.entries(op.inputKinds).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return 'nil';
  return 'map[string]string{' + entries.map(([name, kind]) => goString(name) + ': ' + goString(kind)).join(', ') + '}';
}

function namesLiteral(op: ContractOp, svc: ServiceNode): string {
  return '[]string{' + opOf(svc, op).params.map((param) => goString(param.name)).join(', ') + '}';
}

// A parameter default crosses into Go with the type the body expects: an int
// parameter reads int64 (coerce turns a JSON number into one), a decimal reads
// float64, and a string stays a string. A nil default is only legal for a '?'
// parameter, which check() enforces (A118).
function goDefault(item: ParamDefault): string {
  if (item.value === null) return 'nil';
  if (typeof item.value === 'boolean') return item.value ? 'true' : 'false';
  if (typeof item.value === 'number') return item.kind === 'int' ? 'int64(' + item.value + ')' : 'float64(' + item.value + ')';
  return goString(item.value);
}

function defaultsLiteral(op: ContractOp): string {
  const entries = Object.entries(op.defaults);
  if (entries.length === 0) return 'nil';
  return 'map[string]any{' + entries.map(([name, item]) => goString(name) + ': ' + goDefault(item)).join(', ') + '}';
}

function strictLiteral(op: ContractOp): string {
  return '[]string{' + op.strict.map((name) => goString(name)).join(', ') + '}';
}

function requiredLiteral(op: ContractOp): string {
  // Only a non-'?' parameter is required. Including every param made a '?q'
  // a 400 in Go while Node and Python answered null (B167's other half). The
  // names list still carries every param: an optional one is read, not demanded.
  return '[]string{' + op.required.map((name) => goString(name)).join(', ') + '}';
}

function errorsIn(svc: ServiceNode): string[] {
  const names = new Set<string>();
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const clause = op.clauses.find((item) => item.kind === 'errors');
    if (clause && clause.kind === 'errors') for (const name of clause.names) names.add(name);
  }
  return [...names].sort();
}

function opOf(svc: ServiceNode, op: ContractOp) {
  return svc.contract.find((item) => item.kind === 'op' && item.name === op.name)!;
}

// An external service is a client to this one (B227): one entry per declared
// route, with the base URL from endpointEnv the way Node and Python read it.
// The generated main.go hands the table to arcodio.Connect, and a body calls
// io.Call("Payments", "charge", …) instead of spelling a host.
export function goRemoteTable(mod: ModuleNode, svc: ServiceNode): Record<string, { method: string; path: string; env: string }> {
  const table: Record<string, { method: string; path: string; env: string }> = {};
  for (const external of mod.services.filter((item) => item.external && item.name !== svc.name)) {
    for (const op of external.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op) ?? '';
      const method = (route.split(' ')[0] || 'GET').toUpperCase();
      const path = route.split(' ').slice(1).join(' ') || '/' + op.name;
      table[external.name + '.' + op.name] = { method, path, env: endpointEnv(external.name) };
    }
  }
  return table;
}

// One success-status rule for every emitter: the IR decides, not a copy.
function statusLiteral(op: ContractOp, svc: ServiceNode): string {
  return String(successStatus(opOf(svc, op)));
}

// B394: runtime pre:/post: guards for the Go handlers. The helpers compare
// boxed JSON values (map[string]any, []any, float64, string, bool); a
// predicate the Go compiler cannot translate is skipped by the emitter.
function goGuardSource(svc: ServiceNode, ops: OpNode[], guardsOn: boolean): string[] {
  const pre: Record<string, string[]> = {};
  const post: Record<string, string[]> = {};
  if (guardsOn) {
    for (const op of ops) {
      for (const clause of op.clauses) {
        if (clause.kind !== 'pre' && clause.kind !== 'post') continue;
        const compiled = compileGuardGo(clause.expr, guardContext(svc, op, clause.kind === 'post'));
        if (!compiled.ok) continue;
        const table = clause.kind === 'pre' ? pre : post;
        if (!Object.hasOwn(table, op.name)) table[op.name] = [];
        table[op.name].push('gTruth(' + compiled.code + ')');
      }
    }
  }
  const lines: string[] = [
    'func gTruth(v any) bool {',
    '\tswitch x := v.(type) {',
    '\tcase nil:',
    '\t\treturn false',
    '\tcase bool:',
    '\t\treturn x',
    '\tcase string:',
    '\t\treturn x != ""',
    '\tcase float64:',
    '\t\treturn x != 0',
    '\tcase int:',
    '\t\treturn x != 0',
    '\tcase int64:',
    '\t\treturn x != 0',
    '\t}',
    '\treturn true',
    '}',
    '',
    'func gNumber(v any) (float64, bool) {',
    '\tswitch x := v.(type) {',
    '\tcase float64:',
    '\t\treturn x, true',
    '\tcase int:',
    '\t\treturn float64(x), true',
    '\tcase int64:',
    '\t\treturn float64(x), true',
    '\t}',
    '\treturn 0, false',
    '}',
    '',
    'func gEq(a, b any) bool {',
    '\tan, aok := gNumber(a)',
    '\tbn, bok := gNumber(b)',
    '\tif aok && bok {',
    '\t\treturn an == bn',
    '\t}',
    '\tja, ea := json.Marshal(a)',
    '\tjb, eb := json.Marshal(b)',
    '\treturn ea == nil && eb == nil && string(ja) == string(jb)',
    '}',
    '',
    'func gCmp(op string, a, b any) bool {',
    '\tan, aok := gNumber(a)',
    '\tbn, bok := gNumber(b)',
    '\tif aok && bok {',
    '\t\tswitch op {',
    '\t\tcase "<":',
    '\t\t\treturn an < bn',
    '\t\tcase ">":',
    '\t\t\treturn an > bn',
    '\t\tcase "<=":',
    '\t\t\treturn an <= bn',
    '\t\tcase ">=":',
    '\t\t\treturn an >= bn',
    '\t\t}',
    '\t}',
    '\tas, aok := a.(string)',
    '\tbs, bok := b.(string)',
    '\tif aok && bok {',
    '\t\tswitch op {',
    '\t\tcase "<":',
    '\t\t\treturn as < bs',
    '\t\tcase ">":',
    '\t\t\treturn as > bs',
    '\t\tcase "<=":',
    '\t\t\treturn as <= bs',
    '\t\tcase ">=":',
    '\t\t\treturn as >= bs',
    '\t\t}',
    '\t}',
    '\treturn false',
    '}',
    '',
    'func gMath(op string, a, b any) any {',
    '\tif op == "+" {',
    '\t\tif as, aok := a.(string); aok {',
    '\t\t\tif bs, bok := b.(string); bok {',
    '\t\t\t\treturn as + bs',
    '\t\t\t}',
    '\t\t}',
    '\t}',
    '\tan, aok := gNumber(a)',
    '\tbn, bok := gNumber(b)',
    '\tif !aok || !bok {',
    '\t\treturn nil',
    '\t}',
    '\tswitch op {',
    '\tcase "+":',
    '\t\treturn an + bn',
    '\tcase "-":',
    '\t\treturn an - bn',
    '\tcase "*":',
    '\t\treturn an * bn',
    '\tcase "/":',
    '\t\tif bn == 0 {',
    '\t\t\treturn nil',
    '\t\t}',
    '\t\treturn an / bn',
    '\tcase "%":',
    '\t\tif bn == 0 {',
    '\t\t\treturn nil',
    '\t\t}',
    '\t\treturn float64(int64(an) % int64(bn))',
    '\t}',
    '\treturn nil',
    '}',
    '',
    'func gNeg(v any) any {',
    '\tn, ok := gNumber(v)',
    '\tif !ok {',
    '\t\treturn nil',
    '\t}',
    '\treturn -n',
    '}',
    '',
    'func gIn(a, b any) bool {',
    '\titems, ok := b.([]any)',
    '\tif !ok {',
    '\t\treturn false',
    '\t}',
    '\tfor _, item := range items {',
    '\t\tif gEq(a, item) {',
    '\t\t\treturn true',
    '\t\t}',
    '\t}',
    '\treturn false',
    '}',
    '',
    'func gField(v any, name string) any {',
    '\tif m, ok := v.(map[string]any); ok {',
    '\t\treturn m[name]',
    '\t}',
    '\treturn nil',
    '}',
    '',
    'func gIndex(v any, i any) any {',
    '\tif items, ok := v.([]any); ok {',
    '\t\tif n, nok := gNumber(i); nok && n >= 0 && int(n) < len(items) {',
    '\t\t\treturn items[int(n)]',
    '\t\t}',
    '\t}',
    '\tif m, ok := v.(map[string]any); ok {',
    '\t\treturn m[fmt.Sprint(i)]',
    '\t}',
    '\treturn nil',
    '}',
    '',
  ];
  lines.push(
    'func gKVHas(io *arcodio.IO, key any) any {',
    '\tif io == nil || io.KV == nil {',
    '\t\treturn false',
    '\t}',
    '\tok, err := io.KV.Has(fmt.Sprint(key))',
    '\treturn err == nil && ok',
    '}',
    '',
    'func gKVGet(io *arcodio.IO, key any) any {',
    '\tif io == nil || io.KV == nil {',
    '\t\treturn nil',
    '\t}',
    '\tvalue, ok, err := io.KV.GetValue(fmt.Sprint(key))',
    '\tif err != nil || !ok {',
    '\t\treturn nil',
    '\t}',
    '\treturn value',
    '}',
    '',
    'func gKVCounter(io *arcodio.IO, key any) any {',
    '\tif io == nil || io.KV == nil {',
    '\t\treturn int64(0)',
    '\t}',
    '\tn, _, err := io.KV.Counter(fmt.Sprint(key))',
    '\tif err != nil {',
    '\t\treturn int64(0)',
    '\t}',
    '\treturn n',
    '}',
    '',
  );
  // The sql helpers call io.StoreHas/io.StoreGet, which only exist when the
  // sql (or pgvector, which rides on it) client is emitted with the service.
  if (goSqlBound(svc) || goVectorBound(svc)) {
    lines.push(
      'func gSQLHas(io *arcodio.IO, key any) any {',
      '\tok, err := io.StoreHas(fmt.Sprint(key))',
      '\treturn err == nil && ok',
      '}',
      '',
      'func gSQLGet(io *arcodio.IO, key any) any {',
      '\tvalue, ok, err := io.StoreGet(fmt.Sprint(key))',
      '\tif err != nil || !ok {',
      '\t\treturn nil',
      '\t}',
      '\treturn value',
      '}',
      '',
    );
  }
  lines.push('var preGuards = map[string]func(map[string]any, *arcodio.IO) bool{');
  for (const name of Object.keys(pre)) lines.push('\t' + goString(name) + ': func(in map[string]any, io *arcodio.IO) bool { return ' + pre[name].join(' && ') + ' },');
  lines.push('}', '', 'var postGuards = map[string]func(map[string]any, any, *arcodio.IO) bool{');
  for (const name of Object.keys(post)) lines.push('\t' + goString(name) + ': func(in map[string]any, result any, io *arcodio.IO) bool { return ' + post[name].join(' && ') + ' },');
  lines.push('}',
    '',
    'func preGuard(name string, in map[string]any, io *arcodio.IO) error {',
    '\tfn, ok := preGuards[name]',
    '\tif !ok {',
    '\t\treturn nil',
    '\t}',
    '\tpassed := false',
    '\tfunc() {',
    '\t\tdefer func() {',
    '\t\t\tif recover() != nil {',
    '\t\t\t\tpassed = false',
    '\t\t\t}',
    '\t\t}()',
    '\t\tpassed = fn(in, io)',
    '\t}()',
    '\tif !passed {',
    '\t\treturn &OpError{Name: "PreconditionFailed", Status: 422, Message: "precondition failed: " + name}',
    '\t}',
    '\treturn nil',
    '}',
    '',
    'func postGuard(name string, in map[string]any, result any, io *arcodio.IO) error {',
    '\tfn, ok := postGuards[name]',
    '\tif !ok {',
    '\t\treturn nil',
    '\t}',
    '\tpassed := false',
    '\tfunc() {',
    '\t\tdefer func() {',
    '\t\t\tif recover() != nil {',
    '\t\t\t\tpassed = false',
    '\t\t\t}',
    '\t\t}()',
    '\t\tpassed = fn(in, result, io)',
    '\t}()',
    '\tif !passed {',
    '\t\treturn &OpError{Name: "Internal", Status: 500, Message: "postcondition failed: " + name}',
    '\t}',
    '\treturn nil',
    '}',
    '',
  );
  return lines;
}

export function goMain(mod: ModuleNode, svc: ServiceNode, guardsOn = true): string {
  const ops = contractOps(mod, svc.contract).filter((op) => op.route !== null);
  const jobs = goJobs(svc);
  const schedules = goSchedules(svc);
  const outboxActive = goOutboxActive(svc);
  const outboxOps = goOutboxOps(svc);
  const errors = errorsIn(svc);
  const hasIdentity = goIdentityBound(svc);
  const hasStream = goStreamBound(svc);
  const authzByOp = new Map<string, { auth: boolean; roles: string[]; owner: string | null }>();
  for (const decl of svc.contract) {
    if (decl.kind !== 'op') continue;
    const rolesClause = decl.clauses.find((clause) => clause.kind === 'roles');
    const ownerClause = decl.clauses.find((clause) => clause.kind === 'owner');
    authzByOp.set(decl.name, {
      auth: decl.auth,
      roles: rolesClause && rolesClause.kind === 'roles' ? rolesClause.names : [],
      owner: ownerClause && ownerClause.kind === 'owner' ? ownerClause.param : null,
    });
  }
  const lines: string[] = [];
  lines.push('// Code generated from ' + mod.file + ' by arcod. DO NOT EDIT.');
  lines.push('//');
  lines.push('// The routes and the input table come from the contract IR; the bodies');
  lines.push('// live in ops.go, one function per operation.');
  lines.push('package main');
  lines.push('');
  lines.push('import (');
  if (hasStream) lines.push('\t"bufio"');
  lines.push('\t"bytes"');
  lines.push('\t"encoding/json"');
  lines.push('\t"errors"');
  if (hasIdentity || svc.sagas.length > 0 || guardsOn) lines.push('\t"fmt"');
  lines.push('\t"io"');
  lines.push('\t"log"');
  lines.push('\t"mime"');
  lines.push('\t"net"');
  lines.push('\t"net/http"');
  lines.push('\t"net/url"');
  lines.push('\t"os"');
  // The queue consumer names the payload keys a job does not declare (B300).
  if (jobs.length > 0) lines.push('\t"math"');
  if (jobs.length > 0) lines.push('\t"sort"');
  lines.push('\t"strconv"');
  // The raw-body branch reads the media type; jobs also name payload keys.
  lines.push('\t"strings"');
  if (jobs.length > 0 || schedules.length > 0) lines.push('\t"time"');
  lines.push('');
  lines.push('\tarcodio ' + goString(goModulePath(svc) + '/arcodio'));
  lines.push(')');
  lines.push('');
  lines.push('// OpError is an error the contract declares by name.');
  lines.push('type OpError struct {');
  lines.push('\tName    string');
  lines.push('\tStatus  int');
  lines.push('\tMessage string');
  lines.push('}');
  lines.push('');
  lines.push('func (e *OpError) Error() string { return e.Name }');
  lines.push('');
  if (errors.length > 0) {
    lines.push('var (');
    for (const name of errors) {
      // B212: a module's own error says its status in the declaration, so the
      // Go kit answers with the same code the Node runtime does.
      const declared = mod.errors.find((decl) => decl.name === name)?.status ?? null;
      lines.push('\tErr' + pascal(name) + ' = &OpError{Name: ' + goString(name) + ', Status: ' + statusForError(name, declared) + ', Message: ' + goString(messageForError(name)) + '}');
    }
    lines.push(')');
    lines.push('');
  }
  // B227: a service that calls another one carries the route table the kit's
  // Call reads. A service with no external call emits neither the table nor
  // the argument, so its main.go is unchanged.
  const remote = goRemoteTable(mod, svc);
  const remoteEntries = Object.entries(remote);
  if (remoteEntries.length > 0) {
    lines.push('// The external services this one calls: the base URL comes from the');
    lines.push('// environment variable in Env (PAYMENTS_URL for Payments), never from the');
    lines.push('// body. Generated from the .arc model, like the routes above.');
    lines.push('var remoteRoutes = map[string]arcodio.RemoteRoute{');
    for (const [key, route] of remoteEntries) {
      lines.push('\t' + goString(key) + ': {Method: ' + goString(route.method) + ', Path: ' + goString(route.path) + ', Env: ' + goString(route.env) + '},');
    }
    lines.push('}');
    lines.push('');
  }
  lines.push('var arc = arcodio.Connect(' + (remoteEntries.length > 0 ? 'remoteRoutes' : '') + ')');
  lines.push('');
  if (goSqlBound(svc)) {
    // B283: the changelog travels with the kit, and the service applies it once
    // at startup. An init runs after the package vars (arc is ready) and before
    // main, so a failed migration stops the process with its reason on stderr
    // instead of serving 500s against tables nobody created.
    lines.push('func init() {');
    lines.push('\tif err := arc.Migrate(); err != nil {');
    lines.push('\t\tlog.Fatalf("arcod go service %s: %v", ' + goString(svc.name) + ', err)');
    lines.push('\t}');
    lines.push('}');
    lines.push('');
  }
  lines.push('func main() {');
  if (goSqlBound(svc)) {
    lines.push('	if len(os.Args) > 1 && os.Args[1] == "migrate" {');
    lines.push('	\tif err := arc.MigrateForce(); err != nil {');
    lines.push('	\t\tlog.Fatalf("arcod go service %s migrate: %v", ' + goString(svc.name) + ', err)');
    lines.push('	\t}');
    lines.push('	\tlog.Printf("arcod migrate: %s up to date", ' + goString(svc.name) + ')');
    lines.push('	\treturn');
    lines.push('	}');
  }
  if (outboxActive) {
    lines.push('\t// sql+queue: publishes write arcod_outbox in the caller transaction and');
    lines.push('\t// this relay pushes committed rows to the broker, as Node and Python do.');
    lines.push('\tarcodio.EnableOutbox()');
    lines.push('\tgo arcodio.OutboxLoop(arc)');
  }
  lines.push('\tmux := http.NewServeMux()');
  lines.push('\t// A probe is a read: POST /healthz stays a 404, as in the Node runtime.');
  lines.push('\tmux.HandleFunc("GET /healthz", health)');
  if (hasStream) {
    // B392: the websocket server borrows the root mux at /ws; a plain GET
    // there stays 404 inside WSHandler, like the Node router.
    lines.push('\tmux.HandleFunc("/ws", arcodio.WSHandler)');
    // B210: an auth stream op is the body the handshake asks before 101;
    // the kit reaches main's op through this callback.
    const guard = svc.contract.find((op) => op.kind === 'op' && op.streamGuard);
    if (guard && hasIdentity) {
      const param = guard.params[0]?.name ?? 'topic';
      lines.push('\tarcodio.WSCanJoin = func(topic string, r *http.Request) bool {');
      lines.push('\t\tactor := arcodio.ActorFromRequest(r)');
      lines.push('\t\tout, err := op' + pascal(guard.name) + '(arc.WithRequest(requestInfo(r, false)), map[string]any{' + goString(param) + ': topic}, actor)');
      lines.push('\t\tif err != nil {');
      lines.push('\t\t\treturn false');
      lines.push('\t\t}');
      lines.push('\t\tallowed, ok := out.(bool)');
      lines.push('\t\treturn ok && allowed');
      lines.push('\t}');
    }
  }
  // B392: exact routes register first so a wildcard base pattern never
  // replaces a concrete route at the same path; duplicate patterns (an exact
  // route and a wildcard base) are kept once, exact wins.
  const orderedOps = ops.filter((op) => !op.route!.path.endsWith('/*')).concat(ops.filter((op) => op.route!.path.endsWith('/*')));
  const seenPatterns = new Set<string>();
  for (const op of orderedOps) {
    for (const pattern of goRoutePatterns(op.route!.method, op.route!.path)) {
      if (seenPatterns.has(pattern)) continue;
      seenPatterns.add(pattern);
      lines.push('\tmux.HandleFunc(' + goString(pattern) + ', ' + handlerName(op.name) + ')');
    }
  }
  for (const job of jobs) {
    lines.push('\t// The consumer starts with the service: a message that arrived while');
    lines.push('\t// the process was down waits in the topic, not in memory.');
    lines.push('\tgo consume' + pascal(job.name) + '(arc)');
  }
  for (const schedule of schedules) {
    lines.push('\t// The scheduled job starts with the service; the runtime owns the timer.');
    lines.push('\tgo schedule' + pascal(schedule.name) + '(arc)');
  }
  lines.push('\tlog.Printf("arcod go service %s listening on %s", ' + goString(svc.name) + ', addr())');
  lines.push('\tln, err := net.Listen("tcp", addr())');
  lines.push('\tif err != nil {');
  lines.push('\t\tlog.Fatal(err)');
  lines.push('\t}');
  const guardPaths = ['/healthz', ...(hasStream ? ['/ws'] : []), ...ops.map((op) => op.route!.path)];
  const wildcardPrefixes = ops.filter((op) => op.route!.path.endsWith('/*')).map((op) => op.route!.path.slice(0, -2));
  lines.push('\tlog.Fatal(http.Serve(headerGuard{ln}, connectReject(normalizePath(encodedRouteGuard([]string{');
  lines.push('\t\t' + guardPaths.map(goString).join(', ') + ',');
  lines.push('\t}, exactPath([]string{' + wildcardPrefixes.map(goString).join(', ') + '}, mux))))))');
  lines.push('}');
  lines.push('');
  lines.push('func addr() string {');
  lines.push('\tport := os.Getenv("PORT")');
  lines.push('\tif port == "" {');
  lines.push('\t\tport = "3000"');
  lines.push('\t}');
  lines.push('\treturn ":" + port');
  lines.push('}');
  lines.push('');
  lines.push('func health(w http.ResponseWriter, r *http.Request) {');
  lines.push('\twriteJSON(w, http.StatusOK, map[string]any{"status": "ok", "service": ' + goString(svc.name) + '})');
  lines.push('}');
  // Jobs (B111.2): a consumer per job operation, started with the service.
  // The loop is runtime code, not body code: a body stays a plain function of
  // one message, and retry/dead-letter rules live in one place per language.
  if (jobs.length > 0) {
    lines.push('');
    lines.push('// queuePoll paces an empty topic. The Node runtime polls every 100ms,');
    lines.push('// and a blocking read would hold the one store connection hostage for');
    lines.push('// the whole wait, so the loop sleeps instead.');
    lines.push('const queuePoll = 100 * time.Millisecond');
  }
  for (const job of jobs) {
    const name = pascal(job.name);
    lines.push('');
    lines.push('// consume' + name + ' runs job ' + job.name + ' off queue ' + job.topic + '.');
    lines.push('// One message at a time: a body that fails is retried with backoff and');
    lines.push('// then written to the dead letter, as the Node runtime does on the same');
    lines.push('// wire, so either language can drain a topic the other published to.');
    lines.push('func consume' + name + '(arc *arcodio.IO) {');
    lines.push('\tconst topic = ' + goString(job.topic));
    lines.push('\tconst retry = ' + job.retry);
    lines.push('\tfor {');
    lines.push('\t\traw, ok, err := arc.QueueReceive(topic)');
    lines.push('\t\tif err != nil {');
    lines.push('\t\t\tlog.Printf("queue %s: receive failed: %v, retrying", topic, err)');
    lines.push('\t\t\ttime.Sleep(queuePoll)');
    lines.push('\t\t\tcontinue');
    lines.push('\t\t}');
    lines.push('\t\tif !ok {');
    lines.push('\t\t\ttime.Sleep(queuePoll)');
    lines.push('\t\t\tcontinue');
    lines.push('\t\t}');
    lines.push('\t\tvar envelope struct {');
    lines.push('\t\t\tPayload  any ' + backtick + 'json:"payload"' + backtick);
    // any, not int: a publisher that wrote "3" or 2.9 (valid JSON, wrong
    // type for the contract's int) made json.Unmarshal fail and dead-lettered
    // the whole message as unreadable, while Node and Python read the field
    // with the dead-letter reader's fallback. envelopeAttempts below does
    // the same here.
    lines.push('\t\t\tAttempts any ' + backtick + 'json:"attempts"' + backtick);
    // B298: the id the publisher stamped, the same string the Node consumer
    // hands the body as io.messageId. any, not string: a producer that wrote
    // a number must still be readable instead of dead-lettered.
    lines.push('\t\t\tID       any ' + backtick + 'json:"id"' + backtick);
    lines.push('\t\t}');
    lines.push('\t\tif err := json.Unmarshal([]byte(raw), &envelope); err != nil {');
    lines.push('\t\t\t// The topic and a fixed phrase only: the raw message is user data.');
    lines.push('\t\t\tlog.Printf("queue %s: unreadable message, moved to dead letter", topic)');
    lines.push('\t\t\tif err := arc.QueueDead(topic, ' + backtick + '{"payload":null,"attempts":0,"lastError":"unreadable message"}' + backtick + '); err != nil {');
    lines.push('\t\t\t\tlog.Printf("queue %s: could not record an unreadable message: %v", topic, err)');
    lines.push('\t\t\t}');
    lines.push('\t\t\tcontinue');
    lines.push('\t\t}');
    // A bare job has no result to inspect, and Go refuses an unused variable:
    // bind the first value to _ unless the guard below reads it.
    // B300: before the body runs, name the payload keys it will not get.
    lines.push('\t\twarnExtraKeys(topic, ' + paramsLiteral(job.params) + ', envelope.Payload)');
    if (job.saga !== null) {
      lines.push('\t\t' + (job.declaresResult ? 'out, err :=' : '_, err =') + ' runSaga(' + goString(job.saga) + ', jobInput(' + paramsLiteral(job.params) + ', envelope.Payload), arc.WithMessageID(envelopeID(envelope.ID)), ' + goString(job.failure ?? '') + ')');
    } else {
      lines.push('\t\t' + (job.declaresResult ? 'out, err :=' : '_, err =') + ' op' + name + '(arc.WithMessageID(envelopeID(envelope.ID)), jobInput(' + paramsLiteral(job.params) + ', envelope.Payload), nil)');
    }
    if (job.declaresResult) {
      // A job that declares a result promises one: nil means the body fell
      // through. A bare job has no result to promise, so nil is success and
      // its effects must not repeat on retry (B114).
      lines.push('\t\tif err == nil && out == nil {');
      lines.push('\t\t\terr = errors.New("consumer returned no result for its input")');
      lines.push('\t\t}');
    }
    lines.push('\t\tif err == nil {');
    lines.push('\t\t\tcontinue');
    lines.push('\t\t}');
    lines.push('\t\tattempts := envelopeAttempts(envelope.Attempts) + 1');
    lines.push('\t\tlastError := describeError(err)');
    lines.push('\t\tif attempts > retry {');
    lines.push('\t\t\t// One line, no payload: the reason a job disappeared is the log.');
    lines.push('\t\t\tlog.Printf("queue %s: attempt %d/%d failed: %s, moved to dead letter", topic, attempts, retry+1, lastError)');
    lines.push('\t\t\tentry, _ := json.Marshal(map[string]any{"payload": envelope.Payload, "attempts": attempts, "lastError": lastError})');
    lines.push('\t\t\tif err := arc.QueueDead(topic, string(entry)); err != nil {');
    lines.push('\t\t\t\tlog.Printf("queue %s: could not record a failed attempt: %v", topic, err)');
    lines.push('\t\t\t}');
    lines.push('\t\t\tcontinue');
    lines.push('\t\t}');
    lines.push('\t\tdelay := retryDelay(attempts)');
    lines.push('\t\tlog.Printf("queue %s: attempt %d/%d failed: %s, requeued in %s", topic, attempts, retry+1, lastError, delay)');
    lines.push('\t\ttime.Sleep(delay)');
    // The id survives a retry, as the Node requeue keeps envelope.id, so a
    // body's messageId is the same string on attempt 2.
    lines.push('\t\tentry, _ := json.Marshal(map[string]any{"payload": envelope.Payload, "attempts": attempts, "id": envelope.ID})');
    lines.push('\t\tif err := arc.QueueRequeue(topic, string(entry)); err != nil {');
    lines.push('\t\t\tlog.Printf("queue %s: could not record a failed attempt: %v", topic, err)');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('}');
  }
  if (svc.sagas.length > 0) {
    lines.push('');
    lines.push('type sagaStep struct {');
    lines.push('\tname       string');
    lines.push('\tcall       string');
    lines.push('\tcompensate string');
    lines.push('\tretry      int');
    lines.push('}');
    lines.push('');
    lines.push('var sagas = map[string][]sagaStep{');
    for (const saga of svc.sagas) {
      lines.push('\t' + goString(saga.name) + ': {');
      for (const step of saga.steps) {
        lines.push('\t\t{name: ' + goString(step.name) + ', call: ' + goString(step.call ?? '') + ', compensate: ' + goString(step.compensate ?? '') + ', retry: ' + (step.retry ?? 0) + '},');
      }
      lines.push('\t},');
    }
    lines.push('}');
    lines.push('');
    lines.push('// runSaga runs saga steps in order through callInternal (B392): a failed');
    lines.push('// step is retried, then completed steps are compensated in reverse and the');
    lines.push('// optional failure hook receives {step, error}, as in Node and Python.');
    lines.push('func runSaga(name string, in map[string]any, io *arcodio.IO, failureOp string) (map[string]any, error) {');
    lines.push('\tsteps, ok := sagas[name]');
    lines.push('\tif !ok {');
    lines.push('\t\treturn nil, fmt.Errorf("saga: unknown saga %s", name)');
    lines.push('\t}');
    lines.push('\tcompleted := make([]sagaStep, 0, len(steps))');
    lines.push('\tfor _, step := range steps {');
    lines.push('\t\tattempts := step.retry + 1');
    lines.push('\t\tvar lastErr error');
    lines.push('\t\tpassed := false');
    lines.push('\t\tfor attempt := 0; attempt < attempts; attempt++ {');
    lines.push('\t\t\tout, err := callInternal(io, step.call, in, nil)');
    lines.push('\t\t\tif err == nil {');
    lines.push('\t\t\t\tif result, isMap := out.(map[string]any); isMap {');
    lines.push('\t\t\t\t\tif value, has := result["error"]; has && value != nil && fmt.Sprint(value) != "" {');
    lines.push('\t\t\t\t\t\terr = fmt.Errorf("saga step %s returned %v", step.name, value)');
    lines.push('\t\t\t\t\t}');
    lines.push('\t\t\t\t}');
    lines.push('\t\t\t}');
    lines.push('\t\t\tif err == nil {');
    lines.push('\t\t\t\tpassed = true');
    lines.push('\t\t\t\tbreak');
    lines.push('\t\t\t}');
    lines.push('\t\t\tlastErr = err');
    lines.push('\t\t}');
    lines.push('\t\tif !passed {');
    lines.push('\t\t\tfor index := len(completed) - 1; index >= 0; index-- {');
    lines.push('\t\t\t\tdone := completed[index]');
    lines.push('\t\t\t\tif done.compensate == "" {');
    lines.push('\t\t\t\t\tcontinue');
    lines.push('\t\t\t\t}');
    lines.push('\t\t\t\tif _, err := callInternal(io, done.compensate, in, nil); err != nil {');
    lines.push('\t\t\t\t\tlog.Printf("arcod: saga compensation failed: %s: %v", done.compensate, err)');
    lines.push('\t\t\t\t}');
    lines.push('\t\t\t}');
    lines.push('\t\t\tmessage := ""');
    lines.push('\t\t\tif lastErr != nil {');
    lines.push('\t\t\t\tmessage = lastErr.Error()');
    lines.push('\t\t\t}');
    lines.push('\t\t\toutcome := map[string]any{"status": "compensated", "step": step.name, "error": message}');
    lines.push('\t\t\tif failureOp != "" {');
    lines.push('\t\t\t\tif _, err := callInternal(io, failureOp, map[string]any{"step": outcome["step"], "error": outcome["error"]}, nil); err != nil {');
    lines.push('\t\t\t\t\tlog.Printf("arcod: saga failure hook failed: %s: %v", failureOp, err)');
    lines.push('\t\t\t\t}');
    lines.push('\t\t\t}');
    lines.push('\t\t\treturn outcome, nil');
    lines.push('\t\t}');
    lines.push('\t\tcompleted = append(completed, step)');
    lines.push('\t}');
    lines.push('\treturn map[string]any{"status": "completed"}, nil');
    lines.push('}');
    lines.push('');
  }
  if (jobs.length > 0) {
    lines.push('');
    // B298: the envelope id reaches the body as io.MessageID(). Node's id is
    // a uuid string; a numeric id from another producer is spelled the way
    // String() spells it there, so the two languages name one message alike.
    lines.push('// envelopeID is the message id a body sees as io.MessageID, spelled the');
    lines.push('// way the Node runtime spells it: a string as is, a number without an');
    lines.push('// exponent, a bool as true/false. No id answers the empty string.');
    lines.push('func envelopeID(value any) string {');
    lines.push('\tswitch typed := value.(type) {');
    lines.push('\tcase string:');
    lines.push('\t\treturn typed');
    lines.push('\tcase float64:');
    lines.push('\t\treturn strconv.FormatFloat(typed, \'f\', -1, 64)');
    lines.push('\tcase bool:');
    lines.push('\t\treturn strconv.FormatBool(typed)');
    lines.push('\t}');
    lines.push('\treturn ""');
    lines.push('}');
    lines.push('');
    // B300: the Go consumer dropped a key the job never declared and acked
    // the message, so the field was gone without a trace. One line names the
    // keys, as the Node consumer does; values never reach the log.
    lines.push('// warnExtraKeys names the payload keys the job does not declare: the');
    lines.push('// body never sees them and the message is acked, so one line is the only');
    lines.push('// sign. Names only, never values.');
    lines.push('func warnExtraKeys(topic string, params []string, payload any) {');
    lines.push('\tif len(params) == 0 {');
    lines.push('\t\treturn');
    lines.push('\t}');
    lines.push('\tobject, isObject := payload.(map[string]any)');
    lines.push('\tif !isObject {');
    lines.push('\t\treturn');
    lines.push('\t}');
    lines.push('\tif len(params) == 1 {');
    lines.push('\t\tif _, named := object[params[0]]; !named {');
    lines.push('\t\t\t// jobInput hands the whole payload to the single parameter, so');
    lines.push('\t\t\t// nothing is dropped and there is nothing to report.');
    lines.push('\t\t\treturn');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\tdeclared := make(map[string]bool, len(params))');
    lines.push('\tfor _, name := range params {');
    lines.push('\t\tdeclared[name] = true');
    lines.push('\t}');
    lines.push('\textra := make([]string, 0, len(object))');
    lines.push('\tfor key := range object {');
    lines.push('\t\tif !declared[key] {');
    lines.push('\t\t\textra = append(extra, key)');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\tif len(extra) == 0 {');
    lines.push('\t\treturn');
    lines.push('\t}');
    lines.push('\tsort.Strings(extra)');
    lines.push('\tlog.Printf("queue %s: payload carries %s beyond the declared parameters; the job does not receive them", topic, strings.Join(extra, ", "))');
    lines.push('}');
    lines.push('');
    lines.push('// jobInput maps a payload onto the parameters a job declares, as the');
    lines.push('// Node runtime does: one parameter takes the field of that name, or the');
    lines.push('// whole payload when the payload has no such field; several parameters');
    lines.push('// take their own fields and nil where the publisher sent nothing.');
    lines.push('func jobInput(params []string, payload any) map[string]any {');
    lines.push('\tin := map[string]any{}');
    lines.push('\tif len(params) == 0 {');
    lines.push('\t\treturn in');
    lines.push('\t}');
    lines.push('\tobject, isObject := payload.(map[string]any)');
    lines.push('\tif len(params) == 1 {');
    lines.push('\t\tif isObject {');
    lines.push('\t\t\tif value, ok := object[params[0]]; ok {');
    lines.push('\t\t\t\tin[params[0]] = value');
    lines.push('\t\t\t\treturn in');
    lines.push('\t\t\t}');
    lines.push('\t\t}');
    lines.push('\t\tin[params[0]] = payload');
    lines.push('\t\treturn in');
    lines.push('\t}');
    lines.push('\tfor _, name := range params {');
    lines.push('\t\tif isObject {');
    lines.push('\t\t\tif value, ok := object[name]; ok {');
    lines.push('\t\t\t\tin[name] = value');
    lines.push('\t\t\t\tcontinue');
    lines.push('\t\t\t}');
    lines.push('\t\t}');
    lines.push('\t\tin[name] = nil');
    lines.push('\t}');
    lines.push('\treturn in');
    lines.push('}');
    lines.push('');
    lines.push('// retryDelay is the Node runtime backoff: 250ms, 500ms, 1s, capped at');
    lines.push('// 30s, so a broken downstream does not burn the budget in milliseconds.');
    lines.push('func retryDelay(attempts int) time.Duration {');
    lines.push('\tdelay := 250 * time.Millisecond');
    lines.push('\tfor attempt := 1; attempt < attempts && delay < 30*time.Second; attempt++ {');
    lines.push('\t\tdelay *= 2');
    lines.push('\t}');
    lines.push('\tif delay > 30*time.Second {');
    lines.push('\t\treturn 30 * time.Second');
    lines.push('\t}');
    lines.push('\treturn delay');
    lines.push('}');
    lines.push('');
    lines.push('// envelopeAttempts reads the envelope attempts as the dead-letter reader');
    lines.push('// does: the contract declares int, so a non-number or bool is 0 and a');
    lines.push('// fractional number truncates toward zero, the Node and Python rule.');
    lines.push('func envelopeAttempts(value any) int {');
    lines.push('\tnumber, ok := value.(float64)');
    lines.push('\tif !ok || math.IsNaN(number) || math.IsInf(number, 0) {');
    lines.push('\t\treturn 0');
    lines.push('\t}');
    lines.push('\treturn int(number)');
    lines.push('}');
    lines.push('');
    lines.push('// describeError names a failure for the log and the dead letter: a');
    lines.push('// declared error carries its message, anything else its own text.');
    lines.push('func describeError(err error) string {');
    lines.push('\tvar declared *OpError');
    lines.push('\tif errors.As(err, &declared) {');
    lines.push('\t\treturn declared.Message');
    lines.push('\t}');
    lines.push('\treturn err.Error()');
    lines.push('}');
  }
  // A named outcome (B94) is chosen by the body at runtime, so such an
  // operation gets the table of its answers and the helper that reads the
  // marker. Operations without names keep the constant status they had, and
  // their generated code stays byte-identical to the golden files.
  const outcomesByOp = new Map<string, { table: string; fallback: number; declared: string }>();
  for (const op of ops) {
    const outcomes = successOutcomes(opOf(svc, op));
    if (!outcomes.some((item) => item.name !== null)) continue;
    outcomesByOp.set(op.name, {
      table: 'map[string]int{' + outcomes.filter((item) => item.name).map((item) => goString(item.name as string) + ': ' + item.code).join(', ') + '}',
      fallback: outcomes[0].code,
      declared: outcomes.map((item) => (item.name ? item.name + ' ' : '') + item.code).join(', '),
    });
  }
  // B392: relay: status answers the numeric status field of the result, as the
  // Node kit does; check A132 keeps the clause to a wildcard route whose result
  // record has a numeric status.
  const relayOps = new Set(ops.filter((op) => opOf(svc, op).clauses.some((clause) => clause.kind === 'relay')).map((op) => op.name));
  if (relayOps.size > 0) {
    lines.push('');
    lines.push('// relayStatus reads the numeric status field a relay returns (B392);');
    lines.push('// the code must be an integer 100..599, as Node requires.');
    lines.push('func relayStatus(out any) (int, bool) {');
    lines.push('\tfields, ok := out.(map[string]any)');
    lines.push('\tif !ok {');
    lines.push('\t\treturn 0, false');
    lines.push('\t}');
    lines.push('\tswitch value := fields["status"].(type) {');
    lines.push('\tcase int:');
    lines.push('\t\tif value >= 100 && value <= 599 {');
    lines.push('\t\t\treturn value, true');
    lines.push('\t\t}');
    lines.push('\tcase int64:');
    lines.push('\t\tif value >= 100 && value <= 599 {');
    lines.push('\t\t\treturn int(value), true');
    lines.push('\t\t}');
    lines.push('\tcase float64:');
    lines.push('\t\tif value == float64(int(value)) && value >= 100 && value <= 599 {');
    lines.push('\t\t\treturn int(value), true');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\treturn 0, false');
    lines.push('}');
  }
  if (outcomesByOp.size > 0) {
    lines.push('');
    lines.push('// successOutcome reads the successful answer a body named (B94). The');
    lines.push('// marker leaves the body so the answer is the result, not the marker; an');
    lines.push('// unknown name is reported to the handler, which answers 500.');
    lines.push('func successOutcome(out any, fallback int, outcomes map[string]int) (int, any, string) {');
    lines.push('\tfields, isMap := out.(map[string]any)');
    lines.push('\tif !isMap {');
    lines.push('\t\treturn fallback, out, ""');
    lines.push('\t}');
    // B170: the marker belongs to an envelope -- a map that also carries the
    // result. A record with its own Status field is data, and reading it as an
    // outcome answered 500 on a correct 201, exactly as the node runtime did.
    lines.push('\tif _, carried := fields[\"result\"]; !carried {');
    lines.push('\t\treturn fallback, out, \"\"');
    lines.push('\t}');
    lines.push('\traw, present := fields["status"]');
    lines.push('\tif !present {');
    lines.push('\t\treturn fallback, out, ""');
    lines.push('\t}');
    lines.push('\tname, isName := raw.(string)');
    lines.push('\tif !isName || name == "" {');
    lines.push('\t\treturn fallback, out, ""');
    lines.push('\t}');
    lines.push('\tcode, known := outcomes[name]');
    lines.push('\tif !known {');
    lines.push('\t\treturn 0, out, name');
    lines.push('\t}');
    lines.push('\tdelete(fields, "status")');
    lines.push('\treturn code, out, ""');
    lines.push('}');
  }
  // B309: only an operation whose bytes parameter is not the 64 KiB default
  // gets an entry; the zero value of the map keeps the default for the rest.
  const limitedOps = ops.filter((op) => {
    const lim = bodyLimits(mod, opOf(svc, op));
    return !(lim.min === 1 && lim.max === 64 * 1024);
  });
  lines.push('');
  lines.push('// bodyLimit is the bytes range one operation declares (B309); the zero');
  lines.push('// value keeps the 64 KiB default for every other route.');
  lines.push('type bodyLimit struct {');
  lines.push('\tMin  int64');
  lines.push('\tMax  int64');
  lines.push('\tName string');
  lines.push('}');
  lines.push('');
  lines.push('var bodyLimits = map[string]bodyLimit{');
  for (const op of limitedOps) {
    const lim = bodyLimits(mod, opOf(svc, op));
    const name = bytesParamOf(mod, opOf(svc, op))?.name ?? '';
    lines.push('\t' + goString(op.name) + ': {Min: ' + lim.min + ', Max: ' + lim.max + ', Name: ' + goString(name) + '},');
  }
  lines.push('}');
  if (hasIdentity) {
    lines.push('');
    lines.push('// authorize applies the contract guard to the request actor (B305):');
    lines.push('// auth needs a verified token (401), roles needs one of the roles (403).');
    lines.push('func authorize(actor *arcodio.Actor, auth bool, roles []string) error {');
    lines.push('\tif !auth && len(roles) == 0 {');
    lines.push('\t\treturn nil');
    lines.push('\t}');
    lines.push('\tif actor == nil {');
    lines.push('\t\treturn &OpError{Name: "Unauthorized", Status: 401, Message: "unauthorized"}');
    lines.push('\t}');
    lines.push('\tif len(roles) > 0 {');
    lines.push('\t\tallowed := false');
    lines.push('\t\tfor _, role := range roles {');
    lines.push('\t\t\tif actor.HasRole(role) {');
    lines.push('\t\t\t\tallowed = true');
    lines.push('\t\t\t\tbreak');
    lines.push('\t\t\t}');
    lines.push('\t\t}');
    lines.push('\t\tif !allowed {');
    lines.push('\t\t\treturn &OpError{Name: "Forbidden", Status: 403, Message: "forbidden"}');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\treturn nil');
    lines.push('}');
    lines.push('');
    lines.push('// authorizeOwner checks the record named by the owner parameter:');
    lines.push('// missing is NotFound, another owner is Forbidden, an admin passes.');
    lines.push('func authorizeOwner(arc *arcodio.IO, actor *arcodio.Actor, in map[string]any, param string) error {');
    lines.push('\tvalue, ok, err := arc.LoadRecord(fmt.Sprint(in[param]))');
    lines.push('\tif err != nil {');
    lines.push('\t\treturn err');
    lines.push('\t}');
    lines.push('\trec, isMap := value.(map[string]any)');
    lines.push('\tif !ok || !isMap {');
    lines.push('\t\treturn &OpError{Name: "NotFound", Status: 404, Message: "not found"}');
    lines.push('\t}');
    lines.push('\tif actor == nil {');
    lines.push('\t\treturn &OpError{Name: "Unauthorized", Status: 401, Message: "unauthorized"}');
    lines.push('\t}');
    lines.push('\tif actor.Admin {');
    lines.push('\t\treturn nil');
    lines.push('\t}');
    lines.push('\towner, _ := rec["owner"].(string)');
    lines.push('\tif owner != actor.ID {');
    lines.push('\t\treturn &OpError{Name: "Forbidden", Status: 403, Message: "forbidden"}');
    lines.push('\t}');
    lines.push('\treturn nil');
    lines.push('}');
  }
  lines.push(...goGuardSource(svc, svc.contract.filter((item): item is OpNode => item.kind === 'op'), guardsOn));
  for (const op of ops) {
    lines.push('');
    lines.push('func ' + handlerName(op.name) + '(w http.ResponseWriter, r *http.Request) {');
    const authz = authzByOp.get(op.name);
    if (hasIdentity) {
      lines.push('\tactor := arcodio.ActorFromRequest(r)');
      if (authz && (authz.auth || authz.roles.length > 0 || authz.owner)) {
        const needsActor = authz.auth || authz.owner !== null;
        const roles = authz.roles.length > 0 ? '[]string{' + authz.roles.map(goString).join(', ') + '}' : 'nil';
        lines.push('\tif err := authorize(actor, ' + (needsActor ? 'true' : 'false') + ', ' + roles + '); err != nil {');
        lines.push('\t\tfail(w, err)');
        lines.push('\t\treturn');
        lines.push('\t}');
      }
    }
    lines.push('\tin, err := input(w, r, ' + kindsLiteral(op) + ', ' + namesLiteral(op, svc) + ', ' + requiredLiteral(op) + ', ' + strictLiteral(op) + ', ' + defaultsLiteral(op) + ', bodyLimits[' + goString(op.name) + '])');
    lines.push('\tif err != nil {');
    lines.push('\t\tfail(w, err)');
    lines.push('\t\treturn');
    lines.push('\t}');
    if (hasIdentity && authz && authz.owner) {
      lines.push('\tif err := authorizeOwner(arc, actor, in, ' + goString(authz.owner) + '); err != nil {');
      lines.push('\t\tfail(w, err)');
      lines.push('\t\treturn');
      lines.push('\t}');
    }
    // B392: the request snapshot rides on a per-request copy of the facade,
    // as message ids do for jobs, so a body reads io.Request() without a
    // shared mutable field between concurrent requests.
    lines.push('\tif err := preGuard(' + goString(op.name) + ', in, arc); err != nil {');
    lines.push('\t\tfail(w, err)');
    lines.push('\t\treturn');
    lines.push('\t}');
    const isWildcard = op.route!.path.endsWith('/*');
    lines.push('\treqArc := arc.WithRequest(requestInfo(r, ' + (isWildcard ? 'true' : 'false') + '))');
    // B392: a transactional op runs on a facade pinning one connection with
    // BEGIN..COMMIT; an error rolls back before the handler answers. The
    // shared facade is untouched, so concurrent requests stay independent.
    // An effects-only op that writes and publishes gets the same wrapper on
    // the sql+queue outbox, as Node's outboxOps does.
    const inTx = op.transactional || outboxOps.has(op.name);
    if (inTx) {
      lines.push('\ttxArc, txErr := arcodio.BeginTx(reqArc)');
      lines.push('\tif txErr != nil {');
      lines.push('\t\tfail(w, txErr)');
      lines.push('\t\treturn');
      lines.push('\t}');
    }
    lines.push('\tout, err := op' + pascal(op.name) + '(' + (inTx ? 'txArc' : 'reqArc') + ', in, ' + (hasIdentity ? 'actor' : 'nil') + ')');
    lines.push('\tif err != nil {');
    if (inTx) lines.push('\t\tarcodio.RollbackTx(txArc)');
    lines.push('\t\tfail(w, err)');
    lines.push('\t\treturn');
    lines.push('\t}');
    if (inTx) {
      lines.push('\tif err := arcodio.CommitTx(txArc); err != nil {');
      lines.push('\t\tfail(w, err)');
      lines.push('\t\treturn');
      lines.push('\t}');
    }
    lines.push('\tif err := postGuard(' + goString(op.name) + ', in, out, arc); err != nil {');
    lines.push('\t\tfail(w, err)');
    lines.push('\t\treturn');
    lines.push('\t}');
    const named = outcomesByOp.get(op.name);
    if (relayOps.has(op.name)) {
      lines.push('\tcode, ok := relayStatus(out)');
      lines.push('\tif !ok {');
      lines.push('\t\tfail(w, &OpError{Name: "Internal", Status: 500, Message: "relay operation ' + op.name + ' answered no status"})');
      lines.push('\t\treturn');
      lines.push('\t}');
      lines.push('\twriteJSON(w, code, out)');
    } else if (named) {
      lines.push('\tcode, body, unknown := successOutcome(out, ' + named.fallback + ', ' + named.table + ')');
      lines.push('\tif unknown != "" {');
      lines.push('\t\tfail(w, errors.New("operation ' + op.name + ' answered outcome " + unknown + ", but the contract declares ' + named.declared + '"))');
      lines.push('\t\treturn');
      lines.push('\t}');
      lines.push('\twriteJSON(w, code, body)');
    } else {
      lines.push('\twriteJSON(w, ' + statusLiteral(op, svc) + ', out)');
    }
    lines.push('}');
  }
  lines.push('');
  lines.push('// overBound answers a body past the route ceiling the way the Node runtime');
  lines.push('// does: a bare Invalid without a declared bytes parameter, else the name and');
  lines.push('// the byte count the contract publishes (B309).');
  lines.push('func overBound(limit bodyLimit) error {');
  lines.push('\tif limit.Name == "" {');
  lines.push('\t\treturn &OpError{Name: "Invalid", Status: 400}');
  lines.push('\t}');
  lines.push('\treturn &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at most " + strconv.FormatInt(limit.Max, 10) + " bytes"}');
  lines.push('}');
  lines.push('');
  lines.push('// isJSONBody mirrors the Node runtime: only a JSON media type is a body of');
  lines.push('// named parameters; any other type can fill the one missing parameter (B310).');
  lines.push('func isJSONBody(r *http.Request) bool {');
  lines.push('	raw := r.Header.Get("Content-Type")');
  lines.push('	mediaType, _, err := mime.ParseMediaType(raw)');
  lines.push('	// B330: a parameter without a value ("application/json; charset") is');
  lines.push('	// a parse error for mime.ParseMediaType, but a malformed parameter never');
  lines.push('	// changes the media type: the token before the first semicolon is the');
  lines.push('	// type, the way the Node and Python kits read the field.');
  lines.push('	if err != nil {');
  lines.push('		mediaType = strings.ToLower(strings.TrimSpace(strings.SplitN(raw, ";", 2)[0]))');
  lines.push('	}');
  lines.push('	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")');
  lines.push('}');
  lines.push('');
  lines.push('// B356: queryForm reads the query string the way Node\'s URLSearchParams and');
  lines.push('// Python\'s parse_qs do: \'+\' is a space, a valid %XX escape is decoded, and a');
  lines.push('// malformed escape stays literal. net/url drops the whole pair on a bad');
  lines.push('// escape, so Go saw a null parameter where the other kits saw the text.');
  lines.push('func queryForm(raw string) map[string][]string {');
  lines.push('	// B358: a fragment is not part of the query. net/http keeps the');
  lines.push('	// target after # inside RawQuery, while URLSearchParams and urlparse');
  lines.push('	// drop it; cutting here gives all three kits the same text.');
  lines.push('	if at := strings.IndexByte(raw, \'#\'); at >= 0 {');
  lines.push('		raw = raw[:at]');
  lines.push('	}');
  lines.push('	out := map[string][]string{}');
  lines.push('	for _, pair := range strings.Split(raw, "&") {');
  lines.push('		if pair == "" {');
  lines.push('			continue');
  lines.push('		}');
  lines.push('		name, value, _ := strings.Cut(pair, "=")');
  lines.push('		name = lenientUnescape(name)');
  lines.push('		value = lenientUnescape(value)');
  lines.push('		out[name] = append(out[name], value)');
  lines.push('	}');
  lines.push('	return out');
  lines.push('}');
  lines.push('');
  lines.push('func lenientUnescape(s string) string {');
  lines.push('	if !strings.ContainsAny(s, "%+") {');
  lines.push('		return s');
  lines.push('	}');
  lines.push('	var b strings.Builder');
  lines.push('	for i := 0; i < len(s); i++ {');
  lines.push('		c := s[i]');
  lines.push('		if c == \'+\' {');
  lines.push('			b.WriteByte(\' \')');
  lines.push('		} else if c == \'%\' && i+2 < len(s) && isHexDigit(s[i+1]) && isHexDigit(s[i+2]) {');
  lines.push('			b.WriteByte(hexValue(s[i+1])<<4 | hexValue(s[i+2]))');
  lines.push('			i += 2');
  lines.push('		} else {');
  lines.push('			b.WriteByte(c)');
  lines.push('		}');
  lines.push('	}');
  lines.push('	return b.String()');
  lines.push('}');
  lines.push('');
  lines.push('func isHexDigit(c byte) bool {');
  lines.push('	return (c >= \'0\' && c <= \'9\') || (c >= \'a\' && c <= \'f\') || (c >= \'A\' && c <= \'F\')');
  lines.push('}');
  lines.push('');
  lines.push('func hexValue(c byte) byte {');
  lines.push('	switch {');
  lines.push('	case c >= \'0\' && c <= \'9\':');
  lines.push('		return c - \'0\'');
  lines.push('	case c >= \'a\' && c <= \'f\':');
  lines.push('		return c - \'a\' + 10');
  lines.push('	default:');
  lines.push('		return c - \'A\' + 10');
  lines.push('	}');
  lines.push('}');
  lines.push('');
  lines.push('// requestInfo builds the snapshot an operation body reads through');
  lines.push('// io.Request(): method, escaped path, wildcard suffix, query and headers.');
  lines.push('// Query keeps the last value of a repeated key (URLSearchParams) and header');
  lines.push('// names are lowercase, as Node request() carries them. A wildcard route');
  lines.push('// passes wildcard true so Suffix is the remainder after the prefix.');
  lines.push('func requestInfo(r *http.Request, wildcard bool) *arcodio.RequestInfo {');
  lines.push('\tquery := map[string]string{}');
  lines.push('\tfor name, values := range queryForm(r.URL.RawQuery) {');
  lines.push('\t\tif len(values) > 0 {');
  lines.push('\t\t\tquery[name] = values[len(values)-1]');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\theaders := map[string]string{}');
  lines.push('\tfor name, values := range r.Header {');
  lines.push('\t\theaders[strings.ToLower(name)] = strings.Join(values, ", ")');
  lines.push('\t}');
  lines.push('\tif r.Host != "" {');
  lines.push('\t\theaders["host"] = r.Host');
  lines.push('\t}');
  lines.push('\tpath := r.URL.EscapedPath()');
  lines.push('\tif path == "" {');
  lines.push('\t\tpath = "/"');
  lines.push('\t}');
  lines.push('\tsuffix := ""');
  lines.push('\tif wildcard {');
  lines.push('\t\trest := strings.TrimRight(r.PathValue("arcodRest"), "/")');
  lines.push('\t\tsuffix = "/" + rest');
  lines.push('\t}');
  lines.push('\treturn &arcodio.RequestInfo{Method: r.Method, Path: path, Suffix: suffix, Query: query, Headers: headers}');
  lines.push('}');
  lines.push('');
  lines.push('// input reads the path captures, the query string and the JSON body into');
  lines.push('// one map, then coerces the scalars a URL carries as text.');
  lines.push('func input(w http.ResponseWriter, r *http.Request, kinds map[string]string, names, required, strict []string, defaults map[string]any, limit bodyLimit) (map[string]any, error) {');
  lines.push('\tquery := queryForm(r.URL.RawQuery)');
  lines.push('\tin := map[string]any{}');
  lines.push('\tfromURL := map[string]bool{}');
  lines.push('\tfor _, name := range names {');
  lines.push('\t\tif value := r.PathValue(name); value != "" {');
  lines.push('\t\t\tin[name] = value');
  lines.push('\t\t\tfromURL[name] = true');
  lines.push('\t\t}');
  // B365: repeated query keys take the first value, as URLSearchParams.get
  // does in Node (Go and Python used to take the last).
  lines.push('\t\tif values, ok := query[name]; ok && len(values) > 0 {');
  lines.push('\t\t\tin[name] = values[0]');
  lines.push('\t\t\tfromURL[name] = true');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tmissing := []string{}');
  lines.push('\tfor _, name := range names {')
  lines.push('\t\tif _, ok := in[name]; !ok {')
  lines.push('\t\t\tmissing = append(missing, name)')
  lines.push('\t\t}')
  lines.push('\t}')
  lines.push('\tsawBody := false');
  lines.push('\tif r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch {');
  lines.push('\t\t// B309: the operation ceiling is its declared bytes bound or the 64 KiB');
  lines.push('\t\t// default; Content-Length is refused before the read, MaxBytesReader');
  lines.push('\t\t// catches a chunked body that lied about its size.');
  lines.push('\t\tceiling := int64(64 * 1024)');
  lines.push('\t\tif limit.Max > 0 {');
  lines.push('\t\t\tceiling = limit.Max');
  lines.push('\t\t}');
  lines.push('\t\tif r.ContentLength > ceiling+4096 {');
  lines.push('\t\t\treturn nil, overBound(limit)');
  lines.push('\t\t}');
  lines.push('\t\tr.Body = http.MaxBytesReader(w, r.Body, ceiling+4096)');
  lines.push('\t\t// B310: the body is read once, then judged by its media type. A JSON');
  lines.push('\t\t// body is an object of named parameters; anything else fills the one');
  lines.push('\t\t// parameter the URL did not carry, as the Node runtime reads a file.');
  lines.push('\t\traw, readErr := io.ReadAll(r.Body)');
  lines.push('\t\tvar tooLarge *http.MaxBytesError');
  lines.push('\t\tif readErr != nil && errors.As(readErr, &tooLarge) {');
  lines.push('\t\t\treturn nil, overBound(limit)');
  lines.push('\t\t}');
  lines.push('\t\tif readErr != nil {');
  lines.push('\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}');
  lines.push('\t\t}');
  lines.push('\t\tif len(raw) > 0 {');
  lines.push('\t\t\tsawBody = true');
  lines.push('\t\t}');
  lines.push('\t\tif isJSONBody(r) {');
  lines.push('\t\t\tvar body map[string]any');
  lines.push('\t\t\tdecodeErr := json.Unmarshal(raw, &body)');
  lines.push('\t\t\tif decodeErr != nil && len(raw) > 0 {');
  lines.push('\t\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}');
  lines.push('\t\t\t}');
  lines.push('\t\t\t// B376: unmarshalling null into a map leaves it nil without an error,');
  lines.push('\t\t\t// so a JSON null body was read as an empty object and answered 201');
  lines.push('\t\t\t// while Node and Python refuse anything but an object.');
  lines.push('\t\t\tif body == nil && len(raw) > 0 {');
  lines.push('\t\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: "invalid JSON body"}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tfor name, value := range body {');
  lines.push('\t\t\t\tif _, taken := in[name]; !taken {');
  lines.push('\t\t\t\t\tin[name] = value');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t} else if len(raw) > 0 {');
  lines.push('\t\t\tif len(missing) != 1 {');
  lines.push('\t\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tin[missing[0]] = string(raw)');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tif err := coerce(in, kinds, fromURL); err != nil {');
  lines.push('\t\treturn nil, err');
  lines.push('\t}');
  lines.push('\t// B309: the value the contract sized is measured after parsing, so a');
  lines.push('\t// 178 KiB JSON string passes a bytes(max: 1mb) route, and an empty body');
  lines.push('\t// names the minimum instead of an absent field.');
  lines.push('\tif limit.Name != "" && !fromURL[limit.Name] {');
  lines.push('\t\traw, present := in[limit.Name]');
  lines.push('\t\t// B311: an empty body names the minimum only when the route declares');
  lines.push('\t\t// one; bytes(max:) without min is a missing parameter, as in Node.');
  lines.push('\t\tif !present && !sawBody && limit.Min > 0 {');
  lines.push('\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at least " + strconv.FormatInt(limit.Min, 10) + " bytes"}');
  lines.push('\t\t}');
  lines.push('\t\tif text, isText := raw.(string); isText {');
  lines.push('\t\t\tif int64(len(text)) < limit.Min {');
  lines.push('\t\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: limit.Name + " must be at least " + strconv.FormatInt(limit.Min, 10) + " bytes"}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif int64(len(text)) > limit.Max {');
  lines.push('\t\t\t\treturn nil, overBound(limit)');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tfor _, name := range required {');
  lines.push('\t\tif _, ok := in[name]; !ok {');
  lines.push('\t\t\treturn nil, &OpError{Name: "Invalid", Status: 400, Message: "missing parameter " + name}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\t// A declared default fills only an omitted parameter, and a non-? one');
  lines.push('\t// is not null even when the caller writes it (B171).');
  lines.push('\tfor name, fallback := range defaults {');
  lines.push('\t\tif _, taken := in[name]; !taken {');
  lines.push('\t\t\tin[name] = fallback');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tfor _, name := range strict {');
  lines.push('\t\tif value, ok := in[name]; ok && value == nil {');
  lines.push('\t\t\treturn nil, &OpError{Name: \"Invalid\", Status: 400, Message: \"parameter \" + name + \" must not be null\"}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\treturn in, nil');
  lines.push('}');
  lines.push('');
  lines.push('func coerce(in map[string]any, kinds map[string]string, fromURL map[string]bool) error {');
  lines.push('\tfor name, kind := range kinds {');
  lines.push('\t\traw, ok := in[name]');
  lines.push('\t\tif !ok || raw == nil {');
  lines.push('\t\t\tcontinue');
  lines.push('\t\t}');
  lines.push('\t\t// A URL carries text, so its "3" is the int 3. A JSON body is');
  lines.push('\t\t// already typed: a string there is wrong for an int and 3.7 is not');
  lines.push('\t\t// 3, exactly as the Node runtime validates the body (B232).');
  lines.push('\t\tif !fromURL[name] {');
  lines.push('\t\t\tswitch kind {');
  lines.push('\t\t\tcase "int":');
  lines.push('\t\t\t\tnumber, isNumber := raw.(float64)');
  lines.push('\t\t\t\tif !isNumber || number != float64(int64(number)) {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be an integer"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tin[name] = int64(number)');
  lines.push('\t\t\tcase "number", "decimal", "float":');
  lines.push('\t\t\t\tif _, isNumber := raw.(float64); !isNumber {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be a number"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\tcase "bool":');
  lines.push('\t\t\t\tif _, isBool := raw.(bool); !isBool {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be a bool"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tcontinue');
  lines.push('\t\t}');
  lines.push('\t\tswitch kind {');
  lines.push('\t\tcase "int":');
  lines.push('\t\t\tswitch value := raw.(type) {');
  lines.push('\t\t\tcase float64:');
  lines.push('\t\t\t\tin[name] = int64(value)');
  lines.push('\t\t\tcase string:');
  lines.push('\t\t\t\tparsed, err := strconv.ParseInt(value, 10, 64)');
  lines.push('\t\t\t\tif err != nil {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be an int"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tin[name] = parsed');
  lines.push('\t\t\t}');
  lines.push('\t\tcase "number", "decimal", "float":');
  lines.push('\t\t\tswitch value := raw.(type) {');
  lines.push('\t\t\tcase string:');
  lines.push('\t\t\t\tparsed, err := strconv.ParseFloat(value, 64)');
  lines.push('\t\t\t\tif err != nil {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be a number"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tin[name] = parsed');
  lines.push('\t\t\t}');
  lines.push('\t\tcase "bool":');
  lines.push('\t\t\tswitch value := raw.(type) {');
  lines.push('\t\t\tcase string:');
  lines.push('\t\t\t\tparsed, err := strconv.ParseBool(value)');
  lines.push('\t\t\t\tif err != nil {');
  lines.push('\t\t\t\t\treturn &OpError{Name: "Invalid", Status: 400, Message: name + " must be a bool"}');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tin[name] = parsed');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\treturn nil');
  lines.push('}');
  lines.push('');
  lines.push('// fail answers a declared error by its status and name; anything else is');
  lines.push('// Internal, exactly as the Node runtime treats an undeclared error.');
  lines.push('func fail(w http.ResponseWriter, err error) {');
  lines.push('\tvar declared *OpError');
  lines.push('\tif errors.As(err, &declared) {');
  lines.push('\t\twriteJSON(w, declared.Status, map[string]any{"error": declared.Name, "message": declared.Message})');
  lines.push('\t\treturn');
  lines.push('\t}');
  if (goVectorBound(svc)) {
    lines.push('\tvar vectorErr *arcodio.VectorError');
    lines.push('\tif errors.As(err, &vectorErr) {');
    lines.push('\t\tswitch vectorErr.Kind {');
    lines.push('\t\tcase "Invalid":');
    lines.push('\t\t\twriteJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid", "message": vectorErr.Message})');
    lines.push('\t\t\treturn');
    lines.push('\t\tcase "Unavailable":');
    lines.push('\t\t\twriteJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "Unavailable", "message": vectorErr.Message})');
    lines.push('\t\t\treturn');
    lines.push('\t\t}');
    lines.push('\t}');
  }
  if (goMailBound(svc)) {
    lines.push('\tvar mailErr *arcodio.MailError');
    lines.push('\tif errors.As(err, &mailErr) {');
    lines.push('\t\tswitch mailErr.Kind {');
    lines.push('\t\tcase "Invalid":');
    lines.push('\t\t\twriteJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid", "message": mailErr.Message})');
    lines.push('\t\t\treturn');
    lines.push('\t\tcase "Unavailable":');
    lines.push('\t\t\twriteJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "Unavailable", "message": mailErr.Message})');
    lines.push('\t\t\treturn');
    lines.push('\t\t}');
    lines.push('\t}');
  }
  lines.push('\tlog.Printf("internal error: %v", err)');
  lines.push('\twriteJSON(w, http.StatusInternalServerError, map[string]any{"error": "Internal"})');
  lines.push('}');
  lines.push('');
  lines.push('func writeJSON(w http.ResponseWriter, status int, body any) {');
  lines.push('\tw.Header().Set("Content-Type", "application/json")');
  lines.push('\tw.WriteHeader(status)');
  lines.push('\tif body == nil {');
  lines.push('\t\treturn');
  lines.push('\t}');
  lines.push('\tif err := json.NewEncoder(w).Encode(body); err != nil {');
  lines.push('\t\tlog.Printf("write response: %v", err)');
  lines.push('\t}');
  lines.push('}');
  lines.push('');
  // B333: CONNECT names an authority, not a path. net/http handed it to the
  // mux, which answered 404 page not found in text/plain, while the Node kit
  // answered 400 Invalid and Python 501 with an HTML page. The authority-form
  // target is refused as an invalid target before the mux sees it.
  lines.push('// connectReject refuses the authority-form CONNECT target before the mux,');
  lines.push('// as the Node kit refuses an invalid request target (B333).');
  lines.push('func connectReject(next http.Handler) http.Handler {');
  lines.push('\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {');
  lines.push('\t\tif r.Method == http.MethodConnect {');
  lines.push('\t\t\twriteJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid", "message": "invalid request target"})');
  lines.push('\t\t\treturn');
  lines.push('\t\t}');
  lines.push('\t\tnext.ServeHTTP(w, r)');
  lines.push('\t})');
  lines.push('}');
  lines.push('// B357: ServeMux cleans a double slash with a 307 redirect to the collapsed');
  lines.push('// path; Node and Python match routes against the exact path and answer 404.');
  lines.push('// A request target with \'//\' in its path is no route here either.');
  lines.push('func exactPath(prefixes []string, next http.Handler) http.Handler {');
  lines.push('	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {');
  lines.push('		if strings.Contains(r.URL.Path, "//") {');
  lines.push('			writeJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "no such route"})');
  lines.push('			return');
  lines.push('		}');
  // B392: a wildcard route accepts a trailing slash in its subtree (Node's
  // segment walk and Python's regex both do); an exact route still refuses it.
  lines.push('		if len(r.URL.Path) > 1 && strings.HasSuffix(r.URL.Path, "/") {');
  lines.push('			allowed := false');
  lines.push('			for _, prefix := range prefixes {');
  lines.push('				if prefix == "" || r.URL.Path == prefix || strings.HasPrefix(r.URL.Path, prefix+"/") {');
  lines.push('					allowed = true');
  lines.push('					break');
  lines.push('				}');
  lines.push('			}');
  lines.push('			if !allowed {');
  lines.push('				writeJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "no such route"})');
  lines.push('				return');
  lines.push('			}');
  lines.push('		}');
  lines.push('		next.ServeHTTP(w, r)');
  lines.push('	})');
  lines.push('}');
  lines.push('// B368: WHATWG URL removes dot segments from the path, including the');
  lines.push('// percent-encoded spellings (%2e), before routing. net/http handed');
  lines.push('// /v1/../v1/echo to ServeMux, which answered a 307 redirect, while Node');
  lines.push('// routed the cleaned path and Python answered 404. The path is cleaned');
  lines.push('// on the escaped form so an encoded slash stays one segment.');
  lines.push('func normalizePath(next http.Handler) http.Handler {');
  lines.push('\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {');
  lines.push('\t\tescaped := r.URL.EscapedPath()');
  lines.push('\t\tif escaped == "" {');
  lines.push('\t\t\tescaped = "/"');
  lines.push('\t\t}');
  lines.push('\t\turi := r.RequestURI');
  lines.push('\t\tif strings.HasPrefix(uri, "/") {');
  lines.push('\t\t\traw := uri');
  lines.push('\t\t\tif i := strings.IndexAny(raw, "?#"); i >= 0 {');
  lines.push('\t\t\t\traw = raw[:i]');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif strings.Contains(raw, string(rune(92))) {');
  lines.push('\t\t\t\tescaped = raw');
  lines.push('\t\t\t}');
  lines.push('\t\t} else if i := strings.Index(uri, "://"); i > 0 {');
  // B374: WHATWG URL treats a backslash in an absolute-form path as a separator.
  lines.push('\t\t\trest := uri[i+3:]');
  lines.push('\t\t\tif slash := strings.IndexByte(rest, \'/\'); slash >= 0 {');
  lines.push('\t\t\t\traw := rest[slash:]');
  lines.push('\t\t\t\tif j := strings.IndexAny(raw, "?#"); j >= 0 {');
  lines.push('\t\t\t\t\traw = raw[:j]');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tif strings.Contains(raw, string(rune(92))) {');
  lines.push('\t\t\t\t\tescaped = raw');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t\tcleaned := cleanEscapedPath(escaped)');
  lines.push('\t\t// B370: an absolute target without a path has an empty path, which');
  lines.push('\t\t// the mux answers with a slash redirect instead of the Node 404.');
  lines.push('\t\tif cleaned != r.URL.EscapedPath() || r.URL.Path == "" {');
  lines.push('\t\t\tif decoded, err := url.PathUnescape(cleaned); err == nil {');
  lines.push('\t\t\t\tu := *r.URL');
  lines.push('\t\t\t\tu.Path = decoded');
  lines.push('\t\t\t\tu.RawPath = cleaned');
  lines.push('\t\t\t\tr.URL = &u');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t\tnext.ServeHTTP(&jsonNotFound{ResponseWriter: w}, r)');
  lines.push('\t})');
  lines.push('}');
  lines.push('// B370: WHATWG URL keeps percent-encoding in the pathname and the Node');
  lines.push('// and Python routers match route literals verbatim, while net/http');
  lines.push('// unescapes each segment and matched /v1/%65cho to /v1/echo. A route');
  lines.push('// with a wildcard still takes an encoded segment (a path parameter);');
  lines.push('// an encoded literal segment matches no escaped pattern and is 404.');
  lines.push('func encodedRouteGuard(patterns []string, next http.Handler) http.Handler {');
  lines.push('\treturn http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {');
  lines.push('\t\tescaped := r.URL.EscapedPath()');
  lines.push('\t\tif !strings.Contains(escaped, "%") {');
  lines.push('\t\t\tnext.ServeHTTP(w, r)');
  lines.push('\t\t\treturn');
  lines.push('\t\t}');
  lines.push('\t\tsegments := strings.Split(escaped, "/")');
  lines.push('\t\tfor _, pattern := range patterns {');
  lines.push('\t\t\twildcard := strings.HasSuffix(pattern, "/*")');
  lines.push('\t\t\tbase := pattern');
  lines.push('\t\t\tif wildcard {');
  lines.push('\t\t\t\tbase = strings.TrimSuffix(pattern, "/*")');
  lines.push('\t\t\t}');
  lines.push('\t\t\tparts := strings.Split(base, "/")');
  lines.push('\t\t\tif wildcard && len(segments) < len(parts) {');
  lines.push('\t\t\t\tcontinue');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif !wildcard && len(parts) != len(segments) {');
  lines.push('\t\t\t\tcontinue');
  lines.push('\t\t\t}');
  lines.push('\t\t\tmatched := true');
  lines.push('\t\t\tfor i := range parts {');
  lines.push('\t\t\t\tif strings.HasPrefix(parts[i], ":") {');
  lines.push('\t\t\t\t\tcontinue');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t\tif parts[i] != segments[i] {');
  lines.push('\t\t\t\t\tmatched = false');
  lines.push('\t\t\t\t\tbreak');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif matched {');
  lines.push('\t\t\t\tnext.ServeHTTP(w, r)');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t\twriteJSON(w, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "not found"})');
  lines.push('\t})');
  lines.push('}');
  lines.push('');
  lines.push('// cleanEscapedPath treats backslash as a separator (WHATWG special URLs)');
  lines.push('// and drops . and .. segments, recognizing %2e as a dot.');
  lines.push('func cleanEscapedPath(p string) string {');
  lines.push('\tp = strings.ReplaceAll(p, string(rune(92)), "/")');
  lines.push('\tif !strings.HasPrefix(p, "/") {');
  lines.push('\t\treturn p');
  lines.push('\t}');
  lines.push('\tsegments := strings.Split(p[1:], "/")');
  lines.push('\tout := make([]string, 0, len(segments))');
  lines.push('\ttrailing := false');
  lines.push('\tfor i, segment := range segments {');
  lines.push('\t\tlast := i == len(segments)-1');
  lines.push('\t\tswitch strings.ToLower(segment) {');
  lines.push('\t\tcase ".", "%2e":');
  lines.push('\t\t\tif last {');
  lines.push('\t\t\t\ttrailing = true');
  lines.push('\t\t\t}');
  lines.push('\t\t\tcontinue');
  lines.push('\t\tcase "..", ".%2e", "%2e.", "%2e%2e":');
  lines.push('\t\t\tif len(out) > 0 {');
  lines.push('\t\t\t\tout = out[:len(out)-1]');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif last {');
  lines.push('\t\t\t\ttrailing = true');
  lines.push('\t\t\t}');
  lines.push('\t\t\tcontinue');
  lines.push('\t\t}');
  lines.push('\t\tout = append(out, segment)');
  lines.push('\t}');
  lines.push('\tresult := "/" + strings.Join(out, "/")');
  lines.push('\tif trailing && !strings.HasSuffix(result, "/") {');
  lines.push('\t\tresult += "/"');
  lines.push('\t}');
  lines.push('\treturn result');
  lines.push('}');
  lines.push('');
  lines.push('// jsonNotFound answers net/http\'s plain-text unmatched-route 404 in the');
  lines.push('// JSON shape Node and Python use. A plain 404 from a handler is the mux');
  lines.push('// default; every declared error is already application/json.');
  lines.push('type jsonNotFound struct {');
  lines.push('\thttp.ResponseWriter');
  lines.push('\treplaced bool');
  lines.push('}');
  lines.push('');
  lines.push('func (w *jsonNotFound) WriteHeader(code int) {');
  lines.push('\tif code == http.StatusNotFound && strings.HasPrefix(w.Header().Get("Content-Type"), "text/plain") {');
  lines.push('\t\tw.replaced = true');
  lines.push('\t\twriteJSON(w.ResponseWriter, http.StatusNotFound, map[string]any{"error": "NotFound", "message": "not found"})');
  lines.push('\t\treturn');
  lines.push('\t}');
  lines.push('\tw.ResponseWriter.WriteHeader(code)');
  lines.push('}');
  lines.push('');
  lines.push('func (w *jsonNotFound) Write(b []byte) (int, error) {');
  lines.push('\tif w.replaced {');
  lines.push('\t\treturn len(b), nil');
  lines.push('\t}');
  lines.push('\treturn w.ResponseWriter.Write(b)');
  lines.push('}');
  if (hasStream) {
    // B392: the websocket handler hijacks the connection; the 404 wrapper
    // embeds the ResponseWriter interface, so it has to forward Hijack.
    lines.push('func (w *jsonNotFound) Hijack() (net.Conn, *bufio.ReadWriter, error) {');
    lines.push('\th, ok := w.ResponseWriter.(http.Hijacker)');
    lines.push('\tif !ok {');
    lines.push('\t\treturn nil, nil, errors.New("hijack unsupported")');
    lines.push('\t}');
    lines.push('\treturn h.Hijack()');
    lines.push('}');
  }
  lines.push('// B359: net/http unfolds an obs-fold header line ("X: a\\r\\n b" becomes "a b")');
  lines.push('// and serves the request, while llhttp and the Python kit answer 400. A');
  lines.push('// listener wrapper checks each request head on the raw stream before net/http');
  lines.push('// parses it and refuses a folded line with the invalid header line answer.');
  lines.push('type headerGuard struct{ net.Listener }');
  lines.push('');
  lines.push('func (l headerGuard) Accept() (net.Conn, error) {');
  lines.push('\tc, err := l.Listener.Accept()');
  lines.push('\tif err != nil {');
  lines.push('\t\treturn nil, err');
  lines.push('\t}');
  lines.push('\treturn &guardedConn{Conn: c}, nil');
  lines.push('}');
  lines.push('');
  lines.push('// guardedConn tracks the request framing on the byte stream so the next');
  lines.push('// head is checked where the previous body ended, keep-alive included.');
  lines.push('type guardedConn struct {');
  lines.push('\tnet.Conn');
  lines.push('\tin   []byte');
  lines.push('\tout  []byte');
  lines.push('\tmode byte');
  lines.push('\tleft int64');
  lines.push('\tdead bool');
  lines.push('}');
  lines.push('');
  lines.push('func (c *guardedConn) Read(p []byte) (int, error) {');
  lines.push('\tfor len(c.out) == 0 {');
  lines.push('\t\tif c.dead {');
  lines.push('\t\t\treturn 0, io.EOF');
  lines.push('\t\t}');
  lines.push('\t\ttmp := make([]byte, 4096)');
  lines.push('\t\tn, err := c.Conn.Read(tmp)');
  lines.push('\t\tif n > 0 {');
  lines.push('\t\t\tc.in = append(c.in, tmp[:n]...)');
  lines.push('\t\t\tc.advance()');
  lines.push('\t\t\tif c.dead {');
  lines.push('\t\t\t\treturn 0, io.EOF');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t\tif err != nil {');
  lines.push('\t\t\tif len(c.out) > 0 {');
  lines.push('\t\t\t\tbreak');
  lines.push('\t\t\t}');
  lines.push('\t\t\treturn 0, err');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tn := copy(p, c.out)');
  lines.push('\tc.out = c.out[n:]');
  lines.push('\treturn n, nil');
  lines.push('}');
  lines.push('');
  lines.push('func (c *guardedConn) reject() {');
  lines.push('\tbody := "{\\"error\\":\\"Invalid\\",\\"message\\":\\"invalid header line\\"}"');
  lines.push('\tresp := "HTTP/1.1 400 Bad Request\\r\\nContent-Type: application/json\\r\\nContent-Length: " +');
  lines.push('\t\tstrconv.Itoa(len(body)) + "\\r\\nConnection: close\\r\\n\\r\\n" + body');
  lines.push('\tc.Conn.Write([]byte(resp))');
  lines.push('\tif tcp, ok := c.Conn.(*net.TCPConn); ok {');
  lines.push('\t\ttcp.CloseWrite()');
  lines.push('\t}');
  lines.push('\tc.dead = true');
  lines.push('}');
  lines.push('');
  lines.push('func (c *guardedConn) advance() {');
  lines.push('\tfor !c.dead {');
  lines.push('\t\tswitch c.mode {');
  lines.push('\t\tcase 0:');
  // B361: llhttp ignores empty CRLF lines before the request line (RFC 7230
  // 3.5); net/http rejects the request. Drop them before the head is framed.
  lines.push('\t\t\tfor bytes.HasPrefix(c.in, []byte("\\r\\n")) {');
  lines.push('\t\t\t\tc.in = c.in[2:]');
  lines.push('\t\t\t}');
  // B363: a head framed with bare LF never contains CRLFCRLF, so the guard
  // waited forever where llhttp and Python answer 400. An LF-only empty line
  // before the CRLF head end is refused the same way.
  lines.push('\t\t\tif lf := bytes.Index(c.in, []byte("\\n\\n")); lf >= 0 {');
  lines.push('\t\t\t\tif crlf := bytes.Index(c.in, []byte("\\r\\n\\r\\n")); crlf < 0 || lf < crlf {');
  lines.push('\t\t\t\t\tc.reject()');
  lines.push('\t\t\t\t\treturn');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t\ti := bytes.Index(c.in, []byte("\\r\\n\\r\\n"))');
  lines.push('\t\t\tif i < 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\thead := c.in[:i+4]');
  lines.push('\t\t\tc.in = c.in[i+4:]');
  lines.push('\t\t\tif !validHead(head) {');
  lines.push('\t\t\t\tc.reject()');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  // B387: net/http ignores Transfer-Encoding on HTTP/1.0 requests while
  // llhttp (Node) and the Python kit decode a chunked body there. Forward a
  // chunked HTTP/1.0 head as HTTP/1.1 so net/http frames the body the same way.
  lines.push('\t\t\tupgraded := head');
  lines.push('\t\t\tif nl := bytes.IndexByte(head, \'\\n\'); nl > 0 && bytes.HasSuffix(head[:nl], []byte(" HTTP/1.0\\r")) {');
  lines.push('\t\t\t\tvar probe int64');
  lines.push('\t\t\t\tif headBodyMode(head, &probe) == 2 {');
  lines.push('\t\t\t\t\tupgraded = append([]byte(nil), head...)');
  lines.push('\t\t\t\t\tcopy(upgraded[nl-9:nl-1], []byte("HTTP/1.1"))');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t\tc.out = append(c.out, upgraded...)');
  lines.push('\t\t\tc.left = 0');
  lines.push('\t\t\tc.mode = headBodyMode(head, &c.left)');
  lines.push('\t\tcase 1:');
  lines.push('\t\t\tif len(c.in) == 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\ttake := len(c.in)');
  lines.push('\t\t\tif int64(take) > c.left {');
  lines.push('\t\t\t\ttake = int(c.left)');
  lines.push('\t\t\t}');
  lines.push('\t\t\tc.out = append(c.out, c.in[:take]...)');
  lines.push('\t\t\tc.in = c.in[take:]');
  lines.push('\t\t\tc.left -= int64(take)');
  lines.push('\t\t\tif c.left == 0 {');
  lines.push('\t\t\t\tc.mode = 0');
  lines.push('\t\t\t}');
  lines.push('\t\tcase 2:');
  lines.push('\t\t\tj := bytes.Index(c.in, []byte("\\r\\n"))');
  lines.push('\t\t\tif j < 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\tline := string(c.in[:j])');
  lines.push('\t\t\tif semi := strings.IndexByte(line, \';\'); semi >= 0 {');
  lines.push('\t\t\t\tline = line[:semi]');
  lines.push('\t\t\t}');
  // B360: net/http trims a chunk-size line and accepts "d \\r\\n"; llhttp and
  // the Python kit take hex digits only. Check the raw line before forwarding.
  lines.push('\t\t\tc.out = append(c.out, c.in[:j+2]...)');
  lines.push('\t\t\tc.in = c.in[j+2:]');
  lines.push('\t\t\tif !isChunkSize(line) {');
  lines.push('\t\t\t\tc.reject()');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\tsize, err := strconv.ParseInt(line, 16, 64)');
  lines.push('\t\t\tif err != nil || size < 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif size == 0 {');
  lines.push('\t\t\t\tc.mode = 5');
  lines.push('\t\t\t} else {');
  lines.push('\t\t\t\tc.mode = 3');
  lines.push('\t\t\t\tc.left = size');
  lines.push('\t\t\t}');
  lines.push('\t\tcase 3:');
  lines.push('\t\t\tif len(c.in) == 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\ttake := len(c.in)');
  lines.push('\t\t\tif int64(take) > c.left {');
  lines.push('\t\t\t\ttake = int(c.left)');
  lines.push('\t\t\t}');
  lines.push('\t\t\tc.out = append(c.out, c.in[:take]...)');
  lines.push('\t\t\tc.in = c.in[take:]');
  lines.push('\t\t\tc.left -= int64(take)');
  lines.push('\t\t\tif c.left == 0 {');
  lines.push('\t\t\t\tc.mode = 4');
  lines.push('\t\t\t}');
  lines.push('\t\tcase 4:');
  lines.push('\t\t\tif len(c.in) < 2 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\tc.out = append(c.out, c.in[:2]...)');
  lines.push('\t\t\tc.in = c.in[2:]');
  lines.push('\t\t\tc.mode = 2');
  lines.push('\t\tcase 5:');
  lines.push('\t\t\tj := bytes.Index(c.in, []byte("\\r\\n"))');
  lines.push('\t\t\tif j < 0 {');
  lines.push('\t\t\t\treturn');
  lines.push('\t\t\t}');
  lines.push('\t\t\tline := c.in[:j]');
  lines.push('\t\t\tc.out = append(c.out, c.in[:j+2]...)');
  lines.push('\t\t\tc.in = c.in[j+2:]');
  lines.push('\t\t\tif len(line) == 0 {');
  lines.push('\t\t\t\tc.mode = 0');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('}');
  lines.push('');
  lines.push('// B360: a chunk-size line is hex digits only; a trailing space is refused.');
  lines.push('func isChunkSize(line string) bool {');
  lines.push('\tif line == \"\" {');
  lines.push('\t\treturn false');
  lines.push('\t}');
  lines.push('\tfor i := 0; i < len(line); i++ {');
  lines.push('\t\tch := line[i]');
  lines.push('\t\tif (ch < \'0\' || ch > \'9\') && (ch < \'a\' || ch > \'f\') && (ch < \'A\' || ch > \'F\') {');
  lines.push('\t\t\treturn false');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\treturn true');
  lines.push('}');
  lines.push('');
  lines.push('// B363: a method token is uppercase in llhttp; lowercase or a non-token');
  lines.push('// byte is refused before the router.');
  lines.push('func validMethod(method []byte) bool {');
  lines.push('\tif len(method) == 0 {');
  lines.push('\t\treturn false');
  lines.push('\t}');
  lines.push('\tfor _, ch := range method {');
  lines.push('\t\tif ch >= \'a\' && ch <= \'z\' {');
  lines.push('\t\t\treturn false');
  lines.push('\t\t}');
  lines.push('\t\tif !((ch >= \'A\' && ch <= \'Z\') || (ch >= \'0\' && ch <= \'9\') || strings.IndexByte("!#$%&\'*+-.^_`|~", ch) >= 0) {');
  lines.push('\t\t\treturn false');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\treturn true');
  lines.push('}');
  lines.push('');
  lines.push('// validHead refuses a folded header line and a bare CR in a header line,');
  lines.push('// as llhttp does; B363 also refuses an HTTP/1.x minor above 1 and a');
  lines.push('// lowercase or non-token method where net/http would have routed it.');
  lines.push('// B365: llhttp accepts only HTTP/0.9, 1.0, 1.1 and 2.0; any other');
  lines.push('// version syntax (HTTP/3.0, HTTP/9.9) is 400 before the handler, while');
  lines.push('// net/http answered 505, so the guard refuses it too.');
  lines.push('func validHead(head []byte) bool {');
  lines.push('\tlines := bytes.Split(head[:len(head)-4], []byte("\\r\\n"))');
  lines.push('\tif len(lines) > 0 {');
  lines.push('\t\tparts := bytes.SplitN(lines[0], []byte(" "), 3)');
  lines.push('\t\tif len(parts) == 3 {');
  lines.push('\t\t\tif !validMethod(parts[0]) {');
  lines.push('\t\t\t\treturn false');
  lines.push('\t\t\t}');
  lines.push('\t\t\tif v := parts[2]; len(v) == 8 && bytes.HasPrefix(v, []byte("HTTP/")) {');
  lines.push('\t\t\t\tif !bytes.Equal(v, []byte("HTTP/1.0")) && !bytes.Equal(v, []byte("HTTP/1.1")) && !bytes.Equal(v, []byte("HTTP/2.0")) {');
  lines.push('\t\t\t\t\treturn false');
  lines.push('\t\t\t\t}');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tfor _, line := range lines[1:] {');
  lines.push('\t\tif len(line) > 0 && (line[0] == \' \' || line[0] == \'\\t\') {');
  lines.push('\t\t\treturn false');
  lines.push('\t\t}');
  lines.push('\t\tif bytes.IndexByte(line, \'\\r\') >= 0 {');
  lines.push('\t\t\treturn false');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\treturn true');
  lines.push('}');
  lines.push('');
  lines.push('func headBodyMode(head []byte, left *int64) byte {');
  lines.push('\tlines := bytes.Split(head[:len(head)-4], []byte("\\r\\n"))');
  lines.push('\tchunked := false');
  lines.push('\tfor _, raw := range lines[1:] {');
  lines.push('\t\tcolon := bytes.IndexByte(raw, \':\')');
  lines.push('\t\tif colon < 0 {');
  lines.push('\t\t\tcontinue');
  lines.push('\t\t}');
  lines.push('\t\tname := strings.ToLower(strings.TrimSpace(string(raw[:colon])))');
  lines.push('\t\tvalue := strings.TrimSpace(string(raw[colon+1:]))');
  lines.push('\t\tif name == "transfer-encoding" && strings.Contains(strings.ToLower(value), "chunked") {');
  lines.push('\t\t\tchunked = true');
  lines.push('\t\t}');
  lines.push('\t\tif name == "content-length" {');
  lines.push('\t\t\tif n, err := strconv.ParseInt(value, 10, 64); err == nil && n > 0 {');
  lines.push('\t\t\t\t*left = n');
  lines.push('\t\t\t}');
  lines.push('\t\t}');
  lines.push('\t}');
  lines.push('\tif chunked {');
  lines.push('\t\treturn 2');
  lines.push('\t}');
  lines.push('\tif *left > 0 {');
  lines.push('\t\treturn 1');
  lines.push('\t}');
  lines.push('\treturn 0');
  lines.push('}');
  if (schedules.length > 0) {
    lines.push('');
    lines.push('// B271: scheduled jobs run in one goroutine each; the runtime owns the timer.');
    if (schedules.some((item) => item.cron !== null)) {
    lines.push('// cronBounds is the valid range of the five fields minute hour day month weekday.');
    lines.push('var cronBounds = [5][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}');
    lines.push('');
    lines.push('func cronFieldMatches(field string, index int, value int) bool {');
    lines.push('\tfor _, part := range strings.Split(field, ",") {');
    lines.push('\t\tpieces := strings.SplitN(part, "/", 2)');
    lines.push('\t\tstep := 1');
    lines.push('\t\tif len(pieces) > 1 {');
    lines.push('\t\t\tparsed, err := strconv.Atoi(pieces[1])');
    lines.push('\t\t\tif err != nil || parsed <= 0 {');
    lines.push('\t\t\t\treturn false');
    lines.push('\t\t\t}');
    lines.push('\t\t\tstep = parsed');
    lines.push('\t\t}');
    lines.push('\t\tlow, high := cronBounds[index][0], cronBounds[index][1]');
    lines.push('\t\tif pieces[0] != "*" {');
    lines.push('\t\t\tends := strings.Split(pieces[0], "-")');
    lines.push('\t\t\tfirst, err := strconv.Atoi(ends[0])');
    lines.push('\t\t\tif err != nil {');
    lines.push('\t\t\t\treturn false');
    lines.push('\t\t\t}');
    lines.push('\t\t\tlow, high = first, first');
    lines.push('\t\t\tif len(ends) > 1 {');
    lines.push('\t\t\t\tsecond, err := strconv.Atoi(ends[1])');
    lines.push('\t\t\t\tif err != nil {');
    lines.push('\t\t\t\t\treturn false');
    lines.push('\t\t\t\t}');
    lines.push('\t\t\t\thigh = second');
    lines.push('\t\t\t}');
    lines.push('\t\t}');
    lines.push('\t\tfor at := low; at <= high; at += step {');
    lines.push('\t\t\twanted := at');
    lines.push('\t\t\tif index == 4 && wanted == 7 {');
    lines.push('\t\t\t\twanted = 0');
    lines.push('\t\t\t}');
    lines.push('\t\t\tif wanted == value {');
    lines.push('\t\t\t\treturn true');
    lines.push('\t\t\t}');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\treturn false');
    lines.push('}');
    lines.push('');
    lines.push('func cronMatches(expr string, when time.Time) bool {');
    lines.push('\tfields := strings.Fields(expr)');
    lines.push('\tif len(fields) != 5 {');
    lines.push('\t\treturn false');
    lines.push('\t}');
    lines.push('\treturn cronFieldMatches(fields[0], 0, when.Minute()) &&');
    lines.push('\t\tcronFieldMatches(fields[1], 1, when.Hour()) &&');
    lines.push('\t\tcronFieldMatches(fields[2], 2, when.Day()) &&');
    lines.push('\t\tcronFieldMatches(fields[3], 3, int(when.Month())) &&');
    lines.push('\t\tcronFieldMatches(fields[4], 4, int(when.Weekday()))');
    lines.push('}');
    lines.push('');
    lines.push('func nextCronDelay(expr string) time.Duration {');
    lines.push('\tnow := time.Now()');
    lines.push('\tstart := now.Truncate(time.Minute).Add(time.Minute)');
    lines.push('\tfor step := 0; step < 366*24*60*2; step += 1 {');
    lines.push('\t\tat := start.Add(time.Duration(step) * time.Minute)');
    lines.push('\t\tif cronMatches(expr, at) {');
    lines.push('\t\t\tif delay := time.Until(at); delay > 0 {');
    lines.push('\t\t\t\treturn delay');
    lines.push('\t\t\t}');
    lines.push('\t\t\treturn 0');
    lines.push('\t\t}');
    lines.push('\t}');
    lines.push('\treturn time.Minute');
    lines.push('}');
    }
    for (const schedule of schedules) {
      const name = pascal(schedule.name);
      lines.push('');
      if (schedule.everyMs > 0) {
      lines.push('func schedule' + name + '(arc *arcodio.IO) {');
      lines.push("\trun := func() {");
      lines.push('\t\tif _, err := op' + name + '(arc, map[string]any{}, nil); err != nil {');
      lines.push('\t\t\tlog.Printf(\"scheduled job ' + schedule.name + ' failed: %v\", err)');
      lines.push('\t\t}');
      lines.push('\t}');
      lines.push('\trun()');
      lines.push('\tticker := time.NewTicker(' + schedule.everyMs + ' * time.Millisecond)');
      lines.push('\tdefer ticker.Stop()');
      lines.push('\tfor range ticker.C {');
      lines.push('\t\trun()');
      lines.push('\t}');
      lines.push('}');
      } else {
      lines.push('func schedule' + name + '(arc *arcodio.IO) {');
      lines.push('\tfor {');
      lines.push('\t\ttime.Sleep(nextCronDelay(' + goString(schedule.cron ?? '') + '))');
      lines.push('\t\tif _, err := op' + name + '(arc, map[string]any{}, nil); err != nil {');
      lines.push('\t\t\tlog.Printf(\"scheduled job ' + schedule.name + ' failed: %v\", err)');
      lines.push('\t\t}');
      lines.push('\t}');
      lines.push('}');
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

// ops.go is assembled from the author's Go bodies where they exist and from
// stubs where they do not: an operation without a body answers 501 by name,
// never a guessed implementation. A body is spliced verbatim — it is the
// author's file, and the build keeps it readable in the output.
// Go imports are per file, not per package: a body spliced into ops.go cannot
// see main.go's imports. The kit therefore allowlists the stdlib a body needs
// (json for a record, strconv for a counter, time for a ttl) and adds an import
// only when the body actually spells that identifier — an unused import is a
// compile error in Go, so guessing would break the service. net/fs/exec are
// not on the list: the contract denies those effects.
const BODY_IMPORTS: Array<[string, string]> = [
  // B269: crypto/subtle compares a signature in constant time; it is stdlib
  // and reaches no network, file or process, so a body that verifies an
  // HMAC need not fall back to ==.
  ['crypto/subtle', 'subtle'],
  // B338: encoding/csv parses quoted fields; a CSV validator no longer has
  // to split lines on commas by hand.
  ['encoding/csv', 'csv'],
  ['encoding/json', 'json'],
  ['errors', 'errors'],
  ['fmt', 'fmt'],
  // B220: a body that validates a pattern needs regexp; it is stdlib and
  // reaches no network, file or process, so it belongs next to strings.
  ['regexp', 'regexp'],
  ['sort', 'sort'],
  ['strconv', 'strconv'],
  ['strings', 'strings'],
  ['time', 'time'],
];

function bodyImports(names: string[], bodies: Record<string, string>): string[] {
  const text = names.map((name) => bodies[name] ?? '').join('\n');
  return BODY_IMPORTS.filter(([, ident]) => new RegExp('(^|[^A-Za-z0-9_.])' + ident + '\\.').test(text)).map(
    ([path]) => path,
  );
}

// Every operation ops.go carries, in emission order: each http route and each
// job. The build asks for the same list to refuse an operation without a body
// in impl mode (B172) instead of shipping the 501 stub the author would take
// for an implementation.
interface GoOpEntry {
  name: string;
  comment: string;
}

function goOpEntries(mod: ModuleNode, svc: ServiceNode): GoOpEntry[] {
  // Job bodies live in the same file as the http ones: a body is a function of
  // one message either way, and splitting them would make impl/ layout depend
  // on the operation kind.
  return [
    ...contractOps(mod, svc.contract)
      .filter((op) => op.route !== null || op.internal === true || op.streamGuard === true)
      .map((op) => ({
        name: op.name,
        comment: op.internal
          ? 'implements internal op ' + op.name
          : op.streamGuard
            ? 'guards the websocket topic before the handshake answers 101'
            : 'implements ' + op.route!.method + ' ' + op.route!.path,
      })),
    ...goJobs(svc).filter((job) => job.saga === null).map((job) => ({ name: job.name, comment: 'implements job ' + job.name + ' off queue ' + job.topic })),
    ...goSchedules(svc).map((job) => ({ name: job.name, comment: 'implements scheduled job ' + job.name })),
  ];
}

export function goOperationNames(mod: ModuleNode, svc: ServiceNode): string[] {
  return goOpEntries(mod, svc).map((entry) => entry.name);
}

export function goOps(mod: ModuleNode, svc: ServiceNode, bodies: Record<string, string> = {}, helpers: string[] = []): string {
  const entries = goOpEntries(mod, svc);
  const stdlib = bodyImports(entries.map((entry) => entry.name), bodies);
  const lines: string[] = [];
  lines.push('// Operation bodies for ' + svc.name + '. Bodies come from impl/*.go;');
  lines.push('// the rest are stubs. Keep the signature and never edit main.go.');
  lines.push('package main');
  lines.push('');
  if (stdlib.length > 0) {
    lines.push('import (');
    for (const path of stdlib) lines.push('\t' + goString(path));
    lines.push('');
    lines.push('\tarcodio ' + goString(goModulePath(svc) + '/arcodio'));
    lines.push(')');
  } else {
    lines.push('import arcodio ' + goString(goModulePath(svc) + '/arcodio'));
  }
  // Helper files come first: a body calls them, and the package is one file
  // for the compiler, so their functions are available (B283).
  for (const helper of helpers) {
    lines.push('');
    lines.push(helper.trimEnd());
  }
  // One file may declare several bodies (B172): splice it once, under the
  // first operation it serves, and keep the other operations silent here —
  // their functions are already in the text.
  const spliced = new Set<string>();
  for (const op of entries) {
    lines.push('');
    lines.push('// op' + pascal(op.name) + ' ' + op.comment + '.');
    const body = bodies[op.name];
    if (body !== undefined) {
      if (!spliced.has(body)) {
        spliced.add(body);
        lines.push(body.trimEnd());
      }
      continue;
    }
    lines.push('func op' + pascal(op.name) + '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {');
    lines.push('\treturn nil, &OpError{Name: "NotImplemented", Status: 501, Message: "implement ' + op.name + ' according to the .arc contract"}');
    lines.push('}');
  }
  // B392: an internal op has no route and no http door; callInternal is the
  // in-process runner (the saga runner and a body in this package call it).
  const internals = contractOps(mod, svc.contract).filter((op) => op.internal === true);
  if (internals.length > 0 || svc.sagas.length > 0) {
    lines.push('');
    lines.push('// callInternal runs an internal op in-process by name.');
    lines.push('func callInternal(io *arcodio.IO, name string, in map[string]any, actor *arcodio.Actor) (any, error) {');
    lines.push('\tswitch name {');
    for (const op of internals) {
      lines.push('\tcase ' + goString(op.name) + ':');
      lines.push('\t\treturn op' + pascal(op.name) + '(io, in, actor)');
    }
    lines.push('\t}');
    lines.push('\treturn nil, &OpError{Name: "NotFound", Status: 404, Message: "unknown internal op " + name}');
    lines.push('}');
  }
  lines.push('');
  return lines.join('\n');
}

export function goMod(svc: ServiceNode): string {
  return 'module ' + goModulePath(svc) + '\n\ngo 1.23\n';
}

export function goDockerfile(): string {
  return [
    'FROM golang:1.23-alpine AS build',
    'WORKDIR /src',
    'COPY go.mod ./',
    'COPY main.go ops.go ./',
    'COPY arcodio ./arcodio',
    'RUN CGO_ENABLED=0 go build -trimpath -o /out/service .',
    '',
    'FROM alpine:3.20',
    'WORKDIR /app',
    'COPY --from=build /out/service /app/service',
    'ENV PORT=3000',
    'EXPOSE 3000',
    'CMD ["/app/service"]',
    '',
  ].join('\n');
}
