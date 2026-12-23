import type { CapUse, ModuleNode, OpNode, ServiceNode, TypeDecl, TypeExpr, WorkflowNode } from '../ast.ts';
import { compileGuard, guardContext } from './guard.ts';
import { implBodyFor, implBodyKeyFor, implBodyPath, topLevelDeclarations } from '../impl.ts';
import { workflowCronSchedules, workflowSource, workflowsForService } from './workflow.ts';
import { dialectNamed, MYSQL } from '../dialects.ts';
import { asOnce } from '../check.ts';
import { hostLocalUrl } from '../providers.ts';
import { HANDLER_TEMPLATES, templateFor } from '../templates.ts';
import { referenceBodies } from '../reference.ts';
import { SQL_STORE_SOURCE } from './sql-store.ts';
import { PG_STORE_SOURCE, PG_SQL_STORE_SOURCE } from './pg-store.ts';
import { IDENTITY_SOURCE } from './identity.ts';
import { BLOB_SOURCE, BLOB_SURFACE_SOURCE } from './blob.ts';
import { LLM_SOURCE } from './llm.ts';
import { endpointSource } from './endpoint.ts';
import { olapRuntime } from './olap-runtime.ts';
import { mailRuntime } from './mail-runtime.ts';
import { vectorRuntime } from './vector-runtime.ts';
import { olapTableNamesFromBodies, olapTablesFromTypes, olapUseOptions } from './olap.ts';
import { STREAM_SOURCE } from './stream.ts';
import { TX_GATE_SOURCE } from './tx-gate.ts';
import { QUEUE_SOURCE, QUEUE_SHUTDOWN, OUTBOX_SHUTDOWN, OUTBOX_SOURCE, outboxSource, consumerSource, schedulerSource } from './queue.ts';
import { AMQP_SOURCE } from './amqp.ts';
import { KAFKA_SOURCE } from './kafka.ts';
import { storageKind, storageUse } from '../capabilities.ts';
import { sentryProviderBound, sentrySource } from './sentry.ts';
import { localEnvironment } from './compose.ts';
import { endpointEnv } from '../providers.ts';
import { baseType, entitiesFromBodies, fieldDefault, migrationPlan, recordColumns, type Column, type DefaultValue } from '../migrate.ts';
import { GEOMETRY_RUNTIME_SOURCE } from '../geometry.ts';
import { boundsOf, constraintTable, lengthBoundsOf } from '../constraints.ts';
import { inputKinds as contractInputKinds, paramDefaults, parseRoute, requiredParams, strictParams, successOutcomes } from './contract.ts';
import type { ProviderRegistry } from '../registry.ts';

export interface EmitOptions {
  port?: number;
  // The sql driver is one contract with two wire clients; the build picks the
  // dialect and the emitted service carries only that client.
  dialect?: 'mysql' | 'postgres';
  reference?: boolean;
  impl?: Record<string, string>;
  // Shared helpers from impl/lib.mjs, bundled once before the bodies so every
  // body sees them as top-level functions (issue #39).
  implLib?: string;
  // Providers a plugin declares carry a runtime adapter; the registry is what
  // says which bindings need one and which methods it answers.
  registry?: ProviderRegistry;
  // Pages the service itself serves (ui render: ssr): route and final HTML.
  // dataOp names the parameterless GET whose result is folded into the page
  pages?: Array<{ route: string; html: string; dataOp?: string | null }>;
  // B394: compile pre:/post: into runtime guards. 'off' leaves the clauses in
  // the contract and the prompt only, for a build that wants the old shape.
  guards?: 'enforce' | 'off';
  // A module may declare several services; naming one emits that service.
  // Omitted, the first internal service is emitted, which is what every
  // single-service module means.
  service?: string;
}

// ---------- plugin runtime adapters ----------
// A plugin provider can ship createAdapter(io): the build copies that file next
// to the service (plugins/<provider>.mjs), so the generated service stays
// dependency-free and the plugin package is not needed at runtime. The method
// names come from the capability's manifest signatures — the compiler never
// guesses what a capability means.

export interface PluginBinding {
  provider: string;
  package: string;
  target: string;
  exportName: string;
  capability: string;
  methods: Array<{ name: string; params: string[] }>;
}

// "publish(topic, message) -> Receipt" -> { name: 'publish', params: [...] }.
// A signature the compiler cannot read is skipped: the emitter never writes a
// method it does not understand.
function pluginMethod(signature: string): { name: string; params: string[] } | null {
  const open = signature.indexOf('(');
  const close = signature.lastIndexOf(')');
  if (open <= 0 || close < open) return null;
  const name = signature.slice(0, open).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  const inner = signature.slice(open + 1, close).trim();
  const params = inner === ''
    ? []
    : inner.split(',').map((part) => part.trim().split(':')[0].trim()).filter((part) => part.length > 0);
  if (params.some((param) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(param))) return null;
  return { name, params };
}

function pluginCapabilityName(capability: string): string {
  return capability.includes('.') ? capability.split('.').pop()! : capability;
}

// io methods the runtime already owns. A capability signature with one of these
// names would shadow the store/blob/queue contract inside every body, so the
// build refuses it instead of emitting an object with a duplicate key.
const RESERVED_IO_METHODS = new Set([
  'load', 'save', 'get', 'set', 'scan', 'del', 'seen', 'takeIf', 'new', 'actor', 'users', 'chat', 'model',
  'updateWhere', 'call', 'olapAppend', 'olapSelect', 'olapSql',
  'publish', 'queuePublish', 'queuePublishLater', 'queueDead', 'queueDeadDrop', 'cancelJob', 'remote', 'blobPut', 'blobGet', 'blobPutBytes', 'blobGetBytes', 'blobPutStream', 'blobReadStream', 'blobDelete', 'blobList', 'blobStat', 'blobSign', 'hash', 'verify', 'count', 'aggregate', 'embed',
]);

export function pluginBindings(mod: ModuleNode, registry?: ProviderRegistry): PluginBinding[] {
  const out: PluginBinding[] = [];
  for (const environment of mod.environments) for (const bind of environment.binds) {
    const spec = registry?.get(bind.provider);
    const runtime = spec?.runtime;
    if (!spec || !runtime) continue;
    if (out.some((entry) => entry.provider === spec.name)) continue;
    const methods = (registry?.signaturesFor(spec.capability) ?? [])
      .map(pluginMethod)
      .filter((method): method is { name: string; params: string[] } => method !== null);
    for (const method of methods) {
      if (RESERVED_IO_METHODS.has(method.name)) {
        throw new Error(
          'plugin capability ' + spec.capability + ' declares ' + method.name + '(), which collides with a built-in io method; rename the signature',
        );
      }
    }
    out.push({
      provider: spec.name,
      package: registry?.origin[spec.name] ?? '',
      target: 'plugins/' + spec.name + '.mjs',
      exportName: runtime.export ?? 'createAdapter',
      capability: spec.capability,
      methods,
    });
  }
  return out;
}

function pluginWireSource(bindings: PluginBinding[]): string {
  if (bindings.length === 0) return '';
  const manifest = bindings.map((binding) => ({
    provider: binding.provider,
    package: binding.package,
    target: binding.target,
    export: binding.exportName,
  }));
  return [
    '// ---------- plugin adapters ----------',
    '// Each entry was copied here by the build from the package that declared it.',
    '// The factory runs once, before the server listens: a broken adapter stops the',
    '// service with the provider named, instead of failing the first request.',
    'const PLUGIN_MANIFEST = ' + JSON.stringify(manifest, null, 2) + ';',
    'const PLUGIN_IO = {',
    '  env: process.env,',
    '  fetch: (input, init) => fetch(input, init),',
    '  log: (...args) => console.log(...args),',
    '};',
    'const PLUGIN_ADAPTERS = new Map();',
    'for (const entry of PLUGIN_MANIFEST) {',
    "  const loaded = await import(new URL(entry.target.slice('plugins/'.length), new URL('../plugins/', import.meta.url)));",
    '  const factory = loaded[entry.export];',
    '  if (typeof factory !== "function") {',
    '    throw new Error("plugin " + entry.package + " adapter " + entry.target + " exports no " + entry.export);',
    '  }',
    '  const adapter = await factory(PLUGIN_IO);',
    '  if (!adapter || typeof adapter !== "object") {',
    '    throw new Error("plugin " + entry.package + " adapter " + entry.target + " returned no adapter object");',
    '  }',
    '  PLUGIN_ADAPTERS.set(entry.provider, adapter);',
    '}',
    '// A body names a capability, never a package: the binding decides which',
    '// adapter answers, and a missing one is a startup error, not a 500 later.',
    'function pluginAdapter(provider) {',
    '  const adapter = PLUGIN_ADAPTERS.get(provider);',
    '  if (!adapter) throw new Error("no runtime adapter for plugin provider " + provider);',
    '  return adapter;',
    '}',
    '',
  ].join('\n');
}

