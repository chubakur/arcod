// Capability signatures are the only library knowledge a body-generation
// prompt needs. The compiler never asks the model to pick a package: the
// model names an effect, the environment binds a provider.
//
// Signatures are written in terms of ids, not storage keys: key layout,
// prefixes and TTL are the adapter's business, not the body's.
import type { ServiceNode } from './ast.ts';
export interface CapabilitySpec {
  effects: Record<string, string>;
  short: Record<string, string>;
  notes?: string;
}

export const CAPABILITIES: Record<string, CapabilitySpec> = {
  kv: {
    effects: {
      get: 'load(id: string) -> { b: string, h: string | null } | null',
      set: 'save(id: string, record: { b: string, h: string | null }) -> void',
      del: 'del(id: string) -> void',
      has: 'has(id: string) -> boolean',
      takeIf: 'takeIf(id: string, record) -> boolean',
      seen: 'seen(id: string) -> boolean',
      scan: 'scan() -> list<{ id: string, b: any }>',
      insert: 'insert(entity: string, record: any) -> any',
      fetch: 'fetch(entity: string, id: string) -> any | null',
      update: 'update(entity: string, id: string, patch: any, guard?: any) -> any',
      updateWhere: 'updateWhere(entity: string, where: any, patch: any) -> { updated: int, record: any | null }',
      remove: 'remove(entity: string, id: string) -> bool',
      find: 'find(entity: string, query: { where?: any, order?: string, limit?: int, cursor?: string, near?: { vector: list<float>, field?: string } }) -> { items: list<any>, next: string | null }',
      count: 'count(entity: string, query: { where?: any }) -> int',
      aggregate: 'aggregate(entity: string, query: { field: string, op: string, where?: any }) -> number | null',
      incr: 'incr(entity: string, id: string, field: string, by: number) -> number',
      counter: 'counter(id: string, by?: number) -> number',
      claim: 'claim(id: string, ttlSeconds?: int) -> boolean',
      release: 'release(id: string) -> boolean',
    },
    short: {
      get: 'load(id) -> {b,h}|null',
      set: 'save(id, {b,h})',
      del: 'del(id)',
      has: 'has(id) -> bool',
      takeIf: 'takeIf(id, record) -> bool',
      seen: 'seen(id) -> bool',
      scan: 'scan() -> list<{id,b}>',
      insert: 'insert(entity, record)',
      fetch: 'fetch(entity, id) -> record|null',
      update: 'update(entity, id, patch, {if})',
      updateWhere: 'updateWhere(entity, where, patch) -> {updated, record}',
      remove: 'remove(entity, id) -> bool',
      find: 'find(entity, {where,order,limit,cursor,near})',
      count: 'count(entity, {where}) -> int',
      aggregate: 'aggregate(entity, {field,op,where}) -> num|null',
      incr: 'incr(entity, id, field, by) -> num',
      counter: 'counter(id, by?) -> num',
      claim: 'claim(id, ttlSeconds?) -> bool',
      release: 'release(id) -> bool',
    },
    notes: 'claim takes a raw key in one SET NX and answers whether this caller won: two replicas with one key get exactly one true, and the ttl frees the key again; release(id) deletes that same raw key and answers whether it was held, so a refusal can free the station instead of waiting out the ttl (del/has stay on the msg: record space and never touch a claim). counter is one bare integer at the raw key, not a record: a single INCRBY — the key io.KV.Incr moves in Go and io.counter moves in Python, so two languages number one resource (B174). has tells whether the message still exists; seen tells whether it was already consumed. takeIf deletes only when the stored value equals expected. update(entity, id, patch, { if: { version: 3 } }) writes only while the stored record still holds the named values and answers Conflict (409) otherwise; without the fourth argument it is the unconditional read-modify-write. updateWhere is the same guard with arithmetic steps and a count instead of a 409. incr(entity, id, field, by) adds to one numeric field in a single store step, so two racing writers never lose a step; a missing record is NotFound and a non-numeric field or step is Invalid. find(entity, { near: { vector, field? } }) answers the nearest rows first: near is its own order, the limit is the topK and next is null; Postgres casts the declared list<float> column to vector and orders by the pgvector distance operator, while a MySQL or kv binding refuses the option by name.',
  },
  identity: {
    effects: {
      actor: 'actor() -> { id: string, name: string, email: string, admin: boolean } | null',
      users: 'users() -> list<{ id: string, name: string, email: string }>',
    },
    short: {
      actor: 'actor() -> {id,name,email,admin}|null',
      users: 'users() -> list<{id,name,email}>',
    },
    notes: 'Tokens are verified against the provider JWKS; roles and email come from the token. email is what the provider asserted, so a service can write to the signed-in user without trusting a body field; it is an empty string when the token carries no address.',
  },
  blob: {
    effects: {
      put: 'blobPut(id: string, value: string, type: string?) -> void',
      get: 'blobGet(id: string) -> string | null',
      // Binary payloads travel byte-for-byte (B79): a base64 string cost 33%
      // and every consumer decoded it again. The string pair stays for text.
      putBytes: 'blobPutBytes(id: string, value: bytes, type: string?) -> void',
      getBytes: 'blobGetBytes(id: string) -> bytes | null',
      // B274: an object larger than memory goes through a stream: the source is
      // an async iterable of bytes and the read side is one too.
      putStream: 'blobPutStream(id: string, source: stream, type: string?) -> void',
      getStream: 'blobReadStream(id: string) -> stream | null',
      del: 'blobDelete(id: string) -> void',
      // B205: a tree of objects needs a page, not a name per call; a stat is
      // metadata without bytes; a signed URL lets a client move bytes without
      // the service. type is null in a listing: S3 ListObjectsV2 carries no
      // content type, so blobStat is the one that answers it.
      list: 'blobList(prefix: string, limit: int?, cursor: string?) -> { items: list<{ key: string, size: int, type: string | null }>, next: string | null }',
      stat: 'blobStat(id: string) -> { size: int, type: string | null } | null',
      sign: 'blobSign(id: string, method: string?, ttlSeconds: int?) -> string',
    },
    short: {
      put: 'blobPut(id, value)',
      get: 'blobGet(id) -> string|null',
      putBytes: 'blobPutBytes(id, bytes)',
      getBytes: 'blobGetBytes(id) -> bytes|null',
      putStream: 'blobPutStream(id, source)',
      getStream: 'blobReadStream(id) -> stream|null',
      del: 'blobDelete(id)',
      list: 'blobList(prefix, limit?, cursor?) -> {items, next}',
      stat: 'blobStat(id) -> {size,type}|null',
      sign: 'blobSign(id, method?, ttlSeconds?) -> string',
    },
    notes: 'Objects, not rows. The adapter owns bucket and naming.',
  },
  // One call, no conversation state: history belongs to the service, the
  // provider only turns messages into a reply. Local and cloud models expose
  // the same contract, so a body never names a vendor.
  llm: {
    effects: {
      chat: 'chat(messages: list<{ role: string, content: string }>, system: string | null, tools: list<{ name: string, description: string?, parameters: any }>?) -> { content: string, model: string, usage: { prompt: int, completion: int, total: int }, toolCalls: list<{ id: string, name: string, arguments: any }> }',
      model: 'model() -> string',
      embed: 'embed(texts: list<string>) -> list<list<float>>',
    },
    short: {
      chat: 'chat(messages, system, tools?) -> {content,model,usage,toolCalls}',
      model: 'model() -> string',
      embed: 'embed(texts) -> list<list<float>>',
    },
    notes: 'messages are {role: user|assistant|system, content}. tools is the allow-list the model may ask for (name, description, JSON-schema parameters); a reply that asks carries toolCalls [{id, name, arguments}] and content is "" when the model sent no prose. embed turns texts into vectors through the same endpoint (LLM_EMBED_MODEL or LLM_MODEL). The adapter owns the wire format; the body never sees a vendor.',
  },
  // Outbound HTTP to one declared host. The binding names the base URL, the
  // effect names the path: a body can ask for /v1/send, never for another host,
  // so an allow-list is the environment, not a string the body carries.
  endpoint: {
    effects: {
      call: 'call(alias: string, method: string, path: string, body: string | null, headers: any) -> { status: int, body: string }',
    },
    short: {
      call: 'call(alias, method, path, body?, headers?) -> {status, body}',
    },
    notes: 'Outbound HTTP through the bound endpoint provider. The bind carries the base URL (endpoint(url: "https://api.example.com")), so the body chooses only the path and headers; a non-2xx answer is a value { status, body }, not an exception. An absolute URL or a //host path is Forbidden before the request leaves.',
  },
  // Same record contract as kv, different provider: the body cannot tell
  // whether the row lives in Redis or MySQL.
  sql: {
    effects: {
      get: 'load(id: string) -> { b: string, h: string | null } | null',
      set: 'save(id: string, record: { b: string, h: string | null }) -> void',
      del: 'del(id: string) -> void',
      has: 'has(id: string) -> boolean',
      takeIf: 'takeIf(id: string, record) -> boolean',
      seen: 'seen(id: string) -> boolean',
      scan: 'scan() -> list<{ id: string, b: any }>',
      insert: 'insert(entity: string, record: any) -> any',
      fetch: 'fetch(entity: string, id: string) -> any | null',
      update: 'update(entity: string, id: string, patch: any, guard?: any) -> any',
      updateWhere: 'updateWhere(entity: string, where: any, patch: any) -> { updated: int, record: any | null }',
      remove: 'remove(entity: string, id: string) -> bool',
      find: 'find(entity: string, query: { where?: any, order?: string, limit?: int, cursor?: string, near?: { vector: list<float>, field?: string } }) -> { items: list<any>, next: string | null }',
      count: 'count(entity: string, query: { where?: any }) -> int',
      aggregate: 'aggregate(entity: string, query: { field: string, op: string, where?: any }) -> number | null',
      incr: 'incr(entity: string, id: string, field: string, by: number) -> number',
    },
    short: {
      get: 'load(id) -> {b,h}|null',
      set: 'save(id, {b,h})',
      del: 'del(id)',
      has: 'has(id) -> bool',
      takeIf: 'takeIf(id, record) -> bool',
      seen: 'seen(id) -> bool',
      scan: 'scan() -> list<{id,b}>',
      insert: 'insert(entity, record)',
      fetch: 'fetch(entity, id) -> record|null',
      update: 'update(entity, id, patch, {if})',
      updateWhere: 'updateWhere(entity, where, patch) -> {updated, record}',
      remove: 'remove(entity, id) -> bool',
      find: 'find(entity, {where,order,limit,cursor,near})',
      count: 'count(entity, {where}) -> int',
      aggregate: 'aggregate(entity, {field,op,where}) -> num|null',
      incr: 'incr(entity, id, field, by) -> num',
    },
    notes: 'Rows, not keys. The adapter owns the table and TTL. update(entity, id, patch, { if: { version: 3 } }) re-reads the row under a lease and writes it only while it still holds the named values; a stale precondition is Conflict (409) and the row is untouched. updateWhere is the same guard with arithmetic steps and a count instead of a 409. incr(entity, id, field, by) is one UPDATE with field = field + ?, so two racing writers never lose a step; a missing row is NotFound and a non-numeric field is Invalid. find(entity, { near: { vector, field? } }) orders by distance: Postgres casts the declared list<float> column to vector and asks the pgvector operator, a MySQL or kv binding refuses near by name.',
  },
  // Server-to-client events. The body publishes, the page subscribes; the
  // provider is the transport, so a body never names a protocol or a broker.
  stream: {
    effects: {
      publish: 'publish(topic: string, message: any) -> number',
    },
    short: {
      publish: 'publish(topic, msg) -> n',
    },
    notes: 'topic is a plain string chosen by the body, e.g. "room:" + code. Returns how many clients received it; 0 means nobody is listening, which is not an error. With a redis binding every replica receives every event, so websocket clients may sit on any replica.',
  },
  // Reliable asynchronous handoff between operations. The body only
  // publishes; consumers are declared in the model — `job ... { on: alias.topic }`
  // — and the runtime owns the lifecycle: start, stop, graceful shutdown,
  // retry with a dead letter. None of that is body code.
  queue: {
    effects: {
      publish: 'publish(topic: string, message: any) -> boolean',
      publishLater: 'publishLater(topic: string, message: any, delaySeconds: int) -> boolean',
      cancel: 'cancelJob(topic: string, id: string) -> boolean',
      dead: 'dead(topic: string) -> list<{ payload: any, attempts: number, lastError: string }>',
      drop: 'drop(topic: string, payload: any) -> boolean',
    },
    short: {
      publish: 'publish(topic, msg) -> bool',
      publishLater: 'publishLater(topic, msg, delaySeconds) -> bool',
      cancel: 'cancelJob(topic, id) -> bool',
      dead: 'dead(topic) -> list',
      drop: 'drop(topic, payload) -> bool',
    },
    notes: 'Returns true when the broker accepted the message. Delivery to the consumer is at-least-once: a failed body (exception or { error }) is retried up to the job retry count, then moved to the dead letter queue, where dead(topic) reads it; drop(topic, payload) takes the first entry carrying that payload out of the list (false when there is none), so a replayed message does not stay there forever. publishLater(topic, message, delaySeconds) is the same publish with a due time: the message lands in the topic only when the delay has passed, and the consumer makes it arrive without any timer in the service — there is no scheduler, so a topic nobody consumes holds its delayed messages. The count is whole seconds, 0 publishes right away. The publish stamps an id on the message; inside a job body that id is io.messageId (Go: io.MessageID(), Python: io.message_id), and io.signal is the AbortSignal of that message — both exist only in a job, an operation sees null for each (Go: the empty string, Python: None). An operation cancels a running job by the id it published: effect cancel calls cancelJob(topic, id), which raises the broker flag; the consumer aborts io.signal, so a body hands it to io.remote(..., { signal: io.signal }). A cancelled message is acked: no retry, no dead letter.',
  },
  ids: {
    effects: {
      new: 'new() -> string',
    },
    short: { new: 'new() -> id' },
    notes: 'Returns a v4 uuid.',
  },
  hash: {
    effects: {
      hash: 'hash(password: string) -> string',
      verify: 'verify(password: string, hash: string) -> boolean',
      digest: 'digest(algo: string, text: string) -> string',
      hmac: 'hmac(algo: string, key: string, text: string) -> string',
    },
    short: {
      hash: 'hash(password)',
      verify: 'verify(password, hash) -> bool',
      digest: 'digest(algo, text) -> hex',
      hmac: 'hmac(algo, key, text) -> hex',
    },
    notes: 'hash returns a salted scrypt record; verify compares in constant time. digest and hmac are deterministic content hashes over sha256 or sha512 and return lowercase hex; an unknown algorithm is Invalid.',
  },
  // Analytical writes land in a column store, not in the record store: the
  // typed select groups and aggregates by the columns of a declared type, and
  // the body never writes SQL unless it asks for the raw escape hatch (B95).
  // The surface is declared ahead of the driver: the plan is B95.1 → B95.3,
  // and until the adapter exists the provider carries noRuntime, so check
  // refuses a service that tries to use it (A083) instead of generating calls
  // that write nowhere.
  olap: {
    effects: {
      append: 'olapAppend(entity: string, record: any, options?: { idempotencyKey?: string }) -> void',
      appendMany: 'olapAppendMany(entity: string, records: list<any>, options?: { idempotencyKey?: string }) -> void',
      select: 'olapSelect(entity: string, query: { where?: any, groupBy?: list<string>, metrics?: list<{ name: string, op: string, field: string, distinct?: boolean }>, order?: string, limit?: int }) -> list<any>',
      sql: 'olapSql(sql: string, params?: any) -> list<any>',
    },
    short: {
      append: 'olapAppend(entity, record, {idempotencyKey})',
      appendMany: 'olapAppendMany(entity, records, {idempotencyKey})',
      select: 'olapSelect(entity, {where,groupBy,metrics,order,limit})',
      sql: 'olapSql(sql, params) -> list',
    },
    notes: 'appendMany writes a list of rows in one INSERT, checking every row before the request, so a batch of 200 is one round trip and one bad column refuses the whole batch; append writes one row (the same call with a list of one) and is at-least-once: a retried job may write it twice, so a count that must not inflate uses distinct on the id or names the batch with { idempotencyKey } — the key becomes ClickHouse insert_deduplication_token, so the same job run twice lands once (an empty or non-string key is Invalid; without a key the behaviour is unchanged). select is typed — groupBy, metrics (sum/count/avg/min/max) and order are checked against the declared columns. sql is the raw escape hatch: SELECT/WITH only, one statement, values through params, never string interpolation.',
  },
  // One letter per call. The provider owns the transport (a dev Mailpit or a
  // production SMTP relay), the body owns the letter itself; no templates,
  // attachments or bounce webhooks in v1 (B96). A bad address is Invalid, a
  // dead relay is Unavailable — the job retries and dead-letters, so a body
  // checks a status instead of listening for a bounce.
  mail: {
    effects: {
      send: 'mailSend(message: { from: string, to: email | list<email>, cc?: list<email>, bcc?: list<email>, subject: string, text: string }) -> void',
    },
    short: {
      send: 'mailSend({from,to,cc,bcc,subject,text})',
    },
    notes: 'send delivers one plain-text letter through the bound transport. from must be an address the relay accepts; to is one address or a list, and cc/bcc are optional lists — one letter (one DATA) goes to every envelope recipient in one connection. An empty list or a malformed address in a list is Invalid before the socket opens, naming the address; a refused or dropped connection is Unavailable. Delivery is at-most-once per call: a retried job resends, so an op that must not write twice checks the status it stored first.',
  },
  // Embeddings live next to the rows that own them, not in a second system the
  // body has to keep in sync: upsert replaces the vector for one id, search
  // asks the store for the nearest rows in distance order (B276).
  vector: {
    effects: {
      upsert: 'vectorUpsert(collection: string, id: string, embedding: list<float>, metadata: any?) -> void',
      search: 'vectorSearch(collection: string, embedding: list<float>, options: { topK?: int, filter?: any }?) -> list<{ id: string, score: float, metadata: any }>',
      probe: 'vectorProbe() -> void',
    },
    short: {
      upsert: 'vectorUpsert(collection, id, embedding, metadata?)',
      search: 'vectorSearch(collection, embedding, {topK,filter}?) -> list<{id,score,metadata}>',
    },
    notes: 'A collection is a name, not a table: the adapter owns the one table and the ANN index. score is cosine similarity (1 - distance), so a higher score is nearer and the list is already in that order; topK defaults to 10 and is capped at 1000. filter is a metadata containment test ({ tenant: "a" }), applied before the distance order. The binding may declare dim, and then every vector must have that width — a mismatch is Invalid. Only Postgres with pgvector serves this capability today; Node and Python carry it, and a Go service that names it is refused by build.',
  },
};

