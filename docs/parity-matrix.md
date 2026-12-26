# Parity matrix: capability × language (B392)

What each runtime kit carries today. The Node kit is the reference; Go and
Python refuse a capability they do not carry in `arcod check` with the code in
the table instead of emitting a service that silently answers half the
contract. `test/parity-matrix.test.ts` probes every row through `check`.

| Capability | Node | Go | Python |
| --- | --- | --- | --- |
| HTTP contract (routes, params, errors, statuses) | yes | yes | yes |
| kv store | yes | yes | yes |
| queue publish / job consumer | yes | yes | yes |
| queue driver rabbitmq / kafka | yes | no (A160) | no (A160) |
| blob store | yes | yes | yes |
| sql store, Postgres | yes | yes | yes |
| sql store, MySQL | yes | yes | yes |
| transactional op | yes | yes | yes |
| internal op | yes | yes | yes |
| wildcard / ANY route | yes | yes | yes |
| stream / websocket | yes | yes | yes |
| vector capability | yes | yes | yes |
| saga | yes | yes | yes |
| llm capability | yes | no (A134) | no (A115) |
| ui page | yes | no (A134) | no (A115) |

Notes:

- Go carries both SQL dialects: the build picks `arcodio/pg.go` for postgres
  and `arcodio/mysql.go` for mysql (handshake v10, native and caching_sha2
  auth, text protocol, transactions and migrations). `check` still defers the
  dialect to the build because it sees no environment; the matrix test pins it.
- The Go and Python streams carry the in-process topic hub and `/ws`; both
  (like Node) also fan events out through redis when the bind is
  `bind stream -> redis(...)`: `STREAM_REDIS_URL` publishes every event, keeps
  one subscription per topic and reconnects/resubscribes after a broker loss.
  All three kits read percent-encoded credentials from the URL
  (`redis://:secret@host` or `redis://user:secret@host`) and send AUTH on
  both the subscription and the publish connection before any stream command.
  A Go stream with identity refuses a handshake without a valid bearer token
  (`?token=` or `Authorization`), and the `auth stream` canJoin guard is called
  before 101 (403 on false), like the Node kit.