const SERVICE_TEMPLATE = `import http from 'node:http';
import net from 'node:net';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const CONFIG = __CONFIG__;
CONFIG.timeoutMs = Number(process.env.ARCod_TIMEOUT_MS || CONFIG.timeoutMs || 30000);
// The olap capability adds a second dependency to /healthz. Both doors start
// closed so the template keeps one shape: an assembly that carries the adapter
// switches them on and probes ClickHouse with SELECT 1 (B95.3).
let OLAP_ENABLED = false;
let olapProbe = async () => {};
// The vector adapter is spliced in only when a service binds it; the probe
// stays null otherwise, so /healthz keeps its shape for every other service.
let vectorProbe = null;
const ROUTES = __ROUTES__;

// Pages rendered at build time and delivered by the service itself; the web
// container is then optional.
const PAGES = __PAGES__;
const ERRORS = __ERRORS__;
const STORES = __STORES__;
const MIGRATIONS = __MIGRATIONS__;
// B390: the sql stores a pre-deploy Job migrates; the runtime fills it below.
const MIGRATE_STORES = [];

let inFlight = 0;

// ---------- observability ----------

const requestCtx = new AsyncLocalStorage();

// B207: the request itself, for a body that routes by header or path (an API
// gateway) instead of by declared parameters. It lives on the same
// AsyncLocalStorage as the request id, so a concurrent request cannot see
// another one's headers across an await. A job has no request: null.
function request() {
  const ctx = requestCtx.getStore();
  return ctx && ctx.request ? ctx.request : null;
}

// B364: '//' is a protocol-relative URL with an empty host, so new URL()
// throws ERR_INVALID_URL. requestSnapshot runs before handleRequest's try,
// so one such request used to crash the whole Node service. An unparseable
// target matches no route, as it does in Go and Python.
function parseRequestUrl(raw) {
  try {
    return new URL(String(raw || '/'), 'http://arcod.local');
  } catch {
    return new URL('/.arcod-invalid-target', 'http://arcod.local');
  }
}

function requestSnapshot(req) {
  const parsed = parseRequestUrl(req.url);
  const query = {};
  for (const [key, value] of parsed.searchParams) query[key] = value;
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return { method: String(req.method || 'GET'), path: parsed.pathname, query, headers };
}

const HISTO_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// B325: the bytes net/http accepts in a Host value (RFC 3986 3.2.2): alnum,
// the sub-delims, '%', ':' and the IPv6 brackets. llhttp keeps any value, so a
// Node service checks what its parser leaves through.
const HOST_CHARS = new Set("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!$%&'()*+,-.:;=[]_~");

function validHostValue(value) {
  for (const ch of value) if (!HOST_CHARS.has(ch)) return false;
  return true;
}

// B328: net/http answers 501 \"Unsupported transfer encoding\" to a coding it
// does not decode (gzip, identity, \"gzip, chunked\"). llhttp decodes the
// chunked part of \"gzip, chunked\" and hands the compressed bytes to this
// handler as a plain body, so the runtime refuses any coding but chunked
// before it reads a byte of it.
function onlyChunkedCoding(value) {
  for (const item of String(value).split(',')) {
    const coding = item.trim().toLowerCase();
    if (coding && coding !== 'chunked') return false;
  }
  return true;
}

const METRICS = {
  requests: new Map(),
  durations: new Map(),
  errors: new Map(),
  capabilities: new Map(),
};

function metricRequests(method, route, status) {
  const key = method + '\\u0000' + route + '\\u0000' + status;
  METRICS.requests.set(key, (METRICS.requests.get(key) || 0) + 1);
}

function metricDuration(method, route, ms) {
  const key = method + '\\u0000' + route;
  const h = METRICS.durations.get(key) || { count: 0, sum: 0, buckets: new Array(HISTO_BUCKETS.length + 1).fill(0) };
  h.count += 1;
  h.sum += ms / 1000;
  let i = 0;
  while (i < HISTO_BUCKETS.length && ms / 1000 > HISTO_BUCKETS[i]) i++;
  h.buckets[i] += 1;
  METRICS.durations.set(key, h);
}

function metricError(operation) {
  METRICS.errors.set(operation, (METRICS.errors.get(operation) || 0) + 1);
}

function metricCapability(capability) {
  METRICS.capabilities.set(capability, (METRICS.capabilities.get(capability) || 0) + 1);
}

function finish(route, op, status, start, req) {
  metricRequests(req.method || 'GET', route, status);
  metricDuration(req.method || 'GET', route, Date.now() - start);
  const ctx = requestCtx.getStore() || {};
  console.log(JSON.stringify({
    level: 'access',
    ts: new Date().toISOString(),
    service: CONFIG.service,
    method: req.method,
    route,
    path: req.url,
    status,
    latency_ms: Date.now() - start,
    request_id: ctx.id || '',
    operation: op,
    actor_id: ctx.actor || '',
  }));
}

// ---------- tracing ----------

const spanCtx = new AsyncLocalStorage();
const TRACES = [];
let otlpTimer = null;

function startSpan(name, attrs) {
  const parent = spanCtx.getStore();
  return {
    name: name,
    attrs: attrs || {},
    traceId: parent && parent.traceId ? parent.traceId : randomUUID(),
    spanId: randomUUID(),
    parentId: parent ? parent.spanId : null,
    startMs: Date.now(),
    status: 'ok',
  };
}

function endSpan(span, status) {
  if (span.done) return;
  span.done = true;
  span.endMs = Date.now();
  span.status = status || 'ok';
  TRACES.push(span);
  if (TRACES.length > 4096) TRACES.shift();
  if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT && !otlpTimer) {
    otlpTimer = setInterval(flushOtlp, 5000);
    if (otlpTimer.unref) otlpTimer.unref();
  }
}

async function withSpan(name, attrs, fn) {
  const span = startSpan(name, attrs);
  try {
    return await spanCtx.run(span, fn);
  } catch (err) {
    endSpan(span, 'error');
    throw err;
  } finally {
    endSpan(span, 'ok');
  }
}

// Store calls are client spans: an operation span answers "how long did the
// request take", a store span answers "where did that time go". The proxy
// keeps the adapter untouched and only observes; capability and entity are
// the two facts every adapter call knows.
function spannedStore(inner, capability) {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      const name = 'store.' + String(prop);
      return function (...args) {
        const first = args[0];
        const entity = typeof first === 'string' ? first.split(/[.:/]/)[0] : '';
        return withSpan(name, { capability, entity }, () => value.apply(target, args));
      };
    },
  });
}

function otlpHex(hex) {
  const h = String(hex || '').replace(/-/g, '').slice(0, 32).padEnd(32, '0');
  return Buffer.from(h, 'hex').toString('base64');
}

function flushOtlp() {
  if (TRACES.length === 0) return;
  const endpoint = String(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || '');
  if (!endpoint) return;
  const batch = TRACES.splice(0, TRACES.length);
  const spans = batch.map((span) => ({
    traceId: otlpHex(span.traceId),
    spanId: otlpHex(span.spanId),
    parentSpanId: span.parentId ? otlpHex(span.parentId) : '',
    name: span.name,
    kind: 1,
    startTimeUnixNano: String(span.startMs) + '000000',
    endTimeUnixNano: String(span.endMs) + '000000',
    status: { code: span.status === 'error' ? 2 : 1 },
    attributes: Object.keys(span.attrs).map((key) => ({ key: key, value: { stringValue: String(span.attrs[key]) } })),
  }));
  const payload = JSON.stringify({
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: CONFIG.service } }] },
      scopeSpans: [{ scope: { name: 'arcod' }, spans: spans }],
    }],
  });
  const url = endpoint + (endpoint.endsWith('/') ? 'v1/traces' : '/v1/traces');
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }).catch(() => {});
}


__SENTRY_SOURCE__
function prometheusMetrics() {
  const out = [];
  out.push('# HELP arcod_requests_total Total HTTP requests by method, route and status.');
  out.push('# TYPE arcod_requests_total counter');
  for (const [key, n] of METRICS.requests) {
    const parts = key.split('\\u0000');
    out.push('arcod_requests_total{method="' + parts[0] + '",route="' + parts[1] + '",status="' + parts[2] + '"} ' + n);
  }

  out.push('# HELP arcod_request_duration_seconds Request latency.');
  out.push('# TYPE arcod_request_duration_seconds histogram');
  for (const [key, h] of METRICS.durations) {
    const parts = key.split('\\u0000');
    const labels = 'method="' + parts[0] + '",route="' + parts[1] + '"';
    let cumulative = 0;
    for (let i = 0; i < HISTO_BUCKETS.length; i++) {
      cumulative += h.buckets[i];
      out.push('arcod_request_duration_seconds_bucket{' + labels + ',le="' + HISTO_BUCKETS[i] + '"} ' + cumulative);
    }
    cumulative += h.buckets[HISTO_BUCKETS.length];
    out.push('arcod_request_duration_seconds_bucket{' + labels + ',le="+Inf"} ' + cumulative);
    out.push('arcod_request_duration_seconds_sum{' + labels + '} ' + h.sum);
    out.push('arcod_request_duration_seconds_count{' + labels + '} ' + h.count);
  }

  out.push('# HELP arcod_errors_total Operation-level server error count.');
  out.push('# TYPE arcod_errors_total counter');
  for (const [op, n] of METRICS.errors) {
    out.push('arcod_errors_total{operation="' + op + '"} ' + n);
  }

  out.push('# HELP arcod_inflight_requests Requests currently being handled.');
  out.push('# TYPE arcod_inflight_requests gauge');
  out.push('arcod_inflight_requests ' + inFlight);

  out.push('# HELP arcod_capability_calls_total Calls into capabilities (store, remote).');
  out.push('# TYPE arcod_capability_calls_total counter');
  for (const [cap, n] of METRICS.capabilities) {
    out.push('arcod_capability_calls_total{capability="' + cap + '"} ' + n);
  }

  return out.join('\\n') + '\\n';
}

// B126: the counter step is decoded, added and rewritten inside redis, so
// two writers on different nodes cannot read the same value and lose a step.
const LUA_COUNTER = [
  "local raw = redis.call('GET', KEYS[1])",
  "if not raw then return {'missing'} end",
  "local rec = cjson.decode(raw)",
  "if type(rec) ~= 'table' or type(rec['b']) ~= 'table' then return {'bad'} end",
  "local body = rec['b']",
  "local cur = body[ARGV[1]]",
  "if cur ~= nil and type(cur) ~= 'number' then return {'bad'} end",
  "local step = tonumber(ARGV[2])",
  "if step == nil then return {'bad'} end",
  "local nextv = (cur or 0) + step",
  "body[ARGV[1]] = nextv",
  "rec['b'] = body",
  "local ttl = redis.call('PTTL', KEYS[1])",
  "local encoded = cjson.encode(rec)",
  "if ttl > 0 then redis.call('SET', KEYS[1], encoded, 'PX', ttl) else redis.call('SET', KEYS[1], encoded) end",
  "return {'ok', tostring(nextv)}",
].join(String.fromCharCode(10));

const ATOMIC_READ = __ATOMIC__;

const LUA_TAKE_IF = [
  "local v = redis.call('GET', KEYS[1])",
  "if not v then",
  "  if redis.call('EXISTS', KEYS[2]) == 1 then return 'gone' end",
  "  return 'missing'",
  "end",
  "if v ~= ARGV[1] then return 'conflict' end",
  "redis.call('DEL', KEYS[1])",
  "if ARGV[2] == '0' then",
  "  redis.call('SET', KEYS[2], '1')",
  "else",
  "  redis.call('SET', KEYS[2], '1', 'PX', ARGV[2])",
  "end",
  "return 'ok'",
].join('\\n');

const LUA_READ = [
  "local v = redis.call('GET', KEYS[1])",
  "if v then",
  "  redis.call('DEL', KEYS[1])",
  "  if ARGV[1] == '0' then",
  "    redis.call('SET', KEYS[2], '1')",
  "  else",
  "    redis.call('SET', KEYS[2], '1', 'PX', ARGV[1])",
  "  end",
  "  return {'ok', v}",
  "end",
  "if redis.call('EXISTS', KEYS[2]) == 1 then return {'gone'} end",
  "return {'missing'}",
].join('\\n');

// The lock an updateWhere holds is a value, not a flag: a caller may only
// release the lock it took, so a slow caller whose lease expired cannot free
// the next holder's lock. Compare-and-delete is one round trip.
const LUA_UNLOCK = [
  "local v = redis.call('GET', KEYS[1])",
  "if v == ARGV[1] then return redis.call('DEL', KEYS[1]) end",
  'return 0',
].join(String.fromCharCode(10));

// ---------- minimal RESP client (no dependencies) ----------

// __REDIS_START__
function parseReply(buf, offset) {
  if (offset >= buf.length) return null;
  const type = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\\r\\n', offset);
  if (lineEnd === -1) return null;
  const line = buf.toString('utf8', offset + 1, lineEnd);

  if (type === '+') return { value: line, next: lineEnd + 2 };
  if (type === '-') return { value: new Error(line), next: lineEnd + 2 };
  if (type === ':') return { value: Number(line), next: lineEnd + 2 };

  if (type === '$') {
    const len = Number(line);
    if (len === -1) return { value: null, next: lineEnd + 2 };
    const start = lineEnd + 2;
    if (buf.length < start + len + 2) return null;
    return { value: buf.toString('utf8', start, start + len), next: start + len + 2 };
  }

  if (type === '*') {
    const count = Number(line);
    if (count === -1) return { value: null, next: lineEnd + 2 };
    const arr = [];
    let next = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const item = parseReply(buf, next);
      if (!item) return null;
      arr.push(item.value);
      next = item.next;
    }
    return { value: arr, next };
  }

  throw new Error('unexpected RESP type: ' + type);
}

// A broker that never answers must not pin a request forever: each
// connect attempt and each command gets this deadline before the socket is
// dropped and the caller hears about it.
const STORE_TIMEOUT_MS = Number(process.env.ARCod_STORE_TIMEOUT_MS || 5000);

class RedisStore {
  // The deadline is a constructor default so the emitted service passes two
  // arguments while a test can ask for a short one.
  constructor(host, port, timeoutMs, username, password, db) {
    this.host = host;
    this.port = port;
    this.username = username || '';
    this.password = password || '';
    // A URL may name a database (redis://host/2); SELECT picks it per socket.
    this.db = Number(db) || 0;
    this.timeoutMs = Number(timeoutMs) || STORE_TIMEOUT_MS;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.connecting = null;
  }

  connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    // A half-written reply from the previous connection means nothing on the
    // new one.
    this.buffer = Buffer.alloc(0);
    this.connecting = new Promise((resolve, reject) => {
      let timer = null;
      const stopTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };
      const socket = net.createConnection({ host: this.host, port: this.port }, () => {
        stopTimer();
        this.connecting = null;
        // SELECT after AUTH so the very first command already lands in the
        // database the URL named, not the server's default one.
        let ready = this.password ? this.authenticate() : Promise.resolve();
        if (this.db > 0) ready = ready.then(() => this.command('SELECT', String(this.db)));
        resolve(ready);
      });
      // A blackholed broker drops the SYN: without a deadline the attempt and
      // every caller waiting on it hang until the OS gives up, minutes later.
      timer = setTimeout(() => {
        timer = null;
        this.connecting = null;
        if (this.socket === socket) this.socket = null;
        const error = new Error('redis connect timeout');
        this.failPending(error);
        socket.destroy();
        reject(error);
      }, this.timeoutMs);
      socket.on('data', (chunk) => this.onData(chunk));
      socket.on('error', (err) => {
        stopTimer();
        // A socket that a fresh connection already replaced is not this
        // connection's business: failing the current pending calls here would
        // kill healthy work (and a stale close used to do exactly that).
        if (this.socket !== socket) return;
        this.connecting = null;
        this.socket = null;
        this.failPending(err);
        reject(err);
      });
      socket.on('close', () => {
        stopTimer();
        if (this.socket !== socket) return;
        this.socket = null;
        this.failPending(new Error('redis connection closed'));
      });
      this.socket = socket;
    });
    return this.connecting;
  }

  // A broker behind a password or ACL user needs AUTH before the first
  // command on every fresh socket; connect() resolves only after it answers.
  async authenticate() {
    const args = this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password];
    try {
      return await this.command(...args);
    } catch (error) {
      // A rejected password leaves an unusable socket; the next call dials fresh.
      if (this.socket) this.socket.destroy();
      throw error;
    }
  }

  // A broker restart must not leave a request waiting forever: every call in
  // flight gets the failure, and the next one opens a fresh socket.
  failPending(error) {
    const waiting = this.pending;
    this.pending = [];
    for (const item of waiting) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(error);
    }
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      let parsed;
      try {
        parsed = parseReply(this.buffer, 0);
      } catch (error) {
        // Corrupt stream: nobody can resynchronise it, so fail the callers
        // and drop the connection instead of throwing inside a socket event.
        this.failPending(error);
        if (this.socket) this.socket.destroy();
        return;
      }
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.next);
      const pending = this.pending.shift();
      if (!pending) continue;
      if (pending.timer) clearTimeout(pending.timer);
      if (parsed.value instanceof Error) pending.reject(parsed.value);
      else pending.resolve(parsed.value);
    }
  }

  async command(...args) {
    await this.connect();
    return new Promise((resolve, reject) => {
      const item = { resolve, reject };
      // Replies are matched by position, so a call that timed out takes the
      // stream with it: its late answer would otherwise be handed to the next
      // caller. The caller hears the timeout instead of waiting forever.
      item.timer = setTimeout(() => {
        const index = this.pending.indexOf(item);
        if (index !== -1) this.pending.splice(index, 1);
        if (this.socket) this.socket.destroy();
        reject(new Error('redis command timeout'));
      }, this.timeoutMs);
      this.pending.push(item);
      const parts = ['*' + args.length + '\\r\\n'];
      for (const arg of args) {
        const value = String(arg);
        parts.push('$' + Buffer.byteLength(value) + '\\r\\n' + value + '\\r\\n');
      }
      this.socket.write(parts.join(''));
    });
  }

  async get(key) {
    const value = await this.command('GET', key);
    return value == null ? null : String(value);
  }

  async del(key) {
    return this.command('DEL', key);
  }

  async set(key, value, ttlMs) {
    // B124: no declared ttl means the record stays. A PX 0 is an error to
    // redis, so the plain SET is the no-expiry write.
    if (!(Number(ttlMs) > 0)) return this.command('SET', key, value);
    return this.command('SET', key, value, 'PX', String(ttlMs));
  }

  async scan(prefix) {
    const keys = (await this.command('KEYS', (prefix || '') + '*')) || [];
    const out = [];
    for (const key of keys) {
      const value = await this.get(String(key));
      if (value != null) out.push({ key: String(key), value });
    }
    return out;
  }

  // B174: a bare counter lives at the key itself (INCRBY), the same
  // primitive Go's io.KV.Incr and Python's io.counter speak, so a counter
  // started in one language continues in another instead of reading null.
  async incrby(key, by) {
    return Number(await this.command('INCRBY', key, String(by)));
  }

  // B270: a counter can be a dedup marker only if it ages out, so the
  // counter's ttl is one PEXPIRE at the same raw key. Redis keeps a ttl on
  // an existing key through INCRBY, so the refresh lands after the step.
  async expire(key, ttlMs) {
    const ms = Math.round(Number(ttlMs));
    if (!(ms > 0)) return 0;
    return Number(await this.command('PEXPIRE', key, String(ms))) === 1 ? 1 : 0;
  }

  async exists(key) {
    const n = await this.command('EXISTS', key);
    return Number(n) === 1;
  }

  // B130: a claim lives no longer than the record it guards, so a unique
  // value becomes free again when its row expires. No ttl keeps both.
  async claim(key, ttlMs) {
    const args = ['SET', key, '1', 'NX'];
    if (Number(ttlMs) > 0) args.push('PX', String(ttlMs));
    const value = await this.command(...args);
    return value != null;
  }

  // B126: INCRBY cannot see a JSON record, so the step runs as one script:
  // the value is read, added and written with no other command in between.
  async counter(key, field, by) {
    const reply = await this.command('EVAL', LUA_COUNTER, '1', key, String(field), String(by));
    const state = Array.isArray(reply) ? String(reply[0]) : String(reply);
    if (state === 'ok') return { state: 'ok', value: Number(reply[1]) };
    return { state };
  }

  // A lease, not a claim: updateWhere takes it per record, and the TTL keeps
  // a crashed writer from blocking the row forever.
  async lock(key, token, ttlMs) {
    const value = await this.command('SET', key, String(token), 'PX', String(ttlMs), 'NX');
    return value != null;
  }

  async unlock(key, token) {
    const reply = await this.command('EVAL', LUA_UNLOCK, '1', key, String(token));
    return Number(reply) === 1;
  }

  async takeIf(messageKey, goneKey, ttlMs, expected) {
    const reply = await this.command('EVAL', LUA_TAKE_IF, '2', messageKey, goneKey, String(expected), String(ttlMs));
    return String(reply) === 'ok';
  }

  async ping() {
    return this.command('PING');
  }

  async take(messageKey, goneKey, ttlMs, atomic) {
    if (atomic) {
      const reply = await this.command('EVAL', LUA_READ, '2', messageKey, goneKey, String(ttlMs));
      const state = Array.isArray(reply) ? reply[0] : null;
      if (state === 'ok') return { state: 'ok', value: String(reply[1]) };
      if (state === 'gone') return { state: 'gone' };
      return { state: 'missing' };
    }

    const value = await this.command('GET', messageKey);
    if (value !== null) {
      await this.command('DEL', messageKey);
      // A ttl of zero means the marker does not expire (redis refuses PX 0).
      if (Number(ttlMs) > 0) await this.command('SET', goneKey, '1', 'PX', String(ttlMs));
      else await this.command('SET', goneKey, '1');
      return { state: 'ok', value: String(value) };
    }
    if ((await this.command('EXISTS', goneKey)) === 1) return { state: 'gone' };
    return { state: 'missing' };
  }
}

// KV_URL or REDIS_URL may carry credentials (redis://:secret@host,
// redis://user:secret@host, percent-encoded), as the Go and Python kits
// accept; without a URL the host/port pair stays the fallback.
function kvStoreFromEnv() {
  const raw = String(process.env.KV_URL || process.env.REDIS_URL || '').trim();
  if (raw) {
    const schemeAt = raw.indexOf('://');
    const afterScheme = schemeAt >= 0 ? raw.slice(schemeAt + 3) : raw;
    const slash = afterScheme.indexOf('/');
    const rest = slash >= 0 ? afterScheme.slice(0, slash) : afterScheme;
    const path = slash >= 0 ? afterScheme.slice(slash + 1).split(/[?#]/)[0] : '';
    const at = rest.lastIndexOf('@');
    let credential = '';
    let authority = rest;
    if (at >= 0) {
      credential = rest.slice(0, at);
      authority = rest.slice(at + 1);
    }
    let username = '';
    let password = '';
    if (credential) {
      const colon = credential.indexOf(':');
      if (colon >= 0) {
        username = credential.slice(0, colon);
        password = credential.slice(colon + 1);
      } else {
        password = credential;
      }
      try {
        username = decodeURIComponent(username);
        password = decodeURIComponent(password);
      } catch {
        // A malformed escape stays literal, as the Go kit keeps it.
      }
    }
    const portColon = authority.lastIndexOf(':');
    const host = portColon >= 0 ? authority.slice(0, portColon) : authority;
    const port = portColon >= 0 ? Number(authority.slice(portColon + 1)) || 6379 : 6379;
    const db = /^[0-9]+$/.test(path) ? Number(path) : 0;
    if (host) return new RedisStore(host, port, undefined, username, password, db);
  }
  return new RedisStore(process.env.KV_HOST || 'kv', Number(process.env.KV_PORT || 6379));
}

// __REDIS_END__
class MemoryStore {
  constructor() {
    this.map = new Map();
    this.outbox = [];
  }

  async set(key, value, ttlMs) {
    // B124: 0/absent ttl is a record with no expiry, not a record that is
    // already expired the moment it is written.
    const expires = Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : Infinity;
    this.map.set(key, { value: String(value), expires });
    return 'OK';
  }

  async get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return entry.value;
  }

  async del(key) {
    return this.map.delete(key) ? 1 : 0;
  }

  // B126: the read and the write touch the same map entry in one tick, so
  // another caller cannot read the value this one is about to replace.
  counter(key, field, by) {
    const entry = this.map.get(key);
    if (!entry || entry.expires <= Date.now()) {
      this.map.delete(key);
      return { state: 'missing' };
    }
    let rec;
    try { rec = JSON.parse(entry.value); } catch { return { state: 'bad' }; }
    if (rec == null || typeof rec !== 'object' || rec.b == null || typeof rec.b !== 'object') return { state: 'bad' };
    const current = rec.b[field];
    if (current != null && typeof current !== 'number') return { state: 'bad' };
    const next = Number(current || 0) + Number(by);
    rec.b[field] = next;
    entry.value = JSON.stringify(rec);
    return { state: 'ok', value: next };
  }

  // B130: the claim carries the record's ttl; 0 (no expiry) keeps it too.
  async claim(key, ttlMs) {
    const entry = this.map.get(key);
    if (entry && entry.expires > Date.now()) return false;
    const expires = Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : Infinity;
    this.map.set(key, { value: '1', expires });
    return true;
  }

  // No await between the read and the write, so the pair is one step of the
  // event loop: two callers cannot both take the same record.
  async lock(key, token, ttlMs) {
    const entry = this.map.get(key);
    if (entry && entry.expires > Date.now()) return false;
    this.map.set(key, { value: String(token), expires: Date.now() + ttlMs });
    return true;
  }

  async unlock(key, token) {
    const entry = this.map.get(key);
    if (!entry || String(entry.value) !== String(token)) return false;
    this.map.delete(key);
    return true;
  }

  async scan(prefix) {
    const out = [];
    for (const [key, entry] of this.map) {
      if (entry.expires <= Date.now()) continue;
      if (prefix && !key.startsWith(prefix)) continue;
      out.push({ key, value: entry.value });
    }
    return out;
  }

  // B174: INCRBY over the raw key; a missing key starts at zero, as on
  // redis, and a non-integer value is an error rather than a silent NaN.
  incrby(key, by) {
    const entry = this.map.get(key);
    const live = entry && entry.expires > Date.now();
    const current = live ? Number(entry.value) : 0;
    if (!Number.isFinite(current)) throw new Error('arcodio: value at ' + key + ' is not a counter');
    const next = current + Number(by);
    this.map.set(key, { value: String(next), expires: live ? entry.expires : Infinity });
    return next;
  }

  // B270: one counter ttl, the same PEXPIRE the redis driver sends. A missing
  // key answers 0 like redis and creates nothing.
  expire(key, ttlMs) {
    const entry = this.map.get(key);
    if (!entry || entry.expires <= Date.now()) {
      this.map.delete(key);
      return 0;
    }
    const ms = Math.round(Number(ttlMs));
    if (!(ms > 0)) return 0;
    entry.expires = Date.now() + ms;
    return 1;
  }

  async exists(key) {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return false;
    }
    return true;
  }

  async takeIf(messageKey, goneKey, ttlMs, expected) {
    const entry = this.map.get(messageKey);
    if (!entry || entry.expires <= Date.now()) return false;
    if (String(entry.value) !== String(expected)) return false;
    this.map.delete(messageKey);
    // No ttl (or a missing one) means the marker never expires: adding an
    // undefined ttl to the clock yields NaN, which compares false against
    // every deadline and so outlives the record by accident instead of by
    // rule.
    this.map.set(goneKey, { value: '1', expires: Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : Infinity });
    return true;
  }

  async ping() {
    return 'PONG';
  }

  async take(messageKey, goneKey, ttlMs, atomic) {
    const entry = this.map.get(messageKey);
    const value = entry && entry.expires > Date.now() ? entry.value : null;
    if (!atomic) {
      // Deliberate yield: without an atomic rule, read and delete are separate steps.
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    if (value !== null) {
      this.map.delete(messageKey);
      this.map.set(goneKey, { value: '1', expires: Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : Infinity });
      return { state: 'ok', value };
    }
    this.map.delete(messageKey);
    if ((await this.get(goneKey)) !== null) return { state: 'gone' };
    return { state: 'missing' };
  }

  // A transaction takes a snapshot of the map and the pending outbox rows:
  // commit drops it, rollback restores it. A transactional body therefore
  // behaves the same in arcod test as on a real database instead of
  // committing its first write before the second one fails (B206).
  async begin() {
    this.snapshot = { map: new Map(this.map), outbox: this.outbox.length };
  }

  async commit() {
    this.snapshot = null;
  }

  async rollback() {
    if (!this.snapshot) return;
    this.map = this.snapshot.map;
    this.outbox.length = this.snapshot.outbox;
    this.snapshot = null;
  }

  // The dispatcher drains pending rows; a rollback simply restores the
  // length it recorded, so no row from a rolled-back body is ever relayed.
  async outboxAppend(id, topic, payload, dueAt) {
    // at is the moment the relay may publish the row: Date.now() for an
    // ordinary event, later for publishLater. The pending read waits for it.
    this.outbox.push({ id, topic, payload, publishedAt: null, at: Number(dueAt) || Date.now() });
    return true;
  }
  async outboxPending(limit) {
    const now = Date.now();
    return this.outbox.filter((row) => row.publishedAt == null && row.at <= now).sort((a, b) => a.at - b.at).slice(0, Number(limit || 100));
  }
  async outboxMark(id) {
    const row = this.outbox.find((item) => item.id === id);
    if (row) row.publishedAt = Date.now();
    return true;
  }

  // Entity table methods: the sql driver's in-memory store implements the
  // typed record surface (fetch/insert/update/remove/find) so arcod test runs
  // sql examples without a live MySQL. Same key layout as the kv adapter: a
  // record lives under tbl:<table>:<id>, unique fields claim a unique key.
  entityKey(table, id) {
    return 'tbl:' + table + ':' + String(id);
  }

  async entityFetch(table, columns, id) {
    const raw = await this.get(this.entityKey(table, id));
    if (raw == null) return null;
    const rec = recordOf(raw);
    return rec && typeof rec === 'object' ? rec : null;
  }

  async entityInsert(table, columns, record, groups) {
    const value = Object.assign({}, record || {});
    if (value.id == null || value.id === '') throw new ArcodError('Invalid', { message: 'insert ' + table + ': missing id' });
    const key = this.entityKey(table, value.id);
    if (await this.exists(key)) throw new ArcodError('Conflict');
    const claimed = [];
    for (const group of groups || []) {
      const values = group.map((field) => value[field]);
      if (values.some((item) => item == null)) continue;
      const claim = uniqueKey(table, group.join(','), values);
      if (!(await this.claim(claim))) {
        for (const item of claimed) await this.del(item);
      throw new ArcodError('Conflict');
      }
      claimed.push(claim);
    }
    await this.set(key, JSON.stringify({ b: value, h: null }), Infinity);
    return value;
  }

  async entityUpdate(table, columns, id, patch, groups) {
    const key = this.entityKey(table, id);
    const raw = await this.get(key);
    if (raw == null) throw new ArcodError('NotFound');
    const current = recordOf(raw);
    const base = current && typeof current === 'object' ? current : {};
    const value = Object.assign({}, base, patch || {}, { id: String(id) });
    const claimed = [];
    const released = [];
    for (const group of groups || []) {
      const before = group.map((field) => base[field]);
      const after = group.map((field) => value[field]);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      if (before.some((item) => item != null)) {
        await this.del(uniqueKey(table, group.join(','), before));
        released.push({ group, before });
      }
    }
    for (const group of groups || []) {
      const before = group.map((field) => base[field]);
      const after = group.map((field) => value[field]);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      if (after.some((item) => item == null)) continue;
      const claim = uniqueKey(table, group.join(','), after);
      if (!(await this.claim(claim))) {
        for (const item of claimed) await this.del(item);
        for (const rel of released) await this.claim(uniqueKey(table, rel.group.join(','), rel.before));
      throw new ArcodError('Conflict');
      }
      claimed.push(claim);
    }
    await this.set(key, JSON.stringify({ b: value, h: null }), Infinity);
    return value;
  }

  // B126: sql-in-memory answers the same step in one tick on the same entry,
  // so a test run and a live mysql agree about concurrency.
  async entityIncr(table, columns, id, field, by) {
    const column = columns.find((c) => c.name === field);
    if (!column) throw new ArcodError('Invalid', { message: 'incr: unknown field ' + JSON.stringify(field) });
    if (!['int', 'float', 'number', 'decimal'].includes(column.base)) throw new ArcodError('Invalid', { message: 'incr: field ' + JSON.stringify(field) + ' is not numeric' });
    const step = Number(by);
    if (!Number.isFinite(step)) throw new ArcodError('Invalid', { message: 'incr: step must be a number' });
    const key = this.entityKey(table, id);
    const entry = this.map.get(key);
    if (!entry || entry.expires <= Date.now()) {
      this.map.delete(key);
      throw new ArcodError('NotFound');
    }
    const rec = recordOf(entry.value) || {};
    const current = rec[field];
    if (current != null && typeof current !== 'number') throw new ArcodError('Invalid', { message: 'incr: field ' + JSON.stringify(field) + ' is not numeric' });
    const next = Number(current || 0) + step;
    rec[field] = next;
    entry.value = JSON.stringify({ b: rec, h: null });
    return next;
  }

  async entityRemove(table, columns, id, groups) {
    const key = this.entityKey(table, id);
    const raw = await this.get(key);
    if (raw == null) return false;
    const current = recordOf(raw);
    await this.del(key);
    for (const group of groups || []) {
      const values = group.map((field) => current && current[field]);
      if (values.some((item) => item == null)) continue;
      await this.del(uniqueKey(table, group.join(','), values));
    }
    return true;
  }

  // A count is a total, not a page: no limit and no cursor, only the same
  // where filter the driver's find applies. The result is independent of
  // limit, so a counter no longer walks pages with a ceiling.
  async entityCount(table, columns, query) {
    const opts = query || {};
    const prefix = 'tbl:' + table + ':';
    const rows = await this.scan(prefix);
    let items = rows.map((row) => recordOf(row.value));
    if (opts.where) items = items.filter((item) => matchesWhere(item, opts.where, columns));
    return items.length;
  }

  // An aggregate is a total, not a page: sum/avg/min/max over one numeric
  // field with the same filters find applies. A report that silently sums
  // strings is worse than a 400, so an unknown op, an unknown field or a
  // non-numeric value throws Invalid with the field named.
  async entityAggregate(table, columns, query) {
    const opts = query || {};
    const field = String(opts.field || '');
    const op = String(opts.op || '');
    if (op !== 'sum' && op !== 'avg' && op !== 'min' && op !== 'max') {
      throw new ArcodError('Invalid', { message: 'aggregate: unknown op "' + op + '"; use sum, avg, min or max' });
    }
    const column = columns.find((item) => item.name === field);
    if (!column) {
      throw new ArcodError('Invalid', { message: 'aggregate: unknown field "' + field + '"' });
    }
    // A total needs a number. Folding rows answered 0 for an empty table, and
    // a text column of digits was summed as numbers; sql either did the same
    // or failed inside the driver. The declared type decides, not the rows.
    if (!['int', 'float', 'number', 'decimal'].includes(column.base)) {
      throw new ArcodError('Invalid', { message: 'aggregate: field "' + field + '" is not numeric' });
    }
    const rows = await this.scan('tbl:' + table + ':');
    let items = rows.map((row) => recordOf(row.value));
    if (opts.where) items = items.filter((item) => matchesWhere(item, opts.where, columns));
    let total = 0;
    let seen = 0;
    let best = null;
    for (const item of items) {
      const raw = item && typeof item === 'object' ? item[field] : null;
      if (raw == null) continue;
      const number = Number(raw);
      if (!Number.isFinite(number)) {
        throw new ArcodError('Invalid', { message: 'aggregate: field "' + field + '" is not numeric' });
      }
      seen += 1;
      total += number;
      if (best == null || (op === 'min' ? number < best : op === 'max' ? number > best : false)) best = number;
    }
    if (op === 'sum') return total;
    if (seen === 0) return null;
    if (op === 'avg') return total / seen;
    return best;
  }

  async entityFind(table, columns, query) {
    const opts = query || {};
    const requested = Number(opts.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(500, Math.floor(requested)) : 50;
    const order = parseOrder(opts.order);
    const prefix = 'tbl:' + table + ':';
    const rows = await this.scan(prefix);
    let items = rows.map((row) => ({ id: row.key.slice(prefix.length), value: recordOf(row.value) }));
    if (opts.where) items = items.filter((item) => matchesWhere(item.value, opts.where, columns));
    items.sort((left, right) => {
      for (const rule of order) {
        const a = left.value && typeof left.value === 'object' ? sortValue(left.value[rule.field]) : null;
        const b = right.value && typeof right.value === 'object' ? sortValue(right.value[rule.field]) : null;
        const diff = compareValues(a, b);
        if (diff !== 0) return diff * rule.dir;
      }
      return compareValues(left.id, right.id);
    });
    if (opts.cursor) {
      const at = decodeCursor(opts.cursor);
      // A cursor from another order (or a corrupt one) used to vanish as if
      // it were no cursor: the page started over and a client that follows
      // next looped forever. The shape is checked here for the same reason
      // the sql stores check it.
      if (!at || !Array.isArray(at.v) || at.v.length !== order.length) {
        throw new ArcodError('Invalid', {
          message: 'cursor: not a page of this order (expected ' + order.length + ' sort value' + (order.length === 1 ? '' : 's') + '); ask for the first page with this order',
        });
      }
      // A cursor's values are spelled by the store that minted it: kv sorts a
      // moment as an epoch number, MySQL prints '2026-01-01 00:00:00.000',
      // Postgres leaves the space out. Comparing a foreign spelling answers a
      // silently wrong page, so the tag is refused and the client starts over.
      if (at.s && at.s !== 'kv') {
        throw new ArcodError('Invalid', { message: 'cursor: issued by the ' + at.s + ' store; ask for the first page here' });
      }
      const after = (item) => {
        for (let index = 0; index < order.length; index++) {
          const rule = order[index];
          const value = item.value && typeof item.value === 'object' ? sortValue(item.value[rule.field]) : null;
          const diff = compareValues(value, at.v[index]);
          if (diff !== 0) return diff * rule.dir;
        }
        return compareValues(item.id, at.id);
      };
      items = items.filter((item) => after(item) > 0);
    }
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    let next = null;
    if (hasMore && page.length > 0) {
      const tail = page[page.length - 1];
      next = encodeCursor(order.map((rule) => (tail.value && typeof tail.value === 'object' ? sortValue(tail.value[rule.field]) : null)), tail.id, 'kv');
    }
    return {
      items: page.map((item) => (item.value && typeof item.value === 'object' && !Array.isArray(item.value) ? Object.assign({ id: item.id }, item.value) : item.value)),
      next,
    };
  }
}

__SQL_STORE__
__STORE_SELECT__
__PLUGIN_WIRE__

// ---------- entity store ----------

// A body never names a provider; it names an entity. The adapter owns the key
// layout, the unique index and the ordering, so the same body runs on kv or sql.
function ArcodError(name, fields) {
  this.name = name;
  this.error = name;
  this.message = name;
  if (fields && typeof fields === 'object') {
    for (const key of Object.keys(fields)) this[key] = fields[key];
  }
}
ArcodError.prototype = Object.create(Error.prototype);
ArcodError.prototype.constructor = ArcodError;

function recordOf(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'b' in parsed) return parsed.b;
    return parsed;
  } catch {
    return raw;
  }
}

function uniqueKey(entity, field, value) {
  const text = Array.isArray(value) ? JSON.stringify(value) : String(value);
  return 'unique:' + entity + ':' + field + ':' + text;
}

function sortValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  const text = String(value);
  if (/^\\d{4}-\\d{2}-\\d{2}/.test(text)) {
    const time = Date.parse(text);
    if (!Number.isNaN(time)) return time;
  }
  return text;
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1;
  return String(a) < String(b) ? -1 : 1;
}

function parseOrder(order) {
  const list = Array.isArray(order) ? order : String(order || 'id').split(',');
  return list.map((entry) => {
    const parts = String(entry).trim().split(/\\s+/);
    return { field: parts[0], dir: (parts[1] || 'asc').toLowerCase() === 'desc' ? -1 : 1 };
  });
}

function encodeCursor(values, id, store) {
  return Buffer.from(JSON.stringify({ v: values, id, s: store })).toString('base64url');
}

function decodeCursor(cursor) {
  try {
    return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function scalarOf(cond) {
  return cond === null || typeof cond !== 'object' || Array.isArray(cond);
}

const KNOWN_WHERE_OPERATORS = ['eq', 'ne', 'in', 'contains', 'intersects', 'gt', 'gte', 'lt', 'lte'];

// eq/ne/in compare cells, not references: a list or record field is stored as
// JSON, and sql compares the value. A reference comparison made every such
// filter match nothing on kv. The value, not the text: a record is an unordered
// set of keys, so two spellings of the same record are equal - sql compares
// JSON values that way, and comparing JSON.stringify output made kv miss a row
// whose keys were inserted in another order.
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

function sameValue(left, right) {
  if (left === right) return true;
  if (left == null || right == null) return left == right;
  if (typeof left === 'object' || typeof right === 'object') {
    try {
      return canonicalJson(left) === canonicalJson(right);
    } catch {
      return false;
    }
  }
  return left == right;
}

function matchesWhere(value, where, columns) {
  for (const field of Object.keys(where || {})) {
    const cond = where[field];
    const actual = value && typeof value === 'object' ? value[field] : null;
    const column = columns ? columns.find((item) => item.name === field) : null;
    if (scalarOf(cond)) {
      if (!sameValue(actual, cond)) return false;
      continue;
    }
    for (const op of Object.keys(cond)) {
      if (!KNOWN_WHERE_OPERATORS.includes(op)) {
        throw new ArcodError('Invalid', { message: 'unknown where operator "' + op + '"' });
      }
      const expected = cond[op];
      // A shape mistake in the query is not a filter that matches nothing: on
      // sql the clause used to be dropped (every row) while kv answered an
      // empty page. Both drivers now answer 400 with the field and the type.
      if (op === 'in' && !Array.isArray(expected)) {
        throw new ArcodError('Invalid', {
          message: 'where "in" on "' + field + '" needs a list, got ' + (expected === null ? 'null' : typeof expected),
        });
      }
      // SQL answers NULL for a comparison against a null operand, so no row
      // matches; kv used to sort nulls last and let gt return records the
      // field is absent from. A null on either side never matches, and a null
      // on the right is a mistake worth naming rather than an empty page.
      if (op !== 'in' && expected === null) {
        throw new ArcodError('Invalid', {
          message: 'where "' + op + '" on "' + field + '" compares with null; a null never matches, use a concrete value',
        });
      }
      // SQL compares NULL with anything as NULL, so a row whose field has no
      // value never matches -- and that includes "ne": col <> 'x' is not
      // true for a NULL col. kv read an absent field as "different from x",
      // and an empty contains hit it too (''.includes('')), so the same
      // filter found rows sql never returns. eq and in already agreed by
      // accident; the guard now names the rule once.
      if (actual == null) return false;
      if (op === 'eq' && !sameValue(actual, expected)) return false;
      if (op === 'ne' && sameValue(actual, expected)) return false;
      if (op === 'in' && !(Array.isArray(expected) && expected.some((item) => sameValue(item, actual)))) return false;
      // A list or record field is JSON text in a SQL column, so contains
      // matched a substring there. On kv String() turned a list into "a,b"
      // and a record into "[object Object]", so the same query found nothing.
      // Both drivers compare the JSON text now.
      // A geometry column compares shapes, not text: contains is the spatial
      // relation here, not a substring. The operand was validated at the
      // boundary; kv answers in memory and names the case it cannot decide.
      if (op === 'contains' || op === 'intersects') {
        if (column && column.base === 'geometry') {
          const answer = geometryRelation(actual, op, expected);
          if (typeof answer === 'string') {
            throw new ArcodError('Invalid', { message: 'where \"' + op + '\" on \"' + field + '\": ' + answer });
          }
          if (!answer) return false;
          continue;
        }
        if (op === 'intersects') {
          throw new ArcodError('Invalid', { message: 'where \"intersects\" on \"' + field + '\" needs a geometry field' });
        }
      }
      if (op === 'contains') {
        // A bool column holds 1/0: String(true) matched on kv while sql put
        // "1" in the text, so the same query found different rows.
        const haystack = actual == null
          ? ''
          : typeof actual === 'object'
            ? JSON.stringify(actual)
            : typeof actual === 'boolean' ? (actual ? '1' : '0') : String(actual);
        if (!haystack.includes(String(expected))) return false;
      }
      if (op === 'gt' && !(compareValues(sortValue(actual), sortValue(expected)) > 0)) return false;
      if (op === 'gte' && !(compareValues(sortValue(actual), sortValue(expected)) >= 0)) return false;
      if (op === 'lt' && !(compareValues(sortValue(actual), sortValue(expected)) < 0)) return false;
      if (op === 'lte' && !(compareValues(sortValue(actual), sortValue(expected)) <= 0)) return false;
    }
  }
  return true;
}

function requestEntity(entity) {
  const meta = STORES[entity];
  if (!meta) {
    // A typo in a body used to be an anonymous 500: the operator had an access
    // line and nothing else. The body names the literal and the declared set,
    // so the mistake is readable from the response and the log alike.
    const declared = Object.keys(STORES).sort();
    throw new ArcodError('Internal', {
      message: 'unknown entity "' + entity + '"' + (declared.length > 0 ? '; declared: ' + declared.join(', ') : '; no entity is declared'),
    });
  }
  return meta;
}

// A where key the entity does not declare is a typo, not a filter: on sql the
// clause used to be dropped (every row) and kv answered an empty page. Both
// drivers now name the field and the declared ones.
// This body is emitted verbatim into index.mjs: no TypeScript-only syntax.
// A datetime filter names the same instant however it is spelled: kv compares
// the stored text, so "+02:00" in a query matched nothing while sql converted
// it and matched. The filter is canonicalized exactly like a record field, and
// one the column cannot hold is a 400 rather than a page that misses rows.
function datetimeCondition(value, field) {
  const canonical = canonicalDateTime(value);
  if (canonical === null) {
    throw new ArcodError('Invalid', { message: 'where: ' + field + ' must be an ISO 8601 datetime' });
  }
  return canonical;
}

function checkWhereFields(meta, where) {
  for (const field of Object.keys(where || {})) {
    const column = meta.columns.find((item) => item.name === field);
    if (!column) {
      throw new ArcodError('Invalid', {
        message: 'where: unknown field "' + field + '"; declared: ' + meta.columns.map((item) => item.name).join(', '),
      });
    }
    // An order comparison needs a scalar: String() of a list or record is
    // "a,b"/"[object Object]", so gt/lt answered nonsense on kv, and sql
    // compared the JSON column against a string. eq/ne/in/contains still name
    // the value.
    if (column.base === 'json' || column.base === 'list' || column.base === 'map') {
      const raw = where[field];
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const op of Object.keys(raw)) {
          if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
            throw new ArcodError('Invalid', {
              message: 'where "' + op + '" on "' + field + '" needs a scalar field, not a ' + column.base,
            });
          }
        }
      }
    }
    // A geometry predicate is text the validator already knows: contains and
    // intersects compare shapes, and an operand that is not a geometry is a 400
    // naming the field, not a filter that quietly matches nothing. A shape has
    // no order, so gt/gte/lt/lte are refused; eq/ne/in compare the stored text.
    if (column.base === 'geometry') {
      const raw = where[field];
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const op of Object.keys(raw)) {
          const expected = raw[op];
          if (op === 'contains' || op === 'intersects') {
            const problem = geometryProblem(expected);
            if (problem) {
              throw new ArcodError('Invalid', {
                message: 'where \"' + op + '\" on \"' + field + '\" needs a geometry: ' + problem,
              });
            }
            continue;
          }
          if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
            throw new ArcodError('Invalid', {
              message: 'where \"' + op + '\" on \"' + field + '\" has no order: a geometry is a shape; use eq/ne/in or contains/intersects',
            });
          }
        }
      }
    }
    // A container of instants is compared by its JSON text, so the expected
    // value needs the stored spelling too: the same instant written with an
    // offset matched no row while the scalar column matched it.
    const instantDepth = (meta.instants || {})[field];
    if (instantDepth) {
      const raw = where[field];
      if (raw === null || raw === undefined) continue;
      if (Array.isArray(raw)) {
        where[field] = canonicalInstants(raw, instantDepth, 'where', field);
        continue;
      }
      if (typeof raw === 'object') {
        for (const op of Object.keys(raw)) {
          if (!KNOWN_WHERE_OPERATORS.includes(op) || op === 'contains') continue;
          const expected = raw[op];
          if (expected === null || expected === undefined) continue;
          if (op === 'in') {
            if (Array.isArray(expected)) raw[op] = expected.map((item) => canonicalInstants(item, instantDepth, 'where', field));
            continue;
          }
          if (op === 'eq' || op === 'ne') raw[op] = canonicalInstants(expected, instantDepth, 'where', field);
        }
        continue;
      }
      // A bare scalar cannot be equal to a list; matchesWhere answers no rows,
      // so it stays a filter and not a shape error.
      continue;
    }
    // bytes and the non-integer numbers have no stable text: kv holds the
    // value as stored, MySQL casts the BLOB to raw bytes and DECIMAL(30,6) to
    // "1.500000", Postgres renders a bytea escape and its own exponent. The
    // same contains would match three different things, so it is refused;
    // eq/ne/in and a range compare the value itself.
    if (column.base === 'bytes' || column.base === 'decimal' || column.base === 'float' || column.base === 'number') {
      const raw = where[field];
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'contains')) {
        throw new ArcodError('Invalid', {
          message: column.base === 'bytes'
            ? 'where "contains" on "' + field + '" needs text, and a bytes field has none: kv holds the bytes, MySQL the raw BLOB and Postgres a bytea escape; compare bytes with eq/ne/in'
            : 'where "contains" on "' + field + '" searches text, and a ' + column.base + ' column has no stable text: each store picks its own scale and exponent; compare numbers with eq/ne/in or a range',
        });
      }
    }
    if (column.base !== 'datetime') continue;
    const cond = where[field];
    if (cond === null || cond === undefined) continue;
    if (scalarOf(cond)) {
      where[field] = datetimeCondition(cond, field);
      continue;
    }
    for (const op of Object.keys(cond)) {
      // contains on a moment is text search over a spelling no two stores
      // share: kv holds "2026-01-01T00:00:00Z", MySQL "2026-01-01
      // 00:00:00.000" and Postgres "2026-01-01 00:00:00". The same query
      // therefore found different rows - "T00" matched only kv, a space only
      // SQL, ".000" only MySQL. A moment has an order, so a range names the
      // window instead.
      if (op === 'contains') {
        throw new ArcodError('Invalid', {
          message: 'where "contains" on "' + field + '" searches text, and a datetime is spelled differently by each store; use gt/gte/lt/lte',
        });
      }
      if (!KNOWN_WHERE_OPERATORS.includes(op)) continue;
      const expected = cond[op];
      if (expected === null || expected === undefined) continue;
      if (op === 'in') {
        // A non-list is named by matchesWhere; a list is checked element-wise.
        if (Array.isArray(expected)) cond[op] = expected.map((item) => (item === null ? item : datetimeCondition(item, field)));
        continue;
      }
      cond[op] = datetimeCondition(expected, field);
    }
  }
}

// A sort key the entity does not declare is the same class of mistake: kv
// sorted by an undefined value (a no-op order), sql sent an unknown column to
// the driver (500). Both name the field and the declared columns now.
function checkOrderFields(meta, order) {
  for (const rule of order) {
    // id is the record key, not a declared column: it is the default order
    // (parseOrder falls back to it), so every entity can sort by it.
    if (rule.field === 'id') continue;
    const column = meta.columns.find((item) => item.name === rule.field);
    if (!column) {
      throw new ArcodError('Invalid', {
        message: 'order: unknown field "' + rule.field + '"; declared: ' + meta.columns.map((item) => item.name).join(', '),
      });
    }
    // A container is JSON: kv sorted its String() ("[object Object]" for a
    // record, "a,b" for a list) while sql sorted the JSON text, so the same
    // order answered two different pages. Only a scalar has an order.
    if (column.base === 'json' || column.base === 'list' || column.base === 'map') {
      throw new ArcodError('Invalid', {
        message: 'order: field "' + rule.field + '" is a ' + column.base + '; order only names a scalar field',
      });
    }
  }
}

// A record field the entity does not declare is a bug: kv keeps it, while the
// sql stores name the columns in every statement and drop it - the same insert
// would mean two different records per driver. Name it instead.
// A datetime is an instant, and both drivers store the same one or the record
// means two things. kv keeps the record verbatim as JSON; mysql keeps a
// DATETIME(3) column and postgres a timestamptz, and both spell it back as
// UTC. So the accepted text is canonicalized here, once: a T separator,
// milliseconds, a Z suffix. An offset is converted (not stripped: +03:00 is a
// different instant), a missing zone means UTC, a bare date means midnight.
// A fourth fraction digit is refused instead of cut: silently dropping
// microseconds is the drift this check exists to stop.
const DATE_TIME = /^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,9}))?)?(Z|[+-]\\d{2}:?\\d{2})?)?$/;

function canonicalDateTime(value) {
  if (typeof value !== 'string') return null;
  const parts = DATE_TIME.exec(value);
  if (!parts) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4] || 0);
  const minute = Number(parts[5] || 0);
  const second = Number(parts[6] || 0);
  const fraction = parts[7] || '';
  if (fraction.length > 3) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  const zone = parts[8];
  if (zone && zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const zoneHour = Number(digits.slice(0, 2));
    const zoneMinute = Number(digits.slice(2));
    if (zoneHour > 23 || zoneMinute > 59) return null;
    offset = (zone.charAt(0) === '-' ? -1 : 1) * (zoneHour * 60 + zoneMinute);
  }
  const millis = Number((fraction + '000').slice(0, 3));
  const local = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  // 2026-02-30 is not a day: Date rolls it into March, so the calendar day
  // the text names must be the one it lands on before the offset is applied.
  const named = new Date(local);
  if (named.getUTCFullYear() !== year || named.getUTCMonth() !== month - 1 || named.getUTCDate() !== day) return null;
  const iso = new Date(local - offset * 60000).toISOString();
  return iso.slice(0, 19) + (millis === 0 ? '' : '.' + iso.slice(20, 23)) + 'Z';
}

// A field declared as a container of instants (list<datetime>,
// map<list<datetime>>) is JSON text, and neither driver types it: the row read
// back exactly as the caller wrote it, while a scalar datetime column read back
// canonical. STORES[entity].instants says how many list/map wrappers sit above
// the instant, so the same canonical spelling lands at every leaf.
function canonicalInstants(value, depth, place, field) {
  if (value === null || value === undefined) return value;
  if (depth === 0) {
    const canonical = canonicalDateTime(value);
    if (canonical === null) {
      throw new ArcodError('Invalid', { message: place + ': ' + field + ' must hold an ISO 8601 datetime' });
    }
    return canonical;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalInstants(item, depth - 1, place, field));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = canonicalInstants(value[key], depth - 1, place, field);
    return out;
  }
  throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be a list or map of datetime' });
}

// An id names the row: a patch carrying another value would move the primary
// key on sql and leave the stored record disagreeing with its key on kv. An
// echo of the same id (a client resending the whole record) stays legal.
function checkUpdateKey(entity, id, patch) {
  if (!patch || patch.id == null) return;
  if (String(patch.id) === String(id)) return;
  throw new ArcodError('Invalid', { message: 'update ' + entity + ': id cannot be changed' });
}

// updateWhere's patch is a record patch with arithmetic steps: a field is
// either a literal ({ done: true }) or one step ({ inc: 1 }, { dec: 1 }). One
// place decides which, so both drivers read a patch the same way and a typo
// ({ incr: 1 }) is a 400 that names the field, not a silent literal object.
function patchChanges(meta, entity, patch) {
  const out = [];
  for (const field of Object.keys(patch)) {
    const item = patch[field];
    const column = meta.columns.find((entry) => entry.name === field);
    if (!column) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': unknown field ' + JSON.stringify(field) });
    const keys = item && typeof item === 'object' && !Array.isArray(item) ? Object.keys(item) : [];
    const step = keys.length === 1 && (keys[0] === 'inc' || keys[0] === 'dec') ? keys[0] : null;
    if (step) {
      if (['int', 'float', 'number', 'decimal'].indexOf(column.base) === -1) {
        throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': ' + field + ' is not numeric' });
      }
      const amount = Number(item[step]);
      if (!Number.isFinite(amount)) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': ' + step + ' of ' + field + ' must be a number' });
      out.push({ field: field, add: step === 'inc' ? amount : -amount });
      continue;
    }
    out.push({ field: field, value: item });
  }
  return out;
}

function applyChanges(base, changes) {
  const value = Object.assign({}, base);
  for (const change of changes) {
    if (Object.hasOwn(change, 'add')) value[change.field] = Number(value[change.field] || 0) + change.add;
    else value[change.field] = change.value;
  }
  return value;
}

// io.update takes an optional fourth argument: { if: { version: 3 } } names
// the values the stored record must still hold. Without it the write is the
// read-modify-write it always was, and two requests that fetched the same
// snapshot overwrite each other; with it the record is re-read under a lease
// and written only when the condition still holds, so the loser answers
// Conflict instead of dropping the winner's step. An unknown key is Invalid
// rather than a guard silently ignored, and an empty if names nothing.
function updateGuard(entity, guard) {
  if (guard == null) return null;
  if (typeof guard !== 'object' || Array.isArray(guard)) {
    throw new ArcodError('Invalid', { message: 'update ' + entity + ': the precondition must be an object like { if: { version: 3 } }' });
  }
  for (const key of Object.keys(guard)) {
    if (key !== 'if') throw new ArcodError('Invalid', { message: 'update ' + entity + ': unknown precondition ' + JSON.stringify(key) + '; use if' });
  }
  const expected = guard.if;
  if (expected == null || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new ArcodError('Invalid', { message: 'update ' + entity + ': if must be an object of field values' });
  }
  if (Object.keys(expected).length === 0) {
    throw new ArcodError('Invalid', { message: 'update ' + entity + ': if names no field, so it guards nothing' });
  }
  return expected;
}

// The lease a guarded update holds while it re-reads and writes. It is a
// value with a TTL, not a flag: a writer that dies holds the record for 5 s,
// and a caller that waits longer than 10 s gets Conflict instead of idling.
async function lease(store, lockKey, token, what) {
  const deadline = Date.now() + 10000;
  while (!(await store.lock(lockKey, token, 5000))) {
    if (Date.now() >= deadline) throw new ArcodError('Conflict', { message: what + ': the record stayed locked' });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

// The email and url shapes of the op boundary, written as plain code: a regex
// inside this emitted template needs its backslashes doubled at every level, and
// one missed level silently turns [^\s@] into [^s@].
function hasSpace(text) {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) <= 32) return true;
  }
  return false;
}

function looksLikeEmail(text) {
  if (hasSpace(text)) return false;
  const at = text.indexOf('@');
  if (at <= 0 || text.indexOf('@', at + 1) !== -1) return false;
  const domain = text.slice(at + 1);
  const dot = domain.indexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

function looksLikeUrl(text) {
  if (hasSpace(text)) return false;
  const mark = text.indexOf('://');
  if (mark <= 0) return false;
  const scheme = text.slice(0, mark).toLowerCase();
  for (const ch of scheme) {
    if (!(ch >= 'a' && ch <= 'z') && !(ch >= '0' && ch <= '9') && ch !== '+' && ch !== '.' && ch !== '-') return false;
  }
  return scheme.charCodeAt(0) >= 97 && scheme.charCodeAt(0) <= 122 && mark + 3 < text.length;
}

${GEOMETRY_RUNTIME_SOURCE}

function checkRecordFields(meta, record, place) {
  // A record is an object. A body that hands a string or null to io.insert used
  // to fail later and worse: kv's Object.assign spread the characters into
  // numbered fields, and a null died on .id as a 500 instead of a named 400.
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new ArcodError('Invalid', { message: place + ': the record must be an object' });
  }
  // A record is data, not an object with a prototype: the in operator and
  // record[name] both walk the prototype chain, so an *omitted* optional
  // field named toString (or constructor, valueOf, …) read as an inherited
  // function and the insert answered "toString must be a number" for a field
  // the body never sent. Every read below uses this own-key snapshot.
  const own = Object.create(null);
  for (const key of Object.keys(record)) own[key] = record[key];
  for (const field of Object.keys(record)) {
    // id is the record key, not a declared column: a body names it on insert
    // and the kv facade stores the record under it.
    if (field === 'id') continue;
    if (!meta.columns.some((column) => column.name === field)) {
      throw new ArcodError('Invalid', {
        message: place + ': unknown field "' + field + '"; declared: ' + meta.columns.map((column) => column.name).join(', '),
      });
    }
  }
  // A field declared without ? is not optional: it cannot hold null, and an
  // insert cannot leave it out (a declared default fills it before this runs).
  // kv stored the absence anyway (the row simply had no name) while a NOT NULL
  // column failed inside the driver as a 500, so the same call answered two
  // things. The column list already says which fields are optional.
  for (const column of meta.columns) {
    if (!(column.name in own)) {
      if (place.indexOf('insert ') === 0 && column.name !== 'id' && !column.nullable && column.default == null) {
        throw new ArcodError('Invalid', { message: place + ': missing ' + column.name });
      }
      continue;
    }
    if (own[column.name] == null && !column.nullable) {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' is not nullable' });
    }
  }
  // A text field stores text: kv kept the number 42 a body happened to carry,
  // sql coerced it to '42', so the same insert answered two shapes. The base
  // name comes from the column list both facades already ship.
  for (const column of meta.columns) {
    if (column.base !== 'string' && column.base !== 'email' && column.base !== 'url' && column.base !== 'uri' && column.base !== 'uuid' && column.base !== 'bytes' && column.base !== 'geometry') continue;
    const value = own[column.name];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string') {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' must be a string' });
    }
  }
  // A number is stored as a number: a numeric string went to kv verbatim and
  // became a number in sql, so the same row read differently per driver.
  for (const column of meta.columns) {
    if (column.base !== 'int' && column.base !== 'number' && column.base !== 'float' && column.base !== 'decimal') continue;
    const value = own[column.name];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' must be a number' });
    }
    // An int column holds whole numbers whether or not it declares a bound:
    // kv kept 1.5 while a BIGINT column either truncated it or failed at the
    // driver, so the same insert stored two different values.
    if (column.base === 'int' && !Number.isInteger(value)) {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' must be an integer' });
    }
  }
  // A boolean field stores a boolean: sql read the truthiness, so the string
  // "false" became TRUE while kv kept "false" — one insert, two answers.
  for (const column of meta.columns) {
    if (column.base !== 'bool' && column.base !== 'boolean') continue;
    const value = own[column.name];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' must be a boolean' });
    }
  }
  // A datetime field holds an instant, as text: kv kept "yesterday" or 42
  // while mysql answered 500 at the driver, so one insert had three outcomes.
  // What is stored is the canonical spelling: kv keeps the value verbatim, so
  // an accepted offset or a space would read back differently than mysql's.
  for (const column of meta.columns) {
    if (column.base !== 'datetime') continue;
    const value = own[column.name];
    if (value === null || value === undefined) continue;
    const canonical = canonicalDateTime(value);
    if (canonical === null) {
      throw new ArcodError('Invalid', { message: place + ': ' + column.name + ' must be an ISO 8601 datetime' });
    }
    record[column.name] = canonical;
  }
  // A container of instants takes the same spelling at every leaf, so a row
  // does not read back differently depending on how the caller wrote it.
  const instantFields = meta.instants || {};
  for (const field of Object.keys(instantFields)) {
    const value = own[field];
    if (value === null || value === undefined) continue;
    record[field] = canonicalInstants(value, instantFields[field], place, field);
  }
  // A container field is a container: a bare string where the type says
  // list<string> took the row out of its own declaration. kv stored it, mysql
  // kept the JSON text of a string in a JSON column, and a client that trusted
  // the schema broke on the element it expected. Only the shape is checked
  // here; the element type is the contract layer's. A container of instants
  // already has its own rule above, so it keeps its own message.
  const shapes = meta.shapes || {};
  for (const field of Object.keys(shapes)) {
    if (instantFields[field]) continue;
    const value = own[field];
    if (value === null || value === undefined) continue;
    const shape = shapes[field];
    if (shape === 'list') {
      if (!Array.isArray(value)) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be a list' });
      }
      continue;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new ArcodError('Invalid', {
        message: place + ': ' + field + (shape === 'map' ? ' must be a map' : ' must be an object'),
      });
    }
  }
  // An enum field holds one of its members. The op boundary validates an
  // input, but a record built inside a body never crosses that boundary, and
  // both stores kept a non-member in a status column as if the enum allowed it.
  const enums = meta.enums || {};
  for (const field of Object.keys(enums)) {
    const value = own[field];
    if (value === null || value === undefined) continue;
    if (!enums[field].includes(String(value))) {
      throw new ArcodError('Invalid', {
        message: place + ': ' + field + ' must be one of ' + enums[field].join(', '),
      });
    }
  }
  // A field declared email or url holds a value of that format. The op
  // boundary validates an input; a record built inside a body is the other way
  // in, and both stores kept "not-an-email" in an email column.
  const formats = meta.formats || {};
  for (const field of Object.keys(formats)) {
    const value = own[field];
    if (value === null || value === undefined) continue;
    const text = String(value);
    if (formats[field] === "email" && !looksLikeEmail(text)) {
      throw new ArcodError("Invalid", { message: place + ": " + field + " must be an email" });
    }
    if (formats[field] === "uri" && !looksLikeUrl(text)) {
      throw new ArcodError("Invalid", { message: place + ": " + field + " must be a url" });
    }
    // A geometry column holds WKT or GeoJSON, and a body may build the record
    // without crossing an op boundary: the declaration is the only place that
    // says so, and both stores kept garbage (B277).
    if (formats[field] === "geometry") {
      const problem = geometryProblem(text);
      if (problem) throw new ArcodError("Invalid", { message: place + ": " + field + " is not a geometry: " + problem });
    }
  }
  // Declared bounds are part of the entity: a value outside them would store
  // the row the schema promises clients never see, so both facades answer 400
  // with the field and the bound instead of keeping it.
  const bounds = meta.bounds || {};
  for (const field of Object.keys(bounds)) {
    const value = own[field];
    if (value === null || value === undefined) continue;
    const rule = bounds[field];
    if (rule.minLength !== undefined || rule.maxLength !== undefined) {
      if (typeof value !== 'string') {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be a string' });
      }
      const length = rule.bytes ? Buffer.byteLength(value, 'utf8') : [...value].length;
      const unit = rule.bytes ? 'bytes' : 'characters';
      if (rule.minLength !== undefined && length < rule.minLength) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be at least ' + rule.minLength + ' ' + unit });
      }
      if (rule.maxLength !== undefined && length > rule.maxLength) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be at most ' + rule.maxLength + ' ' + unit });
      }
    }
    if (rule.min !== undefined || rule.max !== undefined) {
      const number = typeof value === 'number' ? value : Number(value);
      if (rule.integer && !Number.isInteger(number)) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be an integer' });
      }
      if (!rule.integer && !Number.isFinite(number)) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be a number' });
      }
      if (rule.min !== undefined && number < rule.min) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be >= ' + rule.min });
      }
      if (rule.max !== undefined && number > rule.max) {
        throw new ArcodError('Invalid', { message: place + ': ' + field + ' must be <= ' + rule.max });
      }
    }
  }
}

// Declared schema defaults fill only absent fields: an explicit value (even
// null) from the body always wins, so a default is never a validator.
function withDefaults(meta, record) {
  if (!record || typeof record !== 'object') return record;
  const value = Object.assign({}, record);
  const declared = meta.defaults || {};
  for (const field of Object.keys(declared)) {
    // hasOwn first: for an omitted field named toString the prototype still
    // answers with a function, so a default would never fill it.
    if (!Object.hasOwn(value, field) || value[field] === undefined) value[field] = declared[field];
  }
  return value;
}

// A field declared optional may simply have no value, and a store that never
// received one said so in two ways: kv kept no key at all (JSON drops
// undefined), while a nullable column read back as NULL, so one fetch answered
// two shapes per driver. Every record that is read (fetch or find) now names
// every declared column, with null where it has no value; a default still wins
// because both reads run withDefaults first (find used to skip it). The insert response is untouched: it is the
// record the body handed over, and both drivers answer it the same.
function fillDeclared(meta, record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const value = Object.assign({}, record);
  for (const column of meta.columns) {
    // hasOwn first, for the same reason as in withDefaults: an omitted field
    // named toString would read the inherited function and stay absent from
    // the row instead of being named with null like every other column.
    if (!Object.hasOwn(value, column.name) || value[column.name] === undefined) value[column.name] = null;
  }
  return value;
}

__STREAM_SOURCE__

// ---------- http ----------

function send(res, status, body, type, filename) {
  const headers = {
    'content-type': type || 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (filename) headers['content-disposition'] = 'attachment; filename="' + filename + '"';
  res.writeHead(status, headers);
  res.end(body);
}

// B92.2: a file clause on an operation promises the
// response body is the file. Bytes (a Buffer or a Uint8Array) go out as they
// are; a string body goes out as UTF-8; the content type and the download name
// are the contract's, never the body's.
//
// A name carries the header, so a character the header cannot hold is replaced
// in the ASCII fallback instead of splitting it. Replacing alone lost a name
// spelled in another alphabet (отчёт.csv arrived as _____.csv, B164):
// RFC 6266 filename* carries the exact UTF-8 name percent-encoded, and a
// client that understands it prefers it over the fallback.
function fileDisposition(name) {
  const text = String(name);
  let ascii = '';
  let extended = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code > 126) {
      extended = true;
      ascii += '_';
    } else if (code === 34 || code === 92) {
      ascii += '_';
    } else {
      ascii += text[i];
    }
  }
  if (!extended) return 'attachment; filename="' + ascii + '"';
  const encoded = encodeURIComponent(text).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8' + String.fromCharCode(39) + String.fromCharCode(39) + encoded;
}
function sendFile(res, status, body, type, name) {
  const bytes = body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(body === undefined || body === null ? '' : String(body), 'utf8');
  res.writeHead(status, {
    'content-type': type,
    'content-length': bytes.length,
    'content-disposition': fileDisposition(name),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(bytes);
}

// The runtime raises a few errors itself, not from a body: authorize answers
// 'Unauthorized', the message path 'Gone'. A contract that does not declare
// them still has to answer with their status -- 500 for an anonymous request
// to an auth op was the bug B112 names. The declared table wins, because it
// carries the fields a body attached.
const BUILTIN_ERRORS = {
  Invalid: { status: 400, message: 'invalid request' },
  Unauthorized: { status: 401, message: 'unauthorized' },
  Forbidden: { status: 403, message: 'forbidden' },
  NotFound: { status: 404, message: 'not found' },
  Gone: { status: 410, message: 'already consumed' },
  Conflict: { status: 409, message: 'conflict' },
  PreconditionFailed: { status: 422, message: 'precondition failed' },
  RateLimited: { status: 429, message: 'too many requests' },
  Unavailable: { status: 503, message: 'temporarily unavailable' },
};

function sendError(res, name, values) {
  const info = ERRORS[name] || BUILTIN_ERRORS[name] || { status: 500, message: 'internal error', fields: [] };
  // An Internal error may carry one sentence about what went wrong inside the
  // service (an unknown entity, a missing adapter): it is ours, not the
  // caller's, so it is safe to echo and it is the only clue the client gets.
  // An Internal error carries the sentence about what broke inside; Invalid
  // carries the field the caller forgot (insert Room: missing id). Both are
  // written by us and are the only clue the client gets.
  const own = (name === 'Internal' || name === 'Invalid' || name === 'PreconditionFailed') && values && typeof values.message === 'string';
  const detail = own && values.message !== 'Internal' && values.message !== 'Invalid'
    ? values.message
    : info.message;
  const body = { error: name, message: detail };
  for (const field of info.fields || []) {
    const value = values && typeof values === 'object' ? values[field] : undefined;
    if (value !== undefined) body[field] = value;
  }
  send(res, info.status, JSON.stringify(body));
}

function matchRoute(method, pathname) {
  const found = findRoute(method, pathname);
  // RFC 9110: a HEAD response is the GET response without a body, and Node
  // already drops the body of a HEAD reply. Without the fallback every health
  // check and proxy probe (curl -I) on a declared GET route answered 404.
  if (!found && method === 'HEAD') return findRoute('GET', pathname);
  return found;
}

function allowedMethods(pathname) {
  // B326: the methods a path declares, in net/http's order. A HEAD is implied
  // by a GET route (Go answers GET, HEAD for one GET pattern), and the built-in
  // probe and scrape are reads under the same rule.
  const order = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  const allowed = [];
  const builtin = PAGES.some((page) => page.route === pathname) || pathname === '/healthz' || pathname === '/metrics';
  for (const method of order) {
    if (builtin && (method === 'GET' || method === 'HEAD')) { allowed.push(method); continue; }
    if (findRoute(method, pathname) || (method === 'HEAD' && findRoute('GET', pathname))) allowed.push(method);
  }
  return allowed;
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function findRoute(method, pathname) {
  // B365: an exact route matches the path segments as written, like Go's
  // pattern and the Python regex: a trailing slash or a double slash is no
  // route. A wildcard route keeps the old segment walk (Node-only, A129).
  const strictPath = pathname.length > 1 && (pathname.endsWith('/') || pathname.includes('//'));
  const actual = pathname.split('/').filter(Boolean);
  // B207: an exact route wins over a wildcard, whatever the declaration
  // order, so a gateway prefix cannot shadow a concrete operation.
  const ordered = ROUTES.filter((route) => !route.path.endsWith('/*')).concat(ROUTES.filter((route) => route.path.endsWith('/*')));
  for (const route of ordered) {
    if (route.method !== method && route.method !== 'ANY') continue;
    const wildcard = route.path.endsWith('/*');
    if (strictPath && !wildcard) continue;
    const expected = route.path.split('/').filter(Boolean);
    if (wildcard) expected.pop();
    if (wildcard ? actual.length < expected.length : expected.length !== actual.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < expected.length; i++) {
      if (expected[i].startsWith(':')) {
        // A path with a malformed escape ("%zz") is a client mistake, not a
        // server fault: decodeURIComponent throws a URIError, which used to
        // escape the matcher, land in handleRequest's catch and answer 500 —
        // polluting the error rate with requests that are simply wrong.
        const decoded = safeDecode(actual[i]);
        if (decoded === null) { ok = false; break; }
        params[expected[i].slice(1)] = decoded;
      } else if (expected[i] !== actual[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { op: route.op, path: route.path, params, rest: wildcard ? '/' + actual.slice(expected.length).join('/') : null };
  }
  return null;
}

// A request that crosses the ceiling is a client mistake, and the answer used
// to be a reset socket: the reader destroyed the request the moment it saw the
// limit, so the 400 the handler sends had nowhere to go and the caller saw
// only "other side closed"/ECONNRESET. The promise still rejects at once (the
// handler answers 400), but the remaining bytes are read and dropped so the
// response can travel on a socket that is still open. Nothing of the rejected
// body is kept, so the memory ceiling holds.
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    // B335: the interim 100 belongs to the body, not to the request head.
    // Node's http server wrote "100 Continue" before the handler ran, so a GET
    // (whose body this kit never reads) got a 100 that net/http and the Python
    // kit never send, and the answer invited bytes for a body nobody reads:
    // they stay on a keep-alive socket and become the next request. The
    // expectation is answered here instead, at the first read — the same place
    // net/http answers it — so a route that never reads a body never sends it
    // and a write still sees the 100 before its payload.
    if (req.expectsContinue && !req.continueSent) {
      req.continueSent = true;
      if (req.expectResponse && !req.expectResponse.headersSent) req.expectResponse.writeContinue();
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new Error('payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (error) => { if (!over) reject(error); });
  });
}

// A media type is case-insensitive (RFC 9110) and a structured +json suffix
// still names JSON (RFC 6839): Application/JSON and application/vnd.api+json
// carry the same format as application/json. Comparing the raw header refused
// both with 400 while the body was readable; parameters after the semicolon
// never change the type either.
function isJsonBody(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

// __HANDLERS_START__
async function handleCreate(req, res) {
  let raw;
  try {
    raw = await readBody(req, CONFIG.maxBody + 4096);
  } catch {
    return sendError(res, 'Invalid');
  }

  let body = raw;
  if (isJsonBody(req)) {
    try {
      const parsed = JSON.parse(raw || '{}');
      body = typeof parsed.body === 'string' ? parsed.body : '';
    } catch {
      return sendError(res, 'Invalid');
    }
  }

  const size = Buffer.byteLength(body, 'utf8');
  if (size < CONFIG.minBody || size > CONFIG.maxBody) return sendError(res, 'Invalid');

  const id = randomUUID();
  await store.set('msg:' + id, body, CONFIG.instant);
  send(res, 201, JSON.stringify({ id, expiresIn: Math.round(CONFIG.instant / 1000) }));
}

async function handleRead(req, res, id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return sendError(res, 'NotFound');
  }
  const result = await store.take('msg:' + id, 'gone:' + id, CONFIG.instant, ATOMIC_READ);
  if (result.state === 'ok') return send(res, 200, result.value, 'text/plain; charset=utf-8');
  if (result.state === 'gone') return sendError(res, CONFIG.consumedError);
  return sendError(res, 'NotFound');
}
// __HANDLERS_END__

__QUEUE_SOURCE__

// ---------- http ----------

// The first screen is a parameterless GET, so it can be answered in-process:
// the handler writes into a capturing response and its JSON lands in the page.
// A failure is not fatal to the page: it ships without data and the client
// hydrates by fetching, exactly as a static page does.
async function pageWithData(page) {
  const marker = '__ARC_SSR_DATA__';
  if (!page.dataOp || page.html.indexOf(marker) < 0) return page.html;
  const handler = HANDLERS[page.dataOp];
  let data = null;
  if (handler) {
    try {
      let body = '';
      const capture = {
        statusCode: 200,
        setHeader() {},
        getHeader() { return undefined; },
        writeHead(status) { capture.statusCode = status; return capture; },
        end(chunk) { if (chunk) body += String(chunk); },
        on() {},
        once() {},
        destroy() {},
      };
      const fakeReq = { method: 'GET', url: page.route, headers: {}, on() {}, once() {}, destroy() {} };
      await handler(fakeReq, capture, {});
      if (capture.statusCode === 200 && body) data = JSON.parse(body);
    } catch (err) {
      console.error('ssr data failed:', err && err.message ? err.message : err);
    }
  }
  return page.html.replace(marker, () => JSON.stringify(data === undefined ? null : data).split('<').join('\\u003c'));
}

function onRequest(req, res) {
  const start = Date.now();
  const requestId = String(req.headers['x-request-id'] || '').slice(0, 128) || randomUUID();
  res.setHeader('x-request-id', requestId);
  requestCtx.run({ id: requestId, actor: null, request: requestSnapshot(req) }, () => handleRequest(req, res, start));
}

const server = http.createServer(onRequest);

// B335: registering a checkContinue listener takes the expectation away from
// http.Server, which would otherwise answer "100 Continue" on the request head
// for every method. The request is dispatched as usual and readBody answers the
// expectation when (and only if) the route reads the body.
server.on('checkContinue', (req, res) => {
  req.expectsContinue = true;
  req.expectResponse = res;
  onRequest(req, res);
});

// B333: CONNECT names an authority, not a path this service serves. Without a
// connect listener Node closed the socket without answering at all, while
// net/http answered 404 "page not found" and the Python kit 501 with the
// stdlib HTML page. The authority-form target is refused as an invalid
// request target, the same 400 the asterisk-form got in B327.
const CONNECT_REFUSAL = JSON.stringify({ error: 'Invalid', message: 'invalid request target' });
server.on('connect', (req, socket) => {
  socket.end(
    'HTTP/1.1 400 Bad Request\\r\\ncontent-type: application/json\\r\\ncontent-length: ' +
      Buffer.byteLength(CONNECT_REFUSAL) +
      '\\r\\nconnection: close\\r\\n\\r\\n' +
      CONNECT_REFUSAL,
  );
});

async function handleRequest(req, res, start) {
  // B355: this kit speaks HTTP/1.x (llhttp). A request line with another
  // major version, e.g. HTTP/2.0, used to reach the operation and answer 200,
  // while net/http and Python's BaseHTTPRequestHandler answer 505 before the
  // router. The same 505 keeps the three kits on one answer.
  if (req.httpVersionMajor !== 1) {
    send(res, 505, JSON.stringify({ error: 'Error', message: 'HTTP Version Not Supported' }));
    metricError('not_implemented');
    finish('unsupported_version', '', 505, start, req);
    return;
  }

  if (CONFIG.concurrency) {
    if (inFlight >= CONFIG.concurrency) {
      send(res, 503, JSON.stringify({ error: 'Unavailable', message: 'too many concurrent requests' }));
      metricError('unavailable');
      finish('unavailable', '', 503, start, req);
      return;
    }
    inFlight++;
    res.on('close', () => { inFlight--; });
  }

  // B325: net/http answers 400 "malformed Host header" for a Host value with a
  // byte outside the host grammar; llhttp passes the same value to this
  // handler. A proxy that splices a second name into Host reached a route the
  // Go kit had already refused, so the runtime applies the same rule here.
  // An absent Host stays the parser's HTTP/1.1 decision.
  const hostHeader = req.headers.host;
  // B334: one request carries one Host field (RFC 9112 3.2). llhttp keeps the
  // first value and let a repeated field through, so the route ran where
  // net/http answers 400 and the Python kit already answered 400 (B324). The
  // repeat is refused before the host value is judged.
  const hostCount = req.rawHeaders.reduce((count, name) => (name.toLowerCase() === 'host' ? count + 1 : count), 0);
  if (hostCount > 1) {
    send(res, 400, JSON.stringify({ error: 'Invalid', message: 'multiple Host headers' }));
    metricError('invalid');
    finish('invalid_host', '', 400, start, req);
    return;
  }
  if (hostHeader !== undefined && !validHostValue(String(hostHeader))) {
    send(res, 400, JSON.stringify({ error: 'Invalid', message: 'malformed Host header' }));
    metricError('invalid');
    finish('invalid_host', '', 400, start, req);
    return;
  }

  // B328: a transfer coding other than chunked is one this kit does not
  // decode. llhttp refuses a bare coding (400) before this handler sees it,
  // but \"gzip, chunked\" passes parse and used to reach the route with the
  // compressed bytes as its body; net/http answers 501 in both cases.
  const transferEncoding = req.headers['transfer-encoding'];
  if (transferEncoding !== undefined && !onlyChunkedCoding(transferEncoding)) {
    send(res, 501, JSON.stringify({ error: 'NotImplemented', message: 'unsupported transfer-encoding' }));
    metricError('not_implemented');
    finish('unsupported_te', '', 501, start, req);
    return;
  }

  let routeName = 'unknown';
  let opName = '';
  try {
    // B327: asterisk-form is not a path. net/http answers OPTIONS * with a
    // bare 200 and GET * with 400; Node parsed '*' as '/*' and answered 404.
    if (req.url === '*') {
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.setHeader('content-length', '0');
        res.end();
        finish('options', '', 200, start, req);
      } else {
        send(res, 400, JSON.stringify({ error: 'Invalid', message: 'invalid request target' }));
        finish('invalid_target', '', 400, start, req);
      }
      return;
    }
    const url = parseRequestUrl(req.url);
    const page = PAGES.find((item) => item.route === url.pathname);
    if (page && (req.method === 'GET' || req.method === 'HEAD')) {
      const html = await pageWithData(page);
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      // The first screen is per-request data: a shared cache must not keep it.
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('content-length', Buffer.byteLength(html));
      res.end(req.method === 'HEAD' ? undefined : html);
      finish(page.route, '', 200, start, req);
      return;
    }
    // A probe and a scrape are reads: POST /healthz used to answer the probe
    // too, so a client that posted to the wrong URL saw a healthy 200 instead
    // of a 404. Only GET and HEAD are the probe's.
    if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
__HEALTH_CHECK__
      return;
    }

    if (url.pathname === '/metrics' && (req.method === 'GET' || req.method === 'HEAD')) {
      send(res, 200, prometheusMetrics(), 'text/plain; version=0.0.4; charset=utf-8');
      finish('/metrics', '', 200, start, req);
      return;
    }

__WORKFLOW_MANUAL__
    const route = matchRoute(req.method || 'GET', url.pathname);
    if (!route) {
      // B326: a path that exists is not a missing route. net/http answers 405
      // with an Allow header for a method the path does not declare, Node
      // answered 404 and Python 501 (BaseHTTPRequestHandler's own "Unsupported
      // method"), so the same OPTIONS probe saw three different servers.
      const allow = allowedMethods(url.pathname);
      if (allow.length) {
        res.setHeader('allow', allow.join(', '));
        send(res, 405, JSON.stringify({ error: 'MethodNotAllowed', message: 'method not allowed' }));
        finish('method_not_allowed', '', 405, start, req);
        return;
      }
      send(res, 404, JSON.stringify({ error: 'NotFound', message: 'not found' }));
      finish('not_found', '', 404, start, req);
      return;
    }
    routeName = route.path;
    opName = route.op;
    // B207: the part of the path a wildcard route left for the body (null on
    // an exact route). request().path stays the whole path, so a body keeps
    // the prefix it was mounted under.
    const wild = requestCtx.getStore();
    if (wild && wild.request) wild.request.suffix = route.rest;
    const handler = HANDLERS[route.op];
    if (!handler) {
      send(res, 501, JSON.stringify({ error: 'NotImplemented', op: route.op }));
      finish(route.path, opName, 501, start, req);
      return;
    }

    await withSpan(opName || routeName, { route: route.path, method: req.method || 'GET' }, () => handler(req, res, route.params));
    finish(route.path, opName, res.statusCode, start, req);
  } catch (err) {
    // A 5xx is a bug or a model mistake, not an answer: the stack belongs in
    // the log, and only our own Internal message (which never carries user
    // data) is echoed to the client.
    console.error('request failed:', err && err.stack ? err.stack : err);
    __SENTRY_CAPTURE__
    const message = err instanceof ArcodError && err.error === 'Internal' && err.message ? err.message : 'internal error';
    send(res, 500, JSON.stringify({ error: 'Internal', message }));
    metricError(opName || routeName);
    finish(routeName, opName, 500, start, req);
  }
}

__STREAM_WIRE__

const PORT = Number(process.env.PORT || CONFIG.port);

__QUEUE_WIRE__

__MIGRATE_ONLY__
server.requestTimeout = Number(process.env.ARCod_TIMEOUT_MS || CONFIG.timeoutMs || 30000);
server.headersTimeout = server.requestTimeout + 5000;

server.listen(PORT, '0.0.0.0', () => {
  console.log('arcod service ' + CONFIG.service + ' listening on :' + PORT);
});

__SHUTDOWN__
`;

