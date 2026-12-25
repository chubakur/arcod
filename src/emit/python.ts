// The Python port kit (B108): a second consumer of the contract IR. Routes,
// input kinds and success statuses are read from src/emit/contract.ts, so the
// Python service cannot drift from the Node and Go contracts; only the
// template is Python. The first slice is deliberately narrow — a body is a
// plain function `def <op>(input, io)`, the answer is its return value, and a
// declared error is raised as ArcError(name).
import type { ModuleNode, OpNode, ServiceNode } from '../ast.ts';
import { contractOps, inputKinds, successStatus, type ContractOp } from './contract.ts';
import { storageKind, storageUse } from '../capabilities.ts';
import { endpointEnv, hostLocalUrl } from '../providers.ts';
import { bodyLimits, bytesParamOf, routeOf, storageTtlMs } from './service.ts';
import { baseType, fieldDefault } from '../migrate.ts';
import { PYTHON_SQL_EFFECTS, pythonLiteral, pythonSqlDockerLine } from './python-sql.ts';
import { pythonBlobSource } from './python-blob.ts';
import { olapTablesFromTypes, olapUseOptions } from './olap.ts';
import { pythonOlapSource } from './python-olap.ts';
import { pythonVectorSource } from './python-vector.ts';
import { pythonStreamSource } from './python-stream.ts';
import { compileGuardPython, guardContext } from './guard.ts';

// Features the first Python kit does not carry. It refuses by name instead of
// generating a service that answers half the contract: a stub that 404s a
// declared op is worse than a build error that says what is missing.
export function pythonUnsupported(mod: ModuleNode, svc: ServiceNode): string[] {
  const names: string[] = [];
  // kv (B108.3) and queue (B108.6) are the capabilities the kit carries: a
  // body gets the arcodio facade for get/set/delete/has over redis and for
  // publish/publishLater/dead/drop on the same broker. Every other store or
  // effect is still a named refusal.
  // sql (B108.8) is carried too, but only the record effects the facade has:
  // a body that names find/aggregate/updateWhere/takeIf is refused here by
  // name instead of reaching a method that does not exist and answering 500.
  const sqlAlias = svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))?.alias;
  for (const use of svc.uses) {
    if (use.capability === 'kv' || use.capability.endsWith('.kv')) continue;
    if (use.capability === 'queue' || use.capability.endsWith('.queue')) continue;
    // ids (B108.8o): the facade gains new(), a v4 uuid from the stdlib; it
    // needs no client and no binding, so it composes with every store.
    if (use.capability === 'ids' || use.capability.endsWith('.ids')) continue;
    // hash (B204): scrypt hash/verify plus deterministic digest/hmac, all
    // stdlib; it needs no client and no provider, so it composes like ids.
    if (use.capability === 'hash' || use.capability.endsWith('.hash')) continue;
    // blob (B196): the kit carries the S3 client and the memory driver, so a
    // Python body reads and writes objects through io.blobGet/blobPut and
    // lists them through blobList (B205).
    if (use.capability === 'blob' || use.capability.endsWith('.blob')) continue;
    // olap (B353): the kit carries the ClickHouse adapter, checked columns and
    // the same request shape as Node and Go.
    if (use.capability === 'olap' || use.capability.endsWith('.olap')) continue;
    // vector (B392): the kit carries the pgvector adapter in arcodio.py with
    // the same table, validation and memory driver as the Node one.
    if (use.capability === 'vector' || use.capability.endsWith('.vector')) continue;
    // stream (B392): main.py carries the RFC 6455 server on /ws, the topic
    // hub and io.publish over it, the same memory driver as the Node kit.
    if (use.capability === 'stream' || use.capability.endsWith('.stream')) continue;
    if (sqlAlias !== undefined && use.alias === sqlAlias) continue;
    names.push('uses ' + use.alias + ': ' + use.capability.replace(/^arcod\.std\./, ''));
  }
  if (sqlAlias !== undefined) {
    // The queue and an external service compose: pythonMain wraps both
    // facades in one Io, so a body reaches sql through store: and the queue or
    // remote through the arcodio side. The remote table lives in arcodio.py and
    // is called only for a declared alias, so there is no half-contract here.
    //
    // B203: a kv alias beside the sql store is carried too, through two named
    // doors — `io.sql.<method>` and `io.kv.<method>` — because one bare io.get
    // cannot say which store it meant. A bare store word in such a body is a
    // check error (A135), not a silent choice of one of the two.
    const prefix = sqlAlias + '.';
    // Both spellings count: the service-level allow-list and a per-op clause.
    const claimed: string[] = [...(svc.effects?.allow ?? [])];
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const effects = op.clauses.find((clause) => clause.kind === 'effects');
      if (effects && effects.kind === 'effects') claimed.push(...effects.names);
    }
    for (const name of claimed) {
      if (!name.startsWith(prefix)) continue;
      const effect = name.slice(prefix.length);
      if (!PYTHON_SQL_EFFECTS.has(effect)) names.push('sql effect ' + effect);
    }
  }
  if (mod.uis.length > 0) names.push('ui page');
  if (svc.roles.length > 0) names.push('roles');
  // job is carried (B143): the kit runs a consumer per job off
  // arcod:q:<topic> on the Node wire. B392: a job that drives a saga runs
  // the saga runner in-process, like the Node consumer.
  if (svc.contract.some((op) => op.auth)) names.push('auth');
  return [...new Set(names)];
}

// B182: the io words a Python kv body can actually call. arcodio.py defines
// exactly these over a kv store. B193 carried the last one, updateWhere, so
// the kv family is complete; the missing set beside the list is empty today,
// and check (A120) and build still name any word a later slice adds to the
// contract before the kit grows it — the runtime answer was an AttributeError
// and a 500 on a service that had started cleanly.
// B184: the same list fed one message in two places (check A120 and build)
// while the set beside it still said "get/set/delete/has/counter/ping" after
// B183 taught the facade load/save/seen/scan/takeIf — dead text that would
// mislead the next slice. The order below is the order the message names, and
// test/python-kv-body.test.ts pins it to the def lines of the generated
// arcodio.py, so the prose cannot drift from the facade again.
export const PYTHON_KV_IO_METHODS: readonly string[] = Object.freeze([
  'get', 'set', 'load', 'save', 'delete', 'has', 'counter', 'claim', 'release', 'seen', 'scan', 'takeIf', 'fetch', 'insert', 'update', 'remove', 'find', 'count', 'aggregate', 'updateWhere', 'incr', 'ping',
]);

export function pythonKvIoSurface(): string {
  const named = PYTHON_KV_IO_METHODS.map((method) => 'io.' + method);
  return named.slice(0, -1).join(', ') + ' and ' + named[named.length - 1];
}
// B193: the entity family is complete, so nothing a kv body may call is
// missing. The set stays as the seam the next contract word lands in, and the
// test beside it pins this emptiness to CAPABILITIES.kv.
export const PYTHON_KV_MISSING_METHODS = new Set<string>([
]);

// B198: the queue half of the same seam. The capability declares
// queuePublish/queuePublishLater and the cancel/dead names; the Python kit
// carries publish/publishLater (an alias answers the queuePublish spelling),
// dead and drop. A body that calls a name the facade does not define raises
// AttributeError only when that line runs — check names it first.
export const PYTHON_QUEUE_IO_METHODS: readonly string[] = Object.freeze([
  'publish', 'publishLater', 'queuePublish', 'queuePublishLater', 'dead', 'drop', 'queueDead', 'queueDeadDrop',
]);

export function pythonQueueIoSurface(): string {
  const named = PYTHON_QUEUE_IO_METHODS.map((method) => 'io.' + method);
  return named.slice(0, -1).join(', ') + ' and ' + named[named.length - 1];
}

// The io calls in one body, comment lines excluded: a Python comment that
// mentions io.takeIf is prose, not a call, and would otherwise blame a body
// for a name it never runs.
export function pythonBodyIoMethods(source: string): Array<{ method: string; line: number }> {
  const found: Array<{ method: string; line: number }> = [];
  const lines = source.split(String.fromCharCode(10));
  const pattern = /\bio\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let index = 0; index < lines.length; index += 1) {
    const code = lines[index]!;
    const comment = code.indexOf('#');
    const visible = comment < 0 ? code : code.slice(0, comment);
    pattern.lastIndex = 0;
    for (const match of visible.matchAll(pattern)) {
      found.push({ method: match[1]!, line: index + 1 });
    }
  }
  return found;
}

// B202: a Python body may name a stdlib module the header does not already
// import (hashlib, hmac, base64, math; datetime/json/re are imported anyway).
// The statement moves to the top of main.py and out of the function body, and
// anything else is refused with the file and the line instead of being spliced
// into a module that never imports it.
export const PYTHON_STDLIB_IMPORTS: readonly string[] = Object.freeze([
  // B268: csv is pure Python — it formats rows into any object with a write(),
  // never opens a file or a socket — so an export body need not hand-roll
  // quoting and escaping.
  // B284: io is the buffer module a csv.writer has nowhere to write without:
  // io.StringIO() is an in-memory sink, not a file. The module also opens
  // files (io.open, io.FileIO), so only the in-memory names are admitted.
  'base64', 'csv', 'datetime', 'hashlib', 'hmac', 'io', 'json', 'math', 're',
]);

// B284: the only names of io a body may reach. StringIO and BytesIO are
// memory buffers; the SEEK_* constants are arguments to seek(); and
// UnsupportedOperation is what a read-only buffer raises. io.open and
// io.FileIO are file handles and stay outside.
export const PYTHON_IO_NAMES: readonly string[] = Object.freeze([
  'BytesIO', 'StringIO', 'SEEK_CUR', 'SEEK_END', 'SEEK_SET', 'UnsupportedOperation',
]);

// ioImportRefusal: io itself is allow-listed for its buffers (B284), so a
// from-import must name one of them and an alias is refused -- importing io
// under another name would hide open() from the body check that reads io.open.
// A bare `import io` is refused too: the body's second parameter is already
// called io (the facade), so io.StringIO inside it would read the facade and
// never the module; the buffer has to be named by the from-import.
function ioImportRefusal(keyword: string, rest: string, fromNames: string[] | null): string | null {
  if (/(^|[\s,])as([\s,]|$)/.test(rest)) {
    return 'io is imported by name: an alias would hide io.open from the body check';
  }
  if (keyword !== 'from') {
    return 'the second parameter is the io facade, so name the buffer: from io import StringIO';
  }
  for (const name of fromNames ?? []) {
    if (PYTHON_IO_NAMES.includes(name)) continue;
    return 'from io only ' + PYTHON_IO_NAMES.join(', ') + ' are memory buffers, not ' + name;
  }
  return null;
}

export interface PythonImportSplit {
  imports: Array<{ statement: string; line: number }>;
  refused: Array<{ detail?: string; module: string; line: number; statement: string }>;
  body: string;
}

// B284: io is allow-listed for its buffers, so a body could still reach a file
// through io.open or io.FileIO, or through the builtin open(). build refuses
// those before the file is written: py_compile would happily compile them.
export function pythonFileAccess(source: string): { name: string; line: number } | null {
  const lines = source.split(String.fromCharCode(10));
  for (let index = 0; index < lines.length; index += 1) {
    const code = lines[index]!;
    const comment = code.indexOf('#');
    const visible = comment < 0 ? code : code.slice(0, comment);
    for (const match of visible.matchAll(/io\s*\.\s*(open|FileIO)/g)) {
      return { name: 'io.' + match[1]!, line: index + 1 };
    }
    // The body's own signature is not a call: an op may be called open (the
    // hash example's verify op is), and `def open(input, io):` must stay legal.
    if (/^\s*(?:async\s+)?def\s+/.test(visible)) continue;
    if (/\bopen\s*\(/.test(visible)) return { name: 'open()', line: index + 1 };
  }
  return null;
}

// pythonImportSplit reads a body once: allowed import lines are returned (with
// their line numbers) and dropped from the body, every other import line is
// returned as a refusal. Comments and blank lines stay in place.
export function pythonImportSplit(source: string): PythonImportSplit {
  const imports: Array<{ statement: string; line: number }> = [];
  const refused: Array<{ detail?: string; module: string; line: number; statement: string }> = [];
  const kept: string[] = [];
  const lines = source.split(String.fromCharCode(10));
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const match = /^\s*(import|from)\s+(.+?)\s*(?:#.*)?$/.exec(line);
    if (!match) { kept.push(line); continue; }
    const modules: string[] = [];
    let fromNames: string[] | null = null;
    if (match[1] === 'from') {
      const from = /^(\S+)\s+import\s+(.+)$/.exec(match[2]!);
      modules.push(from ? from[1]! : match[2]!.split(/\s+/)[0]!);
      if (from) fromNames = from[2]!.split(',').map((part) => part.trim().split(/\s+/)[0]!);
    } else {
      for (const part of match[2]!.split(',')) modules.push(part.trim().split(/\s+/)[0]!);
    }
    const bad = modules.filter((name) => !PYTHON_STDLIB_IMPORTS.includes(name));
    if (bad.length > 0) {
      for (const name of bad) refused.push({ module: name, line: index + 1, statement: line.trim() });
      continue;
    }
    if (modules.includes('io')) {
      const detail = ioImportRefusal(match[1]!, match[2]!, fromNames);
      if (detail) {
        refused.push({ module: 'io', detail, line: index + 1, statement: line.trim() });
        continue;
      }
    }
    imports.push({ statement: line.trim(), line: index + 1 });
  }
  return { imports, refused, body: kept.join(String.fromCharCode(10)) };
}

// queueBound: the service declares the queue capability, whatever alias it
// bound it to. The facade is emitted from this, not from the presence of a
// job, so a plain op can publish.
function queueBound(svc: ServiceNode): boolean {
  // A job consumes a queue without naming the capability, so the jobs count
  // too: a service that only declares `job` still carries arcodio.py.
  if (svc.contract.some((op) => op.kind === 'job')) return true;
  return svc.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue'));
}

// One consumer per queue-backed job, the same fields goJobs reads (B111.2):
// the topic, the parameters, the retry budget and whether the contract
// promises a result. Only the loop around them is Python.
export interface PythonJob {
  name: string;
  topic: string;
  params: string[];
  retry: number;
  declaresResult: boolean;
  inputKinds: Record<string, string>;
  // B392: a job that names a saga has no body; the consumer runs the saga.
  saga: string | null;
  failure: string | null;
}

export function pythonJobs(mod: ModuleNode, svc: ServiceNode): PythonJob[] {
  const jobs: PythonJob[] = [];
  for (const op of svc.contract) {
    if (op.kind !== 'job') continue;
    const consume = op.clauses.find((clause) => clause.kind === 'consume');
    if (!consume || consume.kind !== 'consume') continue;
    const retry = op.clauses.find((clause) => clause.kind === 'retry');
    const sagaClause = op.clauses.find((clause) => clause.kind === 'saga');
    const failureClause = op.clauses.find((clause) => clause.kind === 'failure');
    jobs.push({
      name: op.name,
      saga: sagaClause && sagaClause.kind === 'saga' ? sagaClause.name : null,
      failure: failureClause && failureClause.kind === 'failure' ? failureClause.op : null,
      // 'queue.orders.created' is alias plus topic; the wire key carries the
      // topic alone, as in the Node and Go runtimes.
      topic: consume.source.split('.').slice(1).join('.'),
      params: op.params.map((param) => param.name),
      retry: retry && retry.kind === 'retry' ? retry.value : 3,
      declaresResult: op.returns !== null,
      inputKinds: inputKinds(mod, op),
    });
  }
  return jobs;
}

export interface PythonSchedule {
  name: string;
  everySeconds: number;
  cron: string | null;
}

// B271: jobs with every/cron are started as daemon threads by main(); the
// handler is the same body function the consumer calls.
export function pythonSchedules(svc: ServiceNode): PythonSchedule[] {
  const units: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 };
  const out: PythonSchedule[] = [];
  for (const op of svc.contract) {
    if (op.kind !== 'job') continue;
    const every = op.clauses.find((clause) => clause.kind === 'every');
    const cron = op.clauses.find((clause) => clause.kind === 'cron');
    if (!every && !cron) continue;
    out.push({
      name: op.name,
      everySeconds: every && every.kind === 'every' ? every.value * (units[every.unit] ?? 0) : 0,
      cron: cron && cron.kind === 'cron' ? cron.value : null,
    });
  }
  return out;
}

function pythonScheduler(schedule: PythonSchedule): string {
  const lines: string[] = [];
  const fn = 'schedule_' + schedule.name;
  lines.push('def ' + fn + '():');
  lines.push('    while True:');
  if (schedule.everySeconds > 0) {
    lines.push('        try:');
    lines.push('            ' + schedule.name + '({}, IO)');
    lines.push('        except Exception as error:');
    lines.push('            sys.stderr.write("arcod: scheduled job ' + schedule.name + ' failed: " + str(error) + "\\n")');
    lines.push('        time.sleep(' + schedule.everySeconds + ')');
  } else {
    lines.push('        time.sleep(_next_cron_delay(' + pythonString(schedule.cron ?? '') + '))');
    lines.push('        try:');
    lines.push('            ' + schedule.name + '({}, IO)');
    lines.push('        except Exception as error:');
    lines.push('            sys.stderr.write("arcod: scheduled job ' + schedule.name + ' failed: " + str(error) + "\\n")');
  }
  return lines.join('\n');
}