export function capabilityFor(name: string): CapabilitySpec | null {
  const key = name.includes('.') ? name.split('.').pop()! : name;
  // hasOwn first: the key comes from a `use capability` clause, and a name
  // like toString would otherwise answer a prototype member.
  return Object.hasOwn(CAPABILITIES, key) ? CAPABILITIES[key] : null;
}

// The model names a capability, never a provider. kv and sql expose the same
// record contract, so bodies do not change when the environment swaps Redis
// for MySQL.
export function storageKind(svc: ServiceNode): 'kv' | 'sql' | null {
  for (const use of svc.uses) {
    if (use.capability === 'kv' || use.capability.endsWith('.kv')) return 'kv';
    if (use.capability === 'sql' || use.capability.endsWith('.sql')) return 'sql';
  }
  return null;
}

export function storageUse(svc: ServiceNode) {
  return svc.uses.find((use) => use.capability === 'kv' || use.capability.endsWith('.kv')
    || use.capability === 'sql' || use.capability.endsWith('.sql')) ?? null;
}

export function signatureFor(alias: string, op: string): string | null {
  const spec = capabilityFor(alias);
  return spec?.effects[op] ?? null;
}

export function shortFor(alias: string, op: string): string | null {
  const spec = capabilityFor(alias);
  return spec?.short[op] ?? spec?.effects[op] ?? null;
}