const CRYPTO_IMPORT = "import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';";

// The store sources are standalone modules for their own tests; inside the
// service the net/crypto imports come from the template, so strip them and
// bind the single name the client needs.
function postgresSources(): string {
  const body = PG_STORE_SOURCE.split('\n')
    .filter((line) => !line.startsWith('import '))
    .join('\n');
  return 'const pgConnect = net.connect;\n' + body + '\n' + PG_SQL_STORE_SOURCE;
}

// The vector adapter talks Postgres but is not a sql store: it needs the wire
// client only, not the record surface, so a vector-only service stays smaller
// than a sql one.
function pgConnectionSource(): string {
  const body = PG_STORE_SOURCE.split('\n')
    .filter((line) => !line.startsWith('import '))
    .join('\n');
  return 'const pgConnect = net.connect;\n' + body + '\n';
}

// A bind that points at the host by name (`endpoint(url: "http://localhost:9096")`)
// is rewritten to `host.docker.internal`, which Docker Desktop resolves in both
// families. Node picks the AAAA record, the host listener is IPv4-only, and
// `fetch` fails with `fetch failed` while `wget` inside the same container
// answers (issue #42). The build asks for IPv4 first whenever it reaches the
// host by name; every other name keeps the runtime default.
function ipv4FirstPreamble(mod: ModuleNode): string {
  // Both binds the compose rewrite touches: an endpoint `url` and an
  // OpenAI-compatible `baseUrl` reach a proxy on the host by the same name.
  const byHost = mod.environments.some((env) => env.binds.some((bind) => {
    const key = bind.provider === 'endpoint' ? 'url' : bind.provider === 'openai' ? 'baseUrl' : null;
    if (!key) return false;
    const value = bind.args[key];
    if (!value || value.kind !== 'literal' || typeof value.value !== 'string') return false;
    // The same matcher the compose rewrite uses: a path is not a host, and
    // `[::1]` is rewritten to `host.docker.internal` just like `localhost`.
    return hostLocalUrl(value.value);
  }));
  if (!byHost) return '';
  return "import dns from 'node:dns';\ndns.setDefaultResultOrder('ipv4first');\n";
}