function pathPattern(path: string): string {
  const wildcard = path.endsWith('/*');
  const base = wildcard ? path.slice(0, -2) : path;
  const parts = base.split('/').map((part) => {
    if (part.startsWith(':')) return '(?P<' + part.slice(1) + '>[^/]+)';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  if (wildcard) return (base ? '^' + parts.join('/') : '') + '(?:/.*)?$';
  return '^' + parts.join('/') + '$';
}

function pythonString(value: string): string {
  return JSON.stringify(value);
}

// A parameter default crosses into Python as the same literal the Node and Go
// kits carry: a string stays a string, a whole number an int, and null becomes
// the None a '?' parameter reads.
function pythonValue(value: string | number | boolean | null): string {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  return pythonString(value);
}

const ERROR_TABLE: Array<[string, number]> = [
  ['Invalid', 400], ['Unauthorized', 401], ['Forbidden', 403], ['NotFound', 404],
  ['Gone', 410], ['Conflict', 409], ['PreconditionFailed', 422], ['RateLimited', 429], ['Unavailable', 503],
  ['NotImplemented', 501],
];

function opEntries(mod: ModuleNode, svc: ServiceNode): ContractOp[] {
  return contractOps(mod, svc.contract).filter((op) => op.route !== null);
}

// The consumer loop of one job (B143). It is runtime code, not body code: a
// body stays a plain function of one message, and the retry/dead-letter rules
// live in one place per language — this is the Node one, key for key.
function pythonConsumer(job: PythonJob): string {
  const params = '[' + job.params.map(pythonString).join(', ') + ']';
  const lines: string[] = [];
  lines.push('def consume_' + job.name + '():');
  lines.push('    """Drain arcod:q:' + job.topic + ' and run ' + job.name + ' on one message at a time.');
  lines.push('');
  lines.push('    A failed body is retried with the Node backoff and then written to the');
  lines.push('    dead letter, so a Python service and a node publisher agree on the wire."""');
  lines.push('    topic = ' + pythonString(job.topic));
  lines.push('    retry = ' + job.retry);
  lines.push('    params = ' + params);
  lines.push('    failures = 0');
  lines.push('    while True:');
  lines.push('        try:');
  lines.push('            raw = IO.receive(topic)');
  lines.push('            if failures > 0:');
  lines.push('                sys.stderr.write("arcod: queue " + topic + ": receive recovered after " + str(failures) + " failed attempt(s)\\n")');
  lines.push('                failures = 0');
  lines.push('        except Exception as error:');
  lines.push('            # One line at the start of an outage and one every 300 polls');
  lines.push('            # (~30s), as the Node runtime does: a broker down for an hour');
  lines.push('            # must not write 36000 lines.');
  lines.push('            failures = failures + 1');
  lines.push('            if failures == 1 or failures % 300 == 0:');
  lines.push('                sys.stderr.write("arcod: queue " + topic + ": receive failed (" + str(failures) + " in a row): " + str(error) + ", retrying\\n")');
  lines.push('            time.sleep(QUEUE_POLL)');
  lines.push('            continue');
  lines.push('        if raw is None:');
  lines.push('            time.sleep(QUEUE_POLL)');
  lines.push('            continue');
  lines.push('        try:');
  lines.push('            envelope = json.loads(raw)');
  // A JSON array or scalar is valid JSON but not the envelope Go decodes
  // into its struct; dead-letter it as unreadable like Go does instead of
  // running the job with a payload nobody sent. JSON null stays a null
  // payload, the reading Go and Node share.
  lines.push('            if envelope is not None and not isinstance(envelope, dict):');
  lines.push('                raise ValueError("not an envelope")');
  lines.push('        except ValueError:');
  lines.push('            # The topic and a fixed phrase only: the raw message is user data.');
  lines.push('            sys.stderr.write("arcod: queue " + topic + ": unreadable message, moved to dead letter\\n")');
  lines.push('            try:');
  lines.push('                IO.toDead(topic, json.dumps({"payload": None, "attempts": 0, "lastError": "unreadable message"}))');
  lines.push('            except Exception as error:');
  lines.push('                sys.stderr.write("arcod: queue " + topic + ": could not record an unreadable message: " + str(error) + "\\n")');
  lines.push('            continue');
  lines.push('        payload = envelope.get("payload") if isinstance(envelope, dict) else None');
  lines.push('        attempts = _attempts(envelope.get("attempts") if isinstance(envelope, dict) else 0)');
  // B298: the id of this message, as the Node consumer hands it to the body.
  // Set before the body runs; the thread-local keeps it off the http handler
  // threads, which must see None.
  // The id is kept across a retry, as the Node consumer keeps envelope.id
  // in its requeued envelope: a body's messageId must not vanish on attempt 2.
  lines.push('        message_id = envelope.get("id") if isinstance(envelope, dict) else None');
  lines.push('        arcodio.set_message_id(message_id)');
  lines.push('        try:');
  // B300: the body loses a key it does not declare and the message is acked;
  // one line names the keys before the body runs, as the Node consumer does.
  lines.push('            warn_extra_keys(topic, params, payload)');
  lines.push('            values = job_input(params, payload)');
  for (const [name, kind] of Object.entries(job.inputKinds)) {
    lines.push('            values[' + pythonString(name) + '] = coerce(' + pythonString(kind) + ', values.get(' + pythonString(name) + '))');
  }
  lines.push(
    job.saga !== null
      ? '            result = run_saga(' + pythonString(job.saga) + ', values, IO' + (job.failure !== null ? ', ' + pythonString(job.failure) : '') + ')'
      : '            result = ' + job.name + '(values, IO)',
  );
  if (job.declaresResult) {
    // A job that declares a result promises one: returning nothing means the
    // body fell through, and acking it would lose the work.
    lines.push('            if result is None:');
    lines.push('                raise RuntimeError("consumer returned no result for its input")');
  }
  lines.push('        except Exception as error:');
  lines.push('            attempts = attempts + 1');
  lines.push('            last_error = str(error) or type(error).__name__');
  lines.push('            try:');
  lines.push('                if attempts > retry:');
  lines.push('                    sys.stderr.write("arcod: queue " + topic + ": attempt " + str(attempts) + "/" + str(retry + 1) + " failed: " + last_error + ", moved to dead letter\\n")');
  lines.push('                    IO.toDead(topic, json.dumps({"payload": payload, "attempts": attempts, "lastError": last_error}, separators=(",", ":"), ensure_ascii=False))');
  lines.push('                else:');
  lines.push('                    delay = retry_delay(attempts)');
  lines.push('                    sys.stderr.write("arcod: queue " + topic + ": attempt " + str(attempts) + "/" + str(retry + 1) + " failed: " + last_error + ", requeued in " + str(int(delay * 1000)) + "ms\\n")');
  lines.push('                    time.sleep(delay)');
  lines.push('                    IO.requeue(topic, json.dumps({"payload": payload, "attempts": attempts, "id": message_id}, separators=(",", ":"), ensure_ascii=False))');
  lines.push('            except Exception as store_error:');
  lines.push('                sys.stderr.write("arcod: queue " + topic + ": could not record a failed attempt: " + str(store_error) + "\\n")');
  return lines.join('\n');
}

// B394: pre:/post: predicates as Python guard callables. When guards are off
// the tables stay empty and dispatch's _pre_guard/_post_guard become no-ops.
function pythonGuardTables(svc: ServiceNode, guardsOn: boolean): string[] {
  const pre: Record<string, string[]> = {};
  const post: Record<string, string[]> = {};
  if (guardsOn) {
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      for (const clause of op.clauses) {
        if (clause.kind !== 'pre' && clause.kind !== 'post') continue;
        const compiled = compileGuardPython(clause.expr, guardContext(svc, op, clause.kind === 'post'));
        if (!compiled.ok) continue;
        const table = clause.kind === 'pre' ? pre : post;
        if (!Object.hasOwn(table, op.name)) table[op.name] = [];
        table[op.name].push('(' + compiled.code + ')');
      }
    }
  }
  const lines: string[] = [
    'def _gfield(value, name):',
    '    if isinstance(value, dict):',
    '        return value.get(name)',
    '    return getattr(value, name, None)',
    '',
    'def _guard_ok(fn, *args):',
    '    try:',
    '        return bool(fn(*args))',
    '    except Exception:',
    '        return False',
    '',
    'PRE_GUARDS = {',
  ];
  for (const name of Object.keys(pre)) lines.push('    ' + pythonString(name) + ': lambda values: ' + pre[name].join(' and ') + ',');
  lines.push('}', 'POST_GUARDS = {');
  for (const name of Object.keys(post)) lines.push('    ' + pythonString(name) + ': lambda values, result: ' + post[name].join(' and ') + ',');
  lines.push('}',
    '',
    'def _pre_guard(name, values):',
    '    fn = PRE_GUARDS.get(name)',
    '    if fn is not None and not _guard_ok(fn, values):',
    '        raise ArcError("PreconditionFailed", "precondition failed: " + name)',
    '',
    'def _post_guard(name, values, result):',
    '    fn = POST_GUARDS.get(name)',
    '    if fn is not None and not _guard_ok(fn, values, result):',
    '        raise ArcError("Internal", "postcondition failed: " + name)',
    '',
  );
  return lines;
}

// B361: an op declared with both a sql write and a queue publish effect is
// wrapped in one transaction, like Node's outboxOps: the row and the outbox
// event commit or roll back together.
function pythonOutboxOps(svc: ServiceNode): string[] {
  if (storageKind(svc) !== 'sql' || !queueBound(svc)) return [];
  const store = storageUse(svc)?.alias;
  const queue = svc.uses.find((use) => use.capability === 'queue' || use.capability.endsWith('.queue'))?.alias;
  if (!store || !queue) return [];
  const writes = new Set([store + '.insert', store + '.update', store + '.updateWhere', store + '.incr', store + '.remove', store + '.set', store + '.del', store + '.takeIf']);
  const out: string[] = [];
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const effects = op.clauses.find((clause) => clause.kind === 'effects');
    if (!effects || effects.kind !== 'effects') continue;
    const names = effects.names;
    if (names.some((name) => writes.has(name)) && names.some((name) => name === queue + '.publish')) out.push(op.name);
  }
  return out;
}

