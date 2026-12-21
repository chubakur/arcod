# Examples — what each demo proves

Every directory under `examples/` is a working service, not a snippet: each
one checks clean, builds with its own inputs, and its `examples { }` block runs
against the emitted service (`node --test test/examples.test.ts` proves all
three for all of them). This page is the index: what to read a demo for, and how
to run it. `test/docs-examples.test.ts` fails when the table and `examples/`
disagree, parses the Ops column back out of each spec, and checks the Store
cell against the declared store kind, so a new demo cannot land without its row
and a renamed operation cannot leave the row behind.

| Demo | Ops | Store | What it is worth reading for |
| --- | --- | --- | --- |
| `onetimemessage` | create, read | kv (ttl 999s) | The smallest end-to-end service: a link that works once, then 410 Gone. Start here. |
| `onetimemessage-pwd` | create, read | kv (ttl 999s) | The same, with a `passwords` capability: scrypt hashing, a password checked before the payload is revealed. |
| `project1` | create, read | kv | A message API with a declared body type and an `examples` block; the reference for `arcod run`. |
| `project1-mysql` | create, read | sql (MySQL) | The same contract over the SQL adapter: migrations, typed tables, `arcod migrate`. |
| `counter-go` | set, read, bump | kv | The Go twin of a kv service: `language: go`, bodies in `impl/*.go` over the generated `arcodio` facade. `arcod test` compiles it and starts the binary, so the kit is proven live, not as text. |
| `tasks` | create, list, move | kv | `list` as a query: filter, order and limit travel to the adapter, not into the body. |
| `tasks-sql` | create, list, move | sql | The same queries on SQL, plus a deliberately honest W046: the cloud has no managed mysql. |
| `crew-rotation` | create, list, read | sql | Two services (Node and Python) on one mysql: each plan numbers its migrations from 0001, so the ledger is keyed `(service, version)` and neither service reads the other's 0001 as a checksum mismatch. The rules are declared in both, because the plan belongs to the database. |
| `tasks-sql-py` | create, list, move | sql | The Python twin of `tasks-sql`: same contract, same examples, bodies in Python over the generated `arcodsql` facade. `live-db` runs it on mysql and postgres. |
| `geofence-pricing` | create, read, list | sql (MySQL) | An indexed `string` is a key: `index Zone.label` lands as `VARCHAR(191)` + `KEY`, `unique Zone.slug` as `VARCHAR(40)`, so MySQL 8.4 accepts the migration (issue #151). |
| `mail` | enqueue, peek, dead | kv + queue | Three letters to a real relay, one Cyrillic; a stopped relay retries twice and dead-letters instead of losing the row. |
| `orders` | create | sql + queue | Atomic publish: the fact and the event land through one outbox transaction; prod deploys postgres to Yandex Cloud, prod_aws to AWS. |
| `payments` | charge | kv | A foreign service (`external service Ledger`): the amount is checked before the remote call, and a decline is a declared error, not a 500. |
| `payments-go` | charge | kv | The Go twin of `payments`: `answer, err := io.Call("Ledger", "record", …)` and `if err != nil` answer 502, so W048 stays quiet on a body that really handles the far side; a JSON 409 becomes the declared `Declined`. |
| `telehealth` | price, file | kv | Two callers (Node and Python) on one vendor: the environment binds `Insurer -> endpoint` once and every caller gets `INSURER_URL`, not just the front service. The example is a module of three files — `main.arc` (types, errors, vendor), `coverage.arc`, `claims.arc` — joined by `include`, so each service sits next to its own kit and `check` still names the file that wrote a diagnostic. |
| `saga` | start, mark, unmark, boom, peek, recordFailure, failures, failuresOf | kv | A saga with compensation: a failing step undoes the ones that already committed, and `on failure` records the run. |
| `quiz` | start, join, state, advance, vote, rate, comment | kv + stream | Live state over a stream, a host page with a QR code, and a UI built from the same ops. |
| `chat` | start, send, history | sql + llm | Dialogue history and model answers; the page is `layout: chat`; the model is bound, not called from the body. |
| `vector` | add, search | kv + llm | `io.embed` and a vector search; the embedding width comes from the bind (`dim`) and is enforced. |
| `notes-vector` | add, search | vector + llm | The same notes on `pgvector`: `io.vectorUpsert` and `io.vectorSearch` keep the table, the HNSW index and the distance order in the adapter; `arcod test` runs it on the in-process `VECTOR_DRIVER=memory` store. |
| `files` | upload, list, download, setVisibility, users | sql + identity + blob | Bytes in the blob store, metadata in the row, Keycloak identities for sharing. `list` returns `FileRef` rows (name, size, sharing), so the browser renders a listing without one fetch per file. |
| `kanban` | create, list, move, remove, image | sql + identity + blob | A per-caller board: `owner:` guards, images read back by the owner, `auth` ops. |
| `signup` | create, find | kv | Constrained types: `email`, `url`, a closed `Plan` enum and a schema default, checked at the boundary. |
| `notes-ssr` | list, create | kv | Server-rendered pages instead of a SPA: the same contract, a different `ui` kind. |
| `shelf` | put, restock, page, total | kv | The Python twin of the kv entity family: `restock` is one `updateWhere` with `{ inc }`, and `arcod test` runs it on the in-process `KV_DRIVER=memory` store, without redis. |
| `shared-module` | hello | ids | A vendored module (`use module shared.orders @1.0.0`): `arcod.lock` pins the files, `arc_modules/` holds the source and `arcod build` emits the module service into `modules/shared.orders/1.0.0/service/index.mjs` with its body from the vendored `impl/`. The same lock entry reproduces the same bundle in a second project; an unlocked `use module` is A152 before any build. |
| `export-csv` | report | hash | A Python body exporting CSV: `from io import StringIO` gives `csv.writer` an in-memory sink, `io.digest` is the export's ETag, and the build still refuses `io.open`/`open()`. `arcod test` runs it with no store at all. |
| `relay` | notify | endpoint | Outbound HTTP: the bind owns the host and the body names only the path (`io.call`); W053 rejects a literal absolute URL at check time. |
| `gateway` | forward | kv + endpoint | An API gateway: one `ANY /gateway/*` route reads `X-Api-Key` through `request()`, counts the caller with `kv.counter` (the third request is a declared 429, answered before the upstream is called) and hands the rest of the path and the payload to the host the bind owns. |
| `nightly` | prepare, render, send | kv | A `workflow`: three steps with typed ports and explicit `needs` edges, triggered on a cron. The emitted Node runner (impl mode) executes the graph itself and persists each run; W022 remains only for triggers or steps it cannot drive yet. |
| `workflow-triage` | intake, summarize, label, decide, latest | kv | A runnable `workflow`: two branches after intake (`retry` on one, `onFail: continue` on the other), a typed join and an `after 500ms` timer fired by the emitted Node runner. |

Run one:

```bash
cd examples/signup
arcod check .          # parse, types, bindings, effects, rules
arcod test .           # the examples block, against the emitted service
arcod run --impl       # a container, if Docker is available
```

`arcod run` needs Docker for the service container; `arcod test` does not: it
builds the service in `.arcod/build` and speaks HTTP to it over a local port
with memory drivers.