// __HEALTH_CHECK__: the probe body. A single store keeps the shape it always
// had; a two-store sql service names every base in stores and answers 503
// when any of them is down, so a probe never reports one base for two (B100.2c).
const DEFAULT_HEALTH_CHECK = [
  '      try {',
  '        await store.ping();',
  '        await olapProbe();',
  '        if (vectorProbe) await vectorProbe();',
  '        // The probe names the store it actually pinged: a sql service used to',
  '        // answer kv: up, which reads as a healthy cache while the database',
  '        // is the thing under test. kv keeps its key, a sql service says sql.',
  "        const health = { status: 'ok', service: CONFIG.service };",
  "        health[CONFIG.store] = 'up';",
  "        if (OLAP_ENABLED) health.olap = 'up';",
  "        if (vectorProbe) health.vector = 'up';",
  '        send(res, 200, JSON.stringify(health));',
  "        finish('/healthz', '', 200, start, req);",
  '      } catch {',
  "        const health = { status: 'degraded' };",
  "        health[CONFIG.store] = 'down';",
  "        if (OLAP_ENABLED) health.olap = 'down';",
  "        if (vectorProbe) health.vector = 'down';",
  '        send(res, 503, JSON.stringify(health));',
  "        finish('/healthz', '', 503, start, req);",
  '      }',
].join('\n');

const MULTI_HEALTH_CHECK = [
  '      const stores = {};',
  '      let ok = true;',
  '      let olapOk = true;',
  '      let vectorOk = true;',
  '      for (const [alias, client] of Object.entries(sqlStores)) {',
  '        try { await client.ping(); stores[alias] = \'up\'; }',
  '        catch { stores[alias] = \'down\'; ok = false; }',
  '      }',
  '      try { await olapProbe(); } catch { olapOk = false; ok = false; }',
  '      try { if (vectorProbe) await vectorProbe(); } catch { vectorOk = false; ok = false; }',
  "      const health = { status: ok ? 'ok' : 'degraded', service: CONFIG.service, stores };",
  "      if (OLAP_ENABLED) health.olap = olapOk ? 'up' : 'down';",
  "      if (vectorProbe) health.vector = vectorOk ? 'up' : 'down';",
  '      send(res, ok ? 200 : 503, JSON.stringify(health));',
  "      finish('/healthz', '', ok ? 200 : 503, start, req);",
].join('\n');

// The model names a capability; the generated adapter is whatever the
// environment can provision. kv gets a Redis client, sql a MySQL client.
// kvAlias means a kv alias is bound to redis next to the sql store (B117): the
// sql client keeps entities, and the same alias answers the message/TTL pair.
function serviceTemplate(svc: ServiceNode, dialect: 'mysql' | 'postgres' = 'mysql', kvAlias = false): string {
  // A vector binding adds PgConnection to either branch: it is not a sql
  // store, so the mysql branch carries the wire client beside its own.
  const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));
  if (storageKind(svc) === 'sql') {
    // B100.2a: a base is addressed by the alias that opens it. compose writes
    // DATABASE_URL_<ALIAS> for every sql bind (B100.2a), so a build reads its
    // own alias first and keeps the plain DATABASE_URL as the fallback a
    // single-store service and an older env file still use.
    const sqlAliases = svc.uses
      .filter((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))
      .map((use) => use.alias);
    const urlFromEnv = (alias: string, fallback: string) => {
      const envName = alias.toUpperCase().replace(/[^A-Z0-9]/g, '_');
      return "process.env.DATABASE_URL_" + envName + " || process.env.DATABASE_URL || '" + fallback + "'";
    };
    const sqlExpr = (alias: string) => [
      "spannedStore(process.env.SQL_DRIVER === 'memory'",
      '  ? new MemoryStore()',
      dialect === 'postgres'
        ? "  : new PgStore(assertDialectUrl(" + urlFromEnv(alias, 'postgres://arcod:arcod@postgres:5432/arcod') + ", 'postgres')), 'sql')"
        : "  : new SqlStore(assertDialectUrl(" + urlFromEnv(alias, 'mysql://arcod:arcod@mysql:3306/arcod') + ", 'mysql')), 'sql')",
    ].join('\n');
    const sqlLine = (name: string, alias: string) => ['const ' + name + ' = ' + sqlExpr(alias) + ';'];
    // B100.2b: one client and one pool per sql alias. A service that declares
    // two sql stores must also say which base holds each record (`store Task ->
    // archive`, B100.1); the generated store is a proxy that reads the table
    // name (first argument of every entity method) and sends the call to the
    // base that record is bound to. kv keys, the outbox and probes keep the
    // first alias: arcod_kv and arcod_outbox live in every base.
    const sqlAliasesFirst = sqlAliases[0] ?? 'store';
    const tableStore: Record<string, string> = {};
    for (const rule of svc.rules) {
      if (rule.kind !== 'store' || !sqlAliases.includes(rule.alias)) continue;
      tableStore[rule.entity.toLowerCase()] = rule.alias;
    }
    // A second sql store without a binding is refused by check (A114). At
    // runtime the proxy still refuses to guess: an entity method with an
    // unknown table throws instead of silently writing to base one.
    const multiSql = sqlAliases.length > 1;
    const routedSource = () => [
      'const SQL_ENTITY_METHODS = new Set([',
      "  'entityFetch', 'entityInsert', 'entityUpdate', 'entityRemove',",
      "  'entityCount', 'entityAggregate', 'entityFind',",
      ']);',
      'function routedSqlStore(stores, tableStore, fallback) {',
      '  return new Proxy({}, {',
      '    get(_target, prop) {',
      "      if (typeof prop === 'symbol') return undefined;",
      '      return function (...args) {',
      "        const table = typeof args[0] === 'string' ? args[0] : null;",
      '        const routed = table !== null && Object.prototype.hasOwnProperty.call(tableStore, table)',
      '          ? tableStore[table]',
      '          : null;',
      '        if (routed === null && SQL_ENTITY_METHODS.has(String(prop))) {',
      "          throw new Error('no sql store for table ' + table + ': declare store <Record> -> <alias>');",
      '        }',
      '        const chosen = stores[routed || fallback];',
      "        if (!chosen) throw new Error('no sql store named ' + (routed || fallback));",
      '        return chosen[prop](...args);',
      '      };',
      '    },',
      '  });',
      '}',
    ];
    const sqlCore = (name: string) => (multiSql
      ? [
        'const sqlStores = {',
        ...sqlAliases.map((alias) => '  ' + JSON.stringify(alias) + ': ' + sqlExpr(alias).replace(/\n/g, '\n  ') + ','),
        '};',
        'const TABLE_STORE = ' + JSON.stringify(tableStore) + ';',
        ...routedSource(),
        'const ' + name + ' = routedSqlStore(sqlStores, TABLE_STORE, ' + JSON.stringify(sqlAliasesFirst) + ');',
        'MIGRATE_STORES.push(...Object.values(sqlStores));',
      ]
      : [...sqlLine(name, sqlAliasesFirst), 'MIGRATE_STORES.push(' + name + ');']);
    return streamSource(kvAlias ? SERVICE_TEMPLATE : dropRedis(SERVICE_TEMPLATE), svc)
      .replace('__SQL_STORE__', () => (dialect === 'postgres' ? postgresSources() : SQL_STORE_SOURCE + (hasVector ? '\n' + pgConnectionSource() : '')))
      .replace('__HEALTH_CHECK__', () => (multiSql ? MULTI_HEALTH_CHECK : DEFAULT_HEALTH_CHECK))
      .replace('__STORE_SELECT__', () => [
        // A build speaks one dialect: a mismatched DATABASE_URL is a config
        // error with a name, not a protocol error later.
        'function assertDialectUrl(url, expected) {',
        "  const scheme = String(url).split(':')[0].toLowerCase();",
        "  const ok = expected === 'postgres' ? (scheme === 'postgres' || scheme === 'postgresql') : scheme === 'mysql';",
        "  if (!ok) throw new Error('this build speaks ' + expected + ' but DATABASE_URL uses ' + scheme + '://');",
        '  return url;',
        '}',
        '',
        ...(kvAlias
          ? [
            ...sqlCore('entityStore'),
            "const kvStore = spannedStore(process.env.KV_DRIVER === 'memory'",
            '  ? new MemoryStore()',
            "  : kvStoreFromEnv(), 'kv');",
            // Entity work stays on the sql store; the message/TTL pair
            // ('msg:', 'gone:') goes to the kv alias. The body and the
            // generated handlers call one store, so the split is a proxy.
            'function kvOver(store, kvStore) {',
            // B211: B174's bare counter is store.incrby on the raw key, and
            // only the kv store has it. Without it here io.counter fell through
            // to the sql client and died with 'incrby is not a function' the
            // moment a service used sql and kv together.
            "  const kvOnly = new Set(['get', 'set', 'del', 'exists', 'seen', 'scan', 'take', 'takeIf', 'markGone', 'incrby', 'expire', 'claim']);",
            '  return new Proxy(store, {',
            '    get(target, prop, receiver) {',
            '      const source = kvOnly.has(String(prop)) ? kvStore : target;',
            '      const value = Reflect.get(source, prop, receiver);',
            '      return typeof value === \'function\' ? value.bind(source) : value;',
            '    },',
            '  });',
            '}',
            'const store = kvOver(entityStore, kvStore);',
          ]
          : sqlCore('store')),
      ].join('\n'));
  }
  return streamSource(SERVICE_TEMPLATE, svc)
    .replace('__SQL_STORE__', () => (hasVector ? pgConnectionSource() : ''))
    .replace('__HEALTH_CHECK__', () => DEFAULT_HEALTH_CHECK)
    .replace('__STORE_SELECT__', () => [
      "const store = spannedStore(process.env.KV_DRIVER === 'memory'",
      '  ? new MemoryStore()',
      "  : kvStoreFromEnv(), 'kv');",
    ].join('\n'));
}

// The hub is emitted only where someone can subscribe to it.
function streamSource(template: string, svc: ServiceNode): string {
  // B210: with an identity cap in the service the websocket handshake checks
  // the same actor as the http route; without one the stream has nothing to
  // check against and stays open.
  const hasIdentity = svc.uses.some((use) => use.capability === 'identity' || use.capability.endsWith('.identity'));
  // A guard is only meaningful where the handshake has an actor to give it; a
  // stream guard without identity is refused by check, and the runtime stays
  // closed rather than guessing membership.
  const guard = svc.contract.find((op) => op.kind === 'op' && op.streamGuard);
  return template.replace('__STREAM_SOURCE__', () =>
    hasStream(svc)
      ? STREAM_SOURCE
        .replace('__WS_AUTH__', hasIdentity ? 'true' : 'false')
        .replace('__WS_CANJOIN__', guard && hasIdentity ? 'true' : 'false')
      : '');
}

function serviceWorkflows(svc: ServiceNode, mod: ModuleNode, impl?: Record<string, string>): WorkflowNode[] {
  // The runner is emitted only where bodies exist: reference and scaffold
  // handlers are built-ins the runtime cannot call by name, and W022 stays
  // for them until those modes get a runner too.
  if (!impl) return [];
  return workflowsForService(mod.workflows, svc);
}

export function hasStream(svc: ServiceNode | null): boolean {
  return Boolean(svc && svc.uses.some((use) => use.capability === 'stream' || use.capability.endsWith('.stream')));
}

export function hasQueue(svc: ServiceNode | null): boolean {
  return Boolean(svc && svc.uses.some((use) => use.capability === 'queue' || use.capability.endsWith('.queue')));
}

// An operation writes a fact and publishes an event in the same breath. On the
// sql driver the runtime wraps the body in a transaction and routes the publish
// through the outbox table, so the two commit or roll back together.
const STORE_WRITE_EFFECTS = new Set(['insert', 'set', 'update', 'updateWhere', 'incr', 'remove', 'del', 'takeIf']);

function outboxActive(svc: ServiceNode): boolean {
  return storageKind(svc) === 'sql' && hasQueue(svc);
}

function outboxOps(svc: ServiceNode): Set<string> {
  const out = new Set<string>();
  if (storageKind(svc) !== 'sql' || !hasQueue(svc)) return out;
  const store = storageUse(svc)?.alias;
  const queue = svc.uses.find((use) => use.capability === 'queue' || use.capability.endsWith('.queue'))?.alias;
  if (!store || !queue) return out;
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const effects = op.clauses.find((clause) => clause.kind === 'effects');
    if (!effects || effects.kind !== 'effects') continue;
    const names = effects.names;
    const writes = names.some((name) => name === store + '.insert' || name === store + '.update' || name === store + '.updateWhere' || name === store + '.incr' || name === store + '.remove' || name === store + '.set' || name === store + '.del' || name === store + '.takeIf');
    const publishes = names.some((name) => name === queue + '.publish');
    if (writes && publishes) out.add(op.name);
  }
  return out;
}

// A saga is a linear multi-step operation with compensation, executed by the
// runtime. Steps run in order; a failed step is retried, and on final failure
// the completed steps are compensated in reverse. Triggered by a job with
// 'saga: <name>'.
function sagaSource(svc: ServiceNode, impl: Record<string, string>): string {
  if (svc.sagas.length === 0) return '';
  const ownOps = svc.contract
    // A body map is keyed by operation name, so a lookup by contract name
    // must ask for an own key: impl['toString'] is the inherited function for
    // an operation with no impl/toString.mjs, and the old truthy check
    // bundled that function as source (arcod build threw "source.trim is not
    // a function").
    // A body may sit under impl/<service>/ (B147), so the lookup asks the same
    // helper the emitter uses for the body itself; a flat impl/<op> stays the
    // fallback. Own keys only: an operation named toString has a body when a
    // file exists, not because Object.prototype has one.
    .filter((op) => op.kind === 'op' && implBodyKeyFor(impl, svc.name, op.name) !== null)
    .map((op) => {
      const fn = 'impl' + op.name.charAt(0).toUpperCase() + op.name.slice(1);
      return '    ' + JSON.stringify(op.name) + ': ' + fn + ',';
    });
  const sagas = svc.sagas.map((saga) => {
    const steps = saga.steps.map((step) => [
      '      { name: ' + JSON.stringify(step.name) + ',',
      '        call: ' + JSON.stringify(step.call ?? '') + ',',
      '        compensate: ' + JSON.stringify(step.compensate ?? '') + ',',
      '        retry: ' + (step.retry ?? 0) + ' },',
    ].join('\n'));
    return [
      '  { name: ' + JSON.stringify(saga.name) + ', steps: [',
      steps.join('\n'),
      '  ] },',
    ].join('\n');
  });

  return [
    '',
    '// ---------- saga ----------',
    '',
    'const SAGAS = [',
    sagas.join('\n'),
    '];',
    '',
    'const OWN_OPS = {',
    ownOps.join('\n'),
    '};',
    '',
    'async function sagaInvoke(ref, input, io) {',
    "  if (ref.indexOf('.') >= 0) {",
    "    const parts = ref.split('.');",
    '    return await remoteCall(parts[0], parts[1], input);',
    '  }',
    '  const fn = OWN_OPS[ref];',
    "  if (!fn) throw new Error('saga: unknown own op ' + ref);",
    '  return await fn(input, io);',
    '}',
    '',
    // The failure hook (B149) is the saga's one observable end: it runs after
    // the compensations and is handed { step, error }. Its own failure is a
    // log, not a retry -- the saga is already terminal.
    'async function runSaga(name, input, io, failureOp) {',
    '  const saga = SAGAS.find((s) => s.name === name);',
    "  if (!saga) throw new Error('saga: unknown saga ' + name);",
    '  const completed = [];',
    '  for (const step of saga.steps) {',
    '    const attempts = (step.retry == null ? 0 : step.retry) + 1;',
    '    let ok = false;',
    '    let lastError = null;',
    '    for (let attempt = 0; attempt < attempts; attempt++) {',
    '      try {',
    '        const out = await sagaInvoke(step.call, input, io);',
    "        if (out && out.error) throw new Error('saga step ' + step.name + ' returned ' + out.error);",
    '        ok = true;',
    '        break;',
    '      } catch (error) {',
    '        lastError = error;',
    '      }',
    '    }',
    '    if (!ok) {',
    '      // Compensate the completed steps in reverse order. Compensation is',
    '      // the terminal state of a failed saga: the message is not retried.',
    '      for (let i = completed.length - 1; i >= 0; i--) {',
    '        const done = completed[i];',
    '        if (!done.compensate) continue;',
    '        try {',
    '          await sagaInvoke(done.compensate, input, io);',
    "          metricCapability('saga.compensate.' + done.name);",
    '        } catch (error) {',
    "          console.error('saga compensation failed:', done.compensate, error && error.message ? error.message : error);",
    '        }',
    '      }',
    "      metricCapability('saga.' + name + '.compensated');",
    "      const outcome = { status: 'compensated', step: step.name, error: String(lastError && lastError.message ? lastError.message : lastError) };",
    '      if (failureOp) {',
    '        const hook = OWN_OPS[failureOp];',
    '        if (!hook) {',
    "          console.error('saga failure hook has no body: ' + failureOp);",
    '        } else {',
    '          try {',
    '            await hook({ step: outcome.step, error: outcome.error }, io);',
    '          } catch (error) {',
    "            console.error('saga failure hook failed:', failureOp, error && error.message ? error.message : error);",
    '          }',
    '        }',
    '      }',
    '      return { result: outcome };',
    '    }',
    '    completed.push(step);',
    '  }',
    "  metricCapability('saga.' + name);",
    "  return { result: { status: 'completed' } };",
    '}',
    '',
  ].join('\n');
}