- All three kv/queue clients read percent-encoded credentials from
  `KV_URL`, `QUEUE_REDIS_URL` and `REDIS_URL` (`redis://:secret@host` or
  `redis://user:secret@host`) and send AUTH on every fresh socket (Go: in
  `NewKVURL`/dial; Python: before each command, the connection is per call;
  Node: `kvStoreFromEnv`/RedisStore.authenticate). `KV_HOST`/`KV_PORT` stays
  the fallback without a URL. A database in the URL path (`redis://host/2`)
  is selected per fresh socket after AUTH (Node kv/queue, Python kv/queue, Go
  kv/queue), never silently dropped to db 0; `test/redis-db.test.ts` keeps
  the broker keyspaces apart. The stream pub/sub clients take the same path
  database: the subscribe and publish sockets send SELECT after AUTH in Node,
  Python and Go, so events land in the database the rest of the service uses
  (`test/redis-stream-reconnect.test.ts`, `test/python-stream-redis.test.ts`,
  `test/go-stream-redis.test.ts`). The queue address falls back to the kv one
  (`QUEUE_REDIS_URL` → `KV_URL`/`REDIS_URL` → `KV_HOST`:`KV_PORT`) in all
  three kits, so a single redis bound to both is shared instead of the Node
  consumer silently running in-process. `test/redis-auth.test.ts` runs the three kits
  against a broker that refuses commands until AUTH. `KV_DRIVER=memory`
  wins over a `KV_URL`/`REDIS_URL` left in the environment in all three kits
  (`test/python-kv-body.test.ts`). With `KV_DRIVER=memory` all three kits keep
  the queue in process: Node selects its memory queue driver even when
  `KV_URL`/`REDIS_URL` is set, and the Go and Python memory stores answer the
  queue list and sorted-set commands (RPUSH/LPUSH/LPOP/LLEN/LRANGE/LREM and
  ZADD/ZRANGEBYSCORE/ZREM), so publish, delayed publish and job consumers run
  without a broker (`test/node-memory-queue.test.ts`,
  `test/go-memory-queue.test.ts`, `test/python-memory-queue.test.ts`).
  The Python memory store serializes its commands under one lock, so HTTP
  handler threads and the job consumer share it without losing an INCRBY or a
  claim, as one redis connection does.
  A Go body reads and removes dead letters through `io.QueueDeadLetters` and
  `io.QueueDrop`, the Go spelling of `io.dead`/`io.drop`; `test/go-memory-queue.test.ts`
  drives both on the memory store (a failing job reports payload, attempts and
  lastError, a missing payload answers false). Python bodies may call the
  capability names dead/drop or Node's queueDead/queueDeadDrop; both aliases are
  on the facade and A121 accepts them (`test/check-python-queue.test.ts`).
  All three kits read a dead letter line as `{ payload, attempts, lastError }`:
  a plain line that is not an envelope is its payload with no retry history,
  an envelope's attempts and lastError fall back to 0 and "" when they are
  not the declared types, and the drop matches the payload as JSON without
  depending on key order; true and 1 are different payloads (Python's `==`
  used to call them equal) and 1.0 in a line matches the number 1
  (`test/queue-dead-entry.test.ts` pins queueCanonical on true/1/1.0 and runs
  the Node facade against a broker holding such a line;
  `test/go-memory-queue.test.ts` and `test/python-memory-queue.test.ts` pin
  the same reading on their memory stores, both with a `retry: 1` job that
  requeues once and reaches attempts 2, the Python one with a line planted
  straight into the store and the Go one with an envelope whose attempts is
  "3" and lastError is 7; both memory stores also pin the true/1/1.0 drop
  pairs).
  Every publisher stamps a fresh uuid on the envelope (`id`), Node with
  `randomUUID()`, Go through `queueMessageID()` and Python with `uuid4()`, on
  both immediate and delayed publishes: a consumer in any kit therefore sees a
  non-empty `io.messageId`/`io.message_id` whatever kit published the message
  (`test/go-memory-queue.test.ts` pins the Go envelope, `test/python-queue.test.ts`
  the Python one).
  All three consumers read the job envelope tolerantly, with the dead-letter
  reader's rules: JSON `null` is a message with a null payload and no retry
  history (Node used to throw on `envelope.id` and stop the loop); a
  non-number or boolean `attempts` counts as 0 and a fractional number
  truncates toward zero, so `"abc"` requeues once instead of looping forever
  or dead-lettering the whole envelope as unreadable, and 2.9 counts as 2
  (`test/queue.test.ts`, `test/python-job.test.ts`,
  `test/go-memory-queue.test.ts`). The envelope `id` also survives a requeue
  in all three kits, so a job reads the same `io.messageId`/`io.message_id`
  on attempt 2 (`test/queue-message-id.test.ts`, `test/python-job.test.ts`).
  A service whose store is sql publishes through the outbox row and still
  reaches the dead letter of a failing job with io.dead/io.drop: the broker
  holds it, not the sql store (test/sql-queue-dead.test.ts, sql memory driver).
  Outbox parity is partial: Node routes sql+queue publishes through
  `arcod_outbox` and runs the relay, and automatically wraps an op that both
  writes and publishes in one transaction. The Python sql client carries the
  same store methods (`outbox_append/outbox_pending/outbox_mark`,
  `test/python-outbox-sql.test.ts`), its `publish`/`publishLater` write the
  row and `outbox_loop` relays it (`test/python-outbox-publish.test.ts`); an
  explicitly `transactional op` commits the write and the event together. The Go kit
  carries the same store methods (`OutboxAppend/OutboxPending/OutboxMark`,
  `test/go-outbox-sql.test.ts`); on a sql+queue service
  `QueuePublish/QueueLater` write the row instead of the broker, main calls
  `EnableOutbox` and starts `OutboxLoop` to relay committed rows, and an
  `effects`-only op that writes and publishes gets the same automatic
  transaction as Node (`test/go-outbox-sql.test.ts`). The Python automatic
  tx for `effects`-only ops remains the open gap.
- Multi-store sql (two sql aliases with a `store <Record> -> <alias>` rule
  each) is carried by the Node kit. The Go kit has one sql client
  (mysql.go/pg.go read MYSQL_URL or DATABASE_URL), so a second sql alias is
  refused with A134 (`uses <alias>: sql`), and the Python kit refuses it
  the same way with A115; neither silently sends the second base's tables to
  the first database.
- One kv store per service in all three kits: a second kv alias is refused
  by check with A156 (a body has one kv door and the kit opens one kv client,
  so the second alias would silently share the first store). One kv alias
  beside a sql store is the B117 split and stays valid.
- One queue store and one stream broker per service: a second queue alias
  is refused with A157 and a second stream alias with A158. Every kit builds
  one queue client: Node selects AMQP_URL/KAFKA_BROKERS/QUEUE_REDIS_URL, while
  Go and Python read QUEUE_REDIS_URL/KV_URL/REDIS_URL (the Redis list protocol)
  and a Go/Python queue alias bound to rabbitmq or kafka is refused with A160.
  All three build one pub/sub client (STREAM_REDIS_URL), and topics/channels
  carry no alias, so a second alias would share the first broker silently.
- One alias for the single-env capabilities: blob, vector, olap, mail,
  identity and llm read one env block per service, so a second alias is refused with
  A159 rather than silently sharing the first client.
- The RabbitMQ and Kafka queue drivers live only in the Node kit. A Go or
  Python service whose queue alias is bound to `rabbitmq` or `kafka` is refused
  with A160 (`test/queue-broker-language.test.ts`): its Redis-only client would
  start and lose every message. Queue publish/job consumer still works in all
  three kits over Redis.
- A Python/Go service that declares a refused feature still gets its other
  diagnostics; the table names the diagnostic that marks the missing runtime.
- Rows move to `yes` only with an e2e/runtime test for that language, never by
  editing this table alone.