export function pythonMain(mod: ModuleNode, svc: ServiceNode, bodies: Record<string, string> = {}, imports: string[] = [], guardsOn = true): string {
  const ops = opEntries(mod, svc);
  // B392: an internal op has no route and no http door, but its body is
  // still emitted and dispatch() runs it in-process (a body in the same
  // module calls it by name; tests call dispatch()).
  const internalNames = new Set(svc.contract.filter((item) => item.kind === 'op' && item.internal).map((item) => item.name));
  const internals = contractOps(mod, svc.contract).filter((op) => internalNames.has(op.name));
  const hasStore = storageKind(svc) === 'kv';
  const hasSql = storageKind(svc) === 'sql';
  // B203: a kv alias beside the sql store. It is not `storageKind` (that is
  // one store), it is a second door the kit carries under io.kv.
  const hasMixedKv = hasSql && svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv'));
  const hasQueue = queueBound(svc);
  const jobs = pythonJobs(mod, svc);
  const schedules = pythonSchedules(svc);
  const hasRemote = mod.services.some((item) => item.external);
  const hasIds = svc.uses.some((use) => use.capability === 'ids' || use.capability.endsWith('.ids'));
  const hasHash = svc.uses.some((use) => use.capability === 'hash' || use.capability.endsWith('.hash'));
  const hasBlob = svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'));
  const hasOlap = svc.uses.some((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
  const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));
  const hasStream = svc.uses.some((use) => use.capability === 'stream' || use.capability.endsWith('.stream'));
  const txOps = [...new Set([...svc.contract.filter((op) => op.kind === 'op' && op.transactional).map((op) => op.name), ...pythonOutboxOps(svc)])];
  // A transaction needs the Sql client: in the facade shape it is SQL, in the
  // plain sql-only shape IO itself (wrapper Io classes delegate through
  // __getattr__ to the base client).
  const txClient = hasSql && (hasQueue || hasRemote || hasMixedKv || hasOlap) ? 'SQL' : 'IO';
  const carries = hasStore || hasQueue || hasRemote || hasSql || hasBlob || hasOlap || hasVector;
  const status = new Map<string, number>();
  for (const op of svc.contract) if (op.kind === 'op') status.set(op.name, successStatus(op as OpNode));
  const lines: string[] = [];
  lines.push('#!/usr/bin/env python3');
  lines.push('# Code generated from ' + mod.file + ' by arcod. DO NOT EDIT.');
  lines.push('#');
  lines.push('# A body from impl/*.py replaces the stub below. It is a plain function');
  lines.push('# `def <op>(input, io)`: it returns the result value and raises');
  lines.push('# ArcError(name) for a declared error. With `uses store: kv` io is the');
  lines.push('# arcodio facade (get/set/delete/has over redis), queue publishing and');
  lines.push('# io.remote for an external service; without any of them io is None and a');
  lines.push('# body must not pretend it has one.');
  lines.push('import datetime');
  lines.push('import json');
  lines.push('import os');
  lines.push('import re');
  lines.push('import sys');
  // A body's own stdlib import (B202) lands here, once: two bodies importing
  // hashlib or a module the header already carries do not repeat the line.
  const spelled = new Set(lines.filter((line) => line.startsWith('import ') || line.startsWith('from ')));
  for (const statement of imports) {
    if (spelled.has(statement)) continue;
    spelled.add(statement);
    lines.push(statement);
  }
  // A job consumer runs beside the http server: one thread per job, so a
  // slow body does not stop health checks or other routes.
  if (jobs.length > 0 || schedules.length > 0 || (hasSql && hasQueue)) {
    lines.push('import threading');
    lines.push('import time');
  }
  lines.push('from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer');
  lines.push('from urllib.parse import parse_qs, unquote, urlsplit');
  if (hasStore || hasQueue || hasRemote || hasBlob || hasMixedKv || hasOlap || hasVector) lines.push('import arcodio');
  if (hasSql) lines.push('import arcodsql');
  if (hasIds || (hasSql && hasQueue)) lines.push('import uuid');
  if (hasHash) {
    lines.push('import hashlib');
    lines.push('import hmac');
    lines.push('import secrets');
  }
  lines.push('');
  lines.push('ERROR_STATUS = {');
  for (const [name, code] of ERROR_TABLE) lines.push('    ' + pythonString(name) + ': ' + code + ',');
  // B212: a module's own error declares its status (`error X status N`); the
  // table above is the fallback and the declaration wins, as in the Node table.
  for (const decl of mod.errors) {
    if (decl.status !== null) lines.push('    ' + pythonString(decl.name) + ': ' + decl.status + ',');
  }
  lines.push('}');
  lines.push('');
  lines.push('');
  // The Python face of `new Date()` in a Node body: a body cannot import
  // anything, so the clock and the ISO text a datetime column wants are here.
  lines.push('def now():');
  lines.push('    \"\"\"Current UTC instant as ISO 8601 with a Z, the text a datetime column stores.\"\"\"');
  lines.push('    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace(\"+00:00\", \"Z\")');
  lines.push('');
  lines.push('');
  lines.push('class ArcError(Exception):');
  lines.push('    def __init__(self, name, message=None):');
  lines.push('        super().__init__(message or name)');
  lines.push('        self.name = name');
  lines.push('        # A declared error answers its name; a refused parameter says what');
  lines.push('        # is wrong, as the Node and Go runtimes do (B233).');
  lines.push('        self.message = message or name.lower()');
  lines.push('');
  let base = 'None';
  if (hasSql && (hasQueue || hasRemote || hasMixedKv || hasOlap)) {
    // sql and the arcodio side are two facades, not one: `store:` is the sql
    // client, and the queue or the external services arrive through arcodio.
    // A body still sees one io, and a name both sides carry (get/set)
    // resolves to sql, because that is the declared store. arcodio.connect()
    // opens no socket here: with no kv bound it only carries the remote table.
    lines.push('SQL = arcodsql.connect()');
    lines.push('CLIENT = arcodio.connect()');
    lines.push('');
    lines.push('');
    lines.push('class Io:');
    if (hasMixedKv) {
      // B203: sql and kv in one service get two named doors and no guess. A
      // bare store word raises instead of reading the wrong store; check names
      // it (A135) before a build, and this is the runtime backstop for a body
      // that arrives without check (a substituted reference body, a rebuild).
      lines.push('    _AMBIGUOUS = frozenset((' + PYTHON_KV_IO_METHODS.map((method) => pythonString(method)).join(', ') + '))');
      lines.push('');
      lines.push('    def __init__(self, sql, kv):');
      lines.push('        self.sql = sql');
      lines.push('        self.kv = kv');
      lines.push('');
      lines.push('    def ping(self):');
      lines.push('        # /healthz pings the facade, and a mixed service has two stores:');
      lines.push('        # both have to answer before the probe says ok.');
      lines.push('        self.sql.ping()');
      lines.push('        self.kv.ping()');
      lines.push('        return True');
      lines.push('');
      lines.push('    def __getattr__(self, name):');
      lines.push('        if name in Io._AMBIGUOUS:');
      lines.push('            raise AttributeError(\"io.\" + name + \" is ambiguous in a service with sql and kv; call io.sql.\" + name + \" or io.kv.\" + name)');
      lines.push('        return getattr(self.kv, name)');
    } else {
      lines.push('    def __init__(self, sql, client):');
      lines.push('        self._sql = sql');
      lines.push('        self._client = client');
      lines.push('');
      lines.push('    def __getattr__(self, name):');
      lines.push('        try:');
      lines.push('            return getattr(self._sql, name)');
      lines.push('        except AttributeError:');
      lines.push('            return getattr(self._client, name)');
    }
    lines.push('');
    lines.push('');
    base = 'Io(SQL, CLIENT)';
  } else {
    base = hasSql ? 'arcodsql.connect()' : carries ? 'arcodio.connect()' : 'None';
  }
  let ioExpr = base;
  if (hasSql && hasQueue) {
    // The sql+queue outbox (B361): a publish writes an arcod_outbox row in the
    // caller's transaction, as Node does, instead of pushing to the broker
    // straight away; outbox_loop relays committed rows.
    lines.push('');
    lines.push('');
    lines.push('class OutboxIo:');
    lines.push('    def __init__(self, base, sql):');
    lines.push('        self._base = base');
    lines.push('        self._sql = sql');
    lines.push('');
    lines.push('    def publish(self, topic, message):');
    lines.push('        text = json.dumps({"payload": message, "attempts": 0, "id": str(uuid.uuid4())}, separators=(",", ":"), ensure_ascii=False)');
    lines.push('        return self._sql.outbox_append(str(uuid.uuid4()), topic, text)');
    lines.push('');
    lines.push('    def publishLater(self, topic, message, delaySeconds):');
    lines.push('        if isinstance(delaySeconds, bool) or not isinstance(delaySeconds, (int, float)) or delaySeconds != delaySeconds or delaySeconds in (float("inf"), float("-inf")) or delaySeconds < 0:');
    lines.push('            raise ValueError("arcodio: publishLater needs a non-negative delay")');
    lines.push('        text = json.dumps({"payload": message, "attempts": 0, "id": str(uuid.uuid4())}, separators=(",", ":"), ensure_ascii=False)');
    lines.push('        due = int(time.time() * 1000) + int(delaySeconds * 1000)');
    lines.push('        return self._sql.outbox_append(str(uuid.uuid4()), topic, text, due)');
    lines.push('');
    lines.push('    queuePublish = publish');
    lines.push('    queuePublishLater = publishLater');
    lines.push('');
    lines.push('    def __getattr__(self, name):');
    lines.push('        return getattr(self._base, name)');
    lines.push('');
    lines.push('');
    lines.push('def outbox_loop():');
    lines.push('    while True:');
    lines.push('        try:');
    lines.push('            rows = SQL.outbox_pending(20)');
    lines.push('        except Exception as error:');
    lines.push('            sys.stderr.write("outbox poll failed: " + str(error) + "\\n")');
    lines.push('            time.sleep(0.25)');
    lines.push('            continue');
    lines.push('        if not rows:');
    lines.push('            time.sleep(0.1)');
    lines.push('            continue');
    lines.push('        for row in rows:');
    lines.push('            try:');
    lines.push('                CLIENT.publishEnvelope(str(row.get("topic")), str(row.get("payload")))');
    lines.push('                SQL.outbox_mark(str(row.get("id")))');
    lines.push('            except Exception as error:');
    lines.push('                # Leave the row pending; the next sweep retries it (at-least-once).');
    lines.push('                sys.stderr.write("outbox publish failed: " + str(error) + "\\n")');
    lines.push('');
    lines.push('');
    ioExpr = 'OutboxIo(' + ioExpr + ', SQL)';
  }
  if (hasIds) {
    // ids (B108.8o): `new()` is a v4 uuid from the stdlib, so it needs no
    // client; a store still answers every other name through the base io.
    lines.push('');
    lines.push('');
    lines.push('class IdsIo:');
    lines.push('    def __init__(self, base):');
    lines.push('        self._base = base');
    lines.push('');
    lines.push('    def new(self):');
    lines.push('        return str(uuid.uuid4())');
    lines.push('');
    lines.push('    def __getattr__(self, name):');
    lines.push('        return getattr(self._base, name)');
    lines.push('');
    lines.push('');
    ioExpr = 'IdsIo(' + ioExpr + ')';
  }
  if (hasHash) {
    // hash (B204): the same scrypt record Node writes, so a password sealed by
    // one kit verifies in the other, plus the deterministic content hashes.
    lines.push('');
    lines.push('');
    lines.push('class HashIo:');
    lines.push('    def __init__(self, base):');
    lines.push('        self._base = base');
    lines.push('');
    lines.push('    def hash(self, password):');
    lines.push('        salt = secrets.token_bytes(16)');
    lines.push('        digest = hashlib.scrypt(str(password).encode(), salt=salt, n=16384, r=8, p=1, dklen=32)');
    lines.push('        return "scrypt$" + salt.hex() + "$" + digest.hex()');
    lines.push('');
    lines.push('    def verify(self, password, stored):');
    lines.push('        parts = str(stored or "").split("$")');
    lines.push('        if len(parts) != 3 or parts[0] != "scrypt":');
    lines.push('            return False');
    lines.push('        try:');
    lines.push('            salt = bytes.fromhex(parts[1])');
    lines.push('            expected = bytes.fromhex(parts[2])');
    lines.push('        except ValueError:');
    lines.push('            return False');
    lines.push('        if not salt or not expected:');
    lines.push('            return False');
    lines.push('        actual = hashlib.scrypt(str(password).encode(), salt=salt, n=16384, r=8, p=1, dklen=len(expected))');
    lines.push('        return hmac.compare_digest(actual, expected)');
    lines.push('');
    lines.push('    @staticmethod');
    lines.push('    def _algo(algo):');
    lines.push('        name = str(algo or "").lower()');
    lines.push('        if name not in ("sha256", "sha512"):');
    lines.push('            raise ArcError("Invalid")');
    lines.push('        return name');
    lines.push('');
    lines.push('    def digest(self, algo, text):');
    lines.push('        return hashlib.new(self._algo(algo), str("" if text is None else text).encode()).hexdigest()');
    lines.push('');
    lines.push('    def hmac(self, algo, key, text):');
    lines.push('        return hmac.new(str(key or "").encode(), str("" if text is None else text).encode(), self._algo(algo)).hexdigest()');
    lines.push('');
    lines.push('    def __getattr__(self, name):');
    lines.push('        return getattr(self._base, name)');
    lines.push('');
    lines.push('');
    ioExpr = 'HashIo(' + ioExpr + ')';
  }
  if (hasBlob) {
    // B196: blob is a facade beside the store one, not a store: it wraps the
    // io a body already had, so io.get and io.blobGet work on one object.
    lines.push('');
    ioExpr = 'arcodio.BlobIo(' + ioExpr + ')';
  }
  if (hasVector) {
    lines.push('');
    ioExpr = 'arcodio.VectorIo(' + ioExpr + ')';
  }
  if (hasStream) {
    // B392: io.publish in a stream service reaches the websocket hub, as
    // Node's wsPublish does; a queue body keeps io.queuePublish for the
    // broker. Everything else falls through to the wrapped facade.
    lines.push('');
    lines.push('');
    lines.push('class StreamIo:');
    lines.push('    def __init__(self, base):');
    lines.push('        self._base = base');
    lines.push('');
    lines.push('    def publish(self, topic, message):');
    lines.push('        return ws_publish(topic, message)');
    lines.push('');
    lines.push('    def __getattr__(self, name):');
    lines.push('        if self._base is None:');
    lines.push('            raise AttributeError(name)');
    lines.push('        return getattr(self._base, name)');
    lines.push('');
    lines.push('');
    ioExpr = 'StreamIo(' + ioExpr + ')';
  }
  lines.push('IO = ' + ioExpr);
  lines.push('');
  if (ops.length === 0) lines.push('');
  for (const op of ops) {
    lines.push('');
    const body = bodies[op.name];
    if (body !== undefined) {
      lines.push(body.trimEnd());
      continue;
    }
    lines.push('def ' + op.name + '(input, io):');
    lines.push('    raise ArcError("NotImplemented")');
  }
  for (const op of internals) {
    lines.push('');
    const body = bodies[op.name];
    if (body !== undefined) {
      lines.push(body.trimEnd());
      continue;
    }
    lines.push('def ' + op.name + '(input, io):');
    lines.push('    raise ArcError("NotImplemented")');
  }
  for (const job of jobs) {
    if (job.saga !== null) continue;
    lines.push('');
    const body = bodies[job.name];
    if (body !== undefined) {
      lines.push(body.trimEnd());
      continue;
    }
    lines.push('def ' + job.name + '(input, io):');
    lines.push('    raise ArcError("NotImplemented")');
  }
  for (const schedule of schedules) {
    lines.push('');
    const body = bodies[schedule.name];
    if (body !== undefined) {
      lines.push(body.trimEnd());
      continue;
    }
    lines.push('def ' + schedule.name + '(input, io):');
    lines.push('    raise ArcError("NotImplemented")');
  }
  lines.push('');
  lines.push('def _normalize_path(path):');
lines.push('    path = path.replace(chr(92), "/")');
lines.push('    if not path.startswith("/"):');
lines.push('        return path');
lines.push('    segments = path.split("/")[1:]');
lines.push('    out = []');
lines.push('    trailing = False');
lines.push('    for index, segment in enumerate(segments):');
lines.push('        low = segment.lower()');
lines.push('        last = index == len(segments) - 1');
lines.push('        if low in (".", "%2e"):');
lines.push('            if last:');
lines.push('                trailing = True');
lines.push('            continue');
lines.push('        if low in ("..", ".%2e", "%2e.", "%2e%2e"):');
lines.push('            if out:');
lines.push('                out.pop()');
lines.push('            if last:');
lines.push('                trailing = True');
lines.push('            continue');
lines.push('        out.append(segment)');
lines.push('    result = "/" + "/".join(out)');
lines.push('    if trailing and not result.endswith("/"):');
lines.push('        result += "/"');
lines.push('    return result');
lines.push('');
lines.push('');
  // B392: the saga runner, the Python twin of the Node one. An internal op
  // body is a module-level function, so call_internal resolves it by name;
  // a failed step compensates completed steps in reverse and runs the
  // optional failure hook with {step, error}.
  if (svc.sagas.length > 0) {
    lines.push('SAGAS = {');
    for (const saga of svc.sagas) {
      lines.push('    ' + pythonString(saga.name) + ': [');
      for (const step of saga.steps) {
        lines.push('        {"name": ' + pythonString(step.name) + ', "call": ' + pythonString(step.call ?? '') +
          ', "compensate": ' + pythonString(step.compensate ?? '') + ', "retry": ' + (step.retry ?? 0) + '},');
      }
      lines.push('    ],');
    }
    lines.push('}');
    lines.push('');
    lines.push('');
    lines.push('def call_internal(ref, values, io):');
    lines.push('    fn = globals().get(ref)');
    lines.push('    if fn is None or not callable(fn):');
    lines.push('        raise RuntimeError("saga: unknown own op " + ref)');
    lines.push('    return fn(values, io)');
    lines.push('');
    lines.push('');
    lines.push('def run_saga(name, values, io, failure_op=None):');
    lines.push('    saga = SAGAS.get(name)');
    lines.push('    if saga is None:');
    lines.push('        raise RuntimeError("saga: unknown saga " + name)');
    lines.push('    completed = []');
    lines.push('    for step in saga:');
    lines.push('        attempts = int(step.get("retry") or 0) + 1');
    lines.push('        ok = False');
    lines.push('        last_error = None');
    lines.push('        for _attempt in range(attempts):');
    lines.push('            try:');
    lines.push('                out = call_internal(step["call"], values, io)');
    lines.push('                if isinstance(out, dict) and out.get("error"):');
    lines.push('                    raise RuntimeError("saga step " + step["name"] + " returned " + str(out["error"]))');
    lines.push('                ok = True');
    lines.push('                break');
    lines.push('            except Exception as error:');
    lines.push('                last_error = error');
    lines.push('        if not ok:');
    lines.push('            for done in reversed(completed):');
    lines.push('                if not done.get("compensate"):');
    lines.push('                    continue');
    lines.push('                try:');
    lines.push('                    call_internal(done["compensate"], values, io)');
    lines.push('                except Exception as error:');
    lines.push('                    sys.stderr.write("arcod: saga compensation failed: " + done["compensate"] + ": " + str(error) + "\\n")');
    lines.push('            outcome = {"status": "compensated", "step": step["name"], "error": str(last_error) if last_error is not None else ""}');
    lines.push('            if failure_op:');
    lines.push('                hook = globals().get(failure_op)');
    lines.push('                if hook is None or not callable(hook):');
    lines.push('                    sys.stderr.write("arcod: saga failure hook has no body: " + failure_op + "\\n")');
    lines.push('                else:');
    lines.push('                    try:');
    lines.push('                        hook({"step": outcome["step"], "error": outcome["error"]}, io)');
    lines.push('                    except Exception as error:');
    lines.push('                        sys.stderr.write("arcod: saga failure hook failed: " + failure_op + ": " + str(error) + "\\n")');
    lines.push('            return outcome');
    lines.push('        completed.append(step)');
    lines.push('    return {"status": "completed"}');
    lines.push('');
    lines.push('');
  }
  lines.push('ROUTES = [');
  const orderedRoutes = ops.filter((op) => !op.route!.path.endsWith('/*')).concat(ops.filter((op) => op.route!.path.endsWith('/*')));
  for (const op of orderedRoutes) lines.push('    (' + pythonString(op.route!.method) + ', re.compile(' + pythonString(pathPattern(op.route!.path)) + '), ' + pythonString(op.name) + '),');
  lines.push(']');
  lines.push('');
  // B326: the methods a path declares, in net/http's order. A HEAD is implied
  // by a GET route and the built-in probe and scrape are reads under the same
  // rule, so OPTIONS on an existing path is a 405 with Allow everywhere.
  lines.push('def allowed_for(path):');
  lines.push('    allowed = []');
  lines.push('    builtin = path in BUILTIN_PATHS');
  lines.push('    for method in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"):');
  lines.push('        if builtin and method in ("GET", "HEAD"):');
  lines.push('            allowed.append(method)');
  lines.push('            continue');
  lines.push('        for verb, pattern, _name in ROUTES:');
  lines.push('            if method == "HEAD" and verb == "GET" and pattern.match(path):');
  lines.push('                allowed.append("HEAD")');
  lines.push('                break');
  lines.push('            if (verb == method or verb == "ANY") and pattern.match(path):');
  lines.push('                allowed.append(method)');
  lines.push('                break');
  lines.push('    return allowed');
  lines.push('');
  lines.push('BUILTIN_PATHS = ["/healthz", "/metrics"]');
  lines.push('');
  lines.push('SUCCESS = {');
  for (const op of ops) lines.push('    ' + pythonString(op.name) + ': ' + (status.get(op.name) ?? 200) + ',');
  lines.push('}');
  lines.push('');
  lines.push('INPUT_KINDS = {');
  for (const op of ops.concat(internals)) {
    const table = Object.entries(op.inputKinds);
    if (table.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': {');
    for (const [name, kind] of table) lines.push('        ' + pythonString(name) + ': ' + pythonString(kind) + ',');
    lines.push('    },');
  }
  for (const job of jobs) {
    const table = Object.entries(job.inputKinds);
    if (table.length === 0) continue;
    lines.push('    ' + pythonString(job.name) + ': {');
    for (const [name, kind] of table) lines.push('        ' + pythonString(name) + ': ' + pythonString(kind) + ',');
    lines.push('    },');
  }
  lines.push('}');
  lines.push('');
  // B310: every parameter name in declaration order, so a raw body can fill
  // the one name the URL did not carry.
  lines.push('NAMES = {');
  for (const op of ops) {
    if (op.params.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': [' + op.params.map((name) => pythonString(name)).join(', ') + '],');
  }
  lines.push('}');
  lines.push('');
  lines.push('REQUIRED = {');
  for (const op of ops) {
    if (op.required.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': [' + op.required.map((name) => pythonString(name)).join(', ') + '],');
  }
  lines.push('}');
  lines.push('');
  // Every non-'?' parameter, whether it is demanded or defaulted: none of them
  // admits an explicit null (B171). The required list above is the subset the
  // request must carry.
  lines.push('STRICT = {');
  for (const op of ops) {
    if (op.strict.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': [' + op.strict.map((name) => pythonString(name)).join(', ') + '],');
  }
  lines.push('}');
  lines.push('');
  lines.push('DEFAULTS = {');
  for (const op of ops) {
    const entries = Object.entries(op.defaults);
    if (entries.length === 0) continue;
    lines.push('    ' + pythonString(op.name) + ': {');
    for (const [name, item] of entries) lines.push('        ' + pythonString(name) + ': ' + pythonValue(item.value) + ',');
    lines.push('    },');
  }
  lines.push('}');
  lines.push('');
  // B309: the same per-operation ceiling the Node and Go runtimes apply.
  // Only an operation whose bytes parameter is not the 64 KiB default gets
  // an entry; a lookup miss keeps the default.
  lines.push('BODY_LIMITS = {');
  for (const op of ops) {
    const declared = svc.contract.find((item) => item.kind === 'op' && item.name === op.name);
    if (!declared) continue;
    const lim = bodyLimits(mod, declared);
    if (lim.min === 1 && lim.max === 64 * 1024) continue;
    const name = bytesParamOf(mod, declared)?.name ?? '';
    lines.push('    ' + pythonString(op.name) + ': (' + lim.min + ', ' + lim.max + ', ' + pythonString(name) + '),');
  }
  lines.push('}');
  lines.push('');
  lines.push('');
  lines.push('def coerce(kind, value, from_url=True, name="parameter"):');
  lines.push('    if value is None:');
  lines.push('        return None');
  lines.push('    if not from_url:');
  lines.push('        # The body is typed by JSON itself: 3 is a number, "3" is a string,');
  lines.push('        # and 3.7 is not 3. It is only checked here, never parsed, because');
  lines.push('        # the Node and Go runtimes refuse it as Invalid (B233).');
  lines.push('        if kind == "int":');
  lines.push('            if not isinstance(value, int) or isinstance(value, bool):');
  lines.push('                raise ArcError("Invalid", name + " must be an integer")');
  lines.push('            return value');
  lines.push('        if kind in ("number", "decimal", "float"):');
  lines.push('            if isinstance(value, bool) or not isinstance(value, (int, float)):');
  lines.push('                raise ArcError("Invalid", name + " must be a number")');
  lines.push('            return value');
  lines.push('        if kind == "bool":');
  lines.push('            if not isinstance(value, bool):');
  lines.push('                raise ArcError("Invalid", name + " must be a boolean")');
  lines.push('            return value');
  lines.push('        return value');
  lines.push('    # A URL carries text, so its "3" is the int 3.');
  lines.push('    if kind == "int":');
  lines.push('        text = str(value).strip()');
  lines.push('        try:');
  lines.push('            number = float(text) if text else None');
  lines.push('        except ValueError:');
  lines.push('            number = None');
  lines.push('        if number is None or not number.is_integer():');
  lines.push('            raise ArcError("Invalid", name + " must be an integer")');
  lines.push('        return int(number)');
  lines.push('    if kind in ("number", "decimal", "float"):');
  lines.push('        try:');
  lines.push('            return float(str(value).strip())');
  lines.push('        except ValueError:');
  lines.push('            raise ArcError("Invalid", name + " must be a number")');
  lines.push('    if kind == "bool":');
  lines.push('        if isinstance(value, bool):');
  lines.push('            return value');
  lines.push('        return str(value).lower() in ("true", "1", "yes")');
  lines.push('    return value');
  lines.push('');
  lines.push('');
  if (txOps.length > 0) {
    lines.push('TRANSACTIONAL = frozenset((' + txOps.map((name) => pythonString(name) + ',').join(' ') + '))');
    lines.push('');
  }
  lines.push(...pythonGuardTables(svc, guardsOn));
  lines.push('def dispatch(name, values, from_url):');
  lines.push('    for field, kind in INPUT_KINDS.get(name, {}).items():');
  lines.push('        values[field] = coerce(kind, values.get(field), field in from_url, field)');
  lines.push('    _pre_guard(name, values)');
  if (txOps.length > 0) {
    lines.push('    if name in TRANSACTIONAL:');
    lines.push('        ' + txClient + '.begin()');
    lines.push('        try:');
    lines.push('            result = globals()[name](values, IO)');
    lines.push('            ' + txClient + '.commit()');
    lines.push('            _post_guard(name, values, result)');
    lines.push('            return result');
    lines.push('        except Exception:');
    lines.push('            try:');
    lines.push('                ' + txClient + '.rollback()');
    lines.push('            except Exception:');
    lines.push('                pass');
    lines.push('            raise');
    lines.push('    result = globals()[name](values, IO)');
    lines.push('    _post_guard(name, values, result)');
    lines.push('    return result');
  } else {
    lines.push('    result = globals()[name](values, IO)');
    lines.push('    _post_guard(name, values, result)');
    lines.push('    return result');
  }
  if (jobs.length > 0) {
    lines.push('');
    lines.push('');
    // The retry/dead-letter wire is the Node runtime one (B143): a Python
    // consumer drains a topic a Node or Go publisher wrote, and the other
    // way round, because the keys, the envelope and the backoff match.
    lines.push('QUEUE_POLL = 0.1  # the Node runtime polls every 100ms');
    lines.push('');
    lines.push('');
    lines.push('def _attempts(value):');
    // The contract declares attempts int, and the dead-letter reader falls
    // back to 0 for any other type: bool and strings included, as Go and Node
    // do. A fractional number truncates toward zero like Go int(attempts).
    lines.push('    if isinstance(value, bool) or not isinstance(value, (int, float)):');
    lines.push('        return 0');
    lines.push('    if isinstance(value, float):');
    lines.push('        if value != value or abs(value) == float("inf"):');
    lines.push('            return 0');
    lines.push('        return int(value)');
    lines.push('    return value');
    lines.push('');
    lines.push('');
    lines.push('def retry_delay(attempts):');
    lines.push('    """The Node backoff: 250ms, 500ms, 1s, ... capped at 30s."""');
    lines.push('    delay = 0.25');
    lines.push('    for _ in range(max(0, attempts - 1)):');
    lines.push('        if delay >= 30.0:');
    lines.push('            break');
    lines.push('        delay *= 2');
    lines.push('    return min(30.0, delay)');
    lines.push('');
    lines.push('');
    lines.push('def warn_extra_keys(topic, params, payload):');
    lines.push('    \"\"\"The Node warnExtraKeys: a key the job does not declare never');
    lines.push('    reaches the body and the message is acked, so one line names the');
    lines.push('    extras. Names only, never values.\"\"\"');
    lines.push('    if not params or not isinstance(payload, dict):');
    lines.push('        return');
    lines.push('    if len(params) == 1 and params[0] not in payload:');
    lines.push('        return');
    lines.push('    declared = set(params)');
    lines.push('    extra = [key for key in payload if key not in declared]');
    lines.push('    if not extra:');
    lines.push('        return');
    lines.push('    print("arcod: queue " + topic + ": payload carries " + ", ".join(extra) + " beyond the declared parameters; the job does not receive them", file=sys.stderr)');
    lines.push('');
    lines.push('');
    lines.push('def job_input(params, payload):');
    lines.push('    """The Node consumerInput: one parameter takes the field of that name,');
    lines.push('    or the whole payload when it has no such field; several take their own');
    lines.push('    fields and None where the publisher sent nothing."""');
    lines.push('    if not params:');
    lines.push('        return {}');
    lines.push('    if len(params) == 1:');
    lines.push('        name = params[0]');
    lines.push('        if isinstance(payload, dict) and name in payload:');
    lines.push('            return {name: payload[name]}');
    lines.push('        return {name: payload}');
    lines.push('    values = payload if isinstance(payload, dict) else {params[0]: payload}');
    lines.push('    return {name: values.get(name) for name in params}');
    for (const job of jobs) {
      lines.push('');
      lines.push('');
      lines.push(pythonConsumer(job));
    }
  }
  if (schedules.length > 0) {
    if (schedules.some((item) => item.cron !== null)) {
      lines.push('');
      lines.push('');
      lines.push(String.raw`def _cron_field_matches(field, index, value):
    bounds = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))[index]
    for part in field.split(","):
        pieces = part.split("/")
        step = int(pieces[1]) if len(pieces) > 1 else 1
        if pieces[0] == "*":
            low, high = bounds
        else:
            ends = [int(item) for item in pieces[0].split("-")]
            low = ends[0]
            high = ends[1] if len(ends) > 1 else low
        for at in range(low, high + 1, step):
            wanted = 0 if index == 4 and at == 7 else at
            if wanted == value:
                return True
    return False


def _cron_matches(expr, when):
    fields = expr.split()
    return (_cron_field_matches(fields[0], 0, when.minute)
            and _cron_field_matches(fields[1], 1, when.hour)
            and _cron_field_matches(fields[2], 2, when.day)
            and _cron_field_matches(fields[3], 3, when.month)
            and _cron_field_matches(fields[4], 4, (when.weekday() + 1) % 7))


def _next_cron_delay(expr):
    now = datetime.datetime.now()
    start = now.replace(second=0, microsecond=0) + datetime.timedelta(minutes=1)
    for step in range(366 * 24 * 60 * 2):
        at = start + datetime.timedelta(minutes=step)
        if _cron_matches(expr, at):
            return max(0.0, (at - datetime.datetime.now()).total_seconds())
    return 60.0`);
    }
    for (const schedule of schedules) {
      lines.push('');
      lines.push('');
      lines.push(pythonScheduler(schedule));
    }
  }
  lines.push('');
  // B325: net/http refuses a Host value with a byte outside the host grammar
  // (RFC 3986 3.2.2) as 400 "malformed Host header"; llhttp and the python
  // handler took any value, so a proxy that spliced a second name into Host
  // reached a route the Go kit had already refused. The set is the one
  // net/http accepts: alnum, the sub-delims, '%', ':' and the IPv6 brackets.
  lines.push(String.raw`HOST_CHARS = frozenset("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!$%&'()*+,-.:;=[]_~")`);
  // B341: a field-name is a token (RFC 9110 5.1), so a space inside it is not
  // one; llhttp and net/http answer 400. The value may hold HTAB, SP, visible
  // ASCII or obs-text, but not NUL, DEL or another control byte.
  lines.push("TOKEN_CHARS = frozenset(\"!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\");");
  lines.push('');
  lines.push('');
  // B358: the email parser splits a bare CR in a header into two lines and
  // keeps no defect, so "Host: x\rX: y" reached a route Python accepted while
  // llhttp answered 400. A tiny proxy captures the exact header bytes that
  // parse_request reads, then route() refuses any line that is not CRLF-ended
  // or carries a CR of its own.
  lines.push('class _RawHead:');
  lines.push('    def __init__(self, stream):');
  lines.push('        self.stream = stream');
  lines.push('        self.lines = []');
  lines.push('    def readline(self, size=-1):');
  lines.push('        line = self.stream.readline(size)');
  lines.push('        if line:');
  lines.push('            self.lines.append(line)');
  lines.push('        return line');
  lines.push('    def __getattr__(self, name):');
  lines.push('        return getattr(self.stream, name)');
  lines.push('');
  // B361: RFC 7230 3.5 says to ignore empty CRLF lines before the request
  // line; the stdlib read the first CRLF as the request line and stayed
  // silent, while llhttp answered 200. The stdlib reads the request line in
  // handle_one_request before parse_request wraps the stream, so the skip
  // lives there, with a one-line pushback so the real line is not lost.
  lines.push('class _Pushback:');
  lines.push('    def __init__(self, stream, line):');
  lines.push('        self.stream = stream');
  lines.push('        self.line = line');
  lines.push('    def readline(self, size=-1):');
  lines.push('        if self.line is not None:');
  lines.push('            line, self.line = self.line, None');
  lines.push('            return line');
  lines.push('        return self.stream.readline(size)');
  lines.push('    def __getattr__(self, name):');
  lines.push('        return getattr(self.stream, name)');
  lines.push('');
  lines.push('class Handler(BaseHTTPRequestHandler):');
  lines.push('    server_version = "arcod/python"');
  lines.push('    # HEAD answers the GET route with the same status and headers but no');
  lines.push('    # body, as the Node and Go runtimes do; without it Python answered 501.');
  lines.push('    head_only = False');
  lines.push('    raw_head_lines = []');
  lines.push('');
  lines.push('    def parse_request(self):');
  // B365: the stdlib answers 505 for every HTTP/2.x/3.x/9.x before route()
  // runs, while llhttp accepts only 0.9, 1.0, 1.1 and 2.0 and answers 400
  // for the rest. Refuse the other major versions here, keeping 2.0's 505.
  lines.push('        line = getattr(self, "raw_requestline", b"")');
  lines.push('        parts = line.rstrip(b"\\r\\n").split(b" ")');
  lines.push('        if len(parts) == 3 and parts[2].startswith(b"HTTP/") and parts[2] != b"HTTP/2.0":');
  lines.push('            number = parts[2][5:].split(b".")');
  lines.push('            if len(number) == 2 and number[0].isdigit() and number[1].isdigit() and int(number[0]) >= 2:');
  lines.push('                self.requestline = line.decode("iso-8859-1").rstrip("\\r\\n")');
  lines.push('                self.request_version = "HTTP/1.1"');
  lines.push('                self.close_connection = True');
  lines.push('                self.send_error(400, "invalid request line")');
  lines.push('                return False');
  lines.push('        guard = _RawHead(self.rfile)');
  lines.push('        self.rfile = guard');
  lines.push('        try:');
  lines.push('            ok = super().parse_request()');
  lines.push('        finally:');
  lines.push('            self.rfile = guard.stream');
  lines.push('        self.raw_head_lines = guard.lines');
  lines.push('        return ok');
  lines.push('');
  lines.push('    def handle_one_request(self):');
  lines.push('        line = self.rfile.readline(65537)');
  lines.push('        while line == b"\\r\\n":');
  lines.push('            line = self.rfile.readline(65537)');
  lines.push('        inner = self.rfile');
  lines.push('        self.rfile = _Pushback(inner, line)');
  lines.push('        try:');
  lines.push('            super().handle_one_request()');
  lines.push('        finally:');
  lines.push('            self.rfile = inner');
  lines.push('');
  lines.push('    def do_HEAD(self):');
  lines.push('        self.head_only = True');
  lines.push('        self.route("GET")');
  lines.push('');
  lines.push('    def do_GET(self):');
  lines.push('        self.route("GET")');
  lines.push('');
  lines.push('    def do_POST(self):');
  lines.push('        self.route("POST")');
  lines.push('');
  lines.push('    def do_PUT(self):');
  lines.push('        self.route("PUT")');
  lines.push('');
  lines.push('    def do_PATCH(self):');
  lines.push('        self.route("PATCH")');
  lines.push('');
  lines.push('    def do_DELETE(self):');
  lines.push('        self.route("DELETE")');
  // B326: without do_OPTIONS this handler answered 501 "Unsupported method",
  // while net/http answered 405 with Allow for a path that exists and 404 for
  // one that does not. The route below makes the same two answers.
  lines.push('');
  lines.push('    def do_OPTIONS(self):');
  lines.push('        self.route("OPTIONS")');
  // B333: CONNECT names an authority, not a path. Without do_CONNECT the
  // stdlib answered 501 with an HTML page, while llhttp's kit answered 400 and
  // net/http fell through to its mux and answered 404. One request, three
  // servers; the authority-form target is refused as an invalid target, the
  // same rule the asterisk-form got in B327.
  lines.push('');
  lines.push('    def do_CONNECT(self):');
  lines.push('        self.route("CONNECT")');
  // B339: TRACE is a standard method the route table does not declare.
  // Without do_TRACE the stdlib answered 501 with an HTML page, while node
  // and go parse it and answer 405 with Allow on an existing path (404 on a
  // missing one), the same rule B326 set for OPTIONS.
  lines.push('');
  lines.push('    def do_TRACE(self):');
  lines.push('        self.route("TRACE")');
  // B343: any HTTP method token the route table does not declare used to fall
  // through BaseHTTPRequestHandler's missing do_<METHOD> and answer 501 with an
  // HTML page (PROPFIND and every other extension method). llhttp and net/http
  // pass the token to the route table and answer 405 with Allow on a declared
  // path (404 on an unknown one), so every method reaches the same lookup.
  lines.push('');
  if (hasStream) {
    // B392: the websocket handshake sits on /ws with ?topic=, the same path
    // and ready frame as Node. Every refusal is an http answer before 101,
    // so a client can tell a bad topic from an outage.
    lines.push('    def ws_refuse(self, code, reason):');
    lines.push('        self.close_connection = True');
    lines.push('        try:');
    lines.push('            self.wfile.write(("HTTP/1.1 " + str(code) + " " + reason + "\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n").encode("utf-8"))');
    lines.push('            self.wfile.flush()');
    lines.push('        except OSError:');
    lines.push('            pass');
    lines.push('');
    lines.push('    def ws_upgrade(self):');
    lines.push('        parsed = urlsplit(self.path)');
    lines.push('        if parsed.path != WS_PATH:');
    lines.push('            return self.ws_refuse(404, "Not Found")');
    lines.push('        key = (self.headers.get("sec-websocket-key") or "").strip()');
    lines.push('        topic = (parse_qs(parsed.query, keep_blank_values=True).get("topic") or [""])[0][:200]');
    lines.push('        if not key or not topic:');
    lines.push('            return self.ws_refuse(400, "Bad Request")');
    lines.push('        with WS_LOCK:');
    lines.push('            if len(WS_TOPICS.get(topic) or ()) >= WS_MAX_CLIENTS:');
    lines.push('                return self.ws_refuse(503, "Service Unavailable")');
    lines.push('        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("utf-8")).digest()).decode("ascii")');
    lines.push('        self.wfile.write(("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n").encode("utf-8"))');
    lines.push('        self.wfile.flush()');
    lines.push('        self.close_connection = True');
    lines.push('        client = WSClient(self.connection, topic)');
    lines.push('        ws_join(client)');
    lines.push('        client.send(0x1, json.dumps({"type": "ready", "topic": topic}, separators=(",", ":"), ensure_ascii=False))');
    lines.push('        _ws_loop(client, self.rfile)');
    lines.push('');
  }
  lines.push('    def __getattr__(self, name):');
  lines.push('        if name.startswith("do_") and len(name) > 3:');
  lines.push('            return lambda: self.route(name[3:])');
  lines.push('        raise AttributeError(name)');
  lines.push('');
  lines.push('    def route(self, method):');
  // B363: methods are uppercase tokens in llhttp; a lowercase command (get) or
  // a non-token byte (GE(T) is refused with 400 before the route table, while
  // Python handed both to the router as an unknown method and answered 405.
  lines.push('        if not method or any(ch not in TOKEN_CHARS for ch in method) or any("a" <= ch <= "z" for ch in method):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid method"})');
  lines.push('        if method == "CONNECT":');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request target"})');
  // B340: a tab between the request-line parts is not the SP RFC 9112 3.1
  // names; llhttp and net/http answer 400, while BaseHTTPRequestHandler's
  // str.split() accepted it and routed the request. A header line with no
  // name (`: v`) is dropped by the email parser and recorded as a defect;
  // node and go refuse the same line with 400, so the defect is named here.
  // B344: the request line is a method, SP, target, SP, version; no control
  // byte or DEL belongs in it (RFC 9110 5.5 allows only SP and HTAB as
  // whitespace, and HTAB is not the SP this line names). llhttp and net/http
  // answer 400 to a control byte in the target, while Python routed it.
  lines.push('        if any(ord(ch) < 32 or ord(ch) == 127 for ch in self.requestline):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request line"})');
  // B348: the request line has no leading or trailing space: RFC 9112 3.1
  // spells it method SP target SP version, and llhttp and net/http answer
  // 400 when a space precedes the method or follows the version. The Python
  // parser split on any whitespace and stripped both, so " POST ..." and
  // "... HTTP/1.1 " reached the operation.
  lines.push('        if self.requestline[:1] == " " or self.requestline[-1:] == " ":');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request line"})');
  // B347: HTTP-version is exactly HTTP/ plus one digit, a dot and one digit
  // (RFC 9112 2.3). llhttp and net/http answer 400 to HTTP/1.10 and HTTP/01.1,
  // while BaseHTTPRequestHandler compared the version strings and routed the
  // request to the operation.
  // B358: a request line with no version is HTTP/0.9 in the stdlib, and
  // BaseHTTPRequestHandler then answers without a status line or headers.
  // Node answers 505 HTTP Version Not Supported, so the same refusal is sent
  // here through send_error, which restores HTTP/1.1 while replying.
  // B363: the request line has a method and a non-empty target. BaseHTTPRequestHandler
  // falls back to HTTP/0.9 on an empty target (GET  HTTP/1.1) and this kit
  // answered 505; llhttp answers 400. A real two-part HTTP/0.9 line still
  // reaches the 505 below, and a double space before the version stays
  // accepted as llhttp accepts it (B362 corpus).
  lines.push('        parts = self.requestline.split()');
  lines.push('        if (" HTTP/" in self.requestline and len(parts) != 3) or (" HTTP/" not in self.requestline and len(parts) != 2):');
  lines.push('            return self.send_error(400)');
  lines.push('        if self.request_version == "HTTP/0.9":');
  lines.push('            return self.send_error(505)');
  lines.push('        version = self.request_version');
  lines.push('        if len(version) != 8 or version[0:5] != "HTTP/" or version[5] not in "0123456789" or version[6] != "." or version[7] not in "0123456789":');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request line"})');
  // B363: this kit speaks HTTP/1.0 and HTTP/1.1; llhttp refuses HTTP/1.2
  // with 400 while BaseHTTPRequestHandler accepted any 1.x minor.
  // B365: llhttp accepts only HTTP/0.9, 1.0, 1.1 and 2.0; HTTP/3.0 and
  // HTTP/9.9 are 400 before the handler, while the stdlib answered 505.
  lines.push('        if version not in ("HTTP/1.0", "HTTP/1.1", "HTTP/2.0"):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request line"})');
  // B358: a header line is CRLF-terminated and carries no CR of its own.
  lines.push('        if any(b"\\r" in line[:-2] or not line.endswith(b"\\r\\n") for line in self.raw_head_lines):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid header line"})');
  lines.push('        if self.headers.defects:');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid header line"})');
  lines.push('        if any(any(ch not in TOKEN_CHARS for ch in name) for name, _ in self.headers.raw_items()):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid header name"})');
  lines.push('        if any(ch != "\\t" and (ord(ch) < 32 or ord(ch) == 127) for _, value in self.headers.raw_items() for ch in value):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid header value"})');
  // B332: an expectation this kit does not understand is 417, as llhttp and
  // net/http answer before the route runs. Python never looked at the field,
  // so a POST with "Expect: magic" answered 201 instead of 417. The response
  // carries no body and closes the connection, as net/http does.
  lines.push('        expect = (self.headers.get("expect") or "").strip().lower()');
  lines.push('        if expect and expect != "100-continue":');
  lines.push('            self.send_response(417)');
  lines.push('            self.send_header("content-length", "0")');
  lines.push('            self.send_header("connection", "close")');
  lines.push('            self.end_headers()');
  lines.push('            self.close_connection = True');
  lines.push('            return');
  // B323: HTTP/1.1 requires a Host field (RFC 9112 3.2). llhttp and net/http
  // answer 400 for a request without one; Python's handler read the path as
  // usual, so a proxy that strips Host reached the route it could not reach
  // elsewhere. An empty Host stays accepted, as llhttp accepts it.
  lines.push('        if self.request_version != "HTTP/1.0" and self.headers.get("host") is None:');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "missing Host header"})');
  // B324: one request carries one Host field. RFC 9112 3.2 makes a repeat a
  // 400, and net/http answers 400 for one in either HTTP version; llhttp
  // accepted the second line and Python read only the first, so a proxy that
  // appended a Host reached a route the Go kit had already refused. The check
  // does not ask the version: two Host lines are ambiguous in HTTP/1.0 too.
  lines.push('        if len(self.headers.get_all("host") or []) > 1:');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "multiple Host headers"})');
  // B325: the value itself has to be a host. net/http answers 400 "malformed
  // Host header" for a byte outside RFC 3986 3.2.2; llhttp kept the value and
  // so did this handler, so "Host: good.example attacker.example" reached a
  // route net/http had refused. HTTP/1.0 is checked too, and an empty Host
  // stays accepted.
  lines.push('        host_line = (self.headers.get_all("host") or [""])[0]');
  lines.push('        if any(ch not in HOST_CHARS for ch in host_line):');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "malformed Host header"})');
  if (hasStream) {
    lines.push('        if (self.headers.get("upgrade") or "").strip().lower() == "websocket":');
    lines.push('            return self.ws_upgrade()');
  }
  lines.push('        parsed = urlsplit(self.path)');
  // B208: a route value may carry %2F — the body names an object key with a
  // slash, and Node/Go read exactly that key. Unquoting the path before the
  // match turned 'conformance%2Freport.csv' into two segments, so [^/]+ missed
  // it and check-clean service answered 404 for an object both other kits
  // served. Match the raw path, unquote the captured value.
  // B327: asterisk-form is not a path. net/http answers OPTIONS * with a
  // bare 200 and GET * with 400; Python matched nothing and answered 404.
  lines.push('        if self.path == "*":');
  lines.push('            if method == "OPTIONS":');
  lines.push('                self.send_response(200)');
  lines.push('                self.send_header("content-length", "0")');
  lines.push('                self.end_headers()');
  lines.push('                return');
  lines.push('            return self.reply(400, {"error": "Invalid", "message": "invalid request target"})');
  // B357: http.server rewrites a leading '//v1/echo' to '/v1/echo' before
  // the handler sees it (its open-redirect guard), so Python routed a path
  // Node and Go answer 404 for. Match the raw target: no double slash in
  // the path is a route.
  lines.push('        raw_path = self.requestline.split()[1].split("?", 1)[0]');
  lines.push('        if raw_path.startswith("//"):');
  lines.push('            return self.reply(404, {"error": "NotFound", "message": "not found"})');
  lines.push('        path = _normalize_path(parsed.path)');
  lines.push('        if "//" in path:');
  lines.push('            return self.reply(404, {"error": "NotFound", "message": "not found"})');
  lines.push('        if method == "GET" and path == "/healthz":');
  if (hasSql) {
    lines.push('            try:');
    lines.push('                IO.ping()');
    lines.push('            except Exception:');
    lines.push('                return self.reply(503, {"status": "degraded", "sql": "down"})');
    lines.push('            return self.reply(200, {"status": "ok", "service": ' + pythonString(svc.name) + ', "sql": "up"})');
  } else if (hasStore) {
    // The probe names the store it pinged, like the Node and Go runtimes: a
    // service whose redis is gone answers 503 degraded, not 200 ok.
    lines.push('            try:');
    lines.push('                IO.ping()');
    lines.push('            except Exception:');
    lines.push('                return self.reply(503, {"status": "degraded", "kv": "down"' + (hasOlap ? ', "olap": "down"' : '') + '})');
    lines.push('            return self.reply(200, {"status": "ok", "service": ' + pythonString(svc.name) + ', "kv": "up"' + (hasOlap ? ', "olap": "up"' : '') + '})');
  } else if (hasOlap) {
    // B353: an olap-only service probes ClickHouse with SELECT 1 and names it,
    // the shape the Node and Go runtimes answer.
    lines.push('            try:');
    lines.push('                IO.ping()');
    lines.push('            except Exception:');
    lines.push('                return self.reply(503, {"status": "degraded", "olap": "down"})');
    lines.push('            return self.reply(200, {"status": "ok", "service": ' + pythonString(svc.name) + ', "olap": "up"})');
  } else {
    lines.push('            return self.reply(200, {"status": "ok", "service": ' + pythonString(svc.name) + '})');
  }
  lines.push('        for verb, pattern, name in ROUTES:');
  lines.push('            if verb != method and verb != "ANY":');
  lines.push('                continue');
  lines.push('            match = pattern.match(path)');
  lines.push('            if not match:');
  lines.push('                continue');
  lines.push('            values = match.groupdict()');
  lines.push('            values = {key: unquote(found) for key, found in values.items()}');
  // A path capture and a query value are text: those are the names coerce
  // parses. A JSON body arrives typed and is only checked (B233).
  lines.push('            from_url = {key for key, found in values.items() if found is not None}');
  // parse_qs drops a blank value by default: '?q=' then looked like an absent
  // parameter and a required one answered 400. Presence and emptiness differ.
  // B365: repeated query keys take the first value, as URLSearchParams.get
  // does in Node (this kit used to take the last).
  lines.push('            for key, found in parse_qs(parsed.query, keep_blank_values=True).items():');
  lines.push('                values[key] = found[0]');
  lines.push('                from_url.add(key)');
  lines.push('            limit = BODY_LIMITS.get(name)');
  lines.push('            # B309: the route ceiling refuses the announced length before the');
  lines.push('            # read; a route without bytes keeps the 64 KiB default.');
  lines.push('            ceiling = (limit[1] if limit else 64 * 1024) + 4096');
  lines.push('            # B312: an HTTP/1.1 client may stream a body with');
  lines.push('            # Transfer-Encoding: chunked and no content-length. Node and Go');
  lines.push('            # read that stream; Python read only content-length, so an');
  lines.push('            # uploaded file looked empty ("blob must be at least 1 bytes").');
  // B324: Transfer-Encoding is one field naming one coding chain. llhttp
  // answers 400 to a repeated field and net/http 501; Python read the first
  // "chunked" and decoded a stream the header had named twice. The repeat is
  // refused before any coding is inspected.
  lines.push('            encodings = self.headers.get_all("transfer-encoding") or []');
  lines.push('            if len(encodings) > 1:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "multiple transfer-encoding headers"})');
  // B328: the coding chain is a list, and chunked is the only coding this kit
  // decodes. net/http answers 501 to any other coding; Python used a substring
  // test, so "gzip, chunked" decoded the frames and handed gzip bytes to the
  // route as its body. A coding it does not decode is refused before the body
  // is read - 501 as in net/http, not the 400 the first half of B319 chose.
  lines.push('            codings = [item.strip().lower() for item in (self.headers.get("transfer-encoding") or "").split(",") if item.strip()]');
  // B346: a present Transfer-Encoding field must name at least one coding.
  // llhttp answers 400 to an empty field; net/http answers 501 (documented
  // in DECISIONS). This kit found an empty list and read a body of length 0.
  lines.push('            if self.headers.get("transfer-encoding") is not None and not codings:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid transfer-encoding"})');
  // B363: RFC 9112 6.1 makes chunked the last coding; llhttp answers 400 to
  // "chunked, gzip" while this kit found the non-chunked coding and 501.
  lines.push('            if "chunked" in codings and codings[-1] != "chunked":');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid transfer-encoding"})');
  lines.push('            chunked = "chunked" in codings');
  lines.push('            if any(coding != "chunked" for coding in codings):');
  lines.push('                return self.reply(501, {"error": "NotImplemented", "message": "unsupported transfer-encoding"})');
  // B342: RFC 9112 6.1 forbids applying chunked twice; llhttp answers 400 to
  // "Transfer-Encoding: chunked, chunked", while this kit found the word and
  // decoded the stream (net/http answers 501, documented in DECISIONS).
  lines.push('            if codings.count("chunked") > 1:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid transfer-encoding"})');
  lines.push('            # B319: Transfer-Encoding next to Content-Length is the classic');
  lines.push('            # smuggling pair. llhttp refuses the pair outright; net/http drops');
  lines.push('            # Content-Length and reads the chunked stream (probed 2026-12-13: 200),');
  lines.push('            # so this kit takes the safe reading llhttp has and answers 400.');
  lines.push('            # B328 turned the undecoded-coding branch into the 501 net/http answers.');
  lines.push('            if chunked and self.headers.get("content-length") is not None:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "content-length with transfer-encoding"})');

  lines.push('            # B321: two Content-Length values that disagree make the body');
  lines.push('            # ambiguous - llhttp refuses any repeat, Go refuses a differing');
  lines.push('            # one, and Python read the first as the body while a proxy might');
  lines.push('            # read the second. Identical repeats stay accepted, as in Go.');
  lines.push('            lengths = self.headers.get_all("content-length") or []');
  lines.push('            if len({value.strip() for value in lengths}) > 1:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid content-length"})');
  lines.push('            # B320: a Content-Length is a run of ASCII digits. int() also');
  lines.push('            # read +3, 1_0 and a bare space as numbers, so a length llhttp');
  lines.push('            # and net/http both refuse became a real body here.');
  // B345: Content-Length is 1*DIGIT, so a present but empty (or blank)
  // field is invalid. llhttp and net/http answer 400; this kit skipped the
  // digit check when the stripped text was empty and read a length of 0.
  lines.push('            if any(not value.strip() or any(ch not in "0123456789" for ch in value.strip()) for value in lengths):');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid content-length"})');
  lines.push('            # A content-length that is not a number used to raise ValueError');
  lines.push('            # out of the handler and drop the socket; Node and Go answer 400.');
  lines.push('            try:');
  lines.push('                length = 0 if chunked else int(self.headers.get("content-length") or 0)');
  lines.push('            except ValueError:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid content-length"})');
  lines.push('            if length < 0:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "invalid content-length"})');
  // B322: GET, HEAD and DELETE carry their parameters in the URL, and Node
  // and Go never read their body. Python judged the announced length and read
  // it: a GET with a 200000-byte Content-Length answered 400 where the same
  // request answered the route in Node and Go, and a length under the ceiling
  // made the handler wait for bytes the caller never sent. The body of a
  // bodiless method is neither input nor a size to judge; the header-shape
  // checks above still run, because llhttp refuses them at parse time.
  lines.push('            bodiless = method in ("GET", "HEAD", "DELETE")');
  lines.push('            if not bodiless and length > ceiling:');
  lines.push('                if limit:');
  lines.push('                    return self.reply(400, {"error": "Invalid", "message": limit[2] + " must be at most " + str(limit[1]) + " bytes"})');
  lines.push('                return self.reply(400, {"error": "Invalid"})');
  // B332: a 100-continue expectation is answered before the body is read, the
  // way net/http does it. Without the interim response a client that waits for
  // it keeps the connection open and the body never comes; curl waits a second
  // and sends anyway, but a strict client hangs. The interim line names HTTP/1.1
  // because the expectation only exists in that version.
  lines.push('            if expect == "100-continue" and self.request_version >= "HTTP/1.1" and not bodiless and (chunked or length):');
  lines.push('                self.wfile.write(b"HTTP/1.1 100 Continue\\r\\n\\r\\n")');
  lines.push('            raw = b""');
  lines.push('            over = False');
  lines.push('            bad = False');
  lines.push('            trailer_over = False');
  lines.push('            if chunked and not bodiless:');
  lines.push('                raw, over, bad, trailer_over = self.read_chunked(ceiling)');
  lines.push('            elif length and not bodiless:');
  lines.push('                raw = self.rfile.read(length)');
  lines.push('            if over:');
  lines.push('                if limit:');
  lines.push('                    return self.reply(400, {"error": "Invalid", "message": limit[2] + " must be at most " + str(limit[1]) + " bytes"})');
  lines.push('                return self.reply(400, {"error": "Invalid"})');
  lines.push('            if trailer_over:');
  lines.push('                return self.reply(431, {"error": "Too Large", "message": "trailer section too large"})');
  lines.push('            if bad:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "malformed chunked body"})');
  lines.push('            # GET, HEAD and DELETE carry their parameters in the URL, as the');
  lines.push('            # Node and Go runtimes and the generated client already do; a body');
  lines.push('            # is drained so keep-alive stays correct, then ignored.');
  lines.push('            if method in ("GET", "HEAD", "DELETE"):');
  lines.push('                raw = b""');
  lines.push('            if raw:');
  lines.push('                    media = (self.headers.get("content-type") or "").split(";")[0].strip().lower()');
  lines.push('                    if media == "application/json" or media.endswith("+json"):');
  // B377: Python's json.loads accepts a UTF-8 BOM in bytes while Node's
  // JSON.parse and Go's json.Unmarshal refuse it; the three kits agree on 400.
  lines.push('                        if raw.startswith(b"\\xef\\xbb\\xbf"):');
  lines.push('                            return self.reply(400, {"error": "Invalid", "message": "body is not JSON"})');
  lines.push('                        try:');
  lines.push('                            body = json.loads(raw)');
  lines.push('                        except ValueError:');
  lines.push('                            return self.reply(400, {"error": "Invalid", "message": "body is not JSON"})');
  lines.push('                        if not isinstance(body, dict):');
  lines.push('                            return self.reply(400, {"error": "Invalid", "message": "body must be a JSON object"})');
  lines.push('                        # A path or query value wins over a body value, as in the');
  lines.push('                        # Node and Go runtimes: only a name the URL did not carry');
  lines.push('                        # is read from the JSON body (B234).');
  lines.push('                        for key, value in body.items():');
  lines.push('                            if key not in values:');
  lines.push('                                values[key] = value');
  lines.push('                    else:');
  lines.push('                        # B310: a raw body fills the one parameter the URL did not');
  lines.push('                        # carry, the way the Node runtime reads a file upload; two');
  lines.push('                        # missing fields with a raw body stay a bare Invalid.');
  lines.push('                        missing_fields = [field for field in NAMES.get(name, []) if field not in values]');
  lines.push('                        if len(missing_fields) == 1:');
  lines.push('                            values[missing_fields[0]] = raw.decode("utf-8", "replace")');
  lines.push('                        else:');
  lines.push('                            return self.reply(400, {"error": "Invalid"})');
  lines.push('            # A required parameter is a promise of presence, not of value:');
  lines.push('            # ?q= is an empty string, an absent q is Invalid (B167).');
  lines.push('            # B309: the value the contract sized is measured after parsing —');
  lines.push('            # 178 KiB passes bytes(max: 1mb), and an empty body names the minimum.');
  lines.push('            if limit and limit[2] not in from_url:');
  lines.push('                if limit[2] not in values:');
  lines.push('                    # B311: an empty body names a minimum only when the route');
  lines.push('                    # declares one; bytes(max:) alone leaves a missing parameter.');
  lines.push('                    if not length and limit[0] > 0:');
  lines.push('                        return self.reply(400, {"error": "Invalid", "message": limit[2] + " must be at least " + str(limit[0]) + " bytes"})');
  lines.push('                else:');
  lines.push('                    size = len(str(values[limit[2]]).encode())');
  lines.push('                    if size < limit[0]:');
  lines.push('                        return self.reply(400, {"error": "Invalid", "message": limit[2] + " must be at least " + str(limit[0]) + " bytes"})');
  lines.push('                    if size > limit[1]:');
  lines.push('                        return self.reply(400, {"error": "Invalid", "message": limit[2] + " must be at most " + str(limit[1]) + " bytes"})');
  lines.push('            missing = [field for field in REQUIRED.get(name, []) if field not in values]');
  lines.push('            if missing:');
  lines.push('                return self.reply(400, {"error": "Invalid", "message": "missing parameter " + missing[0]})');
  lines.push('            # A non-? parameter is not null, not even an explicit one; a');
  lines.push('            # declared default fills only an omitted parameter (B171).');
  lines.push('            for field in STRICT.get(name, []):');
  lines.push('                if field in values and values[field] is None:');
  lines.push('                    return self.reply(400, {"error": "Invalid", "message": "parameter " + field + " must not be null"})');
  lines.push('            for key, fallback in DEFAULTS.get(name, {}).items():');
  lines.push('                if key not in values:');
  lines.push('                    values[key] = fallback');
  lines.push('            try:');
  lines.push('                result = dispatch(name, values, from_url)');
  lines.push('            except ArcError as error:');
  lines.push('                name = error.name');
  lines.push('                return self.reply(ERROR_STATUS.get(name, 500), {"error": name, "message": error.message})');
  if (hasStore || hasOlap || hasVector) {
    // B185: an entity failure out of arcodio.py is the declared error the
    // contract names (a taken id is Conflict, a bad record Invalid), the same
    // way the Node adapter raises it — not a 500 with a Python trace.
    lines.push('            except arcodio.ArcodioError as error:');
    lines.push('                return self.reply(ERROR_STATUS.get(error.name, 500), {"error": error.name, "message": str(error)})');
  }
  if (hasSql) {
    // A typed sql failure becomes the declared error the contract already
    // names: a duplicate key is Conflict, a missing row NotFound, a bad
    // record Invalid -- never a 500 with a driver trace.
    lines.push('            except arcodsql.SqlConflict:');
    lines.push('                return self.reply(409, {"error": "Conflict", "message": "conflict"})');
    lines.push('            except arcodsql.SqlNotFound:');
    lines.push('                return self.reply(404, {"error": "NotFound", "message": "not found"})');
    lines.push('            except arcodsql.SqlInvalid as error:');
    lines.push('                return self.reply(400, {"error": "Invalid", "message": str(error)})');
    lines.push('            except arcodsql.SqlError:');
    lines.push('                return self.reply(500, {"error": "Internal", "message": "internal error"})');
  }
  lines.push('            except Exception:');
  lines.push('                return self.reply(500, {"error": "Internal", "message": "internal error"})');
  lines.push('            return self.reply(SUCCESS.get(name, 200), result)');
  lines.push('        allow = allowed_for(path)');
  lines.push('        if allow:');
  lines.push('            return self.reply(405, {"error": "MethodNotAllowed", "message": "method not allowed"}, {"allow": ", ".join(allow)})');
  lines.push('        return self.reply(404, {"error": "NotFound", "message": "no such route"})');
  lines.push('');
  // B349: parse-level refusals from the stdlib (an unknown HTTP version, a
  // request line with four words) answer with its HTML error page, while
  // every refusal this kit writes itself is the JSON envelope. send_error now
  // writes the same envelope so a client sees one error shape.
  lines.push('    def send_error(self, code, message=None, explain=None):');
  lines.push('        label = "Invalid" if code == 400 else "Error"');
  lines.push('        text = message or (self.responses.get(code) or ("Error", ""))[0]');
  lines.push('        if self.request_version == "HTTP/0.9":');
  lines.push('            self.request_version = "HTTP/1.1"');
  lines.push('        try:');
  lines.push('            self.reply(code, {"error": label, "message": text})');
  lines.push('        except Exception:');
  lines.push('            self.close_connection = True');
  lines.push('');
  lines.push('    def reply(self, code, value, headers=None):');
  lines.push('        raw = json.dumps(value).encode("utf-8")');
  lines.push('        self.send_response(code)');
  lines.push('        self.send_header("content-type", "application/json")');
  lines.push('        for name, header_value in (headers or {}).items():');
  lines.push('            self.send_header(name, header_value)');
  lines.push('        self.send_header("content-length", str(len(raw)))');
  lines.push('        self.end_headers()');
  lines.push('        if not self.head_only:');
  lines.push('            self.wfile.write(raw)');
  lines.push('');
  lines.push('    def read_chunked(self, ceiling):');
  lines.push('        """B312: decode a chunked body up to the ceiling; (raw, over, bad, long_trailer).');
  lines.push('');
  lines.push('        A chunk larger than the ceiling is refused before its bytes (B315):');
  lines.push('        an over-limit body is (b"", True, False, False). Broken framing is');
  lines.push('        (raw, False, True, False). B318: the trailer section is a header');
  lines.push('        section - every line is name: value ending in CRLF, the whole');
  lines.push('        section stays inside the 16 KiB llhttp header budget, and a');
  lines.push('        stream that stops inside it is a cut upload. A section past the');
  lines.push('        budget is (b"", False, False, True) and the handler answers 431.');
  lines.push('        """');
  lines.push('        raw = b""');
  lines.push('        bad = False');
  lines.push('        saw_frame = False');
  lines.push('        crlf = bytes((13, 10))');
  lines.push('        while True:');
  lines.push('            line = self.rfile.readline(65536)');
  lines.push('            if not line:');
  // B317: EOF in the middle of the framing is a truncated upload, not the end
  // of a body. A stream that stopped after a good chunk without its CRLF or
  // without the terminating zero chunk used to be accepted as complete.
  lines.push('                bad = saw_frame');
  lines.push('                break');
  // B318: a chunk-size line ends in CRLF. llhttp refuses a bare LF there, and
  // readline() took one: '3\\n' began a real three-byte chunk in Python.
  lines.push('            if not line.endswith(crlf):');
  lines.push('                bad = True');
  lines.push('                break');
  // B360: llhttp takes hex digits only in a chunk-size line; stripping the
  // line let "d \\r\\n" decode as a real chunk where Node answers 400.
  lines.push('            size_text = line[:-2].split(b";", 1)[0]');
  lines.push('            try:');
  // B316: int(text, 16) also reads 0x3, +3 and 1_0, so a frame llhttp and
  // net/http both refuse as malformed became a real three-byte chunk here.
  // A chunk size is hex digits and nothing else.
  lines.push('                if not size_text or any(byte not in b"0123456789abcdefABCDEF" for byte in size_text):');
  lines.push('                    raise ValueError(size_text)');
  lines.push('                size = int(size_text, 16)');
  lines.push('            except ValueError:');
  lines.push('                bad = True');
  lines.push('                break');
  lines.push('            if size == 0:');
  // B318: the trailer section used to be read until a blank line or EOF with
  // no bound and no shape: a peer could send megabytes of trailers (Node's
  // llhttp answers 431 past its 16 KiB header budget, Go answers 400) and a
  // stream cut after the zero chunk was accepted as a whole file (Node: 400).
  // The header budget and the name: value shape both apply here.
  lines.push('                trailer_bytes = 0');
  lines.push('                while True:');
  lines.push('                    trailer = self.rfile.readline(65536)');
  lines.push('                    if not trailer:');
  lines.push('                        bad = True');
  lines.push('                        break');
  lines.push('                    trailer_bytes += len(trailer)');
  lines.push('                    if trailer_bytes > 16384:');
  lines.push('                        return b"", False, False, True');
  lines.push('                    if trailer == crlf:');
  lines.push('                        break');
  lines.push('                    name, colon, _rest = trailer.partition(b":")');
  lines.push('                    if not colon or not name or name.strip() != name or not trailer.endswith(crlf):');
  lines.push('                        bad = True');
  lines.push('                        break');
  lines.push('                break');
  // B315: a chunk larger than the route ceiling cannot fit even as one
  // frame, so the declared size is refused before its bytes. The old
  // rfile.read(size) waited for the whole 4 GiB a 'ffffffff' header claims:
  // a peer that sent 300 KiB and kept the socket open got no answer at all,
  // where Node and Go stop at the bound and answer 400.
  lines.push('            if size > ceiling:');
  lines.push('                return b"", True, False, False');
  lines.push('            saw_frame = True');
  lines.push('            data = self.rfile.read(size)');
  lines.push('            if len(data) < size:');
  lines.push('                bad = True');
  lines.push('                break');
  lines.push('            if self.rfile.read(2) != crlf:');
  lines.push('                bad = True');
  lines.push('                break');
  lines.push('            raw += data');
  lines.push('            if len(raw) > ceiling:');
  lines.push('                return b"", True, False, False');
  lines.push('        return raw, False, bad, False');
  lines.push('');
  lines.push('    def log_message(self, fmt, *args):');
  lines.push('        sys.stderr.write("arcod: " + (fmt % args) + "\\n")');
  lines.push('');
  lines.push('');
  if (hasStream) {
    lines.push(...pythonStreamSource().split('\n'));
  }
  lines.push('def main():');
  lines.push('    port = int(os.environ.get("PORT") or 3000)');
  if (jobs.length > 0 || schedules.length > 0) {
    // The consumers and scheduled jobs start with the service and keep running
    // while it serves: a job does not wait for an http request to exist.
    const workers = [...jobs.map((job) => 'consume_' + job.name), ...schedules.map((item) => 'schedule_' + item.name)];
    lines.push('    for worker in (' + workers.join(', ') + (workers.length === 1 ? ',):' : '):'));
    lines.push('        threading.Thread(target=worker, daemon=True).start()');
  }
  if (hasSql && hasQueue) {
    lines.push('    threading.Thread(target=outbox_loop, daemon=True).start()');
  }
  lines.push('    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)');
  lines.push('    print("arcod python service ' + svc.name + ' listening on " + str(port), file=sys.stderr)');
  lines.push('    server.serve_forever()');
  lines.push('');
  lines.push('');
  lines.push('if __name__ == "__main__":');
  if (hasSql) {
    lines.push('    if len(sys.argv) > 1 and sys.argv[1] == "migrate":');
    lines.push('        arcodsql.connect(force_migrate=True)');
    lines.push('    else:');
    lines.push('        main()');
  } else {
    lines.push('    main()');
  }
  lines.push('');
  return lines.join('\n');
}