// Queue drivers and consumers are emitted only in impl mode: reference and
// scaffold handlers are self-contained and never touch the io adapter.
function queueSourceFor(svc: ServiceNode, impl?: Record<string, string>, workflows: WorkflowNode[] = []): string {
  if (!hasQueue(svc) || !impl) return '';
  const consumers = svc.contract
    .filter((op) => op.kind === 'job')
    .flatMap((op) => {
      const consume = op.clauses.find((clause) => clause.kind === 'consume');
      if (!consume || consume.kind !== 'consume') return [];
      const retry = op.clauses.find((clause) => clause.kind === 'retry');
      const sagaClause = op.clauses.find((clause) => clause.kind === 'saga');
      const isSaga = sagaClause && sagaClause.kind === 'saga';
      const failure = op.clauses.find((clause) => clause.kind === 'failure');
      if (!isSaga && implBodyKeyFor(impl, svc.name, op.name) === null) return [];
      return [{
        topic: consume.source.split('.').slice(1).join('.'),
        // A saga job names its failure hook here: runSaga takes it as the
        // fourth argument, so one saga driven by two jobs can report to two
        // different hooks (B149).
        handler: isSaga
          ? '(input, io) => runSaga(' + JSON.stringify(sagaClause.name) + ', input, io'
            + (failure && failure.kind === 'failure' ? ', ' + JSON.stringify(failure.op) : '')
            + ')'
          : 'impl' + op.name.charAt(0).toUpperCase() + op.name.slice(1),
        params: op.params.map((param) => param.name),
        retry: retry && retry.kind === 'retry' ? retry.value : 3,
        declaresResult: op.returns !== null,
      }];
    });
  for (const wf of workflows) {
    const trigger = wf.trigger;
    if (!trigger || trigger.kind !== 'event') continue;
    const only = trigger.args[0];
    if (!only || only.value.kind !== 'literal' || typeof only.value.value !== 'string') continue;
    consumers.push({
      topic: only.value.value,
      handler: '() => wfStart(' + JSON.stringify(wf.name) + ')',
      params: [],
      retry: 0,
      declaresResult: false,
    });
  }
  return sagaSource(svc, impl) + QUEUE_SOURCE + AMQP_SOURCE + KAFKA_SOURCE + '\n' + consumerSource(consumers);
}

// B271: jobs with `every:` or `cron:` become runtime-owned timers. The handler
// is the same impl function a consumer calls (or the saga runner); a body that
// has no impl function is not emitted here, as with queue consumers.
function scheduledJobsFor(svc: ServiceNode, impl?: Record<string, string>) {
  if (!impl) return [];
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const out: Array<{ name: string; handler: string; everyMs: number; cron: string | null }> = [];
  for (const op of svc.contract) {
    if (op.kind !== 'job') continue;
    const every = op.clauses.find((clause) => clause.kind === 'every');
    const cron = op.clauses.find((clause) => clause.kind === 'cron');
    if (!every && !cron) continue;
    const sagaClause = op.clauses.find((clause) => clause.kind === 'saga');
    const isSaga = Boolean(sagaClause && sagaClause.kind === 'saga');
    const failure = op.clauses.find((clause) => clause.kind === 'failure');
    if (!isSaga && implBodyKeyFor(impl, svc.name, op.name) === null) continue;
    const handler = isSaga
      ? '(input, io) => runSaga(' + JSON.stringify(sagaClause && sagaClause.kind === 'saga' ? sagaClause.name : '') + ', input, io'
        + (failure && failure.kind === 'failure' ? ', ' + JSON.stringify(failure.op) : '')
        + ')'
      : 'impl' + op.name.charAt(0).toUpperCase() + op.name.slice(1);
    const everyMs = every && every.kind === 'every' ? every.value * (units[every.unit] ?? 0) : 0;
    out.push({ name: op.name, handler, everyMs, cron: cron && cron.kind === 'cron' ? cron.value : null });
  }
  return out;
}

function dropRedis(template: string): string {
  const start = template.indexOf('// __REDIS_START__');
  const end = template.indexOf('// __REDIS_END__');
  if (start < 0 || end < start) return template;
  return template.slice(0, start) + template.slice(end + '// __REDIS_END__'.length);
}

function cryptoImportFor(svc: ServiceNode, withBodies: boolean, dialect: 'mysql' | 'postgres' = 'mysql'): string {
  const names = ['randomUUID'];
  // `hash` is a capability, not a property of a password body: a service that
  // declares `uses sig: hash` gets io.hash/io.verify whether or not any op
  // takes a password (issue #44).
  if (withBodies && (isGuarded(svc) || usesHashCapability(svc))) names.push('randomBytes', 'scryptSync', 'timingSafeEqual', 'createHash', 'createHmac');
  if (storageKind(svc) === 'sql') names.push('constants', 'createHash', 'createPublicKey', 'publicEncrypt');
  if (hasStream(svc)) names.push('createHash');
  // SCRAM-SHA-256 needs HMAC and PBKDF2; the client only travels with a
  // postgres build. It also compares the server signature with
  // timingSafeEqual on every handshake, whether or not the service hashes
  // passwords itself: the name is a property of the wire client, not of the
  // guarded bodies.
  if (dialect === 'postgres') names.push('createHash', 'createHmac', 'pbkdf2Sync', 'randomBytes', 'timingSafeEqual');
  if (svc.uses.some((use) => use.capability === 'identity' || use.capability.endsWith('.identity'))) {
    names.push('createPublicKey', 'verify');
  }
  if (svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'))) {
    names.push('createHash', 'createHmac');
  }
  // A vector service carries PgConnection, whose SCRAM handshake hashes the
  // password and compares the server signature; the names belong to the wire
  // client, not to a body, so they are added whether or not a body hashes.
  if (svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'))) {
    names.push('createHash', 'createHmac', 'pbkdf2Sync', 'randomBytes', 'timingSafeEqual');
  }
  return "import { " + [...new Set(names)].join(', ') + " } from 'node:crypto';";
}

// B390: the service image doubles as the pre-deploy migration runner: a
// `migrate` argument forces the changelog past CONFIG.migrateOnBoot and the
// replica flag, then exits before the server listens.
const MIGRATE_ONLY_WIRE = [
  "if (process.argv[2] === 'migrate' || process.env.ARCod_MIGRATE_ONLY === '1') {",
  '  CONFIG.migrateOnBoot = true;',
  '  delete process.env.ARCod_MIGRATE;',
  '  delete process.env.ARCOD_MIGRATE;',
  '  try {',
  "    for (const target of MIGRATE_STORES) await target.query('SELECT 1');",
  "    console.log('arcod migrate: ' + CONFIG.service + ' up to date');",
  '    process.exit(0);',
  '  } catch (error) {',
  "    console.error('arcod migrate failed:', error && error.message ? error.message : String(error));",
  '    process.exit(1);',
  '  }',
  '}',
  '',
].join('\n');

export function emitService(mod: ModuleNode, options: EmitOptions = {}): string {
  const svc = pickService(mod, options.service);
  if (!svc) throw new Error(options.service ? 'no service to emit: ' + options.service : 'no service to emit');
  const opNames = svc.contract.filter((op) => op.kind === 'op').map((op) => op.name);
  // The built-in template body covers exactly create/read and is spliced in
  // only in reference mode. Impl bodies come from the caller and the scaffold
  // emits TODO stubs, so neither mode needs a template.
  const reference = options.reference === true && !options.impl;
  // B53: the reference bodies are read from the declaration. A guarded service
  // keeps the built-in template: its bodies store a hashed envelope and a
  // generated CRUD body would silently drop the password check.
  const derived = reference && !isGuarded(svc) && !usesHashCapability(svc) ? referenceBodies(mod, svc) : null;
  const derivedMode = Boolean(derived && derived.gaps.length === 0);
  const templateMissing = opNames.filter((name) => !templateFor(name, isGuarded(svc)));
  if (reference && !derivedMode && (!opNames.includes('create') || !opNames.includes('read') || templateMissing.length > 0)) {
    const gaps = derived ? derived.gaps.map((gap) => gap.op + ' (' + gap.reason + ')').join('; ') : '';
    throw new Error(
      'emitter v0 cannot derive reference bodies from the contract' + (gaps ? ': ' + gaps : '') + '; got: ' + opNames.join(', '),
    );
  }
  // A derived body is an impl body: it runs through the io adapter exactly as
  // a hand-written one does, so both modes share one runtime and one check.
  const bodies = options.impl ?? (derivedMode ? derived!.bodies : undefined);

  // A split store (sql + redis kv alias) writes the message/TTL pair to the
  // alias, so its ttl — not the sql store's — is the one the cache honours.
  const kvAlias = redisKvAlias(mod, svc);
  const ttlMs = kvAlias ? useTtlMs(kvAlias) : storageTtlMs(svc);
  // The request-size ceiling comes from the operation that accepts a body:
  // create in the message examples, upload in the file service.
  const bodyOp = svc.contract.find((op) => op.name === 'create')
    ?? svc.contract.find((op) => op.kind === 'op' && op.params.some((param) => param.name === 'body'))
    ?? svc.contract.find((op) => op.kind === 'op');
  const limits = bodyLimits(mod, bodyOp!);
  const routes = svc.contract
    // A stream guard answers the handshake, not an http route (B210).
    .filter((op) => op.kind === 'op' && !op.streamGuard && !op.internal)
    .map((op) => {
      // The parse lives in the contract IR: matchRoute compares against the
      // uppercased request method, and check accepts "post /v1/x" (A070 looks
      // the method up case-insensitively). Emitting the written casing made
      // such a route answer 404 forever.
      const route = parseRoute(op);
      if (!route) throw new Error('op ' + op.name + ' has no route');
      return { method: route.method, path: route.path, op: op.name };
    });

  // An error may declare payload fields (error Conflict { fence: int }). The
  // response echoes the declared names only, so a body cannot smuggle extra
  // properties into the error document.
  const errorFields: Record<string, string[]> = {};
  for (const decl of mod.errors) {
    if (decl.fields.length > 0) errorFields[decl.name] = decl.fields.map((field) => field.name);
  }
  // B212: a module's own error carries its status in the declaration
  // (`error Locked status 423`); a built-in name keeps the table entry. An own
  // name without a status is still a 500, which check names as A129.
  const errorStatus: Record<string, number> = {};
  for (const decl of mod.errors) {
    if (decl.status !== null) errorStatus[decl.name] = decl.status;
  }
  const errors: Record<string, { status: number; message: string; fields: string[] }> = {};
  for (const op of svc.contract) {
    for (const clause of op.clauses) {
      if (clause.kind !== 'errors') continue;
      for (const name of clause.names) {
        const declared = errorStatus[name];
        const info = declared ? { status: declared, message: errorInfo(name).message } : errorInfo(name);
        errors[name] = { ...info, fields: errorFields[name] ?? [] };
      }
    }
  }

  const config = {
    service: svc.name,
    // migrations: manual — the operator (pre-deploy Job / arcod migrate) owns
    // DDL, so a new replica never races old ones during a rolling update.
    ...(svc.migrations === 'manual' ? { migrateOnBoot: false } : {}),
    module: mod.name + '@' + mod.version,
    port: options.port ?? 3000,
    ttlMs,
    instant: ttlMs,
    // The gone marker a one-step take leaves behind lives as long as the
    // record did. The scaffold handlers and the body facade read this name;
    // nothing defined it, so `io.takeIf` handed redis `PX undefined` and
    // answered 500 on the live store while the memory driver silently kept a
    // marker that never expired (B181).
    goneTtlMs: ttlMs,
    minBody: limits.min,
    maxBody: limits.max,
    concurrency: budgetConcurrency(svc),
    timeoutMs: 30000,
    // A service with no store still runs one: the generated facade picks the kv
    // driver (memory or redis) and /healthz pings it. Naming it null produced
    // {"null":"up"} in the probe of a mail-only service, which tells an
    // operator nothing about what was checked.
    store: storageKind(svc) ?? 'kv',
    consumedError: consumedErrorName(svc) ?? (errors.Gone ? 'Gone' : 'NotFound'),
    guards: options.guards ?? 'enforce',
  };

  const readOp = svc.contract.find((op) => op.name === 'read');
  const atomicRead = Boolean(readOp && svc.rules.some((rule) => rule.kind === 'atomic' && rule.name === readOp.name));

  const DEFAULT_SHUTDOWN = `for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}`;

  const externals = mod.services.filter((item) => item.external);
  const plugins = pluginBindings(mod, options.registry);
  const template = withHandlers(serviceTemplate(svc, options.dialect, Boolean(kvAlias)), reference && !derivedMode, svc, bodies, externals, mod, plugins, options.implLib)
    .replace(CRYPTO_IMPORT, () => cryptoImportFor(svc, reference || Boolean(bodies), options.dialect))
    .replace('const CONFIG = __CONFIG__;', () => ipv4FirstPreamble(mod) + 'const CONFIG = __CONFIG__;')
    .replace('__QUEUE_SOURCE__\n', () => {
      const workflows = serviceWorkflows(svc, mod, options.impl);
      const jobs = scheduledJobsFor(svc, options.impl);
      const cron = workflowCronSchedules(workflows);
      const implOps = options.impl
        ? svc.contract.filter((op) => op.kind === 'op' && implBodyKeyFor(options.impl!, svc.name, op.name) !== null).map((op) => op.name)
        : [];
      return queueSourceFor(svc, options.impl, workflows)
        + (outboxActive(svc) && options.impl ? outboxSource(options.dialect) + '\n' : '')
        + schedulerSource([...jobs, ...cron])
        + workflowSource(svc, workflows, implOps);
    })
    .replace('__QUEUE_WIRE__', () => {
      const workflows = serviceWorkflows(svc, mod, options.impl);
      const jobs = scheduledJobsFor(svc, options.impl);
      const cron = workflowCronSchedules(workflows);
      return (hasQueue(svc) && options.impl ? (outboxActive(svc) ? 'startOutboxDispatcher();\n' : '') + 'startConsumers();\n' : '')
        + (options.impl && jobs.length + cron.length > 0 ? 'startSchedulers();\n' : '')
        + (workflows.length > 0 ? 'startWorkflows();\n' : '');
    })
    .replace('__WORKFLOW_MANUAL__', () => {
      const workflows = serviceWorkflows(svc, mod, options.impl);
      return workflows.some((wf) => wf.trigger && wf.trigger.kind === 'manual')
        ? '    if (await workflowManual(req, res, url)) { finish(url.pathname, \'workflow\', res.statusCode, start, req); return; }\n'
        : '';
    })
    .replace('__MIGRATE_ONLY__', () => (storageKind(svc) === 'sql' ? MIGRATE_ONLY_WIRE : ''))
    .replace('__SHUTDOWN__', () => (outboxActive(svc) && options.impl ? OUTBOX_SHUTDOWN : hasQueue(svc) && options.impl ? QUEUE_SHUTDOWN : DEFAULT_SHUTDOWN))
    .replace('__SENTRY_SOURCE__', () => (sentryProviderBound(mod, options.registry) ? sentrySource({ release: mod.name + '@' + mod.version }) : ''))
    .replace('__SENTRY_CAPTURE__', () => (sentryProviderBound(mod, options.registry)
      ? "sentryCapture(err, { operation: opName, route: routeName, method: req.method, requestId: (requestCtx.getStore() || {}).id, actorId: (requestCtx.getStore() || {}).actor, path: String(req.url || '').split('?')[0], status: 500, handled: true });"
      : ''))
    .replace('__SENTRY_CAPTURE_IMPL__', () => (sentryProviderBound(mod, options.registry)
      ? "sentryCapture(error, { operation: opName, method: req.method, requestId: (requestCtx.getStore() || {}).id, actorId: (requestCtx.getStore() || {}).actor, path: String(req.url || '').split('?')[0], status: 500, handled: true });"
      : ''));
  const header = [
    '// Generated by arcod from ' + mod.name + '@' + mod.version + ' (' + svc.name + '). Do not edit.',
    '// Routes, limits, errors and rules come from the model.',
    options.impl
      ? '// Mode: impl. Operation bodies come from impl/ and are called through the io adapter.'
      : derivedMode
        ? '// Mode: reference implementation. Operation bodies are derived from the contract (' + opNames.join(', ') + ') and run through the io adapter.'
        : reference
          ? '// Mode: reference implementation. Operation bodies are built-in templates (' + opNames.map((name) => name + '=' + templateFor(name, isGuarded(svc))).join(', ') + '), not derived from the model.'
          : '// Mode: scaffold. Operation bodies are TODO; implement them according to the contract.',
    '',
  ].join('\n');

  // Same entity set as the migrations: a DTO the bodies never store has no
  // table and no store entry, so the schema and the runtime cannot disagree.
  const declaredRecords = mod.types.filter((decl) => decl.type.kind === 'record').map((decl) => decl.name);
  const entities = entitiesFromBodies(bodies, declaredRecords);
  const stores = storageKind(svc) === 'sql' ? sqlEntityStores(mod, svc, entities) : entityStores(mod, svc, entities);

  return header + template
    .replace('__CONFIG__', () => JSON.stringify(config, null, 2))
    .replace('__STORES__', () => JSON.stringify(stores, null, 2))
    .replace('__MIGRATIONS__', () => JSON.stringify(migrationPlan(mod, svc, { dialect: dialectNamed(options.dialect), entities }).migrations))
    .replace('__ROUTES__', () => JSON.stringify(routes, null, 2))
    .replace('__PAGES__', () => JSON.stringify(options.pages ?? []))
    .replace('__ERRORS__', () => JSON.stringify(errors, null, 2))
    .replace('__ATOMIC__', () => String(atomicRead))
    .replace('__STREAM_WIRE__', hasStream(svc)
      ? "server.on('upgrade', (req, socket, head) => wsUpgrade(req, socket, head));"
      : '')
    .replace('__PLUGIN_WIRE__', () => pluginWireSource(plugins));
}

function withHandlers(template: string, reference: boolean, svc: ServiceNode, impl: Record<string, string> | undefined, externals: ServiceNode[], mod: ModuleNode, plugins: PluginBinding[] = [], implLib?: string): string {
  const startMarker = '// __HANDLERS_START__';
  const endMarker = '// __HANDLERS_END__';
  const start = template.indexOf(startMarker);
  const end = template.indexOf(endMarker);
  if (start < 0 || end < 0) throw new Error('handler markers are missing in the service template');

  const before = template.slice(0, start);
  const body = template.slice(start + startMarker.length, end);
  const after = template.slice(end + endMarker.length);

  const hashing = isGuarded(svc);

  if (impl) {
    const handlers = implHandlers(svc, impl, hashing || usesHashCapability(svc), externals, mod, plugins, implLib);
    return before + handlers + after;
  }

  if (reference) {
    const handlers = hashing ? guardedHandlers(svc) : body;
    const names = svc.contract.filter((op) => op.kind === 'op').map((op) => op.name);
    const table = [
      'const HANDLERS = {',
      ...names.map((name) => {
        const fn = 'handle' + name.charAt(0).toUpperCase() + name.slice(1);
        const id = name === 'read' ? ', params.id' : '';
        return '  ' + name + ': (req, res, params) => ' + fn + '(req, res' + id + '),';
      }),
      '};',
      '',
    ].join('\n');
    return before + handlers + table + after;
  }
  return before + scaffoldHandlers(svc) + after;
}

// A guarded service is one that accepts a password and verifies it before
// revealing the payload. Reference mode ships this body; it is still a
// template, flagged by W018 in the same way as the plain one.
// The `hash` capability is served by the compiler itself under the `local`
// binding: scrypt with a per-call salt. check (A068) already allows it, so the
// runtime has to answer it too, guarded body or not.
export function usesHashCapability(svc: ServiceNode): boolean {
  return svc.uses.some((use) => use.capability === 'hash' || use.capability.endsWith('.hash'));
}

export function isGuarded(svc: ServiceNode): boolean {
  return svc.contract.some(
    (op) =>
      op.kind === 'op' &&
      op.params.some((param) => param.name === 'password' || namedType(param.type) === 'Password'),
  );
}

function namedType(type: TypeExpr): string | null {
  let current = type;
  while (current.kind === 'optional') current = current.inner;
  return current.kind === 'named' ? current.name : null;
}

function guardedHandlers(svc: ServiceNode): string {
  const names = svc.contract.filter((op) => op.kind === 'op').map((op) => op.name);
  const parts: string[] = [
    'function hashPassword(password) {',
    '  const salt = randomBytes(16);',
    '  const hash = scryptSync(password, salt, 32);',
    "  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');",
    '}',
    '',
    'function verifyPassword(password, stored) {',
    "  const parts = String(stored || '').split('$');",
    "  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;",
    "  const salt = Buffer.from(parts[1], 'hex');",
    "  const expected = Buffer.from(parts[2], 'hex');",
    '  if (salt.length === 0 || expected.length === 0) return false;',
    "  const actual = scryptSync(String(password || ''), salt, expected.length);",
    '  return actual.length === expected.length && timingSafeEqual(actual, expected);',
    '}',
    '',
  ];

  if (names.includes('create')) {
    parts.push(
      'async function handleCreate(req, res) {',
      '  let raw;',
      '  try {',
      '    raw = await readBody(req, CONFIG.maxBody + 4096);',
      '  } catch {',
      "    return sendError(res, 'Invalid');",
      '  }',
      '',
      '  let body = raw;',
      "  let password = '';",
      "  if (isJsonBody(req)) {",
      '    try {',
      "      const parsed = JSON.parse(raw || '{}');",
      "      body = typeof parsed.body === 'string' ? parsed.body : '';",
      "      password = typeof parsed.password === 'string' ? parsed.password : '';",
      '    } catch {',
      "      return sendError(res, 'Invalid');",
      '    }',
      '  }',
      '',
      "  const size = Buffer.byteLength(body, 'utf8');",
      '  if (size < CONFIG.minBody || size > CONFIG.maxBody) {',
      "    return sendError(res, 'Invalid');",
      '  }',
      '',
      '  const record = JSON.stringify({ b: body, h: password ? hashPassword(password) : null });',
      '  const id = randomUUID();',
      "  await store.set('msg:' + id, record, CONFIG.instant);",
      "  send(res, 201, JSON.stringify({ id }), 'application/json');",
      '}',
      '',
    );
  }

  if (names.includes('read')) {
    parts.push(
      'async function handleRead(req, res, id) {',
      '  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {',
      "    return sendError(res, 'NotFound');",
      '  }',
      '',
      "  const key = 'msg:' + id;",
      '  const stored = await store.get(key);',
      '  if (stored == null) {',
      "    const consumed = await store.exists('gone:' + id);",
      "    return sendError(res, consumed ? CONFIG.consumedError : 'NotFound');",
      '  }',
      '',
      '  let record;',
      "  try { record = JSON.parse(stored); } catch { record = { b: stored, h: null }; }",
      "  if (typeof record.b !== 'string') record = { b: stored, h: null };",
      '',
      '  if (record.h) {',
      "    const url = new URL(req.url || '/', 'http://localhost');",
      "    const provided = url.searchParams.get('password') || String(req.headers['x-password'] || '');",
      "    if (!verifyPassword(provided, record.h)) return sendError(res, 'WrongPassword');",
      '  }',
      '',
      "  const taken = await store.takeIf(key, 'gone:' + id, CONFIG.instant, stored);",
      "  if (!taken) return sendError(res, CONFIG.consumedError);",
      "  send(res, 200, record.b, 'text/plain; charset=utf-8');",
      '}',
      '',
    );
  }

  return parts.join('\n');
}