export function pythonDockerfile(carries = false, sql: 'mysql' | 'postgres' | null = null, vector = false): string {
  // A sql service carries arcodsql.py, and carries arcodio.py too when the
  // same service also declares a queue or an external service: the wrapper
  // imports both, so a one-file COPY would fail at import time.
  const copied = ['main.py'];
  if (sql !== null) copied.push('arcodsql.py');
  if (carries) copied.push('arcodio.py');
  const copies = 'COPY ' + copied.join(' ') + ' ./';
  return [
    'FROM python:3.12-slim',
    'WORKDIR /app',
    // The only third-party dependencies of the kit: the client of the store
    // the service declared. A service without sql installs nothing.
    ...(sql !== null ? [pythonSqlDockerLine(sql)] : vector ? ['RUN pip install --no-cache-dir "psycopg[binary]==3.2.3"'] : []),
    copies,
    'EXPOSE 3000',
    'CMD ["python3", "main.py"]',
    '',
  ].join('\n');
}

// The arcodio module of a Python service (B108.3). It is deliberately the
// same facade the Node and Go runtimes expose for kv: the key a body names is
// stored under 'msg:<key>' in the record shape { b, h }, so a Python service
// and a Node service on one redis read each other's values. `del` is a Python
// keyword, so the effect `del` is `io.delete(key)` here; get/set/has keep
// their names. The client speaks RESP over a socket per command, stdlib only:
// the Docker image stays python:3.12-slim with no pip install.
// B185: the entity tables a Python kv body reaches by name. The layout is the
// Node and Go one — the id of a record lives under '<entity, lowercased>:<id>'
// in the envelope { b, h }, and a declared unique tuple claims
// 'unique:<entity>:<fields>:<json values>' — so fetch in Python reads what
// insert in Node wrote, and one redis serves both. Only the record shapes of
// the module are listed; a body that names any other name gets Invalid, the
// same answer the Node adapter gives.
function pythonKvTables(mod: ModuleNode, svc: ServiceNode): Record<string, unknown> {
  const uniques: Record<string, string[][]> = {};
  for (const rule of svc.rules) {
    if (rule.kind !== 'unique') continue;
    const entity = rule.path.split('.')[0];
    (uniques[entity] ??= []).push(rule.fields);
  }
  const tables: Record<string, unknown> = {};
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    // A default is a static scalar (A059 rejects anything else), so it travels
    // as a literal: a record fetched after a field gained a default answers
    // the same shape in Python as in Node.
    const defaults: Record<string, unknown> = {};
    for (const field of decl.type.fields) {
      const value = fieldDefault(mod, field);
      if (value !== undefined) defaults[field.name] = value;
    }
    tables[decl.name] = {
      prefix: decl.name.toLowerCase() + ':',
      columns: decl.type.fields.map((field) => field.name),
      // B188: incr may only move a declared numeric field; the base type
      // decides, as it does for the Node adapter.
      numeric: decl.type.fields.filter((field) => ['int', 'float', 'number', 'decimal'].includes(baseType(mod, field.type))).map((field) => field.name),
      unique: uniques[decl.name] ?? [],
      defaults,
    };
  }
  return tables;
}