// Entity methods for the sql driver: records live in typed tables, so the io
// surface delegates to the store's typed operations. Unique is the table's
// UNIQUE KEY (a duplicate is the declared Conflict), find is pushed into SQL.
// Entity methods for the kv driver: a record lives at `msg:` + meta.prefix +
// id — one namespace with io.load/io.save and with the Go and Python kits
// (B214: a row written by Node used to land at the bare `item:<id>` and was
// invisible to them). count/find/aggregate scan that prefix and filter in memory. The scan applies
// declared defaults first: a row that predates a field must match `where` on
// that field and count in a sum, exactly as fetch and find present it.
function kvEntityIoLines(): string[] {
  return [
    '    async incr(entity, id, field, by) {',
    "      metricCapability('store.incr');",
    '      const meta = requestEntity(entity);',
    '      const column = meta.columns.find((item) => item.name === field);',
    "      if (!column) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': unknown field ' + JSON.stringify(field) });",
    "      if (!['int', 'float', 'number', 'decimal'].includes(column.base)) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': ' + field + ' is not numeric' });",
    '      const step = by == null ? 1 : Number(by);',
    "      if (!Number.isFinite(step)) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': step must be a number' });",
    "      const answer = await store.counter('msg:' + meta.prefix + String(id), field, step);",
    "      if (answer.state === 'missing') throw new ArcodError('NotFound');",
    "      if (answer.state === 'bad') throw new ArcodError('Invalid', { message: 'incr ' + entity + ': ' + field + ' is not a number' });",
    '      return answer.value;',
    '    },',
    '    async count(entity, query) {',
    '      metricCapability("store.count");',
    '      const meta = requestEntity(entity);',
    '      const opts = query || {};',
    '      if (opts.where) checkWhereFields(meta, opts.where);',
    '      const rows = await store.scan("msg:" + meta.prefix);',
    '      let items = rows.map((row) => withDefaults(meta, recordOf(row.value)));',
    '      if (opts.where) items = items.filter((item) => matchesWhere(item, opts.where, meta.columns));',
    '      return items.length;',
    '    },',
    '    async aggregate(entity, query) {',
    '      metricCapability("store.aggregate");',
    '      const meta = requestEntity(entity);',
    '      const opts = query || {};',
    '      if (opts.where) checkWhereFields(meta, opts.where);',
    '      const field = String(opts.field || "");',
    '      const op = String(opts.op || "");',
    '      if (op !== "sum" && op !== "avg" && op !== "min" && op !== "max") {',
    '        throw new ArcodError("Invalid", { message: "aggregate: unknown op \\"" + op + "\\"; use sum, avg, min or max" });',
    '      }',
    '      const column = meta.columns.find((item) => item.name === field);',
    '      if (!column) {',
    '        throw new ArcodError("Invalid", { message: "aggregate: unknown field \\"" + field + "\\"" });',
    '      }',
    '      if (!["int", "float", "number", "decimal"].includes(column.base)) {',
    '        throw new ArcodError("Invalid", { message: "aggregate: field " + JSON.stringify(field) + " is not numeric" });',
    '      }',
    '      const rows = await store.scan("msg:" + meta.prefix);',
    '      let items = rows.map((row) => withDefaults(meta, recordOf(row.value)));',
    '      if (opts.where) items = items.filter((item) => matchesWhere(item, opts.where));',
    '      let total = 0; let seen = 0; let best = null;',
    '      for (const item of items) {',
    '        const raw = item && typeof item === "object" ? item[field] : null;',
    '        if (raw == null) continue;',
    '        const number = Number(raw);',
    '        if (!Number.isFinite(number)) throw new ArcodError("Invalid", { message: "aggregate: field \\"" + field + "\\" is not numeric" });',
    '        seen += 1; total += number;',
    '        if (best == null || (op === "min" ? number < best : op === "max" ? number > best : false)) best = number;',
    '      }',
    '      if (op === "sum") return total;',
    '      if (seen === 0) return null;',
    '      if (op === "avg") return total / seen;',
    '      return best;',
    '    },',
    '    async fetch(entity, id) {',
    '      metricCapability("store.fetch");',
    '      const meta = requestEntity(entity);',
    "      const raw = await store.get('msg:' + meta.prefix + String(id));",
    '      return raw == null ? null : fillDeclared(meta, withDefaults(meta, recordOf(raw)));',
    '    },',
    '    async insert(entity, record) {',
    '      metricCapability("store.insert");',
    '      const meta = requestEntity(entity);',
    "      if (record == null || typeof record !== \"object\" || Array.isArray(record)) throw new ArcodError('Invalid', { message: 'insert ' + entity + ': the record must be an object' });",
    '      const value = withDefaults(meta, record);',
    "      if (value.id == null || value.id === '') throw new ArcodError('Invalid', { message: 'insert ' + entity + ': missing id' });",
    '      checkRecordFields(meta, value, "insert " + entity);',
    "      const key = 'msg:' + meta.prefix + String(value.id);",
    "      if (await store.exists(key)) throw new ArcodError('Conflict');",
    '      const claimed = [];',
    '      for (const group of meta.uniqueGroups) {',
    '        const values = group.map((field) => value[field]);',
    '        if (values.some((item) => item == null)) continue;',
    "        const claim = uniqueKey(entity, group.join(','), values);",
    '        if (!(await store.claim(claim, CONFIG.ttlMs))) {',
    '          for (const item of claimed) await store.del(item);',
    "          throw new ArcodError('Conflict');",
    '        }',
    '        claimed.push(claim);',
    '      }',
    '      await store.set(key, JSON.stringify({ b: value, h: null }), CONFIG.ttlMs);',
    '      return value;',
    '    },',
    '    async update(entity, id, patch, guard) {',
    '      metricCapability("store.update");',
    '      const meta = requestEntity(entity);',
    '      checkRecordFields(meta, patch, "update " + entity);',
    '      checkUpdateKey(entity, id, patch);',
    '      const expected = updateGuard(entity, guard);',
    '      if (expected) checkWhereFields(meta, expected);',
    '      const key = "msg:" + meta.prefix + String(id);',
    '      const write = async () => {',
    '        const raw = await store.get(key);',
    "        if (raw == null) throw new ArcodError('NotFound');",
    '        const current = recordOf(raw);',
    '        const base = current && typeof current === "object" ? current : {};',
    '        if (expected && !matchesWhere(withDefaults(meta, base), expected)) {',
    "          throw new ArcodError('Conflict', { message: 'update ' + entity + ': the record changed' });",
    '        }',
    '        const value = Object.assign({}, base, patch || {});',
    '        if (value.id == null) value.id = id;',
    '        const claimed = [];',
    '        const released = [];',
    '        for (const group of meta.uniqueGroups) {',
    '          const before = group.map((field) => base[field]);',
    '          const after = group.map((field) => value[field]);',
    '          if (JSON.stringify(before) === JSON.stringify(after)) continue;',
    '          // Giving a value up is its own step. A clear to NULL must release the',
    '          // claim even though NULL itself is never claimed: skipping the group',
    '          // before the release kept the old value held forever, so the row no',
    '          // longer carried it and nobody could take it.',
    '          if (before.every((item) => item != null)) released.push(uniqueKey(entity, group.join(','), before));',
    '          if (after.some((item) => item == null)) continue;',
    "          const claim = uniqueKey(entity, group.join(','), after);",
    '          if (!(await store.claim(claim, CONFIG.ttlMs))) {',
    '            for (const item of claimed) await store.del(item);',
    "            throw new ArcodError('Conflict');",
    '          }',
    '          claimed.push(claim);',
    '        }',
    '        await store.set(key, JSON.stringify({ b: value, h: null }), CONFIG.ttlMs);',
    '        for (const item of released) await store.del(item);',
    '        return fillDeclared(meta, value);',
    '      };',
    '      if (!expected) return write();',
    '      const lockKey = "lock:" + meta.prefix + id;',
    '      const token = randomUUID();',
    '      await lease(store, lockKey, token, "update " + entity);',
    '      try {',
    '        return await write();',
    '      } finally {',
    '        await store.unlock(lockKey, token);',
    '      }',
    '    },',
    // B23: the read-modify-write a body could not make atomic on kv. The
    // record is locked for the duration, the condition is re-read under the
    // lock, and a caller that no longer matches answers updated: 0 — so two
    // racing patches see one winner, and { inc } never loses a step.
    '    async updateWhere(entity, where, patch) {',
    '      metricCapability("store.updateWhere");',
    '      const meta = requestEntity(entity);',
    "      if (where == null || typeof where !== 'object' || Array.isArray(where)) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': where must be an object' });",
    "      if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': patch must be an object' });",
    '      checkWhereFields(meta, where);',
    '      checkUpdateKey(entity, null, patch);',
    '      const changes = patchChanges(meta, entity, patch);',
    '      const rows = await store.scan("msg:" + meta.prefix);',
    '      let updated = 0;',
    '      let record = null;',
    '      const deadline = Date.now() + 10000;',
    '      for (const row of rows) {',
    '        const id = row.key.slice(("msg:" + meta.prefix).length);',
    '        if (!matchesWhere(withDefaults(meta, recordOf(row.value)), where)) continue;',
    '        const lockKey = "lock:" + meta.prefix + id;',
    '        const token = randomUUID();',
    '        while (!(await store.lock(lockKey, token, 5000))) {',
    "          if (Date.now() >= deadline) throw new ArcodError('Conflict', { message: 'updateWhere ' + entity + ': the record stayed locked' });",
    '          await new Promise((resolve) => setTimeout(resolve, 2));',
    '        }',
    '        try {',
    '          const raw = await store.get("msg:" + meta.prefix + String(id));',
    '          if (raw == null) continue;',
    '          const base = withDefaults(meta, recordOf(raw));',
    '          if (!matchesWhere(base, where)) continue;',
    '          const value = applyChanges(base, changes);',
    '          if (value.id == null) value.id = id;',
    '          checkRecordFields(meta, value, "updateWhere " + entity);',
    '          const claimed = [];',
    '          const released = [];',
    '          for (const group of meta.uniqueGroups) {',
    '            const before = group.map((field) => base[field]);',
    '            const after = group.map((field) => value[field]);',
    '            if (JSON.stringify(before) === JSON.stringify(after)) continue;',
    '            if (before.every((item) => item != null)) released.push(uniqueKey(entity, group.join(","), before));',
    '            if (after.some((item) => item == null)) continue;',
    '            const claim = uniqueKey(entity, group.join(","), after);',
    '            if (!(await store.claim(claim, CONFIG.ttlMs))) {',
    '              for (const item of claimed) await store.del(item);',
    "              throw new ArcodError('Conflict');",
    '            }',
    '            claimed.push(claim);',
    '          }',
    '          await store.set("msg:" + meta.prefix + String(id), JSON.stringify({ b: value, h: null }), CONFIG.ttlMs);',
    '          for (const item of released) await store.del(item);',
    '          updated += 1;',
    '          record = fillDeclared(meta, value);',
    '        } finally {',
    '          await store.unlock(lockKey, token);',
    '        }',
    '      }',
    '      return { updated, record };',
    '    },',
    '    async remove(entity, id) {',
    '      metricCapability("store.remove");',
    '      const meta = requestEntity(entity);',
    '      const key = "msg:" + meta.prefix + String(id);',
    '      const raw = await store.get(key);',
    '      if (raw == null) return false;',
    '      const current = recordOf(raw);',
    '      await store.del(key);',
    '      for (const group of meta.uniqueGroups) {',
    '        const values = group.map((field) => current && current[field]);',
    '        if (values.some((item) => item == null)) continue;',
    "        await store.del(uniqueKey(entity, group.join(','), values));",
    '      }',
    '      return true;',
    '    },',
    '    async find(entity, query) {',
    '      metricCapability("store.find");',
    '      const meta = requestEntity(entity);',
    '      const opts = query || {};',
    '      if (opts.where) checkWhereFields(meta, opts.where);',
    '      const requested = Number(opts.limit);',
    '      const limit = Number.isFinite(requested) && requested > 0 ? Math.min(500, Math.floor(requested)) : 50;',
    '      const order = parseOrder(opts.order);',
    '      checkOrderFields(meta, order);',
    '      // B276: a kv scan has no distance index, so near is refused by name.',
    '      if (opts.near != null) throw new ArcodError("Invalid", { message: "near: a kv store scans everything; bind postgres with pgvector to order by distance" });',
    '      const rows = await store.scan("msg:" + meta.prefix);',
    '      let items = rows.map((row) => ({ id: row.key.slice(("msg:" + meta.prefix).length), value: withDefaults(meta, recordOf(row.value)) }));',
    '      if (opts.where) items = items.filter((item) => matchesWhere(item.value, opts.where, meta.columns));',
    '      items.sort((left, right) => {',
    '        for (const rule of order) {',
    '          const a = left.value && typeof left.value === "object" ? sortValue(left.value[rule.field]) : null;',
    '          const b = right.value && typeof right.value === "object" ? sortValue(right.value[rule.field]) : null;',
    '          const diff = compareValues(a, b);',
    '          if (diff !== 0) return diff * rule.dir;',
    '        }',
    '        return compareValues(left.id, right.id);',
    '      });',
    '      if (opts.cursor) {',
    '        const at = decodeCursor(opts.cursor);',
    '        // A cursor from another order (or a corrupt one) used to vanish',
    '        // as if it were none: the page started over and a client that',
    '        // follows next looped forever. The shape is checked here too.',
    '        if (!at || !Array.isArray(at.v) || at.v.length !== order.length) {',
    "          throw new ArcodError('Invalid', {",
    "            message: 'cursor: not a page of this order (expected ' + order.length + ' sort value' + (order.length === 1 ? '' : 's') + '); ask for the first page with this order',",
    '          });',
    '        }',
    '        if (at.s && at.s !== "kv") {',
    "          throw new ArcodError('Invalid', { message: 'cursor: issued by the ' + at.s + ' store; ask for the first page here' });",
    '        }',
    '        const after = (item) => {',
    '          for (let index = 0; index < order.length; index++) {',
    '            const rule = order[index];',
    '            const value = item.value && typeof item.value === "object" ? sortValue(item.value[rule.field]) : null;',
    '            const diff = compareValues(value, at.v[index]);',
    '            if (diff !== 0) return diff * rule.dir;',
    '          }',
    '          return compareValues(item.id, at.id);',
    '        };',
    '        items = items.filter((item) => after(item) > 0);',
    '      }',
    '      const page = items.slice(0, limit);',
    '      const tail = page[page.length - 1];',
    '      const next = items.length > limit && tail',
    '        ? encodeCursor(order.map((rule) => (tail.value && typeof tail.value === "object" ? sortValue(tail.value[rule.field]) : null)), tail.id, "kv")',
    '        : null;',
    '      return {',
    '        items: page.map((item) => (item.value && typeof item.value === "object" && !Array.isArray(item.value) ? fillDeclared(meta, withDefaults(meta, Object.assign({ id: item.id }, item.value))) : item.value)),',
    '        next,',
    '      };',
    '    },',
  ];
}
function sqlEntityIoLines(): string[] {
  return [
    '    async incr(entity, id, field, by) {',
    "      metricCapability('store.incr');",
    '      const meta = requestEntity(entity);',
    '      const column = meta.columns.find((item) => item.name === field);',
    "      if (!column) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': unknown field ' + JSON.stringify(field) });",
    "      if (!['int', 'float', 'number', 'decimal'].includes(column.base)) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': ' + field + ' is not numeric' });",
    '      const step = by == null ? 1 : Number(by);',
    "      if (!Number.isFinite(step)) throw new ArcodError('Invalid', { message: 'incr ' + entity + ': step must be a number' });",
    '      return await store.entityIncr(meta.table, meta.columns, id, field, step);',
    '    },',
    '    async fetch(entity, id) {',
    '      metricCapability("store.fetch");',
    '      const meta = requestEntity(entity);',
    '      const found = await store.entityFetch(meta.table, meta.columns, id);',
    '      return found == null ? null : fillDeclared(meta, withDefaults(meta, found));',
    '    },',
    '    async insert(entity, record) {',
    '      metricCapability("store.insert");',
    '      const meta = requestEntity(entity);',
    "      if (record == null || typeof record !== \"object\" || Array.isArray(record)) throw new ArcodError('Invalid', { message: 'insert ' + entity + ': the record must be an object' });",
    '      const value = withDefaults(meta, record);',
    "      if (value.id == null || value.id === '') throw new ArcodError('Invalid', { message: 'insert ' + entity + ': missing id' });",
    '      checkRecordFields(meta, value, "insert " + entity);',
    '      await store.entityInsert(meta.table, meta.columns, value, meta.uniqueGroups);',
    '      return value;',
    '    },',
    '    async update(entity, id, patch, guard) {',
    '      metricCapability("store.update");',
    '      const meta = requestEntity(entity);',
    '      checkRecordFields(meta, patch, "update " + entity);',
    '      checkUpdateKey(entity, id, patch);',
    '      const expected = updateGuard(entity, guard);',
    '      if (expected == null) return fillDeclared(meta, await store.entityUpdate(meta.table, meta.columns, id, patch, meta.uniqueGroups));',
    '      checkWhereFields(meta, expected);',
    '      const lockKey = "lock:" + meta.table + ":" + id;',
    '      const token = randomUUID();',
    '      await lease(store, lockKey, token, "update " + entity);',
    '      try {',
    '        const fresh = await store.entityFetch(meta.table, meta.columns, id);',
    "        if (fresh == null) throw new ArcodError('NotFound');",
    '        if (!matchesWhere(withDefaults(meta, fresh), expected)) {',
    "          throw new ArcodError('Conflict', { message: 'update ' + entity + ': the record changed' });",
    '        }',
    '        return fillDeclared(meta, await store.entityUpdate(meta.table, meta.columns, id, patch, meta.uniqueGroups));',
    '      } finally {',
    '        await store.unlock(lockKey, token);',
    '      }',
    '    },',
    // B23.2: the same primitive on sql. The rows come from entityFind, each
    // one is re-read and re-matched under its lease, and the write is
    // entityUpdate, so the unique claims stay the store's business.
    '    async updateWhere(entity, where, patch) {',
    '      metricCapability("store.updateWhere");',
    '      const meta = requestEntity(entity);',
    "      if (where == null || typeof where !== 'object' || Array.isArray(where)) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': where must be an object' });",
    "      if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw new ArcodError('Invalid', { message: 'updateWhere ' + entity + ': patch must be an object' });",
    '      checkWhereFields(meta, where);',
    '      checkUpdateKey(entity, null, patch);',
    '      const changes = patchChanges(meta, entity, patch);',
    '      const page = await store.entityFind(meta.table, meta.columns, { where: where, limit: 500 });',
    '      let updated = 0;',
    '      let record = null;',
    '      const deadline = Date.now() + 10000;',
    '      for (const row of page.items) {',
    '        if (row == null || row.id == null) continue;',
    '        const id = String(row.id);',
    '        const lockKey = "lock:" + meta.table + ":" + id;',
    '        const token = randomUUID();',
    '        while (!(await store.lock(lockKey, token, 5000))) {',
    "          if (Date.now() >= deadline) throw new ArcodError('Conflict', { message: 'updateWhere ' + entity + ': the record stayed locked' });",
    '          await new Promise((resolve) => setTimeout(resolve, 2));',
    '        }',
    '        try {',
    '          const fresh = await store.entityFetch(meta.table, meta.columns, id);',
    '          if (fresh == null) continue;',
    '          const base = withDefaults(meta, fresh);',
    '          if (!matchesWhere(base, where)) continue;',
    '          const value = applyChanges(base, changes);',
    '          checkRecordFields(meta, value, "updateWhere " + entity);',
    '          await store.entityUpdate(meta.table, meta.columns, id, value, meta.uniqueGroups);',
    '          updated += 1;',
    '          record = fillDeclared(meta, value);',
    '        } finally {',
    '          await store.unlock(lockKey, token);',
    '        }',
    '      }',
    '      return { updated, record };',
    '    },',
    '    async remove(entity, id) {',
    '      metricCapability("store.remove");',
    '      const meta = requestEntity(entity);',
    '      const removed = await store.entityRemove(meta.table, meta.columns, id, meta.uniqueGroups);',
    '      return removed > 0;',
    '    },',
    '    async find(entity, query) {',
    '      metricCapability("store.find");',
    '      const meta = requestEntity(entity);',
    '      if (query && query.where) checkWhereFields(meta, query.where);',
    '      const page = await store.entityFind(meta.table, meta.columns, query);',
    '      return { items: page.items.map((item) => fillDeclared(meta, withDefaults(meta, item))), next: page.next };',
    '    },',
    '    async count(entity, query) {',
    '      metricCapability("store.count");',
    '      const meta = requestEntity(entity);',
    '      if (query && query.where) checkWhereFields(meta, query.where);',
    '      return await store.entityCount(meta.table, meta.columns, query);',
    '    },',
    '    async aggregate(entity, query) {',
    '      metricCapability("store.aggregate");',
    '      const meta = requestEntity(entity);',
    '      if (query && query.where) checkWhereFields(meta, query.where);',
    '      return await store.entityAggregate(meta.table, meta.columns, query);',
    '    },',
  ];
}

// B394: compile the pre:/post: clauses of the operations this emitter serves
// into async predicate functions. A predicate A150 rejects is skipped here;
// check already refused the spec, so an emitter called without check still
// builds.
function guardTables(svc: ServiceNode, ops: OpNode[]): string {
  const pre: Record<string, string[]> = {};
  const post: Record<string, string[]> = {};
  for (const op of ops) {
    for (const clause of op.clauses) {
      if (clause.kind !== 'pre' && clause.kind !== 'post') continue;
      const compiled = compileGuard(clause.expr, guardContext(svc, op, clause.kind === 'post'));
      if (!compiled.ok) continue;
      const table = clause.kind === 'pre' ? pre : post;
      if (!Object.hasOwn(table, op.name)) table[op.name] = [];
      table[op.name].push('(' + compiled.code + ')');
    }
  }
  const lines: string[] = ['const PRE_GUARDS = {'];
  for (const name of Object.keys(pre)) {
    lines.push('  ' + JSON.stringify(name) + ': async function(io, input) { return (' + pre[name].join(' && ') + '); },');
  }
  lines.push('};', 'const POST_GUARDS = {');
  for (const name of Object.keys(post)) {
    lines.push('  ' + JSON.stringify(name) + ': async function(io, input, result) { return (' + post[name].join(' && ') + '); },');
  }
  lines.push('};', '');
  return lines.join('\n');
}

function implHandlers(
  svc: ServiceNode,
  impl: Record<string, string>,
  guarded: boolean,
  externals: ServiceNode[],
  mod: ModuleNode,
  plugins: PluginBinding[],
  implLib?: string,
): string {
  // A body filed under impl/<service>/ answers that service alone, so two
  // services may each own an operation named stats (B147); the flat
  // impl/<op>.mjs stays the fallback a one-service module uses.
  const bodies = svc.contract.filter((op) => implBodyKeyFor(impl, svc.name, op.name) !== null);
  const ops = bodies.filter((op) => op.kind === 'op');
  const names = bodies.map((op) => op.name);
  const parts: string[] = [];

  // Constrained scalars (email/url/enum) are checked at the boundary, before
  // the body runs: a client mistake is a 400 with the field named, never a
  // TypeError deep inside an operation that turns into a 500.
  const constraints: Record<string, Record<string, { format?: string; enum?: string[]; min?: number; max?: number }>> = {};
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const table = constraintTable(mod, op.params);
    if (Object.keys(table).length > 0) constraints[op.name] = table;
  }
  // A URL carries no types: '?limit=3&done=true' and a ':id' capture reached
  // the body as strings, while the same parameter in a JSON body arrived typed,
  // and OpenAPI published the declared type either way. The boundary maps the
  // URL form back to the declared scalar, so one contract has one shape
  // regardless of where the parameter travelled.
  const inputKinds: Record<string, Record<string, string>> = {};
  // A required parameter is judged by presence, not by value: '?q=' sent an
  // empty string and the contract promised a string, so only an absent name is
  // Invalid. A '?param' is not in this table and stays a legitimate null.
  const requiredInputs: Record<string, string[]> = {};
  // A parameter that declares a default is not required, but it still cannot be
  // null: an explicit null is a value the contract does not admit (B171). The
  // strict list is every non-'?' parameter; the required list is the subset the
  // request must actually carry.
  const strictInputs: Record<string, string[]> = {};
  // The literal a declared default fills an omitted parameter with. Computing
  // it once here is why the three runtimes cannot drift: each one reads the same
  // resolved value (src/migrate.ts defaultValue), not the expression again.
  const defaultInputs: Record<string, Record<string, DefaultValue>> = {};
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const table = contractInputKinds(mod, op);
    if (Object.keys(table).length > 0) inputKinds[op.name] = table;
    const required = requiredParams(op);
    if (required.length > 0) requiredInputs[op.name] = required;
    const strict = strictParams(op);
    if (strict.length > 0) strictInputs[op.name] = strict;
    const defaults: Record<string, DefaultValue> = {};
    for (const [name, item] of Object.entries(paramDefaults(mod, op))) defaults[name] = item.value;
    if (Object.keys(defaults).length > 0) defaultInputs[op.name] = defaults;
  }
  parts.push(
    'const CONSTRAINTS = ' + JSON.stringify(constraints, null, 2) + ';',
    '',
    'const INPUT_KINDS = ' + JSON.stringify(inputKinds, null, 2) + ';',
    '',
    'const REQUIRED = ' + JSON.stringify(requiredInputs, null, 2) + ';',
    '',
    'const STRICT = ' + JSON.stringify(strictInputs, null, 2) + ';',
    '',
    'const DEFAULTS = ' + JSON.stringify(defaultInputs, null, 2) + ';',
    '',
    'function coerceUrl(op, input, fromUrl) {',
    '  const spec = INPUT_KINDS[op];',
    '  if (!spec) return null;',
    '  for (const name of Object.keys(spec)) {',
    '    if (!fromUrl.has(name)) continue;',
    '    const raw = input[name];',
    '    if (raw === null || raw === undefined) continue;',
    '    if (spec[name] === "bool") {',
    '      if (raw === "true") { input[name] = true; continue; }',
    '      if (raw === "false") { input[name] = false; continue; }',
    '      return name + " must be true or false";',
    '    }',
    '    const text = String(raw).trim();',
    '    const number = typeof raw === "number" ? raw : (text === "" ? NaN : Number(text));',
    '    if (spec[name] === "int") {',
    '      if (!Number.isInteger(number)) return name + " must be an integer";',
    '    } else if (!Number.isFinite(number)) return name + " must be a number";',
    '    input[name] = number;',
    '  }',
    '  return null;',
    '}',
    '',
    "function validateInput(op, input, fromBody) {",
    "  // The body is typed by JSON itself: 3 is a number, '3' is a string. The",
    "  // URL form is text and is coerced above; the body is only checked, so a",
    "  // string a client meant as a number is refused here instead of being",
    "  // stored as one (sql read 'false' as TRUE). A typed parameter never",
    "  // reaches the store's own message: a fraction is refused here too.",
    "  const kinds = INPUT_KINDS[op];",
    "  if (kinds && fromBody) {",
    "    for (const name of Object.keys(kinds)) {",
    "      if (!fromBody.has(name)) continue;",
    "      const value = input[name];",
    "      if (value === null || value === undefined) continue;",
    "      if (kinds[name] === 'bool') {",
    "        if (typeof value !== 'boolean') return name + ' must be a boolean';",
    "        continue;",
    "      }",
    "      if (kinds[name] === 'int') {",
    "        if (typeof value !== 'number' || !Number.isInteger(value)) return name + ' must be an integer';",
    "        continue;",
    "      }",
    "      if (typeof value !== 'number' || !Number.isFinite(value)) return name + ' must be a number';",
    "    }",
    "  }",
    '  const spec = CONSTRAINTS[op];',
    '  if (!spec) return null;',
    '  for (const name of Object.keys(spec)) {',
    '    const rule = spec[name];',
    '    const value = input[name];',
    '    if (value === null || value === undefined) continue;',
    '    if (rule.enum) {',
    '      if (!rule.enum.includes(String(value))) return name + " must be one of " + rule.enum.join(", ");',
    '      continue;',
    '    }',
    '    if (rule.min !== undefined || rule.max !== undefined) {',
    '      const number = typeof value === "number" ? value : Number(value);',
    '      if (rule.integer && !Number.isInteger(number)) return name + " must be an integer";',
    '      if (!rule.integer && !Number.isFinite(number)) return name + " must be a number";',
    '      if (rule.min !== undefined && number < rule.min) return name + " must be >= " + rule.min;',
    '      if (rule.max !== undefined && number > rule.max) return name + " must be <= " + rule.max;',
    '      continue;',
    '    }',
    '    if (rule.minLength !== undefined || rule.maxLength !== undefined) {',
    '      const length = typeof value === "string" ? (rule.unit === "bytes" ? Buffer.byteLength(value, "utf8") : [...value].length) : -1;',
    '      const unit = rule.unit === "bytes" ? "bytes" : "characters";',
    '      if (length < 0) return name + " must be a string";',
    '      if (rule.minLength !== undefined && length < rule.minLength) return name + " must be at least " + rule.minLength + " " + unit;',
    '      if (rule.maxLength !== undefined && length > rule.maxLength) return name + " must be at most " + rule.maxLength + " " + unit;',
    '    }',
    '    if (rule.format === "email" && (typeof value !== "string" || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value))) return name + " must be an email";',
    '    if (rule.format === "uri" && (typeof value !== "string" || !/^[a-z][a-z0-9+.-]*:\\/\\/[^\\s]+$/i.test(value))) return name + " must be a url";',
    '    if (rule.format === "geometry") {',
    '      const problem = geometryProblem(value);',
    '      if (problem) return name + " is not a geometry: " + problem;',
    '    }',
    '  }',
    '  return null;',
    '}',
    '',
  );

  if (implLib) {
    // One copy for every body: a helper declared here is a top-level function
    // the bodies call, and the shared namespace is what A093 guards.
    parts.push('// impl/lib.mjs');
    parts.push(implLib.trim().replace(/^export\s+/gm, ''));
    parts.push('');
  }

  for (const name of names) {
    const key = implBodyKeyFor(impl, svc.name, name);
    const source = key === null ? undefined : implBodyFor(impl, svc.name, name);
    if (!source || key === null) continue;
    const fn = 'impl' + name.charAt(0).toUpperCase() + name.slice(1);
    // The declared name need not be the identifier: `delete` is not one in
    // JavaScript, so a generated body spells it delete_ and is still the body
    // of the delete operation. The first declaration is renamed, not matched
    // by name.
    const renamed = source
      .trim()
      .replace(/export\s+async\s+function\s+[A-Za-z_$][\w$]*\s*\(/, 'async function ' + fn + '(')
      .replace(/export\s+function\s+[A-Za-z_$][\w$]*\s*\(/, 'async function ' + fn + '(')
      .replace(/^export\s+/gm, '');

    parts.push('// ' + implBodyPath(key));
    parts.push(renamed);
    parts.push('');
  }

  const hasIdentity = svc.uses.some((use) => use.capability === 'identity' || use.capability.endsWith('.identity'));
  const hasBlob = svc.uses.some((use) => use.capability === 'blob' || use.capability.endsWith('.blob'));
  const hasLlm = svc.uses.some((use) => use.capability === 'llm' || use.capability.endsWith('.llm'));
  const endpointUses = svc.uses.filter((use) => use.capability === 'endpoint' || use.capability.endsWith('.endpoint'));
  // The analytical store is its own capability: a service can write facts to
  // sql and events to ClickHouse in one body. The tables come from the
  // module's record types, so the adapter refuses a column the compiler never
  // saw, and every part that names the capability gets the same map (B95.3).
  const olapUses = svc.uses.filter((use) => use.capability === 'olap' || use.capability.endsWith('.olap'));
  const olapNames = mod.types.filter((decl) => decl.type.kind === 'record').map((decl) => decl.name);
  const olapOnly = olapTableNamesFromBodies(impl, olapNames, implLib);
  const olapTables = olapUses.length > 0 ? olapTablesFromTypes(mod.types, olapUseOptions(olapUses[0].params), olapOnly) : null;
  const usesQueue = hasQueue(svc);
  // mail is one letter per call through the bound transport; the adapter is
  // the zero-dependency SMTP client in emit/mail-runtime.ts (B96).
  const hasMail = svc.uses.some((use) => use.capability === 'mail' || use.capability.endsWith('.mail'));
  // The vector capability is one pgvector table and the <=> distance operator;
  // the adapter is emit/vector-runtime.ts, and PgConnection is its client.
  const hasVector = svc.uses.some((use) => use.capability === 'vector' || use.capability.endsWith('.vector'));

  if (hasIdentity) parts.push(IDENTITY_SOURCE);
  if (hasBlob) parts.push(BLOB_SOURCE, BLOB_SURFACE_SOURCE);
  if (hasLlm) parts.push(LLM_SOURCE);
  if (hasMail) parts.push(mailRuntime());
  if (hasVector) parts.push(vectorRuntime());
  if (olapTables) {
    parts.push(olapRuntime(olapTables.tables));
    parts.push('OLAP_ENABLED = true;', 'olapProbe = olapPing;', '');
  }
  // One base URL per alias: the binding names the host, the body only picks the
  // path, so a body cannot reach a host the environment never declared.
  if (endpointUses.length > 0) {
    parts.push(endpointSource(Object.fromEntries(endpointUses.map((use) => [use.alias, endpointEnv(use.alias)]))));
  }
  if (externals.length > 0) parts.push(remoteSource(externals));

  parts.push(
    'function makeIo(req) {',
    '  let actorPromise = null;',
    '  return {',
    // B80.2: a queue message carries a cancel signal and its own id; an http
    // request carries neither, so a body that hands io.signal to io.remote
    // gets null and remote falls back to the service ceiling.
    '    signal: req && req.signal ? req.signal : null,',
    '    messageId: req && req.messageId ? String(req.messageId) : null,',
    // io.get/io.set are the pair a body should reach for (B91): the record
    // envelope { b, h } and the 'msg:' prefix stay inside. io.load/io.save
    // remain for the bodies that already speak the envelope.
    '    async get(id) {',
    "      const raw = await store.get('msg:' + id);",
    '      if (raw == null) return null;',
    "      try { const rec = JSON.parse(raw); if (rec && typeof rec === 'object' && 'b' in rec) return rec.b === undefined ? null : rec.b; } catch {}",
    '      return raw;',
    '    },',
    '    async set(id, value) {',
    "      await store.set('msg:' + id, JSON.stringify({ b: value === undefined ? null : value, h: null }), CONFIG.ttlMs);",
    '    },',
    '    async load(id) {',
    "      const raw = await store.get('msg:' + id);",
    '      if (raw == null) return null;',
    "      try { const rec = JSON.parse(raw); if (rec && typeof rec === 'object' && 'b' in rec) return rec; } catch {}",
    '      return { b: raw, h: null };',
    '    },',
    '    async save(id, record) {',
    "      const rec = { b: record ? record.b : null, h: record && record.h ? String(record.h) : null };",
    "      await store.set('msg:' + id, JSON.stringify(rec), CONFIG.ttlMs);",
    '    },',
    // B174: a counter is not a record: it is one integer at the raw key,
    // the same one io.KV.Incr (Go) and io.counter (Python) move, so a
    // polyglot module numbers one resource instead of two namespaces.
    // B270: the optional ttl turns a counter into a dedup marker: the step
    // and the refresh run on the same raw key, and no ttl keeps old behavior.
    '    async counter(id, by = 1, ttlSeconds = 0) {',
    '      const value = await store.incrby(String(id), Number(by) || 0);',
    '      const seconds = Number(ttlSeconds) || 0;',
    '      if (seconds > 0) await store.expire(String(id), Math.round(seconds * 1000));',
    '      return value;',
    '    },',
    // B221: the atomic grab io.has + io.set cannot express. The key is raw,
    // like counter/incr (B174): Go's KV.Claim and Python's claim take the
    // same name, so a dedup guard holds across replicas and languages.
    '    async claim(id, ttlSeconds) {',
    '      const seconds = Number(ttlSeconds) || 0;',
    "      return await store.claim(String(id), seconds > 0 ? seconds * 1000 : 0);",
    '    },',
    // B285: claim is a raw key, del/has are the msg: record space, so a
    // refusal that wants the station back cannot free its own claim with del.
    // release deletes the same raw key claim wrote and answers whether it was
    // held, so claim -> release -> claim is true, true, true.
    '    async release(id) {',
    '      return (await store.del(String(id))) > 0;',
    '    },',
    '    async del(id) {',
    "      await store.del('msg:' + id);",
    '    },',
    '    async has(id) {',
    "      return (await store.get('msg:' + id)) != null;",
    '    },',
    '    async seen(id) {',
    "      return await store.exists('gone:' + id);",
    '    },',
    '    async takeIf(id, record) {',
    '      const expected = JSON.stringify(record);',
    "      return await store.takeIf('msg:' + id, 'gone:' + id, CONFIG.goneTtlMs, expected);",
    '    },',
    '    new() { return randomUUID(); },',
    '    async scan() {',
    "      const items = await store.scan('msg:');",
    '      return items.map((item) => {',
    "        const id = item.key.slice('msg:'.length);",
    '        let body = item.value;',
    "        try { const rec = JSON.parse(item.value); if (rec && typeof rec === 'object' && 'b' in rec) body = rec.b; } catch (error) {}",
    '        return { id, b: body };',
    '      });',
    '    },',
  );

  // kv entity methods read through meta.prefix and scan that prefix; a sql
  // build has typed tables and its own methods (sqlEntityIoLines below), so
  // emitting both put dead, never-reached methods into every sql bundle.
  if (storageKind(svc) !== 'sql') parts.push(...kvEntityIoLines());

  if (storageKind(svc) === 'sql') {
    parts.push(...sqlEntityIoLines());
  }

  if (hasIdentity) {
    parts.push(
      '    async actor() {',
      '      if (!actorPromise) actorPromise = actorFrom(req);',
      '      const a = await actorPromise;',
      '      const c = requestCtx.getStore();',
      '      if (c && a && a.id) c.actor = a.id;',
      '      return a;',
      '    },',
      '    async users() { return listUsers(); },',
    );
  }

  if (endpointUses.length > 0) {
    parts.push('    async call(alias, method, path, body, headers) { return endpointCall(alias, method, path, body, headers); },');
  }

  if (olapTables) {
    // The four effects of the capability; the adapter owns the checks, so a
    // body sees Invalid/Unavailable the same way whichever store it used.
    parts.push(
      '    async olapAppend(entity, record, options) { return olapAppend(entity, record, options); },',
      '    async olapAppendMany(entity, records, options) { return olapAppendMany(entity, records, options); },',
      '    async olapSelect(entity, query) { return olapSelect(entity, query); },',
      '    async olapSql(sql, params) { return olapSql(sql, params); },',
    );
  }

  if (hasLlm) {
    parts.push(
      '    async chat(messages, system, tools) { return llmChat(messages, system, tools); },',
      '    model() { return llmModel(); },',
      '    async embed(texts) { return llmEmbed(texts); },',
    );
  }

  if (hasMail) {
    parts.push('    async mailSend(message) { return mailSend(message); },');
  }

  if (hasVector) {
    parts.push(
      '    async vectorUpsert(collection, id, embedding, metadata) { return vectorUpsert(collection, id, embedding, metadata); },',
      '    async vectorSearch(collection, embedding, options) { return vectorSearch(collection, embedding, options); },',
      '    async vectorProbe() { return vectorProbe(); },',
    );
  }

  if (hasStream(svc)) {
    parts.push('    async publish(topic, message) { return wsPublish(topic, message); },');
  }

  if (usesQueue) {
    // On the sql driver the publish goes through the outbox table (the body
    // runs in a transaction), so the event survives a crash between the fact
    // write and the broker hand-off. kv publishes straight to the broker.
    const outboxPublish = storageKind(svc) === 'sql'
      ? '    async queuePublish(topic, message) { return store.outboxAppend(randomUUID(), String(topic), JSON.stringify({ payload: message === undefined ? null : message, attempts: 0, id: randomUUID() })); },'
      : '    async queuePublish(topic, message) { return queuePublishDriver(String(topic), JSON.stringify({ payload: message === undefined ? null : message, attempts: 0, id: randomUUID() })); },';
    // A delayed publish is the same message with a due moment. On the outbox
    // the row is due-aware, so the relay hands it to the broker when its time
    // comes; without a store the broker's set holds it. The delay is the
    // body's, so it is checked here rather than at the http boundary.
    const publishLaterGuard = ' const seconds = Number(delaySeconds); if (!Number.isFinite(seconds) || seconds < 0) throw new Error("queuePublishLater: delaySeconds must be a non-negative number");';
    const outboxPublishLater = storageKind(svc) === 'sql'
      ? '    async queuePublishLater(topic, message, delaySeconds) {' + publishLaterGuard + ' return store.outboxAppend(randomUUID(), String(topic), JSON.stringify({ payload: message === undefined ? null : message, attempts: 0, id: randomUUID() }), Date.now() + Math.round(seconds * 1000)); },'
      : '    async queuePublishLater(topic, message, delaySeconds) {' + publishLaterGuard + ' return queuePublishLaterDriver(String(topic), JSON.stringify({ payload: message === undefined ? null : message, attempts: 0, id: randomUUID() }), Math.round(seconds * 1000)); },';
    // B80.2: an operation asks the broker to cancel one in-flight job by the
    // id that job published itself (io.messageId). The consumer polls the
    // flag and aborts its controller; the message is acked, not retried.
    // B115: drop is the capability name for queueDeadDrop; one implementation,
    // two spellings, so a body that follows the signature is not a TypeError.
    const dropAlias = '    async drop(topic, payload) { const wanted = JSON.stringify(payload === undefined ? null : payload); const items = await queueDeadDriver(String(topic)); for (const item of items) { let envelope; try { envelope = JSON.parse(item); } catch { envelope = undefined; } const carried = envelope && typeof envelope === "object" && envelope !== null && Object.prototype.hasOwnProperty.call(envelope, "payload") ? envelope.payload : envelope; if (JSON.stringify(carried) === wanted) return queueDeadDropDriver(String(topic), item); } return false; },';
    parts.push(
      '    async cancelJob(topic, id) { return queueDriver.cancel(String(topic), String(id)); },',
      outboxPublish,
      outboxPublishLater,
      '    async queueDead(topic) { const items = await queueDeadDriver(String(topic)); return items.map((item) => { try { return JSON.parse(item); } catch { return item; } }); },',
      '    async queueDeadDrop(topic, payload) { const wanted = JSON.stringify(payload === undefined ? null : payload); const items = await queueDeadDriver(String(topic)); for (const item of items) { let envelope; try { envelope = JSON.parse(item); } catch { envelope = undefined; } const carried = envelope && typeof envelope === "object" && envelope !== null && Object.prototype.hasOwnProperty.call(envelope, "payload") ? envelope.payload : envelope; if (JSON.stringify(carried) === wanted) return queueDeadDropDriver(String(topic), item); } return false; },',
      // B115: the capability calls these dead(topic) and drop(topic, payload),
      // while the runtime owned the queue* spelling. A body that followed the
      // signature answered TypeError from a method that did not exist. Both
      // names are emitted, the same implementation behind each, so the old
      // spelling keeps working and the signature is no longer a lie.
      '    async dead(topic) { const items = await queueDeadDriver(String(topic)); return items.map((item) => { try { return JSON.parse(item); } catch { return item; } }); },',
      dropAlias,
    );
  }

  // A plugin capability has no built-in driver: each declared signature is
  // answered by the adapter the binding selected. The method name belongs to
  // the capability, never to the provider, so a body stays provider-agnostic.
  for (const binding of plugins) {
    const use = svc.uses.find((item) => pluginCapabilityName(item.capability) === pluginCapabilityName(binding.capability));
    if (!use) continue;
    for (const method of binding.methods) {
      const args = method.params.join(', ');
      parts.push(
        '    async ' + method.name + '(' + args + ') {',
        '      metricCapability(' + JSON.stringify(binding.capability + '.' + method.name) + ');',
        '      return await pluginAdapter(' + JSON.stringify(binding.provider) + ').' + method.name + '(' + args + ');',
        '    },',
      );
    }
  }

  if (externals.length > 0) {
    parts.push('    async remote(service, op, input, options) { return remoteCall(service, op, input, options); },');
  }

  if (hasBlob) {
    parts.push(
      // B197: the body names the object (`attestations/b1.txt`); the adapter
      // owns any bucket namespace through BLOB_PREFIX, so a Go or Python kit
      // reads the same key instead of a Node-only `objects/` layout.
      '    async blobPut(id, value, type) { return blobPut(id, value, type); },',
      '    async blobGet(id) { return blobGet(id); },',
      '    async blobPutBytes(id, value, type) { return blobPutBytes(id, value, type); },',
      '    async blobGetBytes(id) { return blobGetBytes(id); },',
      // B274: a stream in, a stream out — neither side buffers the object.
      '    async blobPutStream(id, source, type) { return blobPutStream(id, source, type); },',
      '    async blobReadStream(id) { return blobReadStream(id); },' +
      '    async blobDelete(id) { return blobDelete(id); },' +
      // B205: a listing is a page plus a cursor, a stat is metadata without the
      // bytes, and a signed URL lets a browser upload without the service.
      '    async blobList(prefix, limit, cursor) { return blobList(prefix, limit, cursor); },' +
      '    async blobStat(id) { return blobStat(id); },' +
      '    async blobSign(id, method, ttlSeconds) { return blobSign(id, method, ttlSeconds); },'
    );
  }

  if (guarded) {
    parts.push(
      '    async hash(password) { return hashPassword(String(password || "")); },',
      '    async verify(password, hash) { return verifyPassword(String(password || ""), String(hash || "")); },',
      '    async digest(algo, text) { return digestText(algo, text); },',
      '    async hmac(algo, key, text) { return hmacText(algo, key, text); },',
    );
  }

  parts.push('  };', '}', '');

  if (guarded) {
    parts.push(
      'function hashPassword(password) {',
      '  const salt = randomBytes(16);',
      '  const hash = scryptSync(password, salt, 32);',
      "  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');",
      '}',
      'function verifyPassword(password, stored) {',
      "  const parts = String(stored || '').split('$');",
      "  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;",
      "  const salt = Buffer.from(parts[1], 'hex');",
      "  const expected = Buffer.from(parts[2], 'hex');",
      '  if (salt.length === 0 || expected.length === 0) return false;',
      "  const actual = scryptSync(String(password || ''), salt, expected.length);",
      '  return actual.length === expected.length && timingSafeEqual(actual, expected);',
      '}',
      '',
      // B204: a content hash is deterministic, unlike the salted password
      // record above, so audit chains and checksums get the same bytes on
      // every call and in every kit.
      'function digestAlgo(algo) {',
      '  const name = String(algo == null ? "" : algo).toLowerCase();',
      "  if (name !== 'sha256' && name !== 'sha512') throw new ArcodError('Invalid', { message: 'digest: unknown algorithm \"' + algo + '\"; use sha256 or sha512' });",
      '  return name;',
      '}',
      // B267: a body may hand io.digest a Buffer (a signature over raw bytes).
      // String(buffer) decoded it as UTF-8 and replaced every byte outside a
      // valid sequence with U+FFFD, so 0xFF 0xFE hashed two replacement
      // characters while Go and Python hashed the two bytes.
      'function digestBytes(value) {',
      '  if (Buffer.isBuffer(value)) return value;',
      '  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);',
      "  return Buffer.from(String(value == null ? '' : value), 'utf8');",
      '}',
      'function digestText(algo, text) {',
      "  return createHash(digestAlgo(algo)).update(digestBytes(text)).digest('hex');",
      '}',
      'function hmacText(algo, key, text) {',
      '  const name = String(algo == null ? "" : algo).toLowerCase();',
      "  if (name !== 'sha256' && name !== 'sha512') throw new ArcodError('Invalid', { message: 'hmac: unknown algorithm \"' + algo + '\"; use sha256 or sha512' });",
      "  return createHmac(name, digestBytes(key)).update(digestBytes(text)).digest('hex');",
      '}',
      '',
    );
  }

  const missing = names.filter((name) => !Object.hasOwn(impl, name));
  if (missing.length > 0) {
    parts.push(
      'function notImplemented(res, op) {',
      "  send(res, 501, JSON.stringify({ error: 'NotImplemented', op, todo: 'implement ' + op + ' according to the .arc contract' }));",
      '}',
      '',
    );
  }

  // Access control, straight from the model: `auth` needs an actor (401),
  // `roles:` needs one of the token roles (403), `owner:` needs the record
  // loaded by the named parameter to belong to the actor (403; admins
  // bypass, a missing record is NotFound, never a leak). The guard runs
  // before the body, so bodies start past the 401/403 boundary.
  const authzTable: Record<string, { auth: boolean; roles: string[]; owner: string | null }> = {};
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const roles = op.clauses.find((clause) => clause.kind === 'roles');
    const owner = op.clauses.find((clause) => clause.kind === 'owner');
    authzTable[op.name] = {
      auth: op.auth,
      roles: roles && roles.kind === 'roles' ? roles.names : [],
      owner: owner && owner.kind === 'owner' ? owner.param : null,
    };
  }
  // B210: the stream guard is a body, not a table. It runs with the request's
  // io so io.actor() is the handshake actor; a missing body denies, never
  // opens (typeof is safe for an undeclared binding).
  const guardOp = svc.contract.find((op) => op.kind === 'op' && op.streamGuard);
  if (guardOp) {
    const fn = 'impl' + guardOp.name.charAt(0).toUpperCase() + guardOp.name.slice(1);
    const param = guardOp.params[0]?.name ?? 'topic';
    parts.push(
      'async function streamCanJoin(topic, req) {',
      '  if (typeof ' + fn + ' !== "function") return false;',
      '  const io = makeIo(req);',
      '  const out = await ' + fn + '({ ' + JSON.stringify(param) + ': String(topic) }, io);',
      "  const value = out && typeof out === 'object' && Object.hasOwn(out, 'result') ? out.result : out;",
      '  return value === true;',
      '}',
      '',
    );
  }
  // B266: a size ceiling belongs to the operation with the bytes parameter.
  // CONFIG.maxBody was taken from one operation (create, or the first one with
  // a body) and applied to every route, so bytes(max: 1mb) on createSnapshot
  // was refused at 64 KiB. A parameter with its own bounds gets its own entry;
  // the service-wide default stays for the rest. The entry names the bytes
  // parameter itself, not the first parameter of the signature (#115).
  const bodyLimitsByOp: Record<string, { min: number; max: number; name: string }> = {};
  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const lim = bodyLimits(mod, op);
    if (lim.min === 1 && lim.max === 64 * 1024) continue;
    bodyLimitsByOp[op.name] = { min: lim.min, max: lim.max, name: bytesParamOf(mod, op)?.name ?? '' };
  }
  parts.push(
    'const BODY_LIMITS = ' + JSON.stringify(bodyLimitsByOp, null, 2) + ';',
    'const AUTHZ = ' + JSON.stringify(authzTable, null, 2) + ';',
    '',
    'const TX_OPS = new Set(' + JSON.stringify([...new Set([...outboxOps(svc), ...svc.contract.filter((op) => op.transactional).map((op) => op.name)])]) + ');',
    'const STORE_GATE = createTxGate();',
    '',
    // B216: identity and roles answer before the body is read, so an anonymous
    // caller gets the same 401 for an empty and a full body and never learns
    // the schema (a 400 used to name the first parameter). The owner check
    // needs the record id, so it stays after readInput.
    'async function authorizeIdentity(spec, io) {',
    '  if (!spec || (!spec.auth && spec.roles.length === 0 && !spec.owner)) return null;',
    '  const actor = await io.actor();',
    "  if (!actor) return 'Unauthorized';",
    '  if (spec.roles.length > 0 && !(actor.roles || []).some((role) => spec.roles.includes(role))) return ' + "'Forbidden';",
    '  return null;',
    '}',
    '',
    'async function authorizeOwner(spec, io, input) {',
    '  if (!spec || !spec.owner) return null;',
    '  const actor = await io.actor();',
    "  if (!actor) return 'Unauthorized';",
    '  const rec = await io.load(input[spec.owner]);',
    '  if (!rec || !rec.b) return ' + "'NotFound';",
    '  if (!actor.admin && rec.b.owner !== actor.id) return ' + "'Forbidden';",
    '  return null;',
    '}',
    '',
  );
  parts.push(TX_GATE_SOURCE);
  parts.push(guardTables(svc, ops));

  parts.push(
    "const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'DELETE']);",
    '',
    // B266: limit is this operation's own declaration (BODY_LIMITS[opName])
    // or null for the service-wide default. The reader is padded for JSON
    // syntax, so the value itself is measured after parsing: bytes(max: 512)
    // refuses 600 bytes on this route only, bytes(max: 1mb) accepts 178 KiB
    // on another, and an op with no bytes parameter keeps the old 64 KiB.
    // The route ceiling is the declared bytes bound plus the padding a JSON
    // body needs, so a body refused by the reader is a body past that bound.
    // Answering a bare Invalid hid the number the contract publishes; the
    // message names the parameter and the ceiling in bytes, like the value
    // check below does.
    'function overBound(limit) {',
    "  if (!limit) return { error: 'Invalid' };",
    "  return { error: 'Invalid', message: limit.name + ' must be at most ' + limit.max + ' bytes' };",
    '}',
    '',
    'async function readInput(req, params, names, required, strict, defaults, limit) {',
    "  const url = new URL(req.url || '/', 'http://localhost');",
    '  const input = {};',
    '  const fromUrl = new Set();',
    '  const fromBody = new Set();',
    '  for (const name of names) {',
    '    if (params && Object.prototype.hasOwnProperty.call(params, name)) { input[name] = params[name]; fromUrl.add(name); continue; }',
    '    const fromQuery = url.searchParams.get(name);',
    '    if (fromQuery !== null) { input[name] = fromQuery; fromUrl.add(name); }',
    '  }',
    '  const missing = names.filter((name) => !Object.hasOwn(input, name));',
    '  // GET, HEAD and DELETE carry their parameters in the URL (the client and',
    '  // the other two runtimes do the same); only a write reads a body. HEAD was',
    '  // missing here, so it read an empty body as the one missing parameter and',
    '  // answered 200 with the empty string where GET answered 400 (B167).',
    "  // B331: a write reads its body even when every parameter came from the",
    "  // URL. Python and Go read it and refuse a non-JSON payload with 400;",
    "  // Node skipped the read, answered 201 and left the bytes on a keep-alive",
    "  // socket, where they became the next request. The body is drained and",
    "  // judged the same way in all three runtimes.",
    "  if (!BODYLESS_METHODS.has((req.method || 'GET').toUpperCase())) {",
    '    let raw;',
    "    const maxRead = (limit ? limit.max : CONFIG.maxBody) + 4096;",
    "    try { raw = await readBody(req, maxRead); } catch { return overBound(limit); }",
    "    if (isJsonBody(req)) {",
    '      let parsed;',
    "      try { parsed = JSON.parse(raw || '{}'); } catch { return { error: 'Invalid' }; }",
    '      // A body with named parameters is a JSON object. The python and go',
    '      // runtimes already refuse an array or a scalar; node read it as no',
    '      // parameter at all and answered 201 with nulls, so one contract had',
    '      // two answers. Null is not an object either.',
    "      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'Invalid' };",
    '      // Only a present key is a value: an absent required parameter must',
    '      // stay absent so the required check below can name it (B167).',
    '      for (const name of missing) if (Object.hasOwn(parsed, name)) { fromBody.add(name); input[name] = parsed[name]; }',
    '    } else if (missing.length === 1 && raw !== \'\') {',
    '      fromBody.add(missing[0]);',
    '      input[missing[0]] = raw;',
    '    } else if (raw !== \'\') {',
    "      return { error: 'Invalid' };",
    '    }',
    '    // An empty body on a route with a declared bytes minimum is an empty',
    '    // file, not an absent parameter: the refusal names the min in bytes',
    '    // instead of telling a caller that sent the file field nothing.',
    "    if (raw === \'\' && limit && limit.min > 0 && missing.length === 1 && missing[0] === limit.name) {",
    "      return { error: 'Invalid', message: limit.name + ' must be at least ' + limit.min + ' bytes' };",
    '    }',
    '  }',
    "  if (limit && fromBody.has(limit.name)) {",
    "    const size = Buffer.byteLength(String(input[limit.name] == null ? '' : input[limit.name]), 'utf8');",
    "    if (size < limit.min) return { error: 'Invalid', message: limit.name + ' must be at least ' + limit.min + ' bytes' };",
    '    if (size > limit.max) return overBound(limit);',
    '  }',
    '  // A required parameter absent from the path, the query and the body is the',
    '  // caller mistake the contract names, not a null the body has to guess at.',
    "    for (const name of required) if (!Object.hasOwn(input, name)) return { error: 'Invalid', message: 'missing parameter ' + name };",
    '  // A non-? parameter does not admit null even when the caller writes one:',
    '  // the contract promised a value, and the body (and the store) used to get',
    '  // null. A ? parameter keeps null as its absent value (B171).',
    "  for (const name of strict) if (Object.hasOwn(input, name) && input[name] === null) return { error: 'Invalid', message: 'parameter ' + name + ' must not be null' };",
    '  // A declared default fills only an omitted parameter: an explicit value',
    '  // (including an explicit null, refused just above) wins and is judged as itself.',
    '  for (const name of Object.keys(defaults)) if (!Object.hasOwn(input, name)) input[name] = defaults[name];',
    '  for (const name of names) if (!Object.hasOwn(input, name)) input[name] = null;',
    '  return { input, fromUrl, fromBody };',
    '}',
    '',
    // A string result is a one-time-message reference only where the contract
    // says so: an op that declares Gone promises the value expires and a
    // second read is an error. Any other `-> string` answers the declared
    // string; wrapping every write in { id, expiresIn } made a client
    // generated from OpenAPI parse an object where the schema says string
    // (B60).
    'const STRING_ENVELOPE_OPS = new Set([' + ops
      .filter((op) => op.clauses.some((clause) => clause.kind === 'errors' && clause.names.includes('Gone')))
      .map((op) => "'" + op.name + "'")
      .join(', ') + ']);',
    // B92.2: the operations whose answer is a file. A Map, not an object: an
    // operation named `constructor` must not answer a prototype member.
    'const FILE_OPS = new Map([' + ops
      .map((op) => ({ op, file: op.clauses.find((clause) => clause.kind === 'file') }))
      .filter((item) => item.file)
      .map((item) => '[' + JSON.stringify(item.op.name) + ', { type: ' + JSON.stringify((item.file as { contentType: string }).contentType) + ', name: ' + JSON.stringify((item.file as { filename: string }).filename) + ' }]')
      .join(', ') + ']);',
    // B207: a relay answers with the status it got from upstream, not one the
    // contract fixed. The set is separate from the outcome table: the table
    // names codes for OpenAPI and examples, the set says who reads a code at
    // runtime.
    'const RELAY_OPS = new Set([' + ops
      .filter((op) => op.clauses.some((clause) => clause.kind === 'relay'))
      .map((op) => JSON.stringify(op.name))
      .join(', ') + ']);',
    'async function callImpl(req, res, params, implFn, names, statuses, opName) {',
    '  const io = makeIo(req);',
    // B216: who is asking comes before what they sent. Identity and roles
    // run on the headers alone; the body is read only for a caller who may
    // send one, so an anonymous 401 cannot name a parameter.
    '  const unauthenticated = await authorizeIdentity(AUTHZ[opName], io);',
    '  if (unauthenticated) return sendError(res, unauthenticated);',
    '  const read = await readInput(req, params, names, REQUIRED[opName] || [], STRICT[opName] || [], DEFAULTS[opName] || {}, BODY_LIMITS[opName] || null);',
    '  if (read.error) return sendError(res, read.error, read);',
    '  const input = read.input;',
    '  const coerced = coerceUrl(opName, input, read.fromUrl);',
    '  if (coerced) return send(res, 400, JSON.stringify({ error: \'Invalid\', message: coerced }));',
    '  const invalid = validateInput(opName, input, read.fromBody);',
    '  if (invalid) return send(res, 400, JSON.stringify({ error: \'Invalid\', message: invalid }));',
    '  const denied = await authorizeOwner(AUTHZ[opName], io, input);',
    '  if (denied) return sendError(res, denied);',
    // B394: a pre: clause runs before the body on the boundary input; a
    // violation is a 422 PreconditionFailed with the operation named, not a
    // body that has to remember the check. CONFIG.guards === 'off' turns the
    // emitted guards off without rebuilding the spec.
    '  if (CONFIG.guards !== "off" && PRE_GUARDS[opName]) {',
    '    let allowed = false;',
    '    try { allowed = !!(await PRE_GUARDS[opName](io, input)); } catch { allowed = false; }',
    '    if (!allowed) {',
    '      metricCapability("guard.pre." + opName);',
    '      console.warn("precondition failed: " + opName);',
    '      return sendError(res, "PreconditionFailed", { message: "precondition failed: " + opName });',
    '    }',
    '  }',
    '  const tx = TX_OPS.has(opName);',
    '  let out;',
    '  try {',
    '    if (tx) {',
    "      // One connection serves the whole service, so a transaction is the",
    "      // store's exclusive state: every other request waits, and a second",
    "      // BEGIN can never land inside the first (that lost the winner's row).",
    '      out = await STORE_GATE.hold(async () => {',
    '        await store.begin();',
    '        try {',
    '          const body = await implFn(input, io);',
    '          await store.commit();',
    '          return body;',
    '        } catch (error) {',
    '          await store.rollback();',
    '          throw error;',
    '        }',
    '      });',
    '    } else {',
    '      out = await STORE_GATE.share(() => implFn(input, io));',
    '    }',
    '  } catch (error) {',
    '    // The adapter raises named errors (Conflict from a unique index,',
    '    // Invalid from a missing key); they travel as the declared error.',
    '    if (error && error.error) return sendError(res, String(error.error), error.fields || error);',
    '    console.error(error);',
    '    __SENTRY_CAPTURE_IMPL__',
    "    return sendError(res, 'Internal');",
    '  }',
    '  if (out && out.error) return sendError(res, out.error, out);',
    "  if (!out) return sendError(res, 'Internal');",
    // B170: the outcome marker belongs to the envelope -- the object that also
    // carries the result. A body may instead return the record itself (Go
    // writes it as is), and that record may have a domain field called status
    // ('registered', 'rejected'); reading it as the answer turned a correct 201
    // into 500 'answered outcome rejected'. A bare object is the result, and a
    // record that carries both result and a spread status keeps the marker.
    '  const envelope = Object.hasOwn(out, "result");',
    '  const result = envelope ? out.result : out;',
    // B394: a post: clause judges the result before it is sent. A violation
    // is a 500: the service must not quietly hand out an answer its own
    // contract says impossible.
    '  if (CONFIG.guards !== "off" && POST_GUARDS[opName]) {',
    '    let held = false;',
    '    try { held = !!(await POST_GUARDS[opName](io, input, result)); } catch { held = false; }',
    '    if (!held) {',
    '      metricCapability("guard.post." + opName);',
    '      console.error("postcondition failed: " + opName);',
    '      return sendError(res, "Internal", { message: "postcondition failed: " + opName });',
    '    }',
    '  }',
    '  let status = statuses[0].code;',
    '  const chosen = envelope ? out.status : undefined;',
    '  if (chosen !== undefined && chosen !== null && chosen !== \"\") {',
    '    const hit = statuses.find((item) => item.name === chosen);',
    '    if (!hit) {',
    '      const declared = statuses.map((item) => (item.name ? item.name + \" \" : \"\") + item.code).join(\", \");',
    '      return send(res, 500, JSON.stringify({ error: \"Internal\", message: \"operation \" + opName + \" answered outcome \" + JSON.stringify(chosen) + \", but the contract declares \" + declared }), \"application/json\");',
    '    }',
    '    status = hit.code;',
    '  }',
    // B207: a relay's transport code is the one its result carries — the
    // gateway repeats the upstream's status instead of the code the contract
    // fixed. A code outside the declared outcomes is still sent (the upstream
    // owns the answer) but logged: the document now promises a `default`.
    '  if (RELAY_OPS.has(opName)) {',
    '    const code = result && typeof result === "object" && !Array.isArray(result) ? result.status : undefined;',
    '    if (!Number.isInteger(code) || code < 100 || code > 599) {',
    '      return send(res, 500, JSON.stringify({ error: "Internal", message: "relay operation " + opName + " answered no status" }), "application/json");',
    '    }',
    '    if (!statuses.some((item) => item.code === code)) {',
    '      console.warn("relay " + opName + ": status " + code + " is outside the declared contract");',
    '    }',
    '    status = code;',
    '  }',
    // A file answer is the bytes with the contract's headers (B92.2); a plain
    // byte result keeps the octet-stream fallback (B92.1).
    '  const file = FILE_OPS.get(opName);',
    '  if (file) return sendFile(res, status, result, file.type, file.name);',
    // A byte result is the file itself (B92.1): JSON.stringify turned a Buffer
    // into {"type":"Buffer","data":[...]}, which no downloader expects.
    '  if (result instanceof Uint8Array) {',
    "    return send(res, status, Buffer.from(result), 'application/octet-stream');",
    '  }',
    "  if (typeof result === 'string') {",
    "    if (STRING_ENVELOPE_OPS.has(opName) && status === 201) return send(res, status, JSON.stringify({ id: result, expiresIn: Math.round(CONFIG.instant / 1000) }), 'application/json');",
    "    return send(res, status, result, 'text/plain; charset=utf-8');",
    '  }',
    "  return send(res, status, JSON.stringify(result === undefined ? null : result), 'application/json');",
    '}',
    '',
  );

  for (const op of ops) {
    const cap = op.name.charAt(0).toUpperCase() + op.name.slice(1);
    const names = op.params.map((param) => param.name);
    // The success status is the contract's, not this emitter's: OpenAPI
    // published 200 for DELETE while the handler answered 201, so a client that
    // trusted the document saw a created resource on a delete. A HEAD answer
    // mirrors GET; a declared `status` wins.
    const statuses = JSON.stringify(successOutcomes(op));
    parts.push(
      // The runtime owns handleRequest, and a spec may name an operation
      // anything: a bare 'handle' + Op would collide for `op request` and the
      // module would not even parse. Handlers carry the arcod prefix so the
      // generated names cannot meet a runtime name.
      'async function arcodHandle' + cap + '(req, res, params) {',
      "  return callImpl(req, res, params, impl" + cap + ', [' + names.map((name) => "'" + name + "'").join(', ') + '], ' + statuses + ", '" + op.name + "');",
      '}',
      '',
    );
  }

  parts.push('const HANDLERS = {');
  for (const op of ops) {
    parts.push('  ' + op.name + ': arcodHandle' + op.name.charAt(0).toUpperCase() + op.name.slice(1) + ',');
  }
  parts.push('};', '');

  return parts.join('\n');
}