export function pythonArcodio(mod: ModuleNode, svc: ServiceNode): string {
  const ttl = storageTtlMs(svc);
  // B203: a kv alias beside the sql store gets the same facade a kv service
  // does — io.kv is this object. Without this the file was emitted with no
  // _call/get/counter/ping at all, and io.kv answered AttributeError.
  const hasKv = storageKind(svc) === 'kv'
    || (storageKind(svc) === 'sql' && svc.uses.some((use) => use.capability === 'kv' || use.capability.endsWith('.kv')));
  const hasBlob = svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'));
  const hasOlap = svc.uses.some((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
  const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));
  const hasQueue = queueBound(svc);
  // An external service is a client, not a store: the facade carries
  // io.remote(service, op, input) for every declared route, with the base URL
  // read from endpointEnv(alias), so a body never builds a host name.
  const externals = mod.services.filter((item) => item.external);
  const hasRemote = externals.length > 0;
  // A bind that reaches the host by name is the only case that needs the
  // address order (issue #42 in Node, #143 here).
  const hostLocalEndpoint = mod.environments.some((env) => env.binds.some((bind) => {
    const key = bind.provider === 'endpoint' ? 'url' : bind.provider === 'openai' ? 'baseUrl' : null;
    if (!key) return false;
    const value = bind.args[key];
    return !!value && value.kind === 'literal' && typeof value.value === 'string' && hostLocalUrl(value.value);
  }));
  const remoteTable: Record<string, { method: string; path: string; env: string }> = {};
  for (const external of externals) {
    for (const op of external.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op) ?? '';
      const method = (route.split(' ')[0] || 'GET').toUpperCase();
      const path = route.split(' ').slice(1).join(' ') || '/' + op.name;
      remoteTable[external.name + '.' + op.name] = { method, path, env: endpointEnv(external.name) };
    }
  }
  const lines: string[] = [];
  lines.push('#!/usr/bin/env python3');
  lines.push('# Code generated from ' + mod.file + ' by arcod. DO NOT EDIT.');
  lines.push('#');
  lines.push('# What a body reaches for through `io`. The key layout (\'msg:<id>\') and the');
  lines.push('# stored envelope { b, h } match the Node and Go runtimes, so services on one');
  lines.push('# redis read the same records. `del` is a Python keyword, so the capability');
  lines.push('# effect `del` is io.delete(key); get/set/has keep their names. The queue');
  lines.push('# side (B108.6) uses the Node runtime wire: RPUSH on \'arcod:q:<topic>\' with');
  lines.push('# the envelope { payload, attempts }, \'<topic>:later\' scored by the due');
  lines.push('# millisecond, and \'<topic>:dead\' for the dead letter, so a Python service');
  lines.push('# and a Node service on one broker drain each other\'s topics.');
  lines.push('import json');
  lines.push('import os');
  lines.push('import socket');
  if (hasKv || hasQueue) {
    // A broker URL may carry percent-encoded credentials (redis://user:pass@).
    lines.push('from urllib.parse import unquote');
  }
  if (!hasQueue) {
    // MemoryStore is emitted for every facade and its commands take a lock,
    // because the HTTP handler threads share the in-process store; a queue
    // service already imports threading for the consumer thread-local.
    lines.push('import threading');
  }
  if (hasKv) {
    // B187: a guarded update holds a lease while it re-reads, and the token
    // must be unique to the holder.
    lines.push('import time');
    lines.push('import uuid');
  }
  if (hasQueue) {
    lines.push('import itertools');
    lines.push('import threading');
    lines.push('import time');
    // The publisher stamps a fresh id like Node, so a consumer in any kit
    // sees the message as io.message_id.
    lines.push('import uuid');
  }
  if (hasRemote) {
    lines.push('import errno');
    lines.push('import re');
    lines.push('import urllib.error');
    lines.push('import urllib.request');
    lines.push('from urllib.parse import quote, urlencode');
  }
  if (hasOlap && !hasRemote) {
    lines.push('import urllib.error');
    lines.push('import urllib.request');
    lines.push('from urllib.parse import urlencode');
  }
  lines.push('');
  lines.push('TIMEOUT_S = 5.0');
  lines.push('TTL_MS = ' + ttl);
  if (hasKv) {
    // B183: the same one-step compare-and-delete the Node kit uses, so a
    // Python take cannot lose a race between GET and DEL.
    const luaTake = [
      "local v = redis.call('GET', KEYS[1])",
      'if not v then',
      "  if redis.call('EXISTS', KEYS[2]) == 1 then return 'gone' end",
      "  return 'missing'",
      'end',
      "if v ~= ARGV[1] then return 'conflict' end",
      "redis.call('DEL', KEYS[1])",
      "if ARGV[2] == '0' then",
      "  redis.call('SET', KEYS[2], '1')",
      'else',
      "  redis.call('SET', KEYS[2], '1', 'PX', ARGV[2])",
      'end',
      "return 'ok'",
    ].join(String.fromCharCode(10));
    lines.push('LUA_TAKE_IF = ' + JSON.stringify(luaTake));
    // B187: the lease of a guarded update is released only by its holder —
    // the same compare-and-delete the Node kit runs, so an expired lease is
    // never unlocked by the writer that lost it.
    const luaUnlock = [
      "if redis.call('GET', KEYS[1]) == ARGV[1] then",
      "  return redis.call('DEL', KEYS[1])",
      'end',
      'return 0',
    ].join(String.fromCharCode(10));
    lines.push('LUA_UNLOCK = ' + JSON.stringify(luaUnlock));
    // B185: the tables the entity pair below reads by name, and the typed
    // failure main.py turns into the declared status. The claim a unique
    // tuple writes is the Node one, byte for byte.
    lines.push('TABLES = ' + pythonLiteral(pythonKvTables(mod, svc)));
    lines.push('');
    lines.push('');
    lines.push('class ArcodioError(Exception):');
    lines.push('    \"\"\"A typed entity failure: main.py maps .name to the declared status.\"\"\"');
    lines.push('');
    lines.push('    def __init__(self, name, message=None):');
    lines.push('        super().__init__(message or name)');
    lines.push('        self.name = name');
    lines.push('');
    lines.push('');
    lines.push('def _unique_key(entity, fields, values):');
    lines.push('    return \"unique:\" + entity + \":\" + fields + \":\" + json.dumps(values, separators=(\",\", \":\"), ensure_ascii=False)');
  // B187: the lease a guarded update holds while it re-reads and writes —
  // a value with a TTL, not a flag (the Node lease, same 5 s hold and 10 s
  // wait), so a writer that dies does not lock the record forever.
  lines.push('def _lease(io, key, token, what):');
  lines.push('    deadline = time.time() + 10.0');
  lines.push('    while io._call("SET", key, token, "PX", "5000", "NX") is None:');
  lines.push('        if time.time() >= deadline:');
  lines.push('            raise ArcodioError("Conflict", what + ": the record stayed locked")');
  lines.push('        time.sleep(0.005)');
  lines.push('');
  lines.push('');
  }
  if (hasQueue) {
    lines.push('# The namespace the Node queue runtime writes under (B25).');
    lines.push('QUEUE_PREFIX = \"arcod:q:\"');
    lines.push('# publishLater members must stay distinct: a sorted set holds one copy of');
    lines.push('# a member, so two identical payloads would collapse into one.');
    lines.push('_LATER_SEQ = itertools.count(1)');
  }
  if (hasRemote) {
    lines.push('# The external services this module may call: the contract gives the');
    lines.push('# route, the environment gives the base URL (endpointEnv of the alias).');
    lines.push('REMOTE = ' + JSON.stringify(remoteTable, null, 4));
    lines.push('REMOTE_TIMEOUT_S = 5.0');
    lines.push('');
    lines.push('');
    lines.push('class RemoteError(RuntimeError):');
    lines.push('    pass');
    lines.push('');
    // The unpatched resolver, kept so an error can report the families a name
    // actually answers with even after the order is pinned to IPv4.
    lines.push('_GETADDRINFO = socket.getaddrinfo');
    if (hostLocalEndpoint) {
      // B303: Docker Desktop answers host.docker.internal with both families
      // while the host listener is IPv4-only; Node sets ipv4first (#42), and
      // python has no such switch, so getaddrinfo asks for A first and falls
      // back to every family only when no A record exists.
      lines.push('');
      lines.push('def _ipv4_first(host, port, family=0, type=0, proto=0, flags=0):');
      lines.push('    if family not in (0, socket.AF_UNSPEC):');
      lines.push('        return _GETADDRINFO(host, port, family, type, proto, flags)');
      lines.push('    try:');
      lines.push('        resolved = _GETADDRINFO(host, port, socket.AF_INET, type, proto, flags)');
      lines.push('    except socket.gaierror:');
      lines.push('        # An IPv6-only name is not a failure: it has no A record.');
      lines.push('        resolved = []');
      lines.push('    if resolved:');
      lines.push('        return resolved');
      lines.push('    return _GETADDRINFO(host, port, family, type, proto, flags)');
      lines.push('');
      lines.push('socket.getaddrinfo = _ipv4_first');
    }
  }
  lines.push('');
  lines.push('');
  lines.push('class RedisError(RuntimeError):');
  lines.push('    pass');
  lines.push('');
  lines.push('');
  lines.push('def _read_reply(stream):');
  lines.push('    line = stream.readline()');
  lines.push('    if not line:');
  lines.push('        raise RedisError("redis closed the connection")');
  lines.push('    kind, body = line[:1], line[1:].rstrip(b"\\r\\n")');
  lines.push('    if kind == b"+":');
  lines.push('        return body.decode("utf-8")');
  lines.push('    if kind == b"-":');
  lines.push('        raise RedisError(body.decode("utf-8"))');
  lines.push('    if kind == b":":');
  lines.push('        return int(body)');
  lines.push('    if kind == b"$":');
  lines.push('        size = int(body)');
  lines.push('        if size < 0:');
  lines.push('            return None');
  lines.push('        return stream.read(size + 2)[:-2].decode("utf-8")');
  lines.push('    if kind == b"*":');
  lines.push('        count = int(body)');
  lines.push('        if count < 0:');
  lines.push('            return None');
  lines.push('        return [_read_reply(stream) for _ in range(count)]');
  lines.push('    raise RedisError("unexpected reply: " + repr(kind))');
  lines.push('');
  lines.push('');
  lines.push('class Redis:');
  lines.push('    """One command per connection: no shared socket, so threads cannot race."""');
  lines.push('');
  lines.push('    def __init__(self, host, port, username="", password="", db=0):');
  lines.push('        self.host = host');
  lines.push('        self.port = port');
  lines.push('        self.username = username');
  lines.push('        self.password = password');
  lines.push('        self.db = int(db or 0)');
  lines.push('');
  lines.push('    @staticmethod');
  lines.push('    def _pack(args):');
  lines.push('        payload = bytearray()');
  lines.push('        payload.extend(("*%d\\r\\n" % len(args)).encode("utf-8"))');
  lines.push('        for arg in args:');
  lines.push('            raw = str(arg).encode("utf-8")');
  lines.push('            payload.extend(("$%d\\r\\n" % len(raw)).encode("utf-8"))');
  lines.push('            payload.extend(raw)');
  lines.push('            payload.extend(b"\\r\\n")');
  lines.push('        return bytes(payload)');
  lines.push('');
  lines.push('    def call(self, *args):');
  lines.push('        sock = socket.create_connection((self.host, self.port), TIMEOUT_S)');
  lines.push('        try:');
  lines.push('            sock.settimeout(TIMEOUT_S)');
  lines.push('            stream = sock.makefile("rb")');
  lines.push('            # A broker behind a password or ACL user needs AUTH first, and');
  lines.push('            # the connection is per command, so AUTH rides with every call.');
  lines.push('            if self.password:');
  lines.push('                auth = ("AUTH", self.username, self.password) if self.username else ("AUTH", self.password)');
  lines.push('                sock.sendall(self._pack(auth))');
  lines.push('                _read_reply(stream)');
  lines.push('            # A database in the URL path (redis://host/2) is selected on');
  lines.push('            # this fresh socket before the command.');
  lines.push('            if self.db:');
  lines.push('                sock.sendall(self._pack(("SELECT", self.db)))');
  lines.push('                _read_reply(stream)');
  lines.push('            sock.sendall(self._pack(args))');
  lines.push('            return _read_reply(stream)');
  lines.push('        finally:');
  lines.push('            sock.close()');
  lines.push('');
  lines.push('');
  // B194: `arcod test` hands a service KV_DRIVER=memory. Node and Go read
  // that env; the Python kit only knew KV_URL/KV_HOST, so a python kv body
  // could not run under the example harness at all. This is the same store in
  // process, answering the command names the generated Io already sends, so
  // the facade does not know which one it holds. B195: the PX/EX deadline is
  // kept beside the value and aged on read, so a short-lived demo row expires
  // instead of living until the process ends.
  for (const line of [
    'class MemoryStore:',
    '    """KV_DRIVER=memory: the in-process store arcod test hands a service."""',
    '',
    '    def __init__(self):',
    '        self.data = {}',
    '        self.lists = {}',
    '        self.zsets = {}',
    '        self.lock = threading.Lock()',
    '',
    '    def _now_ms(self):',
    '        return time.monotonic() * 1000.0',
    '',
    '    # B195: a PX/EX write carries its deadline beside the value, and every read',
    '    # drops the row it can no longer serve, as the go memory driver does. A row',
    '    # written without a deadline stays until DEL, as on redis without PX.',
    '    def _live(self, key):',
    '        entry = self.data.get(key)',
    '        if entry is None:',
    '            return None',
    '        value, expires = entry',
    '        if expires is not None and expires <= self._now_ms():',
    '            del self.data[key]',
    '            return None',
    '        return value',
    '',
    '    def call(self, *args):',
    '        # One command at a time, as one redis connection is: the memory',
    '        # store is shared by the HTTP handler threads and the consumer,',
    '        # so INCRBY and claim stay atomic under arcod test too.',
    '        with self.lock:',
    '            return self._call(args)',
    '',
    '    def _call(self, args):',
    '        cmd = str(args[0]).upper()',
    '        if cmd == "GET":',
    '            return self._live(str(args[1]))',
    '        if cmd == "SET":',
    '            key = str(args[1])',
    '            value = args[2]',
    '            flags = [str(item).upper() for item in args[3:]]',
    '            if "NX" in flags and self._live(key) is not None:',
    '                return None',
    '            expires = None',
    '            for unit, scale in (("PX", 1.0), ("EX", 1000.0)):',
    '                if unit in flags:',
    '                    place = flags.index(unit)',
    '                    ttl = int(flags[place + 1]) if place + 1 < len(flags) else 0',
    '                    if ttl > 0:',
    '                        expires = self._now_ms() + ttl * scale',
    '                    break',
    '            self.data[key] = (str(value), expires)',
    '            return "OK"',
    '        if cmd == "DEL":',
    '            key = str(args[1])',
    '            self._live(key)',
    '            removed = self.data.pop(key, None) is not None',
    '            removed = self.lists.pop(key, None) is not None or removed',
    '            removed = self.zsets.pop(key, None) is not None or removed',
    '            return 1 if removed else 0',
    '        if cmd == "EXISTS":',
    '            return 1 if self._live(str(args[1])) is not None else 0',
    '        if cmd == "INCRBY":',
    '            key = str(args[1])',
    '            current = self._live(key)',
    '            entry = self.data.get(key)',
    '            expires = entry[1] if entry is not None else None',
    '            value = int(current or 0) + int(args[2])',
    '            self.data[key] = (str(value), expires)',
    '            return value',
    '        if cmd == "EXPIRE":',
    '            # B270: EXPIRE in seconds on a live key; a missing key answers 0.',
    '            key = str(args[1])',
    '            ttl = int(args[2]) if len(args) > 2 else 0',
    '            if self._live(key) is None or ttl <= 0:',
    '                return 0',
    '            self.data[key] = (self.data[key][0], self._now_ms() + ttl * 1000)',
    '            return 1',
    '        if cmd == "PING":',
    '            return "PONG"',
    '        if cmd == "KEYS":',
    '            pattern = str(args[1])',
    '            keys = list(self.data.keys())',
    '            if pattern.endswith("*"):',
    '                prefix = pattern[:-1]',
    '                keys = [key for key in keys if key.startswith(prefix)]',
    '            else:',
    '                keys = [key for key in keys if key == pattern]',
    '            return [key for key in keys if self._live(key) is not None]',
    '        if cmd == "EVAL":',
    '            script = str(args[1])',
    '            count = int(args[2])',
    '            keys = [str(args[3 + index]) for index in range(count)]',
    '            argv = [str(item) for item in args[3 + count:]]',
    '            if script == LUA_TAKE_IF:',
    '                current = self._live(keys[0])',
    '                if current is None:',
    '                    return "gone" if self._live(keys[1]) is not None else "missing"',
    '                if current != argv[0]:',
    '                    return "conflict"',
    '                del self.data[keys[0]]',
    '                ttl = int(argv[1]) if len(argv) > 1 else 0',
    '                expires = self._now_ms() + ttl if ttl > 0 else None',
    '                self.data[keys[1]] = ("1", expires)',
    '                return "ok"',
    '            if script == LUA_UNLOCK:',
    '                if self._live(keys[0]) == argv[0]:',
    '                    del self.data[keys[0]]',
    '                    return 1',
    '                return 0',
    '            raise RedisError("arcodio: memory store does not carry this script")',
    '        # KV_DRIVER=memory: a queue falls back to the kv address when',
    '        # QUEUE_REDIS_URL is unset, so the memory store must carry the list',
    '        # and sorted-set commands publish/receive/delay drive, or a python',
    '        # queue service cannot run under arcod test at all (Node has a',
    '        # memory queue driver).',
    '        if cmd == "RPUSH":',
    '            lst = self.lists.setdefault(str(args[1]), [])',
    '            lst.extend(str(item) for item in args[2:])',
    '            return len(lst)',
    '        if cmd == "LPUSH":',
    '            lst = self.lists.setdefault(str(args[1]), [])',
    '            for item in args[2:]:',
    '                lst.insert(0, str(item))',
    '            return len(lst)',
    '        if cmd == "LPOP":',
    '            lst = self.lists.get(str(args[1]))',
    '            if not lst:',
    '                return None',
    '            value = lst.pop(0)',
    '            if not lst:',
    '                self.lists.pop(str(args[1]), None)',
    '            return value',
    '        if cmd == "LLEN":',
    '            return len(self.lists.get(str(args[1])) or [])',
    '        if cmd == "LRANGE":',
    '            lst = self.lists.get(str(args[1])) or []',
    '            start, stop = int(args[2]), int(args[3])',
    '            if start < 0:',
    '                start = max(len(lst) + start, 0)',
    '            if stop < 0:',
    '                stop = len(lst) + stop',
    '            if start > stop or start >= len(lst):',
    '                return []',
    '            return lst[start:stop + 1]',
    '        if cmd == "LREM":',
    '            key, count, value = str(args[1]), int(args[2]), str(args[3])',
    '            lst = self.lists.get(key) or []',
    '            removed = 0',
    '            if count >= 0:',
    '                limit = len(lst) if count == 0 else count',
    '                kept = []',
    '                for item in lst:',
    '                    if item == value and removed < limit:',
    '                        removed += 1',
    '                    else:',
    '                        kept.append(item)',
    '                lst = kept',
    '            else:',
    '                limit = -count',
    '                rev = []',
    '                for item in reversed(lst):',
    '                    if item == value and removed < limit:',
    '                        removed += 1',
    '                    else:',
    '                        rev.append(item)',
    '                lst = list(reversed(rev))',
    '            if lst:',
    '                self.lists[key] = lst',
    '            else:',
    '                self.lists.pop(key, None)',
    '            return removed',
    '        if cmd == "ZADD":',
    '            zset = self.zsets.setdefault(str(args[1]), {})',
    '            added = 0',
    '            for at in range(2, len(args) - 1, 2):',
    '                member = str(args[at + 1])',
    '                if member not in zset:',
    '                    added += 1',
    '                zset[member] = float(args[at])',
    '            return added',
    '        if cmd == "ZREM":',
    '            zset = self.zsets.get(str(args[1])) or {}',
    '            removed = 0',
    '            for member in args[2:]:',
    '                if zset.pop(str(member), None) is not None:',
    '                    removed += 1',
    '            return removed',
    '        if cmd == "ZRANGEBYSCORE":',
    '            zset = self.zsets.get(str(args[1])) or {}',
    '            def bound(text):',
    '                text = str(text)',
    '                exclusive = text.startswith("(")',
    '                text = text[1:] if exclusive else text',
    '                if text == "-inf":',
    '                    return (float("-inf"), exclusive)',
    '                if text in ("+inf", "inf"):',
    '                    return (float("inf"), exclusive)',
    '                return (float(text), exclusive)',
    '            low, low_exclusive = bound(args[2])',
    '            high, high_exclusive = bound(args[3])',
    '            items = sorted(zset.items(), key=lambda pair: (pair[1], pair[0]))',
    '            picked = []',
    '            for member, score in items:',
    '                if low_exclusive and score <= low:',
    '                    continue',
    '                if not low_exclusive and score < low:',
    '                    continue',
    '                if high_exclusive and score >= high:',
    '                    continue',
    '                if not high_exclusive and score > high:',
    '                    continue',
    '                picked.append(member)',
    '            if len(args) > 4 and str(args[4]).upper() == "LIMIT":',
    '                offset = int(args[5]) if len(args) > 5 else 0',
    '                count = int(args[6]) if len(args) > 6 else len(picked)',
    '                picked = picked[offset:] if count < 0 else picked[offset:offset + count]',
    '            return picked',
    '        raise RedisError("arcodio: memory store does not carry " + cmd)',
    '',
    '',
  ]) lines.push(line);
  if (hasQueue) {
    // B298: the id of the message a consumer is handing a job body. Node has
    // carried it as io.messageId since B80.2; a Python body saw nothing, so an
    // idempotent consumer had to demand an id field from every publisher.
    // One thread per job means a thread-local is the scope: a job body in its
    // consumer thread reads the id, an operation (another thread) reads None,
    // as Node's operation io answers null.
    lines.push('_MESSAGE = threading.local()');
    lines.push('');
    lines.push('');
    lines.push('def normalize_message_id(value):');
    lines.push('    \"\"\"The id a publisher stamped, spelled the way the Node runtime');
    lines.push('    spells String(envelope.id): a string as is, a bool as true/false, a');
    lines.push('    whole number without its .0, anything else by str. None stays None.\"\"\"');
    lines.push('    if value is None or isinstance(value, str):');
    lines.push('        return value');
    lines.push('    if isinstance(value, bool):');
    lines.push('        return \"true\" if value else \"false\"');
    lines.push('    if isinstance(value, float) and value.is_integer():');
    lines.push('        return str(int(value))');
    lines.push('    return str(value)');
    lines.push('');
    lines.push('');
    lines.push('def set_message_id(value):');
    lines.push('    \"\"\"Mark the message in hand for this consumer thread; the job body');
    lines.push('    reads it back as io.message_id.\"\"\"');
    lines.push('    _MESSAGE.id = normalize_message_id(value)');
    lines.push('');
    lines.push('');
  }
  if (hasVector && !hasKv && !hasOlap) {
    lines.push('class ArcodioError(Exception):');
    lines.push('    """A typed entity failure: main.py maps .name to the declared status."""');
    lines.push('');
    lines.push('    def __init__(self, name, message=None):');
    lines.push('        super().__init__(message or name)');
    lines.push('        self.name = name');
    lines.push('');
    lines.push('');
  }
  if (hasOlap) {
    if (!hasKv) {
      lines.push('class ArcodioError(Exception):');
      lines.push('    """A typed entity failure: main.py maps .name to the declared status."""');
      lines.push('');
      lines.push('    def __init__(self, name, message=None):');
      lines.push('        super().__init__(message or name)');
      lines.push('        self.name = name');
      lines.push('');
      lines.push('');
    }
    const olapUse = svc.uses.find((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
    const tables = olapUse ? olapTablesFromTypes(mod.types, olapUseOptions(olapUse.params)).tables : [];
    lines.push(...pythonOlapSource(tables).split('\n'));
    lines.push('');
    lines.push('');
  }
  if (hasVector) {
    lines.push(...pythonVectorSource().split('\n'));
    lines.push('');
    lines.push('');
  }
  lines.push('class Io:');
  lines.push('    def __init__(self, redis, queue):');
  lines.push('        self.redis = redis');
  lines.push('        self.queue = queue');
  lines.push('');
  if (hasQueue) {
    lines.push('    @property');
    lines.push('    def message_id(self):');
    lines.push('        \"\"\"The id the publisher stamped on the message this job body is');
    lines.push('        handling, the same string Node hands as io.messageId (B298); None');
    lines.push('        outside a job, where an operation sees a null id in Node.\"\"\"');
    lines.push('        return getattr(_MESSAGE, \"id\", None)');
    lines.push('');
  }
  if (hasRemote) {
    lines.push('    def remote(self, service, op, input=None, options=None):');
    lines.push('        return _remote_call(service, op, input, options)');
    lines.push('');
  }
  if (hasOlap) {
    lines.push('    def olapAppend(self, entity, record, options=None):');
    lines.push('        return olapAppend(entity, record, options)');
    lines.push('');
    lines.push('    def olapAppendMany(self, entity, records, options=None):');
    lines.push('        return olapAppendMany(entity, records, options)');
    lines.push('');
    lines.push('    def olapSelect(self, entity, query=None):');
    lines.push('        return olapSelect(entity, query)');
    lines.push('');
    lines.push('    def olapSql(self, sql, params=None):');
    lines.push('        return olapSql(sql, params)');
    lines.push('');
    if (!hasKv) {
      lines.push('    def ping(self):');
      lines.push('        olapPing()');
      lines.push('        return True');
      lines.push('');
    }
  }
  if (hasKv) {
    lines.push('    def _call(self, *args):');
  lines.push('        if self.redis is None:');
  lines.push('            raise RedisError("arcodio: no kv store is bound to this service")');
  lines.push('        return self.redis.call(*args)');
  lines.push('');
  lines.push('    def get(self, key):');
  lines.push('        raw = self._call("GET", "msg:" + key)');
  lines.push('        if raw is None:');
  lines.push('            return None');
  lines.push('        try:');
  lines.push('            record = json.loads(raw)');
  lines.push('        except ValueError:');
  lines.push('            return raw');
  lines.push('        if isinstance(record, dict) and "b" in record:');
  lines.push('            return record["b"]');
  lines.push('        return raw');
  lines.push('');
  lines.push('    def set(self, key, value):');
  lines.push('        record = {"b": value, "h": None}');
  lines.push('        # The same bytes the Node runtime writes: no separator spaces and no');
  lines.push('        # \\u escapes, so a takeIf comparison sees one string on both sides.');
  lines.push('        text = json.dumps(record, separators=(",", ":"), ensure_ascii=False)');
  lines.push('        args = ["SET", "msg:" + key, text]');
  lines.push('        if TTL_MS > 0:');
  lines.push('            args.extend(["PX", str(TTL_MS)])');
  lines.push('        self._call(*args)');
  lines.push('');
  lines.push('    def delete(self, key):');
  lines.push('        return self._call("DEL", "msg:" + key) > 0');
  lines.push('');
  lines.push('    def load(self, key):');
  lines.push('        "The record envelope io.save writes, not just its body (B183)."');
  lines.push('        raw = self._call("GET", "msg:" + key)');
  lines.push('        if raw is None:');
  lines.push('            return None');
  lines.push('        try:');
  lines.push('            record = json.loads(raw)');
  lines.push('        except ValueError:');
  lines.push('            return {"b": raw, "h": None}');
  lines.push('        if isinstance(record, dict) and "b" in record:');
  lines.push('            return record');
  lines.push('        return {"b": raw, "h": None}');
  lines.push('');
  lines.push('    def save(self, key, record):');
  lines.push('        if isinstance(record, dict):');
  lines.push('            body = record.get("b")');
  lines.push('            head = record.get("h")');
  lines.push('        else:');
  lines.push('            body, head = record, None');
  lines.push('        text = json.dumps({"b": body, "h": head}, separators=(",", ":"), ensure_ascii=False)');
  lines.push('        args = ["SET", "msg:" + key, text]');
  lines.push('        if TTL_MS > 0:');
  lines.push('            args.extend(["PX", str(TTL_MS)])');
  lines.push('        self._call(*args)');
  lines.push('');
  lines.push('    def ping(self):');
  if (hasOlap) lines.push('        olapPing()');
  lines.push('        return self._call("PING")');
  lines.push('');
  lines.push('    def has(self, key):');
  lines.push('        return self._call("EXISTS", "msg:" + key) > 0');
  lines.push('');
  lines.push('    def counter(self, key, by=1, ttl_seconds=0):');
  lines.push('        # A counter is one integer at the raw key, not a record (B174): the');
  lines.push('        # same namespace io.KV.Incr writes in Go, so a polyglot module');
  lines.push('        # numbers one resource.');
  lines.push('        value = self._call("INCRBY", key, int(by))');
  lines.push('        # B270: a ttl makes the counter a dedup marker; a repeat with the');
  lines.push('        # same ttl refreshes the deadline, and no ttl leaves the key forever.');
  lines.push('        ttl = int(ttl_seconds or 0)');
  lines.push('        if ttl > 0:');
  lines.push('            self._call("EXPIRE", key, ttl)');
  lines.push('        return value');
  lines.push('');
  lines.push('    def claim(self, key, ttl_seconds=0):');
  lines.push('        "One SET NX at the raw key: the name io.KV.Claim takes in Go (B221)."');
  lines.push('        args = ["SET", key, "1", "NX"]');
  lines.push('        if int(ttl_seconds) > 0:');
  lines.push('            args.extend(["PX", str(int(ttl_seconds) * 1000)])');
  lines.push('        return self._call(*args) is not None');
  lines.push('');
  lines.push('    def release(self, key):');
  lines.push('        # B285: DEL at the raw key claim wrote; del() is the msg: record');
  lines.push('        # space, so it can never free a claim.');
  lines.push('        return self._call(\"DEL\", key) > 0');
  lines.push('');
  lines.push('    def seen(self, key):');
  lines.push('        # The marker io.takeIf leaves behind: the record is gone, but the');
  lines.push('        # answer must be Gone, not NotFound.');
  lines.push('        return self._call("EXISTS", "gone:" + key) > 0');
  lines.push('');
  lines.push('    def takeIf(self, key, record):');
  lines.push('        "One compare-and-delete: the same EVAL the Node kit runs (B183)."');
  lines.push('        expected = json.dumps(record, separators=(",", ":"), ensure_ascii=False)');
  lines.push('        reply = self._call("EVAL", LUA_TAKE_IF, "2", "msg:" + key, "gone:" + key, expected, str(TTL_MS))');
  lines.push('        return reply == "ok"');
  lines.push('');
  lines.push('    def scan(self):');
  lines.push('        "Every stored record as {id, b}, the shape io.scan answers (B183)."');
  lines.push('        keys = self._call("KEYS", "msg:*") or []');
  lines.push('        items = []');
  lines.push('        for stored in keys:');
  lines.push('            ident = stored[len("msg:"):]');
  lines.push('            items.append({"id": ident, "b": self.get(ident)})');
  lines.push('        return items');
  lines.push('');
  // B187: update is the fourth word of the entity family. A missing id is
  // NotFound, a patch cannot move the id, and a unique tuple that changes
  // releases the old claim before it takes the new one — the Node answers,
  // including the { if } precondition. The guard holds a lease while it
  // re-reads, so two racing patches see one winner and the loser gets the
  // declared Conflict, not a silently last-write-wins record.
  lines.push('    def update(self, entity, id, patch, guard=None):');
  lines.push('        meta = TABLES.get(entity)');
  lines.push('        if meta is None:');
  lines.push('            raise ArcodioError("Invalid", "update " + str(entity) + ": unknown entity")');
  lines.push('        if not isinstance(patch, dict):');
  lines.push('            raise ArcodioError("Invalid", "update " + str(entity) + ": the patch must be an object")');
  lines.push('        if patch.get("id") is not None and str(patch.get("id")) != str(id):');
  lines.push('            raise ArcodioError("Invalid", "update " + str(entity) + ": id cannot be changed")');
  lines.push('        expected = None');
  lines.push('        if guard is not None:');
  lines.push('            if not isinstance(guard, dict):');
  lines.push('                raise ArcodioError("Invalid", "update " + str(entity) + ": the precondition must be an object like { if: { version: 3 } }")');
  lines.push('            for name in guard:');
  lines.push('                if name != "if":');
  lines.push('                    raise ArcodioError("Invalid", "update " + str(entity) + ": unknown precondition " + json.dumps(name) + "; use if")');
  lines.push('            expected = guard.get("if")');
  lines.push('            if not isinstance(expected, dict) or len(expected) == 0:');
  lines.push('                raise ArcodioError("Invalid", "update " + str(entity) + ": if must be a non-empty object of field values")');
  lines.push('            for field, want in expected.items():');
  lines.push('                if isinstance(want, (dict, list)):');
  lines.push('                    raise ArcodioError("Invalid", "update " + str(entity) + ": a guard on " + str(field) + " needs one value; operator guards are not carried by the Python kv kit")');
  lines.push('        key = meta["prefix"] + str(id)');
  lines.push('');
  lines.push('        def write():');
  lines.push('            raw = self.get(key)');
  lines.push('            if raw is None:');
  lines.push('                raise ArcodioError("NotFound")');
  lines.push('            base = raw if isinstance(raw, dict) else {}');
  lines.push('            if expected is not None:');
  lines.push('                for field, want in expected.items():');
  lines.push('                    if base.get(field) != want:');
  lines.push('                        raise ArcodioError("Conflict", "update " + str(entity) + ": the record changed")');
  lines.push('            value = dict(base)');
  lines.push('            value.update(patch)');
  lines.push('            if value.get("id") is None:');
  lines.push('                value["id"] = id');
  lines.push('            claimed = []');
  lines.push('            released = []');
  lines.push('            for group in meta["unique"]:');
  lines.push('                before = [base.get(field) for field in group]');
  lines.push('                after = [value.get(field) for field in group]');
  lines.push('                if before == after:');
  lines.push('                    continue');
  lines.push('                if all(item is not None for item in before):');
  lines.push('                    released.append(_unique_key(entity, ",".join(group), before))');
  lines.push('                if any(item is None for item in after):');
  lines.push('                    continue');
  lines.push('                claim = _unique_key(entity, ",".join(group), after)');
  lines.push('                args = ["SET", claim, "1", "NX"]');
  lines.push('                if TTL_MS > 0:');
  lines.push('                    args.extend(["PX", str(TTL_MS)])');
  lines.push('                if self._call(*args) is None:');
  lines.push('                    for item in claimed:');
  lines.push('                        self._call("DEL", item)');
  lines.push('                    raise ArcodioError("Conflict")');
  lines.push('                claimed.append(claim)');
  lines.push('            text = json.dumps({"b": value, "h": None}, separators=(",", ":"), ensure_ascii=False)');
  lines.push('            args = ["SET", "msg:" + key, text]');
  lines.push('            if TTL_MS > 0:');
  lines.push('                args.extend(["PX", str(TTL_MS)])');
  lines.push('            self._call(*args)');
  lines.push('            for item in released:');
  lines.push('                self._call("DEL", item)');
  lines.push('            for field, fallback in meta["defaults"].items():');
  lines.push('                if field not in value:');
  lines.push('                    value[field] = fallback');
  lines.push('            for field in meta["columns"]:');
  lines.push('                if field not in value:');
  lines.push('                    value[field] = None');
  lines.push('            return value');
  lines.push('');
  lines.push('        if expected is None:');
  lines.push('            return write()');
  lines.push('        lock_key = "lock:" + key');
  lines.push('        token = str(uuid.uuid4())');
  lines.push('        _lease(self, lock_key, token, "update " + str(entity))');
  lines.push('        try:');
  lines.push('            return write()');
  lines.push('        finally:');
  lines.push('            self._call("EVAL", LUA_UNLOCK, "1", lock_key, token)');
  // B188: incr is a read-modify-write, so it holds the same lease update
  // takes: two increments of one record do not lose a step, and a missing id
  // is NotFound. The field must be declared numeric and hold a number — the
  // answers the Node adapter gives.
  lines.push('    def incr(self, entity, id, field, by):');
  lines.push('        meta = TABLES.get(entity)');
  lines.push('        if meta is None:');
  lines.push('            raise ArcodioError("Invalid", "incr " + str(entity) + ": unknown entity")');
  lines.push('        if field not in meta["numeric"]:');
  lines.push('            raise ArcodioError("Invalid", "incr " + str(entity) + ": field " + json.dumps(field) + " is not numeric")');
  lines.push('        if isinstance(by, bool) or not isinstance(by, (int, float)):');
  lines.push('            raise ArcodioError("Invalid", "incr " + str(entity) + ": step must be a number")');
  lines.push('        key = meta["prefix"] + str(id)');
  lines.push('        lock_key = "lock:" + key');
  lines.push('        token = str(uuid.uuid4())');
  lines.push('        _lease(self, lock_key, token, "incr " + str(entity))');
  lines.push('        try:');
  lines.push('            raw = self.get(key)');
  lines.push('            if raw is None:');
  lines.push('                raise ArcodioError("NotFound")');
  lines.push('            base = raw if isinstance(raw, dict) else {}');
  lines.push('            current = base.get(field)');
  lines.push('            if current is not None and (isinstance(current, bool) or not isinstance(current, (int, float))):');
  lines.push('                raise ArcodioError("Invalid", "incr " + str(entity) + ": field " + json.dumps(field) + " is not numeric")');
  lines.push('            value = dict(base)');
  lines.push('            value[field] = (current or 0) + by');
  lines.push('            text = json.dumps({"b": value, "h": None}, separators=(",", ":"), ensure_ascii=False)');
  lines.push('            args = ["SET", "msg:" + key, text]');
  lines.push('            if TTL_MS > 0:');
  lines.push('                args.extend(["PX", str(TTL_MS)])');
  lines.push('            self._call(*args)');
  lines.push('            return value[field]');
  lines.push('        finally:');
  lines.push('            self._call("EVAL", LUA_UNLOCK, "1", lock_key, token)');
  // B190: find is the read half of the entity family. The kit answers the same
  // shape the Node adapter does — { items: [{ id, value }], next } — with
  // where filters by equality, order ("qty" or "-qty"), and a limit that
  // defaults to 50 and caps at 500. Operator filters and opaque cursors are
  // not carried: they need the query the Node store executes, so a body that
  // needs them stays in node, and the Python kit refuses rather than silently
  // ignoring half a query.
  for (const line of [
    '    def find(self, entity, query=None):',
    '        meta = TABLES.get(entity)',
    '        if meta is None:',
    '            raise ArcodioError("Invalid", "find " + str(entity) + ": unknown entity")',
    '        opts = query or {}',
    '        if not isinstance(opts, dict):',
    '            raise ArcodioError("Invalid", "find " + str(entity) + ": the query must be an object")',
    '        where = opts.get("where") or {}',
    '        if not isinstance(where, dict):',
    '            raise ArcodioError("Invalid", "find " + str(entity) + ": where must be an object")',
    '        for field, want in where.items():',
    '            if field not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "find " + str(entity) + ": unknown field " + json.dumps(field))',
    '            if isinstance(want, (dict, list)):',
    '                raise ArcodioError("Invalid", "find " + str(entity) + ": a filter on " + json.dumps(field) + " needs one value; operator filters are not carried by the Python kv kit")',
    '        order = opts.get("order") or []',
    '        if isinstance(order, str):',
    '            order = [order]',
    '        rules = []',
    '        for rule in order:',
    '            if not isinstance(rule, str) or not rule:',
    '                raise ArcodioError("Invalid", "find " + str(entity) + ": order entries are field names")',
    '            name = rule[1:] if rule.startswith("-") else rule',
    '            if name not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "find " + str(entity) + ": unknown order field " + json.dumps(name))',
    '            rules.append((name, -1 if rule.startswith("-") else 1))',
    '        requested = opts.get("limit")',
    '        limit = 50',
    '        if isinstance(requested, (int, float)) and not isinstance(requested, bool) and requested > 0:',
    '            limit = min(500, int(requested))',
    '        if opts.get("cursor") is not None:',
    '            raise ArcodioError("Invalid", "find " + str(entity) + ": the Python kv kit pages by limit only; ask for the first page")',
    '        prefix = meta["prefix"]',
    '        items = []',
    '        for stored in self._call("KEYS", "msg:" + prefix + "*") or []:',
    '            ident = str(stored)[len("msg:" + prefix):]',
    '            raw = self.get(prefix + ident)',
    '            if raw is None:',
    '                continue',
    '            value = dict(raw) if isinstance(raw, dict) else {}',
    '            for field, fallback in meta["defaults"].items():',
    '                if field not in value:',
    '                    value[field] = fallback',
    '            if value.get("id") is None:',
    '                value["id"] = ident',
    '            matched = True',
    '            for field, want in where.items():',
    '                if value.get(field) != want:',
    '                    matched = False',
    '                    break',
    '            if matched:',
    '                items.append({"id": ident, "value": value})',
    '',
    '        def sort_key(value):',
    '            # Numbers before strings, nulls last: the same order a Node body',
    '            # sees, without raising on a field that mixes types.',
    '            if value is None:',
    '                return (2, 0, "")',
    '            if isinstance(value, bool):',
    '                return (0, int(value), "")',
    '            if isinstance(value, (int, float)):',
    '                return (0, value, "")',
    '            return (1, 0, str(value))',
    '',
    '        items.sort(key=lambda item: item["id"])',
    '        for name, direction in reversed(rules):',
    '            items.sort(key=lambda item: sort_key(item["value"].get(name)), reverse=direction < 0)',
    '        return {"items": items[:limit], "next": None}',
  ]) lines.push(line);
  // B191: count answers the same filters find takes, without building a page:
  // a body that asks "how many" must not read 500 rows and hope. aggregate is
  // still named by A120 — it needs the query shapes a SQL store executes.
  for (const line of [
    '    def count(self, entity, query=None):',
    '        meta = TABLES.get(entity)',
    '        if meta is None:',
    '            raise ArcodioError("Invalid", "count " + str(entity) + ": unknown entity")',
    '        opts = query or {}',
    '        if not isinstance(opts, dict):',
    '            raise ArcodioError("Invalid", "count " + str(entity) + ": the query must be an object")',
    '        where = opts.get("where") or {}',
    '        if not isinstance(where, dict):',
    '            raise ArcodioError("Invalid", "count " + str(entity) + ": where must be an object")',
    '        for field, want in where.items():',
    '            if field not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "count " + str(entity) + ": unknown field " + json.dumps(field))',
    '            if isinstance(want, (dict, list)):',
    '                raise ArcodioError("Invalid", "count " + str(entity) + ": a filter on " + json.dumps(field) + " needs one value; operator filters are not carried by the Python kv kit")',
    '        prefix = meta["prefix"]',
    '        total = 0',
    '        for stored in self._call("KEYS", "msg:" + prefix + "*") or []:',
    '            ident = str(stored)[len("msg:" + prefix):]',
    '            raw = self.get(prefix + ident)',
    '            if raw is None:',
    '                continue',
    '            value = dict(raw) if isinstance(raw, dict) else {}',
    '            matched = True',
    '            for field, want in where.items():',
    '                if value.get(field) != want:',
    '                    matched = False',
    '                    break',
    '            if matched:',
    '                total += 1',
    '        return total',
  ]) lines.push(line);
  // B192: aggregate reads a total over one numeric field — sum/avg/min/max —
  // with the same equality filters count takes. A report that silently sums
  // text is worse than a 400, so an unknown op, an unknown field and a
  // non-numeric field are Invalid, exactly as the Node store answers. sum of
  // no rows is 0; avg/min/max of no rows is None.
  for (const line of [
    '    def aggregate(self, entity, query=None):',
    '        meta = TABLES.get(entity)',
    '        if meta is None:',
    '            raise ArcodioError("Invalid", "aggregate " + str(entity) + ": unknown entity")',
    '        opts = query or {}',
    '        if not isinstance(opts, dict):',
    '            raise ArcodioError("Invalid", "aggregate " + str(entity) + ": the query must be an object")',
    '        op = str(opts.get("op") or "")',
    '        if op not in ("sum", "avg", "min", "max"):',
    '            raise ArcodioError("Invalid", "aggregate: unknown op " + json.dumps(op) + "; use sum, avg, min or max")',
    '        field = str(opts.get("field") or "")',
    '        if field not in meta["columns"]:',
    '            raise ArcodioError("Invalid", "aggregate: unknown field " + json.dumps(field))',
    '        if field not in meta["numeric"]:',
    '            raise ArcodioError("Invalid", "aggregate: field " + json.dumps(field) + " is not numeric")',
    '        where = opts.get("where") or {}',
    '        if not isinstance(where, dict):',
    '            raise ArcodioError("Invalid", "count " + str(entity) + ": where must be an object")',
    '        for name, want in where.items():',
    '            if name not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "aggregate " + str(entity) + ": unknown field " + json.dumps(name))',
    '            if isinstance(want, (dict, list)):',
    '                raise ArcodioError("Invalid", "aggregate " + str(entity) + ": a filter on " + json.dumps(name) + " needs one value; operator filters are not carried by the Python kv kit")',
    '        prefix = meta["prefix"]',
    '        total = 0',
    '        seen = 0',
    '        best = None',
    '        for stored in self._call("KEYS", "msg:" + prefix + "*") or []:',
    '            ident = str(stored)[len("msg:" + prefix):]',
    '            raw = self.get(prefix + ident)',
    '            if raw is None:',
    '                continue',
    '            value = dict(raw) if isinstance(raw, dict) else {}',
    '            matched = True',
    '            for name, want in where.items():',
    '                if value.get(name) != want:',
    '                    matched = False',
    '                    break',
    '            if not matched:',
    '                continue',
    '            cell = value.get(field)',
    '            if cell is None:',
    '                continue',
    '            if isinstance(cell, bool) or not isinstance(cell, (int, float)):',
    '                raise ArcodioError("Invalid", "aggregate: field " + json.dumps(field) + " is not numeric")',
    '            seen += 1',
    '            total += cell',
    '            if best is None or (cell < best if op == "min" else cell > best if op == "max" else False):',
    '                best = cell',
    '        if op == "sum":',
    '            return total',
    '        if seen == 0:',
    '            return None',
    '        if op == "avg":',
    '            return total / seen',
    '        return best',
  ]) lines.push(line);
  // B193: updateWhere is the last word of the entity family: one filter, one
  // patch and a count instead of a 409. Each matching record is re-checked
  // under the same lease update takes, so two racing patches see one winner
  // and {inc}/{dec} never lose a step. The patch is a record patch with one
  // arithmetic step per field (Node's patchChanges): a literal writes, {inc}
  // and {dec} move a declared numeric field, and a typo such as {incr: 1} is a
  // literal — the Node answer, not a silent different one.
  for (const line of [
    '    def updateWhere(self, entity, where, patch):',
    '        meta = TABLES.get(entity)',
    '        if meta is None:',
    '            raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": unknown entity")',
    '        if not isinstance(where, dict):',
    '            raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": where must be an object")',
    '        if not isinstance(patch, dict):',
    '            raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": patch must be an object")',
    '        for field, want in where.items():',
    '            if field not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": unknown field " + json.dumps(field))',
    '            if isinstance(want, (dict, list)):',
    '                raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": a filter on " + json.dumps(field) + " needs one value; operator filters are not carried by the Python kv kit")',
    '        if patch.get("id") is not None:',
    '            raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": id cannot be changed")',
    '        changes = []',
    '        for field, item in patch.items():',
    '            if field not in meta["columns"]:',
    '                raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": unknown field " + json.dumps(field))',
    '            keys = list(item.keys()) if isinstance(item, dict) else []',
    '            step = keys[0] if len(keys) == 1 and keys[0] in ("inc", "dec") else None',
    '            if step is None:',
    '                changes.append((field, item, False))',
    '                continue',
    '            if field not in meta["numeric"]:',
    '                raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": " + str(field) + " is not numeric")',
    '            amount = item[step]',
    '            if isinstance(amount, bool) or not isinstance(amount, (int, float)):',
    '                raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": " + step + " of " + str(field) + " must be a number")',
    '            changes.append((field, amount if step == "inc" else -amount, True))',
    '        prefix = meta["prefix"]',
    '        updated = 0',
    '        record = None',
    '        for stored in self._call("KEYS", "msg:" + prefix + "*") or []:',
    '            ident = str(stored)[len("msg:" + prefix):]',
    '            raw = self.get(prefix + ident)',
    '            if raw is None:',
    '                continue',
    '            base = dict(raw) if isinstance(raw, dict) else {}',
    '            for field, fallback in meta["defaults"].items():',
    '                if field not in base:',
    '                    base[field] = fallback',
    '            matched = True',
    '            for field, want in where.items():',
    '                if base.get(field) != want:',
    '                    matched = False',
    '                    break',
    '            if not matched:',
    '                continue',
    '            lock_key = "lock:" + prefix + ident',
    '            token = str(uuid.uuid4())',
    '            _lease(self, lock_key, token, "updateWhere " + str(entity))',
    '            try:',
    '                raw = self.get(prefix + ident)',
    '                if raw is None:',
    '                    continue',
    '                base = dict(raw) if isinstance(raw, dict) else {}',
    '                for field, fallback in meta["defaults"].items():',
    '                    if field not in base:',
    '                        base[field] = fallback',
    '                matched = True',
    '                for field, want in where.items():',
    '                    if base.get(field) != want:',
    '                        matched = False',
    '                        break',
    '                if not matched:',
    '                    continue',
    '                value = dict(base)',
    '                for field, amount, add in changes:',
    '                    if add:',
    '                        current = value.get(field)',
    '                        if current is not None and (isinstance(current, bool) or not isinstance(current, (int, float))):',
    '                            raise ArcodioError("Invalid", "updateWhere " + str(entity) + ": " + str(field) + " is not numeric")',
    '                        value[field] = (current or 0) + amount',
    '                    else:',
    '                        value[field] = amount',
    '                if value.get("id") is None:',
    '                    value["id"] = ident',
    '                claimed = []',
    '                released = []',
    '                for group in meta["unique"]:',
    '                    before = [base.get(field) for field in group]',
    '                    after = [value.get(field) for field in group]',
    '                    if before == after:',
    '                        continue',
    '                    if all(item is not None for item in before):',
    '                        released.append(_unique_key(entity, ",".join(group), before))',
    '                    if any(item is None for item in after):',
    '                        continue',
    '                    claim = _unique_key(entity, ",".join(group), after)',
    '                    args = ["SET", claim, "1", "NX"]',
    '                    if TTL_MS > 0:',
    '                        args.extend(["PX", str(TTL_MS)])',
    '                    if self._call(*args) is None:',
    '                        for item in claimed:',
    '                            self._call("DEL", item)',
    '                        raise ArcodioError("Conflict")',
    '                    claimed.append(claim)',
    '                text = json.dumps({"b": value, "h": None}, separators=(",", ":"), ensure_ascii=False)',
    '                args = ["SET", "msg:" + prefix + ident, text]',
    '                if TTL_MS > 0:',
    '                    args.extend(["PX", str(TTL_MS)])',
    '                self._call(*args)',
    '                for item in released:',
    '                    self._call("DEL", item)',
    '                for field in meta["columns"]:',
    '                    if field not in value:',
    '                        value[field] = None',
    '                updated += 1',
    '                record = value',
    '            finally:',
    '                self._call("EVAL", LUA_UNLOCK, "1", lock_key, token)',
    '        return {"updated": updated, "record": record}',
  ]) lines.push(line);
  // B185: the entity pair a kv body reads and writes by name (B182 named the
  // gap). fetch answers null for a missing id and fills the declared columns
  // with their defaults and nulls, exactly as the Node adapter does; insert
  // refuses an unknown entity, a non-object or a missing id as Invalid, and a
  // taken id or unique tuple as Conflict — the same answers, not a 500.
  // B187 carried update, B186 remove, B188 incr, B190 find, B191 count and
  // B193 carried updateWhere last, so the entity family is complete.
  lines.push('    def fetch(self, entity, id):');
  lines.push('        meta = TABLES.get(entity)');
  lines.push('        if meta is None:');
  lines.push('            raise ArcodioError(\"Invalid\", \"fetch \" + str(entity) + \": unknown entity\")');
  lines.push('        raw = self.get(meta[\"prefix\"] + str(id))');
  lines.push('        if raw is None:');
  lines.push('            return None');
  lines.push('        if not isinstance(raw, dict):');
  lines.push('            return raw');
  lines.push('        value = dict(raw)');
  lines.push('        for field, fallback in meta[\"defaults\"].items():');
  lines.push('            if field not in value:');
  lines.push('                value[field] = fallback');
  lines.push('        for field in meta[\"columns\"]:');
  lines.push('            if field not in value:');
  lines.push('                value[field] = None');
  lines.push('        return value');
  lines.push('');
  lines.push('    def insert(self, entity, record):');
  lines.push('        meta = TABLES.get(entity)');
  lines.push('        if meta is None:');
  lines.push('            raise ArcodioError(\"Invalid\", \"insert \" + str(entity) + \": unknown entity\")');
  lines.push('        if not isinstance(record, dict):');
  lines.push('            raise ArcodioError(\"Invalid\", \"insert \" + str(entity) + \": the record must be an object\")');
  lines.push('        value = dict(record)');
  lines.push('        for field, fallback in meta[\"defaults\"].items():');
  lines.push('            if field not in value:');
  lines.push('                value[field] = fallback');
  lines.push('        ident = value.get(\"id\")');
  lines.push('        if ident is None or ident == \"\":');
  lines.push('            raise ArcodioError(\"Invalid\", \"insert \" + str(entity) + \": missing id\")');
  lines.push('        key = meta[\"prefix\"] + str(ident)');
  lines.push('        if self._call(\"EXISTS\", \"msg:\" + key) > 0:');
  lines.push('            raise ArcodioError(\"Conflict\")');
  lines.push('        claimed = []');
  lines.push('        for group in meta[\"unique\"]:');
  lines.push('            values = [value.get(field) for field in group]');
  lines.push('            if any(item is None for item in values):');
  lines.push('                continue');
  lines.push('            claim = _unique_key(entity, \",\".join(group), values)');
  lines.push('            args = [\"SET\", claim, \"1\", \"NX\"]');
  lines.push('            if TTL_MS > 0:');
  lines.push('                args.extend([\"PX\", str(TTL_MS)])');
  lines.push('            if self._call(*args) is None:');
  lines.push('                for item in claimed:');
  lines.push('                    self._call(\"DEL\", item)');
  lines.push('                raise ArcodioError(\"Conflict\")');
  lines.push('            claimed.append(claim)');
  lines.push('        text = json.dumps({\"b\": value, \"h\": None}, separators=(\",\", \":\"), ensure_ascii=False)');
  lines.push('        args = [\"SET\", \"msg:\" + key, text]');
  lines.push('        if TTL_MS > 0:');
  lines.push('            args.extend([\"PX\", str(TTL_MS)])');
  lines.push('        self._call(*args)');
  lines.push('        return value');
  lines.push('');
  // B186: remove is the third word of the pair. A missing id answers false,
  // as the Node adapter does, and the unique claims of the record go with it —
  // else a sku could never be reused after its record was removed.
  lines.push('    def remove(self, entity, id):');
  lines.push('        meta = TABLES.get(entity)');
  lines.push('        if meta is None:');
  lines.push('            raise ArcodioError(\"Invalid\", \"remove \" + str(entity) + \": unknown entity\")');
  lines.push('        key = meta[\"prefix\"] + str(id)');
  lines.push('        raw = self.get(key)');
  lines.push('        if raw is None:');
  lines.push('            return False');
  lines.push('        self._call(\"DEL\", \"msg:\" + key)');
  lines.push('        if isinstance(raw, dict):');
  lines.push('            for group in meta[\"unique\"]:');
  lines.push('                values = [raw.get(field) for field in group]');
  lines.push('                if any(item is None for item in values):');
  lines.push('                    continue');
  lines.push('                self._call(\"DEL\", _unique_key(entity, \",\".join(group), values))');
  lines.push('        return True');
  lines.push('');
  lines.push('');
  }
  if (hasQueue) {
    lines.push('');
    lines.push('    def _queue_call(self, *args):');
    lines.push('        if self.queue is None:');
    lines.push('            raise RedisError("arcodio: no queue is bound to this service")');
    lines.push('        return self.queue.call(*args)');
    lines.push('');
    lines.push('    def publish(self, topic, message):');
    lines.push('        # The Node runtime envelope, so a Python publisher feeds a Node or');
    lines.push('        # Go consumer on the same broker.');
    lines.push('        text = json.dumps({"payload": message, "attempts": 0, "id": str(uuid.uuid4())}, separators=(",", ":"), ensure_ascii=False)');
    lines.push('        self._queue_call("RPUSH", QUEUE_PREFIX + topic, text)');
    lines.push('        return True');
    lines.push('');
    lines.push('    def publishLater(self, topic, message, delaySeconds):');
    lines.push('        if delaySeconds < 0:');
    lines.push('            raise ValueError("arcodio: publishLater needs a non-negative delay")');
    lines.push('        text = json.dumps({"payload": message, "attempts": 0, "id": str(uuid.uuid4())}, separators=(",", ":"), ensure_ascii=False)');
    lines.push('        now = time.time()');
    lines.push('        due = int(now * 1000) + int(delaySeconds * 1000)');
    lines.push('        nonce = "%d-%d" % (int(now * 1000000), next(_LATER_SEQ))');
    // The member is '<nonce>\\n<json>', the Node format: a consumer in any
    // language strips the nonce at the first newline, not at a space.
    lines.push('        self._queue_call("ZADD", QUEUE_PREFIX + topic + ":later", str(due), nonce + "\\n" + text)');
    lines.push('        return True');
    lines.push('');
    lines.push('    def publishEnvelope(self, topic, text):');
    lines.push('        # A pre-encoded envelope: the sql+queue outbox relay hands a committed row.');
    lines.push('        self._queue_call("RPUSH", QUEUE_PREFIX + topic, text)');
    lines.push('        return True');
    lines.push('');
    // B198: the capability calls these queuePublish/queuePublishLater (Node
    // and Go spell them so); the Python kit answered only publish and
    // publishLater, so a body written to the signature raised AttributeError
    // and the message never left. One implementation behind both names.
    lines.push('    queuePublish = publish');
    lines.push('    queuePublishLater = publishLater');
    lines.push('');
    lines.push('    def _promote(self, topic):');
    lines.push('        """Move due arcod:q:<topic>:later members into the list, as the Node');
    lines.push('        runtime does. ZREM is the claim: two replicas polling one topic race');
    lines.push('        here and only the one that removed the member enqueues it."""');
    lines.push('        key = QUEUE_PREFIX + topic + ":later"');
    lines.push('        due = self._queue_call("ZRANGEBYSCORE", key, "-inf", str(int(time.time() * 1000)), "LIMIT", "0", "100") or []');
    lines.push('        for member in due:');
    lines.push('            if self._queue_call("ZREM", key, member) > 0:');
    lines.push('                # The nonce before the newline only keeps sorted-set members');
    lines.push('                # unique; the message itself follows it.');
    lines.push('                self._queue_call("RPUSH", QUEUE_PREFIX + topic, member.split("\\n", 1)[-1])');
    lines.push('        return len(due)');
    lines.push('');
    lines.push('    def receive(self, topic):');
    lines.push('        """One message for a job consumer: promote what is due, then LPOP."""');
    lines.push('        self._promote(topic)');
    lines.push('        return self._queue_call("LPOP", QUEUE_PREFIX + topic)');
    lines.push('');
    lines.push('    def requeue(self, topic, text):');
    lines.push('        """Put a failed attempt back at the head of the topic, as Node does."""');
    lines.push('        self._queue_call("LPUSH", QUEUE_PREFIX + topic, text)');
    lines.push('        return True');
    lines.push('');
    lines.push('    def toDead(self, topic, text):');
    lines.push('        """Append a message to the dead letter, where dead() reads it."""');
    lines.push('        self._queue_call("RPUSH", QUEUE_PREFIX + topic + ":dead", text)');
    lines.push('        return True');
    lines.push('');
    lines.push('    def dead(self, topic):');
    lines.push('        key = QUEUE_PREFIX + topic + ":dead"');
    lines.push('        count = self._queue_call("LLEN", key)');
    // A broker that answers LLEN with something that is not a positive count
    // reads as an empty dead letter, as Go guards it; count - 1 on a string
    // would raise TypeError.
    lines.push('        if isinstance(count, bool) or not isinstance(count, int) or count <= 0:');
    lines.push('            return []');
    lines.push('        values = self._queue_call("LRANGE", key, "0", str(count - 1)) or []');
    // A broker reply that is not an array is an empty dead letter, as the Go
    // kit and the Node redis driver read it; iterating a string would invent
    // one entry per character.
    lines.push('        if not isinstance(values, list):');
    lines.push('            return []');
    lines.push('        return [_dead_entry(item) for item in values]');
    lines.push('');
    lines.push('    def drop(self, topic, payload):');
    lines.push('        key = QUEUE_PREFIX + topic + ":dead"');
    lines.push('        count = self._queue_call("LLEN", key)');
    lines.push('        if isinstance(count, bool) or not isinstance(count, int) or count <= 0:');
    lines.push('            return False');
    lines.push('        values = self._queue_call("LRANGE", key, "0", str(count - 1)) or []');
    lines.push('        if not isinstance(values, list):');
    lines.push('            return False');
    lines.push('        for item in values:');
    lines.push('            if _dead_key(_dead_entry(item)["payload"]) == _dead_key(payload):');
    lines.push('                return self._queue_call("LREM", key, "1", item) > 0');
    lines.push('        return False');
    // B115 parity: Node carries queueDead/queueDeadDrop beside dead/drop, the
    // spelling the runtime grew first. A body written against either name
    // ported between the two kits answered AttributeError on the other.
    lines.push('');
    lines.push('    queueDead = dead');
    lines.push('    queueDeadDrop = drop');
  }
  lines.push('');
  if (hasQueue) {
    lines.push('def _dead_entry(item):');
    lines.push('    """A dead letter line as the contract declares it; a plain string is a');
    lines.push('    payload with no retry history."""');
    lines.push('    try:');
    lines.push('        record = json.loads(item)');
    lines.push('    except ValueError:');
    lines.push('        record = None');
    lines.push('    if isinstance(record, dict) and "payload" in record:');
    lines.push('        # B115 parity: an envelope with a non-integer attempts or a non-string');
    lines.push('        # lastError is read as no history, the way Go and Node read it; the');
    lines.push('        # contract declares int and string, so a bad field must not leak out.');
    lines.push('        attempts = record.get("attempts", 0)');
    lines.push('        last_error = record.get("lastError", "")');
    lines.push('        if isinstance(attempts, bool) or not isinstance(attempts, (int, float)):');
    lines.push('            attempts = 0');
    // JSON 2.9 truncates to 2 as Go's int(attempts) does; NaN/Infinity from a
    // non-standard parser read as no history.
    lines.push('        elif isinstance(attempts, float):');
    lines.push('            attempts = int(attempts) if attempts == attempts and abs(attempts) != float("inf") else 0');
    lines.push('        if not isinstance(last_error, str):');
    lines.push('            last_error = ""');
    lines.push('        return {"payload": record["payload"], "attempts": attempts, "lastError": last_error}');
    lines.push('    return {"payload": item, "attempts": 0, "lastError": ""}');
    lines.push('');
    lines.push('');
    lines.push('def _dead_normalize(item):');
    lines.push('    """A payload with JSON numbers folded: 1.0 reads as 1, as Go and Node');
    lines.push('    read it, while True and 1 stay different values."""');
    lines.push('    if item is None or isinstance(item, (bool, str, int)):');
    lines.push('        return item');
    lines.push('    if isinstance(item, float):');
    lines.push('        return int(item) if item.is_integer() else item');
    lines.push('    if isinstance(item, list):');
    lines.push('        return [_dead_normalize(entry) for entry in item]');
    lines.push('    if isinstance(item, dict):');
    lines.push('        return {key: _dead_normalize(entry) for key, entry in item.items()}');
    lines.push('    return item');
    lines.push('');
    lines.push('');
    lines.push('def _dead_key(value):');
    lines.push('    """A payload as sorted-key JSON: drop matches the value, not the dict');
    lines.push('    order, and does not confuse True with 1 the way == does."""');
    lines.push('    return json.dumps(_dead_normalize(value), sort_keys=True, separators=(",", ":"))');
    lines.push('');
    lines.push('');
  }

  if (hasRemote) {
    lines.push('def _remote_address(url):');
    lines.push('    """The name a call targets and the families it answers with."""');
    lines.push('    rest = url.split("://", 1)[-1].split("/", 1)[0]');
    lines.push('    if rest.startswith("["):');
    lines.push('        host = rest[1:rest.find("]")] if "]" in rest else rest');
    lines.push('        return host, "IPv6"');
    lines.push('    host = rest.rsplit(":", 1)[0] if ":" in rest else rest');
    lines.push('    try:');
    lines.push('        families = {entry[0] for entry in _GETADDRINFO(host, None)}');
    lines.push('    except OSError:');
    lines.push('        families = set()');
    lines.push('    if socket.AF_INET6 in families and socket.AF_INET in families:');
    lines.push('        return host, "IPv4+IPv6"');
    lines.push('    if socket.AF_INET6 in families:');
    lines.push('        return host, "IPv6"');
    lines.push('    if socket.AF_INET in families:');
    lines.push('        return host, "IPv4"');
    lines.push('    return host, "unknown address family"');
    lines.push('');
    lines.push('');
  lines.push('def _query_value(value):');
    lines.push('    if value is True:');
    lines.push('        return \"true\"');
    lines.push('    if value is False:');
    lines.push('        return \"false\"');
    lines.push('    if value is None:');
    lines.push('        return \"null\"');
    lines.push('    return str(value)');
    lines.push('');
    lines.push('');
    lines.push('def _remote_call(service, op, input, options):');
    lines.push('    route = REMOTE.get(service + "." + op)');
    lines.push('    if route is None:');
    lines.push('        raise RemoteError("remote: unknown operation " + service + "." + op)');
    lines.push('    base = os.environ.get(route["env"], "").rstrip("/")');
    lines.push('    if not base:');
    lines.push('        raise RemoteError("remote: " + service + " is not bound (" + route["env"] + " is empty)")');
    lines.push('    values = input if isinstance(input, dict) else {}');
    lines.push('    path = route["path"]');
    lines.push('    query = []');
    lines.push('    body = {}');
    lines.push('    for key, value in values.items():');
    lines.push('        capture = re.compile(":" + str(key) + "(?![A-Za-z0-9_])")');
    lines.push('        if capture.search(route["path"]):');
    lines.push('            path = capture.sub(lambda match, bound=value: quote(str(bound), safe=""), path)');
    lines.push('        elif route["method"] in ("GET", "DELETE", "HEAD"):');
    lines.push('            query.append((key, _query_value(value)))');
    lines.push('        else:');
    lines.push('            body[key] = value');
    lines.push('    url = base + path');
    lines.push('    if query:');
    lines.push('        url = url + "?" + urlencode(query)');
    lines.push('    data = None');
    lines.push('    headers = {}');
    lines.push('    if route["method"] not in ("GET", "DELETE", "HEAD"):');
    lines.push('        data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")');
    lines.push('        headers["content-type"] = "application/json"');
    lines.push('    request = urllib.request.Request(url, data=data, headers=headers, method=route["method"])');
    lines.push('    # B303: one retry, because a host-gateway name can answer AAAA first');
    lines.push('    # and a container without an IPv6 route dies as ENETUNREACH (101)');
    lines.push('    # before the A record is tried. The second attempt runs after the');
    lines.push('    # address order above, so the failing family is named in the error.');
    lines.push('    attempts = 0');
    lines.push('    while True:');
    lines.push('        attempts += 1');
    lines.push('        try:');
    lines.push('            with urllib.request.urlopen(request, timeout=REMOTE_TIMEOUT_S) as response:');
    lines.push('                raw = response.read().decode("utf-8")');
    lines.push('                status = response.status');
    lines.push('            break');
    lines.push('        except urllib.error.HTTPError as error:');
    lines.push('            raw = error.read().decode("utf-8", "replace")');
    lines.push('            try:');
    lines.push('                rejected = json.loads(raw) if raw else None');
    lines.push('            except ValueError:');
    lines.push('                rejected = raw');
    lines.push('            # B173: a JSON rejection is an answer the caller maps to a declared error;');
    lines.push('            # only an unreadable body stays a transport failure.');
    lines.push('            if isinstance(rejected, (dict, list)):');
    lines.push('                return {"status": error.code, "body": rejected}');
    lines.push('            raise RemoteError("remote: " + service + "." + op + " failed: " + str(error.code) + " " + raw[:200])');
    lines.push('        except OSError as error:');
    lines.push('            if getattr(error, "errno", None) == errno.ENETUNREACH and attempts < 2:');
    lines.push('                continue');
    lines.push('            target, family = _remote_address(url)');
    lines.push('            raise RemoteError("remote: " + service + "." + op + " cannot reach " + url + " (" + target + ", " + family + "): " + str(error))');
    lines.push('    try:');
    lines.push('        parsed = json.loads(raw) if raw else None');
    lines.push('    except ValueError:');
    lines.push('        parsed = raw');
    lines.push('    return {"status": status, "body": parsed}');
    lines.push('');
    lines.push('');
  }
  // KV_URL/QUEUE_REDIS_URL may carry credentials: redis://:secret@host or
  // redis://user:secret@host (percent-encoded). The userinfo is not part of
  // the host, and the Redis client sends AUTH before the command.
  lines.push('def _address(url):');
  lines.push('    tail = url.split("://", 1)[-1]');
  lines.push('    rest, _, path = tail.partition("/")');
  lines.push('    at = rest.rfind("@")');
  lines.push('    cred = ""');
  lines.push('    if at >= 0:');
  lines.push('        cred, rest = rest[:at], rest[at + 1:]');
  lines.push('    if ":" in rest:');
  lines.push('        host, port = rest.rsplit(":", 1)');
  lines.push('    else:');
  lines.push('        host, port = rest, "6379"');
  lines.push('    user, password = "", ""');
  lines.push('    if cred:');
  lines.push('        if ":" in cred:');
  lines.push('            user, password = cred.split(":", 1)');
  lines.push('        else:');
  lines.push('            user, password = "", cred');
  lines.push('        user, password = unquote(user), unquote(password)');
  lines.push('    db = 0');
  lines.push('    first = path.split("?", 1)[0].split("#", 1)[0]');
  lines.push('    if first.isdigit():');
  lines.push('        db = int(first)');
  lines.push('    return host, int(port), user, password, db');
  lines.push('');
  lines.push('');
  lines.push('def connect():');
  lines.push('    redis = None');
  lines.push('    # B194: the example harness binds KV_DRIVER=memory, the env Node and');
  lines.push('    # Go already read, so a python kv service runs without redis. Like');
  lines.push('    # Node and Go, memory wins over a KV_URL/REDIS_URL left in the shell.');
  lines.push('    if os.environ.get("KV_DRIVER") == "memory":');
  lines.push('        redis = MemoryStore()');
  lines.push('    else:');
  lines.push('        url = os.environ.get("KV_URL") or os.environ.get("REDIS_URL")');
  lines.push('        if url:');
  lines.push('            redis = Redis(*_address(url))');
  lines.push('        else:');
  lines.push('            host = os.environ.get("KV_HOST")');
  lines.push('            port = os.environ.get("KV_PORT")');
  lines.push('            if host and port:');
  lines.push('                redis = Redis(host, int(port))');
  lines.push('    # One redis may carry both stores: the queue falls back to the kv');
  lines.push('    # address, the Node and Go precedence.');
  lines.push('    queue = redis');
  lines.push('    qurl = os.environ.get("QUEUE_REDIS_URL") or os.environ.get("QUEUE_URL")');
  lines.push('    if qurl:');
  lines.push('        queue = Redis(*_address(qurl))');
  lines.push('    return Io(redis, queue)');
  lines.push('');
  // B196: the blob facade lives beside the store facade; pythonMain wraps it
  // around io, so a body reaches io.blobGet and io.get on the same object.
  if (hasBlob) lines.push(pythonBlobSource());
  return lines.join('\n');
}