// A client for services that are not ours: the contract gives the route, the
// environment gives the base URL. Bodies call io.remote and never build a URL.
function remoteSource(externals: ServiceNode[]): string {
  const table: Record<string, { method: string; path: string; env: string }> = {};
  for (const svc of externals) {
    for (const op of svc.contract) {
      if (op.kind !== 'op') continue;
      const route = routeOf(op) ?? '';
      const method = route.split(' ')[0] || 'GET';
      const path = route.split(' ').slice(1).join(' ') || '/' + op.name;
      table[svc.name + '.' + op.name] = { method: method.toUpperCase(), path, env: endpointEnv(svc.name) };
    }
  }
  return `// ---------- remote ----------

const REMOTE = ${JSON.stringify(table, null, 2)};

async function remoteCall(service, op, input, options) {
  const route = REMOTE[service + '.' + op];
  if (!route) throw new Error('remote: unknown operation ' + service + '.' + op);
  const base = String(process.env[route.env] || '').replace(/\\/+$/, '');
  if (!base) throw new Error('remote: ' + service + ' is not bound (' + route.env + ' is empty)');

  const values = input && typeof input === 'object' ? input : {};
  let path = route.path;
  const body = {};
  const query = new URLSearchParams();
  for (const key of Object.keys(values)) {
    // ':item' must not match the capture ':itemId' — the name has to end here.
    const capture = new RegExp(':' + key + '(?![A-Za-z0-9_])');
    if (capture.test(route.path)) {
      path = path.replace(new RegExp(capture.source, 'g'), () => encodeURIComponent(String(values[key])));
    } else if (route.method === 'GET' || route.method === 'DELETE' || route.method === 'HEAD') {
      query.append(key, String(values[key]));
    } else {
      body[key] = values[key];
    }
  }
  const url = base + path + (query.toString() ? '?' + query.toString() : '');
  // HEAD is a GET without a response body: parameters travel in the query and
  // the request carries no body, which undici refuses for GET/HEAD anyway.
  const init = { method: route.method, headers: {} };
  const ctx = requestCtx.getStore();
  if (ctx && ctx.id) init.headers['x-request-id'] = ctx.id;
  // B80: a caller may bring its own AbortSignal (a job whose cancel was
  // requested); the service ceiling still applies, so the two are combined
  // rather than one replacing the other.
  const external = options && options.signal ? options.signal : null;
  const timeout = CONFIG.timeoutMs ? AbortSignal.timeout(CONFIG.timeoutMs) : null;
  if (external && timeout) init.signal = AbortSignal.any([timeout, external]);
  else if (external) init.signal = external;
  else if (timeout) init.signal = timeout;
  if (route.method !== 'GET' && route.method !== 'DELETE' && route.method !== 'HEAD') {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  metricCapability('remote.' + service + '.' + op);
  let response;
  try {
    response = await withSpan('remote.' + service + '.' + op, { method: route.method, path: route.path }, () => fetch(url, init));
  } catch (error) {
    if (external && external.aborted) {
      const cancelled = new Error('remote: ' + service + '.' + op + ' cancelled');
      cancelled.kind = 'cancelled';
      throw cancelled;
    }
    throw error;
  }
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (error) { data = raw; }
  // B173: a rejection with a JSON body is an answer, not a transport failure —
  // 400/409 carry a domain error the caller declares and maps. Only a network
  // error, a timeout, or an answer whose body is not JSON has no body to hand
  // over, so only those throw.
  if (!response.ok && (data === null || typeof data !== 'object')) {
    throw new Error('remote: ' + service + '.' + op + ' failed: ' + response.status + ' ' + raw.slice(0, 200));
  }
  return { status: response.status, body: data };
}
`;
}

function scaffoldHandlers(svc: ServiceNode): string {
  const lines: string[] = [
    'function notImplemented(res, op) {',
    "  send(res, 501, JSON.stringify({ error: 'NotImplemented', op, todo: 'implement ' + op + ' according to the .arc contract' }));",
    '}',
    '',
  ];

  for (const op of svc.contract) {
    if (op.kind !== 'op') continue;
    const route = routeOf(op) ?? '(no route)';
    const errors = op.clauses
      .filter((clause) => clause.kind === 'errors')
      .flatMap((clause) => (clause.kind === 'errors' ? clause.names : []))
      .join(', ') || 'none';

    lines.push('// TODO: implement ' + op.name);
    lines.push('// Contract: ' + route + '; errors: ' + errors);
    lines.push('');
  }

  lines.push('const HANDLERS = {};', '');

  return lines.join('\n');
}

export function consumedErrorName(svc: ServiceNode): string | null {
  for (const rule of svc.rules) {
    if (rule.kind !== 'invariant') continue;
    const once = asOnce(rule.expr);
    if (once?.elseName) return once.elseName;
  }
  return null;
}

export function budgetConcurrency(svc: ServiceNode): number | null {
  const item = svc.budget?.items.find((entry) => entry.key === 'concurrency');
  if (!item) return null;
  if (item.expr.kind === 'literal' && typeof item.expr.value === 'number') return item.expr.value;
  return null;
}

export function maxBodyBytes(mod: ModuleNode): number {
  const svc = pickService(mod);
  const create = svc?.contract.find((op) => op.name === 'create');
  if (!create) return 64 * 1024;
  return bodyLimits(mod, create).max;
}

// The declared defaults of one record, resolved once: the runtime insert and
// fetch apply exactly this map, so a default cannot drift from the DDL.
function entityDefaults(mod: ModuleNode, decl: TypeDecl): Record<string, DefaultValue> {
  const defaults: Record<string, DefaultValue> = {};
  if (decl.type.kind !== 'record') return defaults;
  for (const field of decl.type.fields) {
    const value = fieldDefault(mod, field);
    if (value !== undefined) defaults[field.name] = value;
  }
  return defaults;
}

type FieldBounds = { min?: number; max?: number; minLength?: number; maxLength?: number; integer?: boolean; bytes?: boolean };

// Declared bounds belong to the entity, not only to its OpenAPI schema: a row
// outside them is the row the contract promises clients never see. Both the kv
// and the sql facade read this table, so the two drivers reject the same value
// instead of one storing what the other refuses. A `bytes` field keeps its
// length bound too (`bytes(max: 64kb)` is maxLength 65536 in the schema), and
// the body limit (bodyLimits) still caps the whole request.
function entityBounds(mod: ModuleNode, decl: TypeDecl): Record<string, FieldBounds> {
  const bounds: Record<string, FieldBounds> = {};
  if (decl.type.kind !== 'record') return bounds;
  for (const field of decl.type.fields) {
    const entry: FieldBounds = {};
    const numeric = boundsOf(mod, field.type);
    if (numeric.min !== null || numeric.max !== null) {
      if (numeric.integer) entry.integer = true;
      if (numeric.min !== null) entry.min = numeric.min;
      if (numeric.max !== null) entry.max = numeric.max;
    }
    // A text field and a bytes field both declare a length, and the schema
    // publishes it for both; a bound only the schema knows is a promise the
    // store breaks on the next impl insert.
    const base = baseType(mod, field.type);
    if (base === 'string' || base === 'bytes') {
      const lengths = lengthBoundsOf(mod, field.type);
      if (lengths.min !== null) entry.minLength = lengths.min;
      if (lengths.max !== null) entry.maxLength = lengths.max;
      // A bytes bound counts bytes, not code points: a Cyrillic value of the
      // declared character count occupies twice the bytes the field promised.
      if (base === 'bytes') entry.bytes = true;
    }
    if (Object.keys(entry).length > 0) bounds[field.name] = entry;
  }
  return bounds;
}

// How many list/map wrappers sit above an instant, or -1 when the type is not
// a container of instants at all. list<datetime> is 1, map<list<Moment>>
// (Moment an alias) is 2. The count is the whole fact the runtime needs: JSON
// arrays and objects are walked generically, so list and map need no separate
// case, and a record or union inside a container is left as written.
function instantDepthOf(mod: ModuleNode, type: TypeExpr, depth = 0): number {
  if (depth > 8) return -1;
  if (type.kind === 'optional') return instantDepthOf(mod, type.inner, depth + 1);
  if (type.kind !== 'named') return -1;
  if (type.name === 'datetime') return 0;
  const decl = mod.types.find((item) => item.name === type.name);
  if (decl) return instantDepthOf(mod, decl.type, depth + 1);
  if (type.name !== 'list' && type.name !== 'map') return -1;
  // list<K> has one argument; map<K, V> has two and the instant lives in V,
  // so take the last type argument rather than the key type.
  const typed = type.args.filter((item) => item.isType);
  const arg = type.name === 'map' ? typed[typed.length - 1] : (typed[0] ?? type.args[0]);
  const inner = arg ? (arg.value as TypeExpr) : null;
  if (!inner || (inner.kind !== 'named' && inner.kind !== 'optional')) return -1;
  const rest = instantDepthOf(mod, inner, depth + 1);
  return rest < 0 ? -1 : rest + 1;
}

// Only containers are listed: a scalar datetime column already goes through
// canonicalDateTime, and listing it twice would be a second rule for one fact.
function entityInstants(mod: ModuleNode, decl: TypeDecl): Record<string, number> {
  const table: Record<string, number> = {};
  if (decl.type.kind !== 'record') return table;
  for (const field of decl.type.fields) {
    const depth = instantDepthOf(mod, field.type);
    if (depth > 0) table[field.name] = depth;
  }
  return table;
}

// A field's declared format (email or url), for the same reason as the enum
// members below: a record built inside a body never crosses the op boundary.
function entityFormats(mod: ModuleNode, decl: TypeDecl): Record<string, string> {
  const formats: Record<string, string> = {};
  if (decl.type.kind !== 'record') return formats;
  const table = constraintTable(mod, decl.type.fields);
  for (const field of Object.keys(table)) {
    const format = table[field].format;
    if (format) formats[field] = format;
  }
  return formats;
}

// An enum field's declared members, kept for the record check: the op boundary
// already validates an input, but a record built inside a body does not pass a
// boundary at all.
function entityEnums(mod: ModuleNode, decl: TypeDecl): Record<string, string[]> {
  const enums: Record<string, string[]> = {};
  if (decl.type.kind !== 'record') return enums;
  const table = constraintTable(mod, decl.type.fields);
  for (const field of Object.keys(table)) {
    const members = table[field].enum;
    if (members && members.length > 0) enums[field] = members;
  }
  return enums;
}

// A container field's declared shape, kept apart from the column: list<..>,
// map<..> and a named record all store as JSON, so the column type cannot tell
// an array from an object. The runtime record check reads this map.
type FieldShape = 'list' | 'map' | 'record';

function entityShapes(mod: ModuleNode, decl: TypeDecl): Record<string, FieldShape> {
  const shapes: Record<string, FieldShape> = {};
  if (decl.type.kind !== 'record') return shapes;
  for (const field of decl.type.fields) {
    let type = field.type;
    while (type.kind === 'optional') type = type.inner;
    if (type.kind === 'record') {
      shapes[field.name] = 'record';
      continue;
    }
    if (type.kind !== 'named') continue;
    if (type.name === 'list') shapes[field.name] = 'list';
    else if (type.name === 'map') shapes[field.name] = 'map';
    else {
      const target = mod.types.find((entry) => entry.name === type.name);
      if (target && target.type.kind === 'record') shapes[field.name] = 'record';
    }
  }
  return shapes;
}

function entityStores(mod: ModuleNode, svc: ServiceNode, entities: string[] | null = null): Record<string, { prefix: string; columns: Column[]; bounds: Record<string, FieldBounds>; instants: Record<string, number>; shapes: Record<string, FieldShape>; enums: Record<string, string[]>; formats: Record<string, string>; uniqueGroups: string[][]; defaults: Record<string, DefaultValue> }> {
  const table: Record<string, { prefix: string; columns: Column[]; bounds: Record<string, FieldBounds>; instants: Record<string, number>; shapes: Record<string, FieldShape>; enums: Record<string, string[]>; formats: Record<string, string>; uniqueGroups: string[][]; defaults: Record<string, DefaultValue> }> = {};
  const uniques: Array<[string, string[]]> = [];
  const indexesByEntity: Record<string, string[][]> = Object.create(null);
  for (const rule of svc.rules) {
    if (rule.kind === 'index') {
      const parts = rule.path.split('.');
      const fields = rule.fields ?? (parts.length === 2 ? [parts[1]] : []);
      if (parts.length === 2 && fields.length > 0) (indexesByEntity[parts[0]] ??= []).push(fields);
      continue;
    }
    if (rule.kind !== 'unique') continue;
    uniques.push([rule.path.split('.')[0], rule.fields]);
  }
  for (const decl of mod.types) {
    // Only record shapes are storable; aliases point at one. A DTO (no store
    // call names it) is not storable at all.
    if (decl.type.kind !== 'record') continue;
    if (entities !== null && !entities.includes(decl.name)) continue;
    const groups = uniques.filter(([entity]) => entity === decl.name).map(([, fields]) => fields);
    table[decl.name] = {
      prefix: decl.name.toLowerCase() + ':',
      // The kv facade validates an aggregate field against the entity shape,
      // exactly like the sql facade does: without the columns every
      // io.aggregate on kv died on `meta.columns.some` with a 500.
      columns: recordColumns(mod, decl, groups, MYSQL, indexesByEntity[decl.name] ?? []),
      bounds: entityBounds(mod, decl),
      instants: entityInstants(mod, decl),
      shapes: entityShapes(mod, decl),
      enums: entityEnums(mod, decl),
      formats: entityFormats(mod, decl),
      uniqueGroups: groups,
      defaults: entityDefaults(mod, decl),
    };
  }
  return table;
}

function sqlEntityStores(mod: ModuleNode, svc: ServiceNode, entities: string[] | null = null): Record<string, { table: string; columns: unknown[]; bounds: Record<string, FieldBounds>; instants: Record<string, number>; shapes: Record<string, FieldShape>; enums: Record<string, string[]>; formats: Record<string, string>; uniqueGroups: string[][]; defaults: Record<string, DefaultValue> }> {
  const table: Record<string, { table: string; columns: unknown[]; bounds: Record<string, FieldBounds>; instants: Record<string, number>; shapes: Record<string, FieldShape>; enums: Record<string, string[]>; formats: Record<string, string>; uniqueGroups: string[][]; defaults: Record<string, DefaultValue> }> = {};
  const uniquesByEntity: Record<string, string[][]> = {};
  const indexesByEntity: Record<string, string[][]> = Object.create(null);
  for (const rule of svc.rules) {
    if (rule.kind === 'index') {
      const parts = rule.path.split('.');
      const fields = rule.fields ?? (parts.length === 2 ? [parts[1]] : []);
      if (parts.length === 2 && fields.length > 0) (indexesByEntity[parts[0]] ??= []).push(fields);
      continue;
    }
    if (rule.kind !== 'unique') continue;
    (uniquesByEntity[rule.path.split('.')[0]] ??= []).push(rule.fields);
  }
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    if (entities !== null && !entities.includes(decl.name)) continue;
    const groups = uniquesByEntity[decl.name] ?? [];
    table[decl.name] = {
      table: decl.name.toLowerCase(),
      columns: recordColumns(mod, decl, groups, MYSQL, indexesByEntity[decl.name] ?? []),
      bounds: entityBounds(mod, decl),
      instants: entityInstants(mod, decl),
      shapes: entityShapes(mod, decl),
      enums: entityEnums(mod, decl),
      formats: entityFormats(mod, decl),
      uniqueGroups: groups,
      defaults: entityDefaults(mod, decl),
    };
  }
  return table;
}

export function pickService(mod: ModuleNode, name?: string): ServiceNode | null {
  if (name) return mod.services.find((svc) => !svc.external && svc.name === name) ?? null;
  return mod.services.find((svc) => !svc.external) ?? null;
}

export function routeOf(op: OpNode): string | null {
  // B273: an internal op is not published, so it has no route even when a
  // clause slipped through check: the request path must not reach it.
  if (op.internal) return null;
  const clause = op.clauses.find((c) => c.kind === 'route');
  return clause && clause.kind === 'route' ? clause.value : null;
}

// B117: a kv alias bound to redis in a sql-storing service is a second store.
// The local environment (the one compose and `arcod run` use) decides, the
// same rule resolveDialect follows; a build for another environment must add
// its own redis bind to get the split.
function redisKvAlias(mod: ModuleNode, svc: ServiceNode): CapUse | null {
  if (storageKind(svc) !== 'sql') return null;
  const binds = localEnvironment(mod)?.binds ?? [];
  for (const use of svc.uses) {
    if (!(use.capability === 'kv' || use.capability.endsWith('.kv'))) continue;
    if (binds.some((bind) => bind.alias === use.alias && bind.provider === 'redis')) return use;
  }
  return null;
}

// B124: a store without a declared `ttl` keeps its records (0 = no expiry).
// The 999 s that used to be the silent default expired every entity row after
// ~16 minutes, which is data loss, not a cache policy. Messages carry their
// own key (`CONFIG.instant`) so a one-time link still expires when `ttl` is
// declared, and not at all when it is not.
function useTtlMs(use: CapUse | null): number {
  const ttl = use?.params.ttl;
  if (!ttl) return 0;
  if (ttl.kind === 'duration') return durationMs(ttl.value, ttl.unit);
  if (ttl.kind === 'literal' && typeof ttl.value === 'number') return ttl.value * 1000;
  return 0;
}

export function storageTtlMs(svc: ServiceNode): number {
  return useTtlMs(storageUse(svc));
}

export function durationMs(value: number, unit: string): number {
  const table: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return value * (table[unit] ?? 1000);
}

function sizeBytes(value: number, unit: string): number {
  const normalized = unit.toLowerCase();
  if (normalized === 'kb') return value * 1024;
  if (normalized === 'mb') return value * 1024 * 1024;
  if (normalized === 'gb') return value * 1024 * 1024 * 1024;
  return value;
}

// A bytes parameter is the body wherever it sits in the signature: a path
// parameter usually comes first (`uploadDocument(roomId, content: bytes)`),
// and reading only params[0] left the limit at 64 KiB and the name at
// `roomId` (issue #115). The first bytes parameter owns the ceiling.
export function bytesParamOf(mod: ModuleNode, op: OpNode): OpNode['params'][number] | null {
  return op.params.find((param) => {
    const resolved = resolveType(mod, param.type);
    return resolved.kind === 'named' && resolved.name === 'bytes';
  }) ?? null;
}

export function bodyLimits(mod: ModuleNode, op: OpNode): { min: number; max: number } {
  const param = bytesParamOf(mod, op);
  if (!param) return { min: 1, max: 64 * 1024 };
  const resolved = resolveType(mod, param.type);
  if (resolved.kind !== 'named' || resolved.name !== 'bytes') return { min: 1, max: 64 * 1024 };
  let min = 1;
  let max = 64 * 1024;
  for (const arg of resolved.args) {
    if (arg.name === 'min' && arg.value.kind === 'literal' && typeof arg.value.value === 'number') min = arg.value.value;
    if (arg.name === 'max') {
      if (arg.value.kind === 'literal' && typeof arg.value.value === 'number') max = arg.value.value;
      if (arg.value.kind === 'duration') max = sizeBytes(arg.value.value, arg.value.unit);
    }
  }
  return { min, max };
}

function resolveType(mod: ModuleNode, type: TypeExpr): TypeExpr {
  let current = type;
  for (let depth = 0; depth < 8; depth++) {
    if (current.kind !== 'named') return current;
    const named = current;
    const decl = mod.types.find((item) => item.name === named.name);
    if (!decl) return named;
    current = decl.type;
  }
  return current;
}

// B212: the status a module declared for its own error, or null when the name
// is built-in or says nothing. The surfaces (openapi, graphql, grpc, kits)
// read it through statusForError so one table serves every emitter.
export function declaredErrorStatus(mod: ModuleNode, name: string): number | null {
  return mod.errors.find((decl) => decl.name === name)?.status ?? null;
}

export function statusForError(name: string, declared?: number | null): number {
  // B212: a module's own error carries `status N`; the built-in table is the
  // fallback, and the kits read the same number the Node runtime answers with.
  return declared ?? errorInfo(name).status;
}

// The Go kit answers a declared error with the same message the Node runtime
// sends, so a client cannot tell which language generated the service.
export function messageForError(name: string): string {
  return errorInfo(name).message;
}

// What `auth`, `roles:` and `owner:` mean to a caller. OpenAPI has no keyword
// for the last two and GraphQL has none for any, so both emitters publish these
// sentences; the wording lives here once, next to the status table they read.
export function accessNotes(op: OpNode): string[] {
  if (!op.auth) return [];
  const notes: string[] = [];
  const roles = op.clauses.find((clause) => clause.kind === 'roles');
  const owner = op.clauses.find((clause) => clause.kind === 'owner');
  if (roles && roles.kind === 'roles') notes.push('Requires one of the roles: ' + roles.names.join(', '));
  if (owner) notes.push('The record must belong to the caller');
  if (notes.length === 0) notes.push('Requires an authenticated actor');
  return notes;
}

function errorInfo(name: string): { status: number; message: string } {
  const table: Record<string, { status: number; message: string }> = {
    Invalid: { status: 400, message: 'invalid request' },
    Unauthorized: { status: 401, message: 'unauthorized' },
    Forbidden: { status: 403, message: 'forbidden' },
    WrongPassword: { status: 403, message: 'wrong password' },
    NotFound: { status: 404, message: 'not found' },
    Gone: { status: 410, message: 'already consumed' },
    Conflict: { status: 409, message: 'conflict' },
    PreconditionFailed: { status: 422, message: 'precondition failed' },
    RateLimited: { status: 429, message: 'too many requests' },
    Unavailable: { status: 503, message: 'temporarily unavailable' },
  };
  return table[name] ?? { status: 500, message: name };
}

// A body is concatenated into this module's top-level scope, so a name the
// template already binds (METRICS, io, handleRecord) is a SyntaxError that
// only the container sees (B140). The list is read from the template itself:
// a hand-kept copy of runtime names would drift the first time a helper is
// renamed, and the drift would be silent.
export function runtimeTopLevelNames(): string[] {
  const names = new Set(topLevelDeclarations(SERVICE_TEMPLATE));
  for (const line of SERVICE_TEMPLATE.split('\n')) {
    const named = /^import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s/.exec(line);
    if (named) names.add(named[1]);
    const braces = /^import\s+\{([^}]*)\}\s+from\s/.exec(line);
    if (braces) {
      for (const part of braces[1].split(',')) {
        const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (alias) names.add(alias);
      }
    }
  }
  return [...names].sort();
}
