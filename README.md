# Arcod

A service specification that compiles into a working service. No manual library
selection, no drift between the model and the code.

Arcod is a language and a compiler. You write one `.arc` file — types,
operations, errors, rules, effects, infrastructure bindings — and the compiler
checks the model, builds a work plan, and generates the service, its UI, tests,
prompts for a coding model, and the environment to run it.

## Quick start

Node 24+ (the compiler is plain ESM) and, only for `arcod run`, Docker: running a
demo brings its bindings and UI up as a compose project. Nothing is published to
npm yet, so the shortest path is a clone — the first two commands are the whole
demo, no Docker needed:

```bash
git clone https://github.com/chubakur/arcod.git
cd arcod && npm ci --no-audit --no-fund

node bin/arcod.mjs check examples/quiz          # ok — the spec is clean
node bin/arcod.mjs test  examples/quiz --impl   # build, start in-process, replay: 1 passed
```

To serve a demo with its Redis and the generated UI:

```bash
node bin/arcod.mjs run examples/onetimemessage          # needs Docker
# http://localhost:8080 — create a message, open the link twice: the second read is 410 Gone
node bin/arcod.mjs run examples/onetimemessage --down
```

Your own service starts from `new`:

```bash
node bin/arcod.mjs new chat && cd chat
node ../bin/arcod.mjs check .     # the scaffold answers 501 until impl/ has bodies
node ../bin/arcod.mjs make .      # bodies from a local model (needs Ollama)
```

What a spec looks like:

```arcod
service OneTimeMessage : http {
  uses store: kv(ttl: 999s)
  uses uuid: ids

  contract {
    public op create(body: Body) -> MessageId {
      route: "POST /api/messages"
      effects: store.set, uuid.new
      errors: Invalid
      post: result != null
      on error Invalid: body != null
    }

    public op read(id: MessageId) -> Body {
      route: "GET /api/messages/:id"
      errors: NotFound, Gone
      post: !store.has(id)
    }
  }

  rules {
    invariant read.at_most_once: once(read, by: id)
    atomic read { get; del }
  }

  effects {
    allow store.get, store.del, uuid.new
  }
}

ui Web {
  kind:  spa
  route: "/"
  uses  OneTimeMessage.create, OneTimeMessage.read
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind uuid -> local
  deploy docker
}
```

A frontend appears only when a `ui` block is declared. Without it you get the
API and the service port, nothing else.

Website: <https://chubakur.github.io/arcod/> · Russian version: [README_rus.md](README_rus.md) · Roadmap: [ROADMAP.md](ROADMAP.md).

## Demos

Every demo under `examples/` is a working service, not a snippet:
[docs/examples.md](docs/examples.md) says what each one proves and how to run
it. `gateway` is the request-shaped one: a single `ANY /gateway/*` route reads
`X-Api-Key` through `request()`, counts the caller with `kv.counter` (the third
request is a declared `429`, answered before the upstream is called) and hands
the rest of the path and the payload to the host the bind owns. Every rule a record must satisfy before it is stored — and the message each
one answers — is in [docs/record-rules.md](docs/record-rules.md). Why a name
such as `toString` or `__proto__` is looked up by ownership everywhere the
compiler keys a table by a model name is
[docs/model-names.md](docs/model-names.md).

A spec file is a module header followed by declarations. The header braces hold
one `meta { ... }` block and nothing else: `type`, `enum`, `error`, `service`,
`environment` and `ui` go after the closing brace. A token that is not `meta`
inside the braces — a declaration written one brace too deep, a second `meta`
block, or a repeated meta key — is a located parse error, so a misplaced
declaration can never become a silently ignored line. Parse errors quote the
token they choked on; at end of file the token is named `end of file`, so a
spec cut in half reads `expected "}", got end of file` instead of an empty
`got ""`.

## Types

Types are part of the contract, not decoration: JSON schemas for parameters and
responses, `check` validation and prompt text are all derived from them.

```arcod
type MessageId = uuid
type Body = { author: string, text: string, attachments: list<uuid> }
type Result = Body | NotFound          // union
type Password = string?                // optional

enum Visibility { draft, published, archived }
```

A name that is neither a builtin nor declared in the module is `A088`: it used
to become an empty schema, so a typo accepted any value.

Records `{ ... }`, `list<T>`, `bytes`, `uuid`, `datetime` (ISO-8601, rendered
as `format: date-time`), `decimal`, unions, optional via `?` and parameter
defaults (`limit: number = 20`). Durations (`999s`, `24h`) are values in clauses
(`ttl: 999s`, `timeout: 30s`), not a type.

A record field may declare a scalar literal default:

```arcod
type Task = { id: TaskId, title: string, done: bool = false, dueAt: datetime? }
```

That one declaration is the whole story: the migration writes `DEFAULT 0`, the
runtime insert fills `false` only when the body omits the field (an explicit
value, including `null` on an optional field, wins), and OpenAPI publishes
`default: false` and drops the field from `required`. `check` rejects anything
that is not a literal of the field type, and keeps the literal inside the
column: `int` takes a whole number (`1.5` is `A059`), `uuid` a UUID, an enum
one of its values, a `datetime` an instant with a zone (`A059`).

A string can carry a constraint. `email` and `url` are shorthands for
`string(format: email)` and `string(format: uri)`; a declared enum closes a
set of values:

```arcod
enum Plan { free, pro, team }
type Account = { id: uuid, email: email, website: url?, plan: Plan = "free" }
```

The constraint is published where clients read it (`format: email`,
`format: uri`, `enum`), stays a plain string column in the migration, and is
enforced by the generated service before the operation body runs: a malformed
address, a URL without a scheme or a value outside the enum is `400 Invalid`
with the offending field named, not a 500 from a body that trusted the client.
`check` rejects a default that violates its own type (`A060`) and an unknown
format name (`A061`). Refinements (`min:`, `max:`, `format:`, a generic
argument) belong to a builtin name. A declared type that finally names a
builtin may be refined where it is used — `type Slug = string` plus
`Slug(max: 40)` — and the bound is published beside the reference
(`{"$ref": "#/components/schemas/Slug", "maxLength": 40}`, JSON Schema
2020-12), while arguments on a record, an enum or a union still refine
nothing and `check` answers `A086`. The same bound is the SQL column width
(`Slug(max: 40)` is `VARCHAR(40)`, a unique key stays at 191) and travels as
a note beside the field in the GraphQL and gRPC emitters, which have no
`maxLength` keyword of their own. The boundary reads the same narrowing:
with `type Slug = string(max: 40)`, `Slug(max: 12)` rejects a 13-character
value with `400 Invalid`, and a use-site bound never widens the declaration's.
`string`, `bytes`, `int`, `number`, `float` and `decimal` read
`min`/`max` (`string` also `format`), `list` and `map` take type arguments; an
argument no emitter reads is `A087`. A bound bounds the values of its type:
`int(min: 1)` rejects `1.5`, while `number(min: 0.5)` keeps fractions and
rejects only what is below; `string(min: 3, max: 5)` bounds the length in
characters, not UTF-16 units, while a `bytes` bound counts bytes —
`bytes(max: 2kb)` rejects a 1100-letter Cyrillic value because it occupies
2200 bytes, and the 400 says `bytes` rather than `characters`. A `bytes`
parameter on an operation is also that operation's request ceiling: a body
over its `max` is `400 Invalid` on that route only, so `bytes(max: 1mb)` on
`createSnapshot` accepts 178 KiB while `bytes(max: 256kb)` next to it still
refuses 300 KiB; an operation with no declared bound keeps the 64 KiB default
(B266). The Go runtime measures the same way: a Content-Length past the
route ceiling is refused before the read and `http.MaxBytesReader` caps a
chunked body, so a generated Go service cannot be fed an unbounded request.
The Python runtime refuses a Content-Length past the route ceiling before
`rfile.read`, reads a `Transfer-Encoding: chunked` body up to that same
ceiling (a chunked stream with no Content-Length is a real request, not an
empty body), a malformed `Content-Length` is `400 Invalid` rather than a
dropped socket, a broken chunk size is `400 Invalid` instead of a truncated
upload accepted as complete, a chunk that announces more than the route
ceiling is refused before its bytes (a `ffffffff` header cannot make the
handler wait for 4 GiB it may never receive), a chunk size that is not hex
digits (`0x3`, `+3`) is malformed framing rather than a smaller chunk, a stream
that stops inside the framing (no CRLF after the data, no terminating zero
chunk) is a truncated upload rather than a whole file, the trailer section is
bounded like a header section (16 KiB of trailer fields answer `431 Request
Header Fields Too Large`, and a trailer line that is not `name: value` or a
stream that stops inside the section are `400 malformed chunked body`), and
the same post-parse check names the bound (B309, B312, B313, B314, B315, B316,
B317, B318), a request that carries `Transfer-Encoding` next to
`Content-Length` is `400 Invalid` — the smuggling pair llhttp refuses, while
Go overrides Content-Length with the chunked stream — and a transfer coding
other than `chunked` is `501 NotImplemented` (B328): net/http answers `501
Unsupported transfer encoding` to `gzip`, `identity` and `gzip, chunked`, while
llhttp decoded the chunked half of a coding chain and handed the compressed
bytes to the route as a plain body, as Python did (B319). Both kits now refuse a
coding they do not decode before the body is read. A chain that names `chunked`
twice (`Transfer-Encoding: chunked, chunked`) is `400 Invalid` (B342): RFC 9112
6.1 forbids applying chunked twice, llhttp answers 400, and Python used to find
the word and decode the stream; net/http answers `501` (a documented difference).
An empty `Transfer-Encoding:` field is `400 Invalid` too (B346): llhttp answers
400, Python read it as no body (201), and net/http answers `501`.
A `Content-Length`
is a run of ASCII digits (`+3` and `1_0` are `400 Invalid`, surrounding
whitespace is trimmed, `03` is three bytes), an empty or blank `Content-Length:`
is `400 Invalid` in all three kits (B345), and two `Content-Length`
values that disagree are `400 Invalid` — a repeated identical length stays
one body, as in Go (B321). A body is read only for `POST`, `PUT` and `PATCH`:
`GET`, `HEAD` and `DELETE` carry their parameters in the URL and their body is
ignored, as in Node and Go — the same request answered 400 in Python when its
`Content-Length` was over the route ceiling, and one under the ceiling waited
for bytes the caller never sent (B322). An HTTP/1.1 request without a
`Host` field is `400 Invalid` (RFC 9112 3.2; llhttp and net/http answer the
same), while an empty `Host` stays accepted; HTTP/1.0 keeps its no-Host form
(B323). Two `Host` lines are `400 Invalid` in either HTTP version, as net/http
answers them (llhttp keeps the first; RFC 9112 3.2 makes the repeat a 400), and
two `Transfer-Encoding` lines are `400 Invalid` too — llhttp refuses the
repeat, net/http answers `501`, Python decoded the stream the header had named
twice (B324). A `Host` value with a byte outside the host grammar (RFC 3986 3.2.2)
is `400 Invalid` in all three runtimes: net/http answers `malformed Host
header`, while llhttp and the Python handler kept any value, so a Host with a
spliced second name reached a route (B325). All
three runtimes read a non-JSON body the same way: a request whose
`content-type` is not JSON (`application/octet-stream`, `text/plain`) fills
the single parameter the URL did not carry, so a file upload reaches a Go or
Python service unchanged; a raw body with two missing parameters is
`400 Invalid`, exactly as the Node reader answers it (B310). A body refused by that ceiling names the parameter and the number
(`file must be at most 2097152 bytes`), and an empty body on a route with
`min` is `file must be at least 1 bytes` rather than a missing parameter: an
empty file is a value, not an omission. An explicit `bytes(min: 0)` admits
that empty value — `""` is a zero-byte file and passes — while an operation
without `min` is a `bytes(min: 1)` route, so the same empty string is refused
with the minimum named and an absent body stays a missing parameter (B311). A `bytes` value travels as UTF-8 text
— the JSON string is the payload, with no base64 step — so `maxLength` in
OpenAPI (the only length keyword JSON Schema has) counts characters while the
runtime counts bytes; the document therefore carries `"x-arcod-unit":
"bytes"` beside the bound, and the GraphQL and proto notes say `bytes` too.
The schema,
the 400 and `A060` all read the same arguments, and so do the entity stores:
an `io.insert`/`io.update` outside a field's bound is `400 Invalid` on both
`kv` and SQL. The declared type is checked there too: a `bool` takes a
boolean, an `int` a whole number, a `bytes` or a text field a string, and a
`datetime` an ISO 8601 instant, because SQL read the string "false" as TRUE
while `kv` kept it, and a word in a datetime column was a 500 at the driver.
A datetime is stored in one spelling on every driver — UTC, milliseconds, `T`,
`Z` — so an offset in the body is converted rather than kept, and a `where`
filter names the same instant whatever its offset. A container of instants
takes that spelling at every leaf too: `list<datetime>` and `map<string,
datetime>` (nested any depth) store each element — and each map value — as the
same UTC/milliseconds text, so a row does not read back in the spelling a
caller happened to write, and a `where` filter on such a field is respelled
the same way, so the same instant with an offset finds the row. A value inside
a container that is not an instant, or a container that is not a list or map,
is `400 Invalid` there. A day the calendar does not have, a time past 23:59, or a fraction finer than a
millisecond is `400 Invalid` instead of being rolled over by one driver and
cut by the other. A patch cannot change
`id`: echoing the same value is fine, another value is `400 Invalid` on both
drivers. Full example: `examples/signup`.

A `geometry` is its own builtin: the value is WKT or GeoJSON text, and the
declaration says so everywhere. `type Zone = { id: uuid, boundary: geometry }`
keeps a `TEXT` column in both SQL dialects (a spatial extension is a
deployment choice, not a requirement the DDL imposes), publishes
`{"type": "string", "x-arcod-geometry": "wkt-or-geojson"}` in OpenAPI, a
`String` in GraphQL, and is validated by the compiler and at runtime: a
default that is not a polygon is `A060`, and an operation argument or a record
a body inserts is `400 Invalid` with the field and the reason
(`boundary is not a geometry: a ring needs at least 4 positions`). WKT
`POINT`/`LINESTRING`/`POLYGON`/`MULTI*`/`GEOMETRYCOLLECTION` with an
optional `SRID=` prefix and `Z`/`M` dimension (keyword, SRID spacing and
dimension letter are read case-insensitively, as the validator and the
in-memory predicate agree), and GeoJSON objects with the
same seven types, are accepted; a polygon ring must be closed, which is the one
rule every spatial predicate would otherwise read differently. Spatial
predicates are `where` filters on a `geometry` field and compare shapes:
`where { boundary: { contains: "POINT (0.5 0.5)" } }` asks which zone holds the
point, `intersects` which zone the area touches. The operand is validated like
any geometry and a non-geometry is `400 Invalid` naming the field, `contains`
tests the even-odd rule (the boundary itself is not "inside", as in PostGIS),
and kv/`arcod test` answer the same predicate in memory from the rule the
compiler carries. On MySQL the clause becomes
`ST_Contains(ST_GeomFromText(...))`, a GeoJSON operand goes through
`ST_GeomFromGeoJSON`, and the SRID label (whatever its case or spacing) is
stripped on both sides — the in-memory predicate ignores it too, so the same
filter answers the same rows.
The Python kit builds the same clause in both of its dialects (`SUBSTRING_INDEX`
on MySQL, `split_part` on Postgres), so a Python service answers the filter the
same way its Node sibling does. Postgres has no spatial function without
PostGIS: both stores answer `400 Invalid` naming the missing extension instead
of a page of zero rows.
`eq`/`ne`/`in` keep comparing the stored text, a shape has no order (`gt`/`lt`
are refused), and a `GEOMETRYCOLLECTION` has no single shape to compare in
memory, so kv refuses it by name.

## Commands

| Command | What it does |
|---|---|
| `arcod check [dir]` | parse, check types, bindings, effects and rules; `--json`; `--strict` turns on W013 (missing budget); `--env <name>` checks one environment; a quoted pattern such as `'examples/*/main.arc'` checks every match, reports each file by its path relative to the caller in both forms, keeps going after a file that does not parse, and fails if any has an error; `--json` answers a spec that does not parse with `{error: "parse failed", diagnostics}`; `**` spans directories, so `'projects/**'` checks the spec of every project below `projects`, at any depth |
| `arcod ast [dir]` | print the canonical AST; `--check` also runs the checks (exit 1 on an error), and `--json` adds a `diagnostics` list while keeping the AST, so a CI gate reads the status instead of the flag |
| `arcod plan [dir]` | deterministic task DAG: files, dependencies, acceptance criteria |
| `arcod openapi [dir]` | OpenAPI 3.1 on stdout: paths from `route`, schemas from `types`, errors mapped as in the runtime, examples from the `examples` block; `--service <name>` picks one service, without it every internal service contributes its paths (two services on one route is an error); `--out <file>` writes it instead of printing |
| `arcod migrate [dir]` | print the migrations of the data model and write them into `.arcod/build/migrations/` (changelog + up/down `.sql`; `arcod build` writes the same artifact); `--json`; `--dialect mysql\|postgres` picks the DDL spelling; `--service name` picks whose plan in a multi-service module (into `migrations-service-<name>/`); the service applies them on boot; files the current plan no longer owns are removed; a service bound to `olap` also gets `.arcod/build/clickhouse/schema.sql`, and `--olap-url url` (or `CLICKHOUSE_URL`) creates those ClickHouse tables over HTTP 8123 (the port is on the host only with `expose: true` in the bind), one `CREATE TABLE` per request, with `CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD` as headers |
| `arcod build --dialect postgres` | same build, Postgres client/store/migrations; MySQL is the default |
| `arcod build --env prod` | same build for a named environment: the dialect follows that environment's `bind .. -> postgres`, so dev can stay MySQL; an unknown name is refused with the declared environments |
| `arcod build [dir]` | scaffold: routes, adapters, tests, infrastructure in `.arcod/build`; bodies are TODO; `--json` reports mode, dir, dialect, files, images and bodies as one object (a reference run that stops for a missing body answers `{error, missing, advice}`; a spec that does not check answers `{error: "check failed", diagnostics}`, and a project mistake such as two bodies declaring one name answers `{error}` with exit 2) |
| `arcod build --impl` | bodies from `impl/*.mjs`, the `io` adapter, nothing invented |
| `arcod build --reference` | the same plus bodies derived from the contract for the CRUD forms (`create`/`read`/`update`/`delete`/`list` over a record or the value store); any other operation is a named gap |
| `arcod test [dir]` | boots every internal service that declares examples and runs the model's `examples` (a multi-service report prefixes each name with its service); `--json` prints the report (`{examples, rules}`, plus `diagnostics` when the spec does not pass check, `{error, missing, advice}` when a body is missing) and never prose; `--url <base>` skips build and spawn and runs the same examples against a running service (one `/healthz` probe, exit 2 when it does not answer; a `language: go` service is compiled and started with the same memory stores; without `go` on PATH its examples are reported as skipped; `--impl`/`--reference` cannot be combined, a module with several services needs `--service`) |
| `arcod make [dir]` | the whole cycle in one command: check → prompts → bodies → build → test |
| `arcod run [dir]` | build + `docker compose up --build`; a `.arcod/build/docker-compose.override.yml` you wrote is kept across the rebuild and passed as the second `-f` (after the base file), so a mock can live beside the services instead of on the host — the run line names the merged override, and `--json` adds `composeOverride`; an override without `docker-compose.yml` beside it is refused by name (`arcod build` first); the `docker info` probe gives up after 15 s and says the daemon is not answering instead of hanging |
| `arcod run --down` | stop what this project started (`docker compose down --remove-orphans`); no rebuild, the `.arcod/build` artifacts stay |
| `arcod run --detach` | start in the background, then ask `docker compose ps` what actually happened: a container that exited or restarts ends the command with exit 1, the service name, its exit code and its last 20 log lines (`  | ...`), so a migration that failed on startup shows its reason on this terminal and not only in `docker compose logs`; containers still starting are given up to 10 s. The question goes through the same `-f` list as `up`, so a mock that lives only in the override is judged by the same run — a dead mock names itself and its own log. A compose build that cannot list containers (`ps --format json` is a usage error there) keeps the old answer — the `stop:` hint and exit 0 |
| `arcod run --detach --json` | one object instead of the start lines: `mode` (reference/scaffold/impl), `name`, `version`, `build`, `url`, `port`, `services` (name/port/url per service when the module has more than one), `stop`; the compose log goes to stderr, so stdout stays parseable. `--json` without `--detach` is a usage error (a foreground run never returns), and a failed start answers `{error}` |
| `arcod providers` | capability and provider table with ports and the declaring package (`origin`, `-` for built-ins); `--json` also carries each provider's declared bind `options`; `--plugins` lists manifests found on `ARC_PLUGIN_PATH`, `./.arcod/plugins`, `~/.arcod/plugins` |
| `arcod deploy [dir]` | deployment target and `deploy.<env>.json` manifest; `--env`, `--json` (a refusal — no environment, no target, unknown provider — answers `{error}`, not a stderr line) |
| `arcod k8s [dir]` | Kubernetes objects for the compose topology (namespace, configmap, provider deployments, a Deployment and a Service per internal service, an ingress with a path per route set); `--helm` for a chart, `--out dir` to write files; `--env name` renders that environment and an undeclared one is refused (exit 1) like `terraform` |
| `arcod terraform [dir]` | Terraform for the cloud view: network, managed services for the binds, secrets as variables; `--env`, `--out dir`; Yandex Cloud or AWS |
| `arcod prompts [dir]` | prompts only: compact by default, `--full` for the detailed task prompt (header, contract, io list, storage shape); `--max-tokens`, `--json` |
| `arcod impl [dir]` | generate operation bodies with a local model: `--model`, `--endpoint`, `--dry-run`, `--no-cache`, `--allow-remote`, `--json` |
| `arcod fmt [dir|pattern]` | canonical AST formatter on stdout; `--check` fails if not formatted; `--write` rewrites the spec; a quoted pattern such as `'examples/*/main.arc'` checks or rewrites every match, reports each file by path and needs `--check` or `--write`; with `--check`/`--write`, `--json` prints one object instead of the lines — `{mode, ok, files: [{file, status, error?, line?, col?}], changed, failed}` with status `ok`/`not formatted`/`formatted`/`failed` and the same exit code, the same shape for one file and a pattern; one file and a pattern name it the same way — a path relative to the caller when it is inside the working directory; `--to <version>` migrates first. Comments are re-attached to the node they belong to: a leading one to the declaration or field it precedes (a commented field makes the record multi-line), a trailing one stays on the line it trailed — including the braces of `meta`, `rules`, `when`/`then` and the module itself. `test/fmt-comment-survival.test.ts` appends a marker to every code line of every example — and of whole-module snippets for constructs no example declares, such as a `workflow`'s clauses, steps and both closing braces — and fails if one goes missing |
| `arcod diff <a> <b>` | structural diff of two specs (both canonicalized first), `-`/`+` hunks; exit 1 when a hunk is printed, 0 on a match and 2 on an unreadable path, so a drift gate can read the status |
| `arcod graphql [dir]` | GraphQL SDL for the same contract: `GET` → Query, other methods → Mutation, `<Name>Input` twins for arguments, the HTTP route, error statuses and access clauses in each field description; `--service <name>` (required when the module declares more than one service), `--out <file>` |
| `arcod grpc [dir]` | proto3 for the same contract: one rpc per routed op, `<Op>Request`/`<Op>Response`, types mapped without silent widening, HTTP route and gRPC error codes in comments; `--service <name>` (required when the module declares more than one service), `--out <file>` |
| `arcod adopt <openapi.json>` | reverse of `openapi`: reads an OpenAPI 3.x JSON doc and emits an `.arc` spec (schemas→types/enums, paths→ops with `{id}`→`:id`, a bearer requirement→`auth op`) |
| `arcod upgrade [dir]` | language-version migration: `--to <version>`, `--write`; v0.1.0 is the only version today, so it reports identity or rejects unknown targets |
| `arcod new <name>` | scaffold a minimal, valid service: `<name>/main.arc`, `.gitignore`, `impl/README.md` (the generated spec parses and checks clean); refuses a non-empty target unless `--force`, and a file at that path is refused by name |
| `arcod lsp` | run the Language Server over stdio for editors (VS Code, Neovim, JetBrains) |

Flags: `--json`, `--env <name>`, `--port <n>`, `--detach`, `--down`,
`--remove-orphans`. For `make`: `--force` (regenerate bodies), `--skip-impl`,
`--no-test`, `--model`, `--endpoint`, `--reference`, `--port`. `ast` takes
`--check`, `test` takes `--impl`, `run` takes `--impl`, `--scaffold` or `--detach --json`, `check`
takes `--strict`. `fmt` takes `--check`/`--write` (alternatives — `--check` asks, `--write`
answers, so passing both is a usage error, code 2); `upgrade` takes `--to <version>`/`--write`.
Every subcommand answers `arcod <cmd> --help` with its own usage and exits 0;
`arcod help <cmd>` prints the same page, and `arcod help nosuch` names the
command it does not have (exit 2) instead of answering with the main page.
An unknown flag prints one line plus `hint: arcod <cmd> --help` and exits 2.
A flag that names a value must get one: `--env`, `--service`, `--to`, `--out`,
`--dialect`, `--model`, `--endpoint`, `--image`, `--host`, `--namespace`,
`--ingress-class` print `--env needs a value` and exit 2 rather than quietly
meaning nothing, a following flag is never taken as the value, and an empty
value (`--out ""` from an unset variable) counts as missing. A path is
named the same way whether you pass one file or a pattern: `check`, `fmt` and
`upgrade` print it relative to the caller when it is inside the working
directory (absolute only outside it), so a gate greps one shape. A command takes one path: a second one (`arcod check a b`) is
`unexpected argument: b`, exit 2, instead of checking `b` and dropping `a`;
`diff` is the one command that reads two, and it refuses a third the same way. A command that takes no path (`version`, `providers`, `lsp`) refuses one too: `arcod version extra` is `unexpected argument: extra`, exit 2, not the version with the word dropped. The numeric
flags `--port`, `--max-tokens` and `--replicas` answer the same way when bare.

```bash
arcod make .            # first build from scratch
arcod make . --force    # regenerate bodies
arcod make . --skip-impl --no-test   # check + prompts + build only
```

Each step is the same function as the standalone command, so the pipeline cannot
drift from the CLI. It stops at the first failure and says where.

A plan that cannot be derived stops `make` at the prompts step with
`cannot derive a procedure for: <task>: <reason>` — for example `atomic read {
get; del }` consumes the key, so the read operation must declare what a second
call returns. `arcod prompts` still writes the prompts it could build, names the
operation, and exits 1; the manifest carries the same reason under the task's
`unresolved` field.

Numeric flags are checked where they are parsed: `--port` 1..65535, `--replicas`
1..1000, `--max-tokens` 1..1000000. A bad value prints `invalid value for
--flag` and exits 2, instead of writing `NaN` into a manifest.

Flags are per command, not global: `--out` belongs to the file writers, so
`arcod build --out dist` is a usage error (`unknown flag: --out`, exit 2)
rather than a flag that is accepted and ignored. The same goes for
`check --port` and every other flag another command owns. Alternatives are
enforced: `--reference --impl` on one line is an error, not a preference for
whichever flag the code checked first. `--json` always means JSON: `test
--json` on a spec with nothing declared prints `{"examples": [], "rules": []}`
instead of the sentence the human path prints. A refusal is data too: a spec
that does not parse answers `{error: "parse failed", diagnostics}` on stdout for
every command that takes `--json`, a path it cannot read answers
`{error: "cannot read ..."}`, a pattern that matches nothing answers
`{error: "no files match ..."}` with exit 2, and an artifact it cannot write
answers `{error: "cannot write ..."}` with exit 1 — the failure the human path
prints on stderr is the same diagnostic, not a second contract.

One module can be several files: `include "./billing.arc"` at the top level
joins another file of the same module. Every included file starts with its own
`module <name> @<version> { ... }` header naming the same module and version as
the entry; the header is dropped and the declarations are as visible as if
they had been written in `main.arc`. A diagnostic in an included file names
that file and its own line, a missing file or a cycle is refused with the
include chain, and `arcod build` emits one service from the whole module.
`arcod fmt` treats the module as the unit: `--check` reports one line per file (an unformatted include fails the gate) and `--write` formats each file in place, so an include stays on its line instead of being folded into `main.arc`. `--to` still rewrites one file, so it refuses a multi-file module before writing anything rather than leaving the entry on a new version and the includes on the old one.

A directory that holds several specs and no `main.arc`/`spec.arc`/`arcod.arc`
reads the first by name but says so on stderr, listing the others; pass a path
or a quoted pattern to choose instead of relying on sort order.

A missing environment is named too. `arcod deploy` on a module with none says so
and shows the declaration to add; `--env staging` on a module that declares
`dev` and `prod` answers `no environment to deploy: staging — declared: dev,
prod`. `arcod terraform` separates the two cases: an unknown `--env` name lists
the declared ones, while a module whose environments all lack `deploy` says
that, because the fix is different.

Operation bodies are part of the model, not a hidden blob. Every `impl/*.mjs`
body is checked against the sandbox — no packages, raw network, fs, exec,
process or eval, only the `io` adapter — and `arcod build` fails naming the
operation and the reason. A body may import a relative module inside `impl/`
(`import { tokenize } from './lib/tokenize.mjs'`): the module is inlined once as
a scoped chunk, several bodies import it without duplicating it, and an import
that leaves `impl/`, names a missing file, forms a cycle or names a package
fails with the file that wrote it. The module names its exports either on the
declaration or in one list (`export { tokenize as split }`); the chunk returns
the local binding behind the alias, so the importer gets the function. Each body is hashed into
`.arcod/build/impl-manifest.json`, and generated bodies carry a
`// @arcod generated:` header with the prompt hash and model, so provenance is
never lost. All bodies land in one module, so a top-level name declared by two
files (`const LINES` in both `impl/create.mjs` and `impl/list.mjs`) is refused
at build time, naming both files, instead of surfacing as a `SyntaxError` when
the container starts. A body's file name is its operation: `impl/totals.mjs`
declares `export async function totals(input, io)`, and `check` reports the two
ways that contract breaks (`W049` a file no operation is named after, `W050` an
operation with no file) so a typo does not turn into a silent `501`.
Every emitted `.mjs` — a service bundle and a copied plugin adapter alike — is
parsed with `node --check` before the tree is published: a bundle that does not
parse fails the build naming the file and the `SyntaxError`, and the previous
good tree stays in place.
A Python service is checked the same way: `main.py` and the `arcodio.py` /
`arcodsql.py` beside it are parsed with the host's `python3` before the tree is
published, with the same refusal and the same untouched previous tree. A host
without `python3` skips that probe, so a node-only build is unaffected.
A Go service's emitted `.go` files are parsed with `gofmt -e` under the same
rules; a body is spliced in verbatim, so the build's signature check alone would
let a second broken declaration through. A host without `gofmt` skips the probe.

What the `io` adapter offers depends on the stores the service declares. With
`uses store: kv` a body gets `io.get(key)` and `io.set(key, value)`: the value
goes in and comes back whole (a scalar, a list or an object), and a key that was
never written is `null`. The store's own record shape stays inside the
runtime: a key is `msg:<key>`, the stored JSON is `{ b: <value>, h: <hash|null> }`,
and `io.load`/`io.save` expose that envelope for the older bodies and for the
generated `--reference` ones (`save(k, { value: 7 })` writes `b: null` — `set`
is the call that means "this value"). The planner behind `arcod impl` writes
`get`/`set` too and falls back to `load`/`save` only where the body needs the
hash (a password `verify`) or the whole record (`takeIf`). Alongside them: `io.del(key)`,
`io.has(key)`, `io.seen(key)` (the at-most-once marker a consumed key leaves),
`io.takeIf(key, record)` (compare-and-delete for `once`), `io.scan()` and
`io.new()` for a uuid. `io.claim(key, ttlSeconds?)` is the grab those reads
cannot express: one `SET NX` at the raw key (`claim` in Go's `KV` and in the
Python facade too), true for exactly one caller, and the ttl frees the key
again — a dedup guard that holds across replicas and languages. `io.release(key)` frees that same raw key and answers whether it was held (`KV.Release` in Go, `release` in the Python facade), so a refusal can give the station back instead of waiting out the ttl; `io.del` stays on the `msg:` record space and never touches a claim. A live test starts the Node, Go and Python services against one broker and gets true, true, true across them: each language takes the key after another releases it, before any ttl. A counter is the one key that is not a record: io.counter(key, by) is one INCRBY at the raw key, the same key a Go body moves with io.KV.Incr, so two languages can number one resource. The optional third argument, `io.counter(key, by, ttlSeconds)`, makes it a dedup marker: one `PEXPIRE` on the same key sets the deadline (Go: `KV.IncrTTL`, Python: `io.counter(key, by, ttl_seconds)`), a repeat with the same ttl moves it forward, and no ttl keeps the old behavior. A queue-bound service adds `io.queuePublish(topic, message)`,
and `io.queuePublishLater(topic, message, delaySeconds)` for a message that must
not arrive before that many seconds have passed: the broker (or the outbox row)
holds it and the consumer's poll moves it into the topic when it is due. Nothing
schedules itself — no timer runs in the service, so a topic nobody consumes
keeps its delayed messages waiting.
The one contract any of them keep is the ttl the model declared on the store.

A module with several internal services files each body under its service:
`impl/api/totals.mjs` belongs to `api`, and only a folder named after a
generated service is read (`impl/ops/` stays an ignored directory, `W051`).
Bodies are still keyed by operation name, so the same operation filed twice —
a leftover flat `impl/totals.mjs` beside `impl/api/totals.mjs` — is refused by
name (`A107`) instead of one file silently winning.

## Providers

The model names a capability (`kv`, `sql`, `blob`…), the environment names a
provider (`redis`, `postgres`, `s3`…). The compiler knows which provider
implements which capability and enforces it (`A023` unknown, `A024`
incompatible, `A025` double bind, `A026` a required argument is missing).
Every environment is checked, so a typo in `prod` fails `check`, not the
release.

Capabilities and providers can also come from a package: a plugin manifest
declares them and `arcod providers --plugins` shows what was found, where it
came from and what is wrong with it (unknown `pluginApi`, shadowing a built-in,
a provider naming an undeclared capability). The registry feeds `check`, the
compose/k8s/terraform emitters and `arcod build`: a provider with
`runtime.adapter` has its file copied to `plugins/<provider>.mjs`, and the
generated service loads it at boot and routes the capability's declared
signatures (`send(to)`) to the adapter's methods. A body names `io.send(...)`,
never the package. The manifest is data; plugin code runs only inside the
generated service. A reference plugin in `test/fixtures/plugin-notify` shows the whole seam offline. See `docs/plugin-registry.md`.

```arcod
environment dev {
  bind db     -> postgres(host: "db", expose: true)
  bind files  -> s3(host: "s3")
  bind stream -> websocket()
}
```

```bash
arcod providers            # capability and provider table
arcod providers --plugins  # plugin manifests found on this machine
arcod deploy . --env prod  # deployment target and manifest
```

**Capabilities with an adapter** (an operation body can call them): `kv`
(redis), `sql` (postgres, mysql, mariadb), `blob` (s3), `identity` (keycloak),
`llm` (ollama, openai), `stream` (websocket, redis), `queue` (redis — publish,
consume, retry, dead letter) `vector` (pgvector) and `ids`/`hash`, which bind to
`local` — the compiler's own runtime. `local` provisions nothing and serves
only those two: binding `kv`, `sql` or `queue` to it is `A068`. `hash` answers
`io.hash`/`io.verify` (scrypt, a fresh salt per call) and the deterministic
`io.digest`/`io.hmac` (sha256 or sha512, lowercase hex) as soon as it is used,
not only when an operation takes a `password`. `io.digest` and `io.hmac` take
a `Buffer` as bytes: `io.digest('sha256', Buffer.from([0xff, 0xfe]))` is
`shasum -a 256` over those two bytes in Node, Go and Python alike, where Node
used to hash `String(buffer)` — two U+FFFD replacement characters (B267).

`rabbitmq` and `kafka` also declare `queue` and are provisioned, and the
emitted Node runtime now drives both: `AMQP_URL` selects the AMQP 0-9-1
driver, `KAFKA_BROKERS` selects the Kafka driver (consumer groups, manual
offset commit on ack, dead-letter topic), and `QUEUE_REDIS_URL`/memory stays
the fallback. `check` no longer refuses those binds with `A083`.

**Infrastructure only** — the provider is provisioned in compose, but the
capability has no effect signatures yet and no adapter reaches the service:
`document` (mongodb), `proxy` (nginx),
`migrations` (liquibase), `metrics` (prometheus),
`errors` (sentry), `tracing` (jaeger), `dashboards` (grafana), `secrets`
(vault). `errors` is the exception among them: bodies still have no effect to
call, but the generated Node service reports 5xx answers and uncaught
exceptions to Sentry itself (`docs/sentry.md`). `olap` (clickhouse) is served
instead: the generated service carries
an adapter for `append`/`select`/`sql` over HTTP 8123, `/healthz` probes it
with `SELECT 1`, and `arcod build`/`arcod migrate` write
`.arcod/build/clickhouse/schema.sql` from the declared records. A bind that
serves `olap` is no longer `A083`. `endpoint` and `websocket` create no container at all: the first is an
address of somebody else's service, the second is a server inside the service
itself.

`mail` is served: `uses mail: mail` with `effects { allow mail.send }` calls
`io.mailSend({ from, to, subject, text })` where `to` is one address or a list
(`email | list<email>`) and `cc`/`bcc` are optional lists — one letter (one
`DATA`, one `RCPT TO` per address in one connection) reaches every recipient,
so Cc/Bcc keep the thread and Bcc stays out of the headers; an empty list or a
bad address in a list is `Invalid` before the socket opens and names the
address (B297). The environment binds `mailpit`
(dev: SMTP on 1025, the mailbox on 8025) or `smtp` (any relay: host and port
from the bind, `user` and `from` as options, the password from `SMTP_PASSWORD`;
`secure: true` when the relay is TLS from the first byte, as on 465, and
STARTTLS otherwise, as on 587); a relay whose certificate does not verify is
refused, and only a deliberate `SMTP_TLS_INSECURE=1` lets a dev relay through.
The adapter is a zero-dependency SMTP client — EHLO, STARTTLS, AUTH PLAIN or
LOGIN, MAIL/RCPT/DATA — so the image carries no package. A malformed address or
a header with a line break is `Invalid` before a socket opens; a relay that
refuses the recipient, a dropped connection or a missing `SMTP_HOST` is
`Unavailable`, so a job retries and then dead-letters. A Cyrillic subject
travels as an RFC 2047 word and the body as base64. Delivery is at-most-once
per call: a retried job sends again, so an operation that must not send twice
records the status first.

`vector` is served by `pgvector` (Postgres with the extension): `uses docs:
vector(dim: 1536)` gives `io.vectorUpsert(collection, id, embedding,
metadata?)` and `io.vectorSearch(collection, embedding, { topK, filter })`.
The adapter creates one table (`arcod_vectors`, key `(collection, id)`) and an
HNSW index on the first call, so a bind needs no migration step of its own.
`score` is cosine similarity (`1 - distance`): the list is already nearest
first, and a higher score is nearer. `topK` defaults to 10 and is capped at
1000; `filter` is a metadata containment test (`{ tenant: "a" }`) applied
before the distance order. A declared `dim` is a promise checked for every
vector, and a mismatch is `Invalid` before a statement leaves the process.
Node, Go and Python all carry the adapter; `VECTOR_DRIVER=memory` swaps it
for an in-process map with the same validation, score and order.

Rows in a Postgres table need no second collection: `io.find('Note', { near:
{ vector: query, field: 'vector' }, limit: 5 })` answers the nearest rows first,
with `field` defaulting to the only `list<float>` column. `near` is its own
order: combining it with `order` or `cursor` is `Invalid`, `limit` is the topK
and `next` is null. MySQL and kv refuse the option by name instead of
answering a silently unordered page. `VECTOR_DRIVER=memory` swaps the store for
an in-process map with the same validation, score and order; `arcod test` sets
it, so a vector service runs its examples without a database.

`language: python` (B108, first slice) builds the same contract for a
stdlib service: `main.py` with `ThreadingHTTPServer`, routes, path captures,
query/body merge, input coercion and success statuses read from the contract
IR, `/healthz` (it pings the kv store and answers `503 {"status":"degraded",
"kv":"down"}` when the store is gone, like the other runtimes), and one stub per
operation. A body at `impl/<op>.py` (or
`impl/<service>/<op>.py`) is a plain `def <op>(input, io)`; it returns the
result value and raises `ArcError(name)` for a declared error. With
`uses store: kv` the build also writes `arcodio.py`, and `io` is that facade:
`get(key)`, `set(key, value)`, `load(key)`, `save(key, record)`, `delete(key)`,
`has(key)`, `seen(key)`, `scan()` and the atomic `takeIf(key, record)` over
redis (B183; `del` is a Python keyword, hence `delete`), plus `counter(key, by)`
(an integer at the raw key, the same one the Node and Go kits move) and
`ping()` for the health probe, spoken as RESP from
the stdlib so the image needs no pip install. A service that declares
`uses files: blob` carries the blob facade (B196): `blobPut/blobGet`,
`blobPutBytes/blobGetBytes`, `blobDelete`, and B205's `blobList`,
`blobStat` and `blobSign`, over the same S3 SigV4 wire the Node and Go kits
speak, so a Python job reads an object a Node service wrote. `BLOB_PREFIX`,
`BLOB_DRIVER=memory` and the `S3_*` variables mean what they mean elsewhere. A kv body also reaches one entity
by name (B185): `fetch(entity, id)` answers the record or `null` with every
declared column present (a default fills an omitted field, `null` the rest), and
`insert(entity, record)` applies the defaults, refuses an unknown entity, a
non-object or a missing id as `Invalid`, and a taken id or unique tuple as
`Conflict` -- `main.py` maps that to 409, not a 500. The layout is the Node and
Go one (a lowercase `<entity>:<id>` key, the `{ b, h }` envelope, a
`unique:<entity>:<fields>:<values>` claim), so a Python insert is readable by a
`remove(entity, id)` answers `false` for a missing id and drops the record's
unique claim with it, so a value can be reused afterwards. Node fetch on one
redis reads either kit's record. `update(entity, id, patch, { if: {...} })`
patches a record in place: a missing id is `NotFound`, a move of the id is
`Invalid`, a changed unique tuple releases the old claim and takes the new
one, and the `{ if }` precondition is read and written under a lease, so a
racing patch loses with `Conflict` instead of overwriting.
`incr(entity, id, field, by)` moves one declared numeric field under the
same lease and answers the new value (a missing id is `NotFound`, a
non-numeric field `Invalid`). `find(entity, { where, order, limit })` reads a
page the same shape the Node adapter answers (`{ items: [{ id, value }],
next }`): filters compare by equality, `order` takes field names (`"qty"`,
`"-qty"`), and `limit` defaults to 50 and caps at 500. `count(entity, { where })` answers the
same filters as an integer without building the page, and `aggregate(entity,
{ field, op, where })` totals one declared numeric field — `sum`, `avg`, `min`,
`max` — answering `0` for a sum of no rows and `null` for the others; an
unknown op, an unknown field or a text field is `Invalid`, as the Node store
answers. `updateWhere(entity, where, patch)` is the filter-and-count write: every
matching record is re-checked under the same lease, `{ inc }`/`{ dec }` move one
numeric field, and the answer is `{ updated, record }`; the kv family is complete,
and `check` (A120) still names any word a later slice adds before the kit grows
it. Operator filters and opaque cursors are refused rather than ignored:
they need the query a SQL store executes, so a body that needs them stays in
node. A `KV_DRIVER=memory` bind (the env `arcod test` gives a
service) runs the same facade against an in-process store, so a kv example
runs without redis; a `PX`/`EX` deadline is kept beside the value and aged
on read, as the go memory driver does, so a short-lived row expires there too.
The same memory store answers the queue list and sorted-set commands, so with
`KV_DRIVER=memory` a Python queue falls back to it and `publish`,
`publishLater` and job consumers run in-process, without a broker, as the
Node and Go memory stores do.
The key stays `msg:<key>` and the stored record stays
`{ b, h }`, byte for byte what the Node and Go runtimes write, so services in
two languages share one redis. An entity row is a record too: `io.insert`
writes `msg:<entity>:<id>`, so a row a Node service inserted is what Go's
`io.KV.Get("<entity>:<id>")` and a Python `fetch` read (B214; before it, Node
kept entity rows at the bare `item:<id>` and no other runtime saw them). With `uses bus: queue` (any alias) the same
facade also carries `publish(topic, message)`, `publishLater(topic, message,
delaySeconds)`, `dead(topic)` and `drop(topic, payload)` on the broker:
`RPUSH` on `arcod:q:<topic>` with the envelope `{ payload, attempts, id }`,
`arcod:q:<topic>:later` scored by the due millisecond, and
`arcod:q:<topic>:dead` for the dead letter — the Node runtime wire, so either
language drains the other's topics. A `job` with `on: <alias>.<topic>` runs as
a consumer thread beside the http server: the build writes `consume_<job>()`,
which drains `arcod:q:<topic>` on that wire (`LPOP` after promoting `:later`,
the `{payload, attempts}` envelope, the 250 ms·2^n backoff capped at 30 s, and
`:dead` with `lastError` once `retry` is spent), maps the payload onto the
declared parameters as the Node runtime does, and calls the body
`def <job>(input, io)`. A job with `saga: <name>` has no body: the consumer
calls `run_saga`, which runs the steps in-process, retries a failed step,
compensates completed steps in reverse and calls `on failure:` with
`{step, error}` (B392). A module with an `external service` also
gives the facade `remote(service, op, input)`: the route comes from the
contract, the base URL from `<ALIAS>_URL` (`endpointEnv`), path captures are
substituted, a GET/DELETE/HEAD sends the rest as a query (booleans as
`true`/`false`) and any other method as a JSON body; the answer is
`{ status, body }`; a 4xx/5xx answer with a JSON body is that value, and only a
connection failure or an unreadable body raises `RemoteError`. `uses uuid:
ids` adds `new()`, a v4 uuid from the stdlib, and every other name still goes
to the store facade underneath. Without a store, a queue or an external
service `io` is `None`;
a service that uses any other capability, a ui page, roles or `auth`
is refused by name at build time rather than answering half the contract. A
parameter is typed by where it came from, as in the Go kit (B233): a JSON body
keeps its JSON type, so an `int` refuses `3.7` and `"3"` with the same 400 the
Node runtime answers, while a path or a query value is text and `?n=3` is the
int 3. `arcod test` starts `main.py` with `python3`
and runs the declared `examples` over HTTP, like a Node service; `arcod test
--url` holds an already running Python service to the same examples. `arcod
impl` writes the body in the service's language: `impl/<op>.py` (`impl/
<service>/<op>.py` in a multi-service module) with a provenance comment, a
prompt that asks for a `def <op>(input, io)`, imports only from the stdlib
allow-list (`base64`, `csv`, `datetime`, `hashlib`, `hmac`, `io`, `json`,
`math`, `re` — the build moves that line to the header of `main.py`, and any
other module is refused by name and line; `csv` formats rows into a local
object with `write` and opens no file, B268; `io` is admitted for its memory
buffers only — `from io import StringIO` gives `csv.writer` a sink, while
`io.open`, `io.FileIO` and the builtin `open()` are refused with the line,
and a bare `import io` is refused because the body's second parameter is
already the io facade, B284) and the declared errors as `ArcError`
names, and
`py_compile` before the file is accepted — a
JavaScript answer is refused rather than saved under a `.py` name. A Go body
is still written by hand.

`uses store: sql` (B108.8) gives the same service the record contract over a
declared base. The build writes `arcodsql.py` — its own module, so the kv
facade and the sql client never share a file — and `io` is that client. The
dialect is decided at build time: `DIALECT` is `mysql` or `postgres`,
identifiers are quoted the way the dialect spells them, every value travels as
a `%s` parameter (never as SQL text), and a `bool` is 1/0 on mysql and
TRUE/FALSE on postgres. `connect()` reads `DATABASE_URL_<SERVICE>` first and
`DATABASE_URL` second, refuses a URL whose scheme is not the dialect the build
speaks, and applies the changelog — the same version and checksum the build
writes under `.arcod/build/migrations` — into `arcod_migrations`, keyed by
`(service, version)` so two services of one module may number their plans
independently, so a fresh base ends in the expected state and an edited
migration refuses to start. A migration that fails names its version, its name
and the service beside the driver reason, so `arcod run` — which streams the
service log — prints the cause instead of a bare driver error.
`/healthz` pings the base and answers `503 {"sql":"down"}` when it is gone.
The facade carries `fetch(entity, id)`, `insert(entity, record)`,
`update(entity, id, patch)`, `updateWhere(entity, where, patch)`,
`incr(entity, id, field, by)`, `remove(entity, id)`, `count(entity, {where})`,
`find(entity, {where, order, limit, cursor})` and
`aggregate(entity, {field, op, where})`. A `where` takes the same
operators the Node kit answers (`eq`, `ne`, `in`, `contains`, `gt`, `gte`,
`lt`, `lte`) and `count` and `find` both send them as parameters; `find`
orders by `<field>` or `<field> desc` with NULL as a rank (last on ASC, first
on DESC, the same comparator every other store uses), reads one row past
`limit` (default 50, capped at 500) and mints a base64url `{v, id, s}` cursor,
so the next page is a keyset rather than an offset; a cursor from another
order or another dialect's store is refused by name. A `contains` filter on
a datetime, bytes or a non-integer number is refused too: those values have
no text form the stores share. `aggregate(entity, {field, op, where?})`
answers `sum`, `avg`, `min` or `max` over one numeric column in one
statement, with the same predicates: an empty sum is 0 and an empty
avg/min/max is null, so a report never invents a number.
a duplicate key raises `SqlConflict` (409), a missing row on update
`SqlNotFound` (404), a malformed record `SqlInvalid` (400). Rows come back in
the declared shapes: a `bool` is a bool, a `Decimal` a float, a datetime its
ISO instant. The image installs the one client it needs (`pymysql` or
`psycopg[binary]`); a service without sql installs nothing. `updateWhere(entity,
where, patch)` writes one `UPDATE` whose `SET` and `WHERE` travel together: a
field is a literal or one step `{inc: n}`/`{dec: n}`, so a counter adds to
itself and two racing patches cannot lose a step; it answers `{updated, record}`
with `updated: 0` when nothing matched, never an error. The same client carries
the kv surface over `arcod_kv` (migration 0001): `get(id)`, `set(id, value)`,
`delete(id)`, `has(id)`, `seen(id)`, `scan()` and `takeIf(id, value)`. The value
is the payload, not the Node `{b, h}` envelope: `set` wraps it and `get` unwraps
it, so a Python body reads what it wrote. Keys and values travel as hex
(`UNHEX(%s)` on mysql; on postgres the key stays text and the value goes through
`decode(%s, 'hex')`), so a row the Node store wrote stays readable. `seen` reads
the `gone:` marker, not the message, and `takeIf` is one transaction — `SELECT
... FOR UPDATE`, compare, `DELETE`, marker, commit — so a second take answers
`false` instead of taking twice. The queue composes with sql in one service:
`store:` is the sql client and the queue keeps its own alias, so one `io`
answers `insert` and `publish` (a shared name like `get` resolves to the
declared store). An external service composes the same way: `io.remote(...)`
comes from `arcodio.py`, which opens no socket when no kv store is bound, and
the image copies both modules (`arcodsql.py` and `arcodio.py`), because the
wrapper imports both.

Every binding that needs a container becomes a compose service with a
healthcheck, a volume and env; ports are published only with `expose: true`.

A mock that a module may not declare lives beside the services instead: write
`compose.override.yml` next to `main.arc` (or `.arcod/build/docker-compose.override.yml`
after the first build). `arcod build` copies the root file into the next tree
as `docker-compose.override.yml` (the root file wins if both exist); a build-tree
override with no root file is carried untouched. `arcod run` merges the result after the
base file, so the mock joins the project network and the service calls it by
its compose name (no `host.docker.internal` route); `arcod run --detach`
watches the same merged list, so a mock that died is reported by name:

```yaml
services:
  mock:
    image: hashicorp/http-echo
    command: ["-listen", ":8080", "-text", "ok"]
  service:
    environment:
      CUSTOMS_URL: http://mock:8080
```

The `environment` line is the second half: the address in the spec is baked
into the image, and only the override can repoint it at the container.

A module may declare more than one service: each one gets its own build
context (`service`, then `service-<name>`), its own container, and only the
binds it names; the front service keeps the published port and the web
proxy, a later one is published on the next port. Kubernetes draws the same
topology: a Deployment and a Service per internal service (each with its own
image from the deploy contract), and an Ingress sends each route root to its
own service; a one-service module keeps its historical `service.yaml`. The
chart carries the same split: every later service reads its image from its own
`services.<name>` values entry.

The service block may name its language. `language: node` (the default) is the
full emitter. `language: go` builds a port-kit service: `main.go` with the
routes, the input-kind coercion and the success statuses read from the same
contract IR as Node, `/healthz`, one `ops.go` stub per operation, a `go.mod`
and a multi-stage `Dockerfile`; the route pattern uses Go 1.22's `{id}` form.
The kit is deliberately narrow: `store: kv` comes with the generated
`arcodio` package, a postgres `store: sql` comes with `arcodio/pg.go`, a
bound `queue` comes with both halves, an `olap` uses comes with
`arcodio/olap.go`, a `vector` uses comes with `arcodio/vector.go`, a `mail` uses comes with
`arcodio/mail.go`, and
`uses auth: identity` comes with `arcodio/identity.go`; a service
that uses a mysql `sql`
store, `stream`, `graphql`, an `llm`, a call to another
service, or a ui page is refused by
name at build time. The capability × language matrix in
`docs/parity-matrix.md` lists what each kit carries and the diagnostic `check`
gives for every gap. A Go body at `impl/<op>.go` (or
`impl/<service>/<op>.go` beside other services) is spliced into `ops.go`
verbatim. In `build --impl` every declared operation must have one: an
operation with no `func op<Name>` in any file fails the build, naming the
operation and the `impl/` directory, instead of shipping a 501 stub the
author would take for an implementation. A plain `build` still writes the
named 501 stubs for the author to fill. The body belongs to the
operation its function declares, not to its file name: one file may carry two
bodies (`validate.go` with `opValidate` and `opArchive`), and a file named
otherwise than its function is still found by the symbol — it is spliced once,
never stubbed and never redeclared. A file with no `func op<Name>` is a helper
file: its functions are spliced into `ops.go` ahead of the bodies, so shared
helpers live in one place; the same function declared by two helper files is
an error that names both (B283). Every body has the shape
`func op<Name>(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error)`: `in` holds the
path captures, the query string and the JSON body after coercion, `io.KV` is
the declared kv store, and `actor` is the verified identity (B305) in the shape
Node's `io.actor` carries — `ID`, `Name`, `Email`, `Admin`, `Roles` and
`HasRole(role)`. A service with `uses auth: identity` verifies the bearer
token locally against the provider JWKS (RS256, `exp`, keys cached for five
minutes), answers `401 Unauthorized` without a token and `403 Forbidden`
without the operation's role before reading the input, and checks `owner:`
against the stored record (admins bypass). The verified actor reaches the body;
a public operation receives the token's actor when one is sent and `nil`
otherwise. Bodies written before B305 add the third parameter: it is
a signature migration, and the emitter always passes it. `io.Request()`
returns the served HTTP request as `*arcodio.RequestInfo` (`Method`, `Path`,
`Suffix`, `Query`, `Headers`, the Go twin of `request()` in Node); a wildcard
route leaves the rest of the path in `Suffix` (B392). The handler builds a
per-request copy of the facade, and a job sees `nil`. A wildcard relay with
`relay: status` in Go answers the numeric `status` field of its result instead
of the fixed code, as the Node router does (B392). `arcodio` (`arcodio/arcodio.go` in the build context,
copied by the `Dockerfile`) opens one RESP connection lazily to
`KV_HOST`/`KV_PORT` (or `REDIS_URL`) and carries `Get`, `Set` (with a
`time.Duration` TTL), `GetValue`/`SetValue` for a value that is not a string,
`Del`, `Has`, `Take` and `Incr` — the kv contract, not a general redis client.
Every record method takes an id and speaks the wire the Node and Python
runtimes write (B174): the key is `msg:<id>` and the value is the envelope
`{"b": …, "h": null}`, so `io.KV.Get(id)` reads what `io.set(id, …)` wrote in
Node, and a Go body never spells the prefix. `Take(id, ttl)` is one `EVAL`:
GET, DEL and the `gone:<id>` marker share a step, so two concurrent
`atomic read` bodies cannot both see the record (B116); a plain Get-then-Del is
two round trips and loses that promise on a slow store. `Incr(key, by)` is the
exception: one `INCRBY` at the raw key with no prefix, because a counter is one
integer, not a record, and it is the namespace `io.counter(key, by)` moves in
Node and Python — two languages, one counter. `IncrTTL(key, by, ttl)` adds the
deadline a dedup marker needs: one `INCRBY` then one `PEXPIRE` at the same raw
key, the pair `io.counter(key, by, ttlSeconds)` runs in Node and Python. `Incr` alone was one-way though:
`Get` reads the record envelope, so a Go body could not read the counter it had
just moved and the only workaround, `Incr(key, 0)`, created a zero key. `GetRaw`
answers the raw `GET` and `Counter` parses it, both without writing anything
(B199), so a counter Node wrote reads back in Go and a missing key stays
missing. The wire is proven live, not only
in the generated text: `test/kv-wire-live.test.ts` runs Node beside Go and
`test/kv-wire-python-live.test.ts` runs Node beside Python, both against one
broker. `Incr` is not `store.incr`: that
one counts a field inside a record.
A service that binds a queue also gets
`arcodio/queue.go`, and every call has to take its results:
`ok, err := io.QueuePublish(topic, message)` appends to `arcod:q:<topic>` in
the Node runtime's envelope (`{"payload":…,"attempts":0,"id":"<uuid>"}`): each
publish stamps a fresh uuid as Node's `randomUUID()` does, so a consumer in
any kit reads the same string as `io.MessageID`/`io.messageId`. `ok` is the Node
receipt — true once the broker accepted the message — and `err` is the broker
failure (no queue bound answers `arcodio.ErrNoQueue`), so a body that ignores
both loses a rejected publish.

```text
ok, err := io.QueuePublish(topic, message)     // append to arcod:q:<topic>
ok, err := io.QueueLater(topic, message, 30*time.Second)  // the same, after a delay
message, ok, err := io.QueueReceive(topic)     // one message, false when the topic is empty
err := io.QueueRequeue(topic, message)         // back to the head after a failed attempt
err := io.QueueDead(topic, message)            // the dead-letter list, attempt count kept
entries, err := io.QueueDeadLetters(topic)     // read it: payload, attempts, lastError per entry
removed, err := io.QueueDrop(topic, message)   // take the first entry carrying that payload
```

The dead letter is readable as well as writable: `QueueDead` appends a line,
`QueueDeadLetters` answers the lines as the contract declares them — each a
`QueueDeadLetter` with `Payload`, `Attempts` and `LastError`, and a plain line
that is not an envelope is a payload with no retry history, as `io.dead` reads
one in Node and Python — and `QueueDrop(topic, payload)` removes the first
entry whose payload matches and reports `false` when none does, the same
`io.drop` semantics. The payload compares as JSON, so a map, a slice or a
scalar matches the line the publisher or the consumer wrote.

A Go publisher and a Node consumer share one broker — the address comes
from `QUEUE_REDIS_URL` and falls back to the kv one. The consumer side is a
job operation: a job with `on: events.<topic>` and a body gets a
`consume<Name>` goroutine started before the http server. It drains
`arcod:q:<topic>` with `LPOP`, parses the Node envelope
(`{"payload":…,"attempts":n}`), maps the payload into the one
`input` map the body takes (`func op<Job>(io *arcodio.IO, in map[string]any)`) —
a single declared parameter is that field under its own name, or the whole
payload under that key when the payload has no such field — and runs the body. A failed attempt is
requeued with the Node backoff (250ms doubling, capped at 30s) and, once
`retry` is spent, written to `arcod:q:<topic>:dead` with the payload, the
attempt count and the last error: the same three places the Node runtime
writes, so either language drains a topic the other filled. An empty topic is
polled every 100ms rather than blocked on, because one socket serves the whole
service. A service without a queue carries no queue code and a call says
`arcodio.ErrNoQueue`. A service that declares `uses files: blob` carries
`arcodio/blob.go`: `io.BlobGet(key)` (string, found, error), `io.BlobGetBytes`,
`io.BlobPut`, `io.BlobPutBytes` and `io.BlobDelete`, spoken over S3 with the
same hand-written SigV4 canonical request as the Node runtime (B274 adds
`io.BlobPutStream(key, reader, type)` — an S3 multipart upload in 8 MiB parts —
and `io.BlobOpen(key)` returning an `io.ReadCloser`), so a Go job
reads an object a Node service wrote instead of carrying the file inside a
queue message. B205 adds `BlobList(prefix, limit, cursor)` (one page plus
`Next`), `BlobStat(key)` (size and type without the bytes) and
`BlobSign(key, method, ttl)` (a presigned URL); the memory driver keeps the
page shape and refuses to sign. The settings are the Node ones — `S3_ENDPOINT` (default
`http://s3:9000`), `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`
— and `BLOB_DRIVER=memory` backs the store with maps. The key is the object
name the body passes: `BLOB_PREFIX` (empty by default) is the one bucket
namespace both kits prepend, so `blobPut("attestations/b1.txt")` from Node and
`BlobGet("attestations/b1.txt")` from Go name the same object, and no runtime
hides an `objects/` layout of its own. A service that
declares `uses store: sql` and binds postgres carries `arcodio/pg.go`: the
frontend/backend text protocol written by hand (startup, trust/cleartext/MD5/
SCRAM-SHA-256 auth, simple query), with no module in `go.mod`, because a CI
build has no network. `io.StoreSet(key, value, ttl)`, `StoreGet(key)`,
`StoreDel(key)`, `StoreHas(key)` and `StoreScan(prefix)` read and write the
same `arcod_kv` rows as the Node and Python runtimes (bytea cells, `ON
CONFLICT` upsert, the no-expiry stamp), so one database serves a writer of one
language and a reader of another; `PG.Query(sql)` is the raw escape hatch.
The typed tables are the record verbs (B275): `io.StoreInsert(table,
arcodio.StoreRecord{...})`, `StoreFetch(table, id)`, `StoreUpdate(table, id,
patch)` and `StoreRemove(table, id)` write the columns a `type` declares, hand
a body the value kinds the column has (bool, int, float, text, nil for NULL)
and answer a duplicate as `*PGError` with `Conflict()` and a missing row with
`NotFound()`, so the body maps them to its declared errors exactly as the
Node store turns 23505 into `Conflict`. The table argument may be the record
type: `StoreUpdate("Document", …)` resolves to the table the migration creates
(`document`), the table name itself still works, and an unknown name answers
with the list instead of 42P01 (B282). `test/go-pg-live.test.ts` holds both
halves: the kv facade and the record verbs.
A service that declares `uses events: olap` carries `arcodio/olap.go`:
`io.OlapAppend(table, map[string]any{…}, arcodio.OlapOptions{…})` and
`io.OlapAppendMany(table, rows, options)` send the Node statement — `INSERT
INTO "Table" FORMAT JSONEachRow` over the ClickHouse HTTP interface — with the
same `CLICKHOUSE_URL`/`CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD` settings and the
same `insert_deduplicate`/`insert_deduplication_token` pair, so a Go service
and a Node rollup write and read one table. The table list and column types
are the model's (every record type, the safe answer when the Node body scan
cannot read a Go file), so an unknown table or column is refused before a
statement leaves the process, a non-nullable column with no value is the same
refusal, and a `datetime` is written `2026-11-27 10:00:00` rather than ISO
8601 (B139). The generated `clickhouse/schema.sql` covers the same list.
`test/go-olap-live.test.ts` builds the service and drives it against an
in-process ClickHouse that keeps the statement, the settings and the row.
A service that declares `uses mail: mail` carries `arcodio/mail.go`:
`io.MailSend(arcodio.MailMessage{To: []string{…}, Cc: []string{…}, Bcc: []string{…}, Subject: …, Text: …})` speaks SMTP to
the relay the binding names — `SMTP_HOST`, `SMTP_PORT` (25), `SMTP_SECURE`,
`SMTP_STARTTLS` (on unless `0`), `SMTP_USER`/`SMTP_PASSWORD` (AUTH PLAIN or
LOGIN), `SMTP_FROM`, `SMTP_TIMEOUT_MS` (10s) — with EHLO, STARTTLS and the
same letter the Node runtime writes: a base64 body in 76-character lines, an
RFC 2047 subject for non-ASCII text, `Date`, `Message-ID: <…@arcod>` and
`Content-Transfer-Encoding: base64`. A `from` in the message wins over
`SMTP_FROM`; a missing `SMTP_HOST` is `Unavailable`, an address with a space,
a line break in the subject, a missing or empty `to` list or a bad address in
`to`/`cc`/`bcc` is `Invalid` before any command leaves the process; an HTTP
handler answers `Invalid` as 400 with the message and `Unavailable` as 503.
`test/go-mail-live.test.ts` builds the service and drives
it against an in-process SMTP relay that keeps the transcript, the AUTH token
and the letter.

| effect | Go file | live test |
| --- | --- | --- |
| `store: kv` | `arcodio/arcodio.go` | `kv-wire-live` |
| `store: sql` (postgres) | `arcodio/pg.go` | `go-pg-live` |
| `olap` | `arcodio/olap.go` | `go-olap-live` |
| `mail` | `arcodio/mail.go` | `go-mail-live` |
| `queue` | `arcodio/queue.go` | `go-job-live`, `mixed-queue-live` |
| `files: blob` | `arcodio/blob.go` | `go-blob-live` |
| `auth: identity` | `arcodio/identity.go` | `go-identity` |
| `vector` | `arcodio/vector.go` | `go-vector` |
| `stream` | `arcodio/stream.go` | `go-stream` |

The row is the parity answer: an effect the table names is carried by its own
file and proven against a store in this process, so a Go service writes what a
Node service reads. The effects not in the table — `graphql`, `llm`,
a ui page — are refused by name at build time (A134). Sagas run in-process
from a saga job (`runSaga` over `callInternal`, tested by `go-saga`).
The URL is `DATABASE_URL` (or `PG_URL` for postgres, `MYSQL_URL` for mysql).
Both dialects are carried: `arcodio/pg.go` speaks the postgres wire and
`arcodio/mysql.go` the MySQL wire (handshake v10, native and caching_sha2
auth, text protocol, transactions and the ledger). `test/go-pg-live.test.ts`
and `test/go-mysql.test.ts` build the service and drive it against in-process
servers that answer the statements the facade writes. A service without a store gets `IO{}`
and a store call returns `arcodio.ErrNoStore`. An `effects` clause naming an
`external service` reaches the route table `main.go` builds (B227): a body
calls `io.Call("Payments", "charge", map[string]any{"item": item})` and gets
`arcodio.RemoteAnswer{Status, Body}`. The base URL is `PAYMENTS_URL` (the
`endpointEnv` of the alias), captures fill the path, GET/DELETE/HEAD travel as
a query, the rest as a JSON body, and a refusal that carries JSON comes back
as an answer with its status (B173); only an unreadable refusal, an unbound
service and an unknown operation are errors. The call times out after five
seconds, like the Node and Python kits. `examples/payments-go` is the runnable
shape: the amount is checked before the call, a failed `io.Call` is
answered with `return 502, nil`, which is what W048 reads (B228), and a JSON
409 from the ledger becomes the declared `Declined` (B212) — a fixed route's
own status comes from the contract, not from a number a body returns (B230).
A parameter is typed by where it came from (B232): a JSON body keeps its JSON
type, so `int` is `int64` and `{"n": 3.7}` or `{"n": "3"}` is the same 400 the
Node runtime answers, while a path or query value is text and `?n=3` is the
int 3. A body cannot add its own `import` line —
Go imports are per file, and `main.go`'s imports are invisible in `ops.go`.
The build instead adds the stdlib imports the body actually spells:
`crypto/subtle`, `encoding/csv`, `encoding/json`, `errors`, `fmt`, `regexp`, `sort`, `strconv`,
`strings`, `time` (`crypto/subtle` is there for a constant-time signature
compare, B269);
an identifier the body never mentions pulls nothing in, because an unused
import is a compile error in Go, and `net`/`os`/`os/exec` are off the list
(the contract denies those effects). A body that opens with its own
`import` is refused by name at build time. Because the body owns the
signature, a parameter named `io` hides the standard package there.
`test/fixtures/go-project1` is the same one-time-message service in Go, with
Go bodies; `arcod test test/fixtures/go-project1 --url <service>` answers 5/5
against the running binary, and `test/go-live.test.ts` does exactly that
with the real toolchain (it compiles the service and points it at a fake
RESP store, since the VM has no docker). `test/go-job-live.test.ts` pushes
the Node envelope at a generated job service and requires two things: the
body's kv write, and the failing message in `<topic>:dead`. Pairing both
languages is `test/mixed-queue-live.test.ts`: a generated Node service
publishes through its own body, the generated Go service consumes it, and the
assertion is the Go body's kv write — the two emitters have to agree on the
envelope, or the test fails. A rule such as `atomic read { get; del }` is not
carried by the emitter for Go — no generated body exists to obey it — so the
author's body keeps that promise and `arcod test` is what checks it.
`language: python` is a carried build target (B108 onward): `build --json`
reports it and `build --impl` writes `main.py`. A feature the kit does not
carry is refused by name — by `check` as A115 and by `build` with the same
words — instead of emitting a runtime that answers half the contract. The Go
kit answers the same way at check time (A134), so the editor shows the refusal
before a build runs.
A Python service may declare both `store: sql` and a kv alias (B203): the kit
then has two doors — `io.sql.<method>` (the sql client) and `io.kv.<method>`
(arcodio over the kv alias) — because `get`/`set`/`insert` exist on both
stores. `check` blames a bare store word with A135 and names both spellings;
the runtime raises AttributeError instead of picking a store. A service with
one store keeps the bare `io.*` form unchanged. A Python service may also declare `uses events: olap` (B353): the kit emits
the ClickHouse adapter in `arcodio.py` with `io.olapAppend`/`io.olapAppendMany`/
`io.olapSelect`/`io.olapSql`, so `check` no longer refuses it with A115.
`language:` on an `external` service is an error.

### The model as a capability

A service does not know whether the model is local or hosted: it asks for
`llm.chat`, and the environment picks the provider.

```arcod
service Chat : http {
  uses store: sql(ttl: 31536000s)
  uses uuid: ids
  uses llm: llm
  ...
}

environment dev {
  bind llm -> ollama(host: "http://host.docker.internal:11434", model: "qwen2.5-coder:7b")
}

environment prod {
  bind llm -> openai(model: "gpt-4o-mini")   // key from LLM_API_KEY
}
```

Both providers speak the OpenAI-compatible `/chat/completions`, so the body is
the same: `io.chat(messages, system)`. It answers
`{ content, model, usage: { prompt, completion, total } }`; `usage` is what the
provider reported, and an endpoint that sends none answers zeros, so a budget
body adds real tokens instead of estimating from string length. An agent that must choose an action passes its allow-list as the third argument: `io.chat(messages, system, tools)`, where a tool is `{ name, description, parameters }` (the provider's `{ type: \"function\", function: {...} }` envelope is accepted too). The reply then carries `toolCalls: [{ id, name, arguments }]` next to `content`: `arguments` is the parsed object when the model wrote JSON and the original text when it did not, so a broken argument is a value the body can log or retry instead of a 500. A model that answers with a call only sends no prose, so `content` is `''` there - branch on `toolCalls.length`, not on empty text. Without `tools` the request is the old one byte for byte (no `tools` field) and `toolCalls` is `[]`. Naming a vendor
in the model is forbidden (`A003`). The same endpoint answers embeddings: `io.embed(texts)` returns one vector
per input, in request order, using `LLM_EMBED_MODEL` (or `LLM_MODEL`) — so a
vector store asks for vectors instead of hashing text inside the body. The
binding may promise the width: `bind model -> ollama(model: "nomic-embed-text", dim: 768)`
puts `LLM_EMBED_DIM=768` into the service, and a vector of another size fails
the operation with `llm: embedding dim N does not match declared dim 768`
instead of being stored next to the rest. Without `dim` the runtime still
rejects a response whose vectors disagree with each other; `check` reports
`A077` when `dim` is not a positive integer. An empty batch returns `[]`
without a request: endpoints reject `input: []`, and an indexer with nothing
to embed has nothing to ask. A failed model call carries a `kind` that says what to do next, not what happened. `rejected` (4xx other
than 429) means a repeat will not help until the configuration changes.
`limited` (429) means repeat later: the endpoint's `Retry-After` header
arrives as `error.retryAfterMs` (seconds or an HTTP date), and without the
header the field is absent rather than `0`. `unknown` (timeout, a dropped
connection, 5xx, a 2xx body we cannot read) means there is no hint and the
service decides whether to repeat. No `kind` promises that the first attempt
left no trace: a proxy, a quota or a gateway queue can answer 429 after the
run started, so a repeat may create a second run - `io.chat` has no
deduplication. The body branches on `error.kind`
instead of parsing our message, which we may rewrite:
`if (error.kind === 'limited') return { error: 'RateLimited' }`; `rejected`
answers `500` in our words, and `unknown` keeps `503` meaning "try again". `error.status` and
`error.body` (truncated) are for the log; neither reaches the client. Full example: `examples/chat` — dialogue history, model answers and a
page with `layout: chat`; `examples/vector` — notes indexed by `io.embed`
and searched by cosine in the body, with `dim: 768` on the binding.

```bash
arcod build examples/chat --impl && arcod run examples/chat
arcod build examples/vector --impl && arcod run examples/vector
```

The local model must be reachable from containers. On macOS Docker Desktop,
`host.docker.internal` reaches Ollama listening on `127.0.0.1:11434` without
setup. On Linux a container cannot reach the host loopback: start Ollama on
`0.0.0.0` (`OLLAMA_HOST=0.0.0.0 ollama serve`) or bind another host.

### The generated page and accessibility

Every `ui` block produces a dependency-free form page. It is also the only UI
most specs will have, so the a11y baseline is part of the emitter: `<html
lang="en">`, a wrapping `<label>` per control, `aria-required` for required
parameters, `autocomplete="off"` so a password manager does not fill API
parameters, and results in a `role="status"` region with `aria-live="polite"`
— an async answer is announced without stealing focus. Fields come from the
contract, not from a template: a `bytes` limit above 512 bytes is a textarea,
every `bytes`/`string` `max` becomes `maxlength` (the unit is converted), a
record parameter or a `list`/`map` becomes a JSON field, and a declared `enum`
becomes a `<select>` of exactly the values the contract accepts — the same list
OpenAPI documents and the service boundary validates, so a form cannot send a
value the API rejects. An `email`/`url` parameter becomes a native `email`/`url`
input, and `int`/`number`/`decimal` bounds become the field's `min`/`max`
attributes, so format and range are checked by the browser before the request
leaves. Only `int` is a whole number: it keeps `step="1"`, while `float`,
`number` and `decimal` get `step="any"` — the browser default of one whole unit
would reject the `1.5` the API accepts. A `decimal` parameter is a number
field, never a text one, because the schema publishes it as `type: number`.

The language is a property of the `ui` block, not a build flag: `locale: "ru"`
(or any BCP-47 tag) sets `<html lang>` and swaps the page's label catalog —
`en` and `ru` ship today, an unshipped tag keeps its `lang` and falls back to
English labels instead of failing the build. A malformed tag is a parse error.

```arcod
ui TasksUi {
  title:  "Tasks"
  locale: "ru"
  uses   Tasks.create, Tasks.list
}
```

Colours are design tokens (`--surface`, `--ink`, `--line`, `--muted`, `--accent`,
`--danger`) read by every rule, and `theme: light|dark|auto` picks a
palette on the `data-theme` attribute — `auto` (the default) follows the
reader's OS through `prefers-color-scheme`. Nothing in the markup hard-codes a
colour.

`render: static|ssr` declares where the page is produced. `static` (the
default) emits the HTML at build; `ssr` also embeds it in the service, which
serves it at the ui route — compose then drops the nginx sidecar and the k8s
ingress points at the service. The page files are still written, so a
deployment may keep the static front door instead. The first screen is
rendered in the HTML, not fetched after load: the service calls the first
public `GET` operation that takes no path parameter in-process (no HTTP round
trip), embeds its result in the page, and the client script hydrates that slot
instead of issuing the call again (`examples/notes-ssr` is the minimal
one). A page with per-request data is served with `cache-control: no-store`.
An operation that needs input cannot be
the first screen, so a `render: ssr` ui whose operations are all
parameterised or non-`GET` gets `W030` and serves the page without data.

The chat and presentation pages take the same `lang` and the same catalog:
their static chrome (send button, composer placeholder, join form, deck
navigation, participant count) is labelled from it, while slide titles and
bodies stay authored text.

A list of locales turns the form page into a switcher: `locales: "en, ru"`
embeds every declared catalog once and adds a `<select>` to the header;
`?lang=ru` chooses a catalog on load and an unknown tag falls back to
`locale` (or the first declared tag). The page is static, so switching
reloads it. The chat and presentation layouts carry the same picker in their
header; SSR is a separate item (B12).

```arcod
ui TasksUi {
  title:   "Tasks"
  locale:  "ru"
  locales: "en, ru"
  uses    Tasks.create, Tasks.list
}
```

### Component screens: `screen` blocks

A form page is one card per operation; a custom flow needs a page of its own.
Instead of hand-writing HTML, a `ui` block can declare `screen` blocks composed
from the shared component kit:

```arcod
ui Poker {
  kind: spa
  route: "/"
  title: "Planning Poker"
  theme: auto

  screen home {
    title: "New room"
    Stack {
      Heading { text: "Planning Poker", level: 1 }
      Card {
        title: "Create a room"
        icon: plus
        Stack {
          Select { name: "deck", label: "Deck", options: "fibonacci=Fibonacci, tshirt=T-shirt" }
          Form { op: Poker.createRoom, submit: "Create", icon: "plus" }
        }
      }
    }
  }

  screen room {
    title: "Room"
    data: Poker.state
    every: 3000
    live: "room:{{query.id}}"
    Stack {
      Badge { text: "{{phase}}", tone: accent }
      When { if: "phase", equals: "voting"
        Text { text: "Voting is in progress" }
      }
      Each { each: "participants", as: "p"
        Text { text: "{{p.name}}" }
      }
      Form { op: Poker.vote, submit: "Vote"
        Input { name: "roomId", type: hidden, value: "{{id}}" }
        Input { name: "card", label: "Card" }
      }
    }
  }
}
```

How a screen works:

- Screens are hash-routed (`#/home`, `#/room?roomId=...`; the first screen is
  the default) and appear in a generated nav when there is more than one.
  A screen `title` is the nav label; `ui.title` is the document title.
- Screen clauses: `title`; `data: Service.op` is a public `GET` fetched when
  the screen opens, its result fields become template data; `every: 3000` polls
  `data` in milliseconds (at least 250); `live: "topic"` opens a websocket on
  `/ws?topic=<resolved topic>`, refetches `data` on every message and
  reconnects with backoff. Data parameters are taken from the hash query:
  `#/room?id=abc` fills a path or query parameter named `id`.
- `{{path}}` in any string prop reads the screen data root, `query`, the
  current `Each` alias, `loop.index`, and `result` — the last successful
  `Form` response on a screen without `data`.
- `Form` collects its input children by `name` (the operation's parameter
  names), routes them to path/query/body by the contract, coerces number, int,
  bool and JSON fields, reports errors in an `aria-live` status region, and on
  success refetches `data` (or stores the response in `result`).
- `When` renders its children when `if` is truthy, or equals `equals` when
  given. `Each` repeats its children over an array (`each`, alias `as`,
  optional `empty` text).
- The kit: layout `Stack`, `Row`, `Grid`, `Card`, `Section`, `Divider`; text
  `Heading`, `Text`, `Badge`, `Icon`, `Link`, `Code`; inputs `Input`,
  `Textarea`, `Select`, `Checkbox`; action `Form`; data `When`, `Each`,
  `Stat`, `Alert`, `Empty`. Icons (`plus`, `check`, `users`, `link`,
  `copy`, `eye`, `play`, `refresh`, `clock`, `shield`, `sparkles`, `card`,
  `alert`, `info`, `trash`, `settings`, `home`, `search`, `lock`, `mail`,
  `flag`, `star` and more) ship inline as SVG, so the page has no external
  assets.
- The page uses the same design tokens and `theme: light|dark|auto` as the
  form page; `locale` sets `<html lang>`. `locales` (the form-page switcher)
  is not used with screens. A service with identity or guards adds a token
  field in the header; the token lives in `localStorage` under
  `arcod.token` and is sent as `Authorization: Bearer`.
- `A148` validates screens and components: unknown component or icon, unknown,
  missing or wrongly typed properties, non-field children inside `Form`,
  duplicate or empty screens, `every` under 250 ms, a non-`GET` `data`, or
  screens combined with `layout`, `slides`, `render: ssr` or `locales`.
  `A018` reports operations that do not exist or have no route, and `A147`
  keeps `assets` and `screens` apart.
- `arcod build` writes the page as one self-contained `web/index.html`; there
  is no JavaScript build step and no dependency. Custom frontends that need
  behavior outside the kit keep using `assets`.

### Custom frontend: `assets`

When none of the built-in pages fits, a `ui` block can point at its own
directory of static files:

```arcod
ui Web {
  kind: spa
  route: "/"
  title: "Planning Poker"
  assets: "frontend"
}
```

`arcod build` copies every regular file from `frontend/` into the web build
context byte-for-byte — HTML, JS, CSS, images and fonts. The directory must
contain `index.html` at its root: nginx serves it as the SPA fallback, while
the service's declared route roots (`/v1`, `/api`, ...) and `/ws` are proxied
to the service. The custom page therefore calls the API and opens websockets
on the same origin, with no CORS or separate proxy.

Rules:

- the path is relative and stays inside the project: absolute paths, `..`,
  `.` and backslashes are rejected by `A147`;
- symbolic links are refused by the build, naming the file;
- `index.html` is required; other files and nested folders are free;
- `nginx.conf`, `Dockerfile` and `.dockerignore` at the asset root are
  reserved for Arcod;
- an `assets` page is static: it cannot be combined with `layout`, `render`,
  `locale`, `locales`, `theme`, `start/join/state/advance`,
  `history/send` or `slide` (also `A147`), and `route` must be `"/"`;
- `uses` may stay as a declaration of the operations the page calls.

The frontend stays separate from the model: `arcod build` and `arcod run`
simply ship it in the web container, so a project needs no hand-written
Dockerfile, nginx config or proxy.

### The chat page

`layout: chat` is a message feed instead of a form per operation. It needs two
bindings and accepts an optional third:

```arcod
ui Chat {
  kind:    spa
  route:   "/"
  layout:  chat
  history: Agent.history    // what to read
  send:    Agent.send       // where to send
  start:   Agent.start      // optional: create a conversation
  uses     Agent.history, Agent.send, Agent.start
}
```

The message text comes from the operation parameter of string type; the page
does not guess the parameter name, it comes from the contract. Missing
`history`/`send`, or a non-public operation, is `A036`: a feed without a source
or without a destination makes no sense.

The page does not poll: it reads history on open, sends a message, and appends
the reply returned by `send`. Live updates are the separate `stream` capability
(see below); they are not wired into `layout: chat` yet.

### Somebody else's service: contract and address only

When the service already exists and we only call it, a partial contract is
enough. No container, no bodies, no tests are generated for it.

```arcod
external service Ledger : http {
  contract {
    op record(entry: Entry) -> Receipt {
      route: "POST /v1/entries"
    }
  }
}

environment dev {
  bind Ledger -> endpoint(url: "http://localhost:9009")
}
```

```js
// inside our own operation body
const out = await io.remote('Ledger', 'record', { order: id, amount });
// out is the envelope { status, body }: the receipt itself is out.body
if (out.body.accepted) { ... }
```

`io.remote` returns `{ status, body }`, never the body alone: `body` is the
parsed JSON (or the raw text when the answer is not JSON). A 4xx/5xx answer
whose body is JSON is a value, not an exception: it comes back as
`{ status: 409, body: { error: 'Duplicate' } }`, so a body maps the other
side's rejection to its own declared error instead of parsing a message. A
connection break, a timeout or an answer whose body is not JSON still throws,
and the error text carries the status and the first 200 characters of the
response. An optional fourth argument,
`io.remote(service, op, input, { signal })`, carries an `AbortSignal`; the
service ceiling still applies, and an aborted call throws an error with
`kind: 'cancelled'` so a caller can tell it from a timeout.

The emitter takes the method and path from the contract, the base URL from the
environment (`LEDGER_URL`), so the body never knows an address. In compose,
`localhost` is rewritten to `host.docker.internal`, and the service declares
`extra_hosts: host.docker.internal:host-gateway` for it, so the name resolves on
a Linux engine as well as on Docker Desktop; `gateway: true` is still accepted
but no longer decides anything. The rewrite names the host, not a substring:
`https://api.example.com/localhost/health` keeps its path and asks for no
gateway, and `notlocalhost` stays another machine. `network: "shared"` attaches the container to
an existing network (`external: true`). A build that names the host this
way also sets `dns.setDefaultResultOrder('ipv4first')`: Docker Desktop answers
`host.docker.internal` with both families, and Node would otherwise pick the
AAAA record while the host listener is IPv4-only. A Python service bound the
same way pins the order too: the facade asks `getaddrinfo` for `AF_INET` first
and falls back to every family when the name has no A record, a call that dies
as `ENETUNREACH` retries once, and the error names the endpoint and the
families the name answers with (`cannot reach http://host.docker.internal:9009
(host.docker.internal, IPv4+IPv6): ...`), so a bare `Errno 101` never reaches
the body. An external service never
appears in the manifest's `services` and gets no scheduler tasks.

When the other side is not an arcod service, the `endpoint` capability is the
door: `bind api -> endpoint(url: \"https://api.example.com\")` puts `API_URL`
into the service, and the body asks for a path -
`io.call('api', 'POST', '/v1/hook', { label })` - and gets `{ status, body }`
back, where `body` is the response text and a non-2xx answer is a value, not an
exception. The binding is the allow-list: the body chooses the path, headers and
body, never the host, and an absolute URL, a `//host` path or a scheme prefix
answers `403 Forbidden` before a request leaves the service. A bare `fetch(` in
a body stays a sandbox violation - the effect is the only way out. `check` reads
the same literal while the body is in hand: a path with a scheme or a leading
`//`, a path without `/`, or an alias the environment does not bind is `W053`
before the service is even built.

A module with several services hands the same address to every caller: the
endpoint bind is not filtered by `uses`, because an external service never
appears in that list. `uses api: endpoint` is accepted as a name for the
address, not a second alias (A009 stays quiet).

The method decides where a parameter goes: a name that matches a `:path`
capture fills the path (percent-encoded), `GET`, `HEAD` and `DELETE` put the
rest in the query string, every other method sends a JSON body with
`content-type: application/json`. `HEAD` is a `GET` without a response body, so
the call is body-less on both sides and the answer is still `{ status, body }`
with `body: null`.

A URL is text — a query string and a `:path` capture alike — so the boundary
maps both back to the declared parameter type before the body runs: `int`,
`number`, `float` and `decimal` arrive as numbers (a value that is not one is
a 400 naming the parameter — `must be a number`, or `must be an integer` for
`int`), and `bool` accepts exactly `true`/`false` and arrives as a boolean.
Without that, one contract had two shapes: `?limit=3` reached the body as the
string `"3"` while the same parameter in a JSON body arrived as `3`, so
`limit + 1` answered `"31"`.

A JSON body keeps the JSON kind the caller wrote, it is not re-read: `true` and
`3` are the declared type, while a quoted `"true"` or `"3"` stays a string. The
boundary checks that kind for every scalar parameter, stored or only branched
on: a quoted number where `int`, `number`, `float` or `decimal` is declared, or
a non-boolean where `bool` is declared, is a 400 naming the parameter
(`qty must be an integer`, `done must be a boolean`) before any statement runs;
a fraction where `int` is declared is refused the same way, so a typed
parameter never reaches the store's own message. Send JSON types in a body.

The body is decoded as JSON when `content-type` names it: the comparison ignores
case and a structured `+json` suffix counts (`Application/JSON`,
`application/vnd.api+json`), because a media type carries no case and the suffix
still names JSON (RFC 9110, RFC 6839); any other type is a 400. A broken
parameter does not change the media type: `application/json; charset` (no
`=value`) still names JSON in all three kits, and the Go kit reads it that way
now (it used to hand the JSON text to the route as a raw body). A repeated
`content-type` is read by its first value in all three.

A client that sends `Expect: 100-continue` is answered before its body is read:
node and go send the interim `100 Continue` when the body is read, and the python
kit does now too (it used to read the body without answering, so a client that
waits for the interim held the connection and the body never came). An
expectation the kit does not understand (`Expect: magic`) is a
`417 Expectation Failed` before the route runs in all three kits; python used to
process the request and answer the route. The interim answer belongs to the body,
not to the request head: a `GET` is never read for one and a write no route
claims is answered `404` directly, so no `100` precedes those answers. Node used
to write the interim on the head for every method, inviting bytes for a body no
handler reads (B335).

`CONNECT` names an authority (`example.com:443`), not a path this service
serves: it is a `400 Invalid` (`invalid request target`) in node, python and go,
the same answer the asterisk-form gets. It used to be three answers at once —
node closed the socket without one, net/http fell through to `404 page not
found`, and python answered `501` with the stdlib HTML page.

`TRACE` is a standard method no route table declares, so a declared path
answers `405` with `Allow` and an unknown path `404` in all three kits (B339).
The Python kit had no `do_TRACE`, so the stdlib answered `501` with an HTML
error page, while node and go went through the same route lookup as `OPTIONS`.
The same gap covered every other extension method: `PROPFIND` and any other
method token is `405` with `Allow` on a declared path and `404` elsewhere in
all three kits (B343). Python dispatched only the handful of `do_*` names it
defines; every other token now reaches the route lookup too.

A tab between the request-line parts and a header line with no field name
(`: v`) are `400 Invalid` in all three kits (B340). llhttp and net/http refused
both; the Python handler split the line on any whitespace and the email parser
dropped the nameless header, so the request reached the route. Any other
control byte or DEL in the request line — a `\x01` in the target, say — is
`400 Invalid` in all three kits too (B344); Python only checked for a tab.
The HTTP-version in the request line is `HTTP/` followed by one digit, a dot
and one digit (RFC 9112 2.3): `HTTP/1.10` and `HTTP/01.1` are `400 Invalid`
in all three kits (B347); Python compared version strings and routed them.
A leading or trailing space in the request line (`" POST / HTTP/1.1"`) is
`400 Invalid` in all three kits too (B348); Python stripped surrounding space.
Parse-level refusals from the Python stdlib (a lowercase version, a fourth
word in the request line) now answer the same JSON envelope as every other
refusal instead of the stdlib HTML page (B349).
One raw-HTTP corpus (`test/http-differential.test.ts`, B352) sends 810 requests — request line, `Host`, framing, `Expect`, `CONNECT`, `OPTIONS *`, lowercase and multi-digit versions, surrounding spaces, `%2F`, a `#fragment` in the target, a versionless HTTP/0.9 line, repeated identical `Content-Length`, a bare CR in a header line, a leading CRLF line (one or two) before the request line, a folded obs-fold header line (space or tab), a header name with a trailing space, a `Content-Length` with a plus sign and a chunk size with a plus sign, a chunk-size line with a trailing or leading space, empty chunk size, uppercase hex size, space before a chunk extension, NUL, vertical-tab and DEL bytes in a header value, trailing junk after `Content-Length`, a non-numeric Host port, bare IPv6 Host and trailing-dot Host, a high byte in a header value, DEL in a header name, tab padding around chunk size and `Content-Length`, a backslash in the target, a high byte or backslash in a header name, a line without a colon, a fold with no header, an LF-only request or header ending, a lowercase or non-token method, HTTP/1.2, an empty target, NUL in the target, two question marks in the query, `Content-Length` 0x2 / 2,2 / 2 2, `Host` x: / a_b / u@x / x/y, a leading-zero chunk size, chunked before gzip (B363), a bare `//` target, Host ports 0/65536 and two colons, an open or empty IPv6 bracket, an absolute target with userinfo or ftp scheme, repeated Content-Length with padding or leading zero, an empty method, a tab before a header colon, uppercase and padded chunked coding, a charset parameter and a double space after the method (B364), a repeated query key, a trailing slash and an inner double slash in the route, HTTP/3.0 and HTTP/9.9 (B365), an encoded ampersand, semicolon, encoded query key, a repeated key whose first or last value is empty, HTTP/2.1 and `/healthz/` (B366), a NUL byte, invalid UTF-8 and a euro sign in the query, an empty query pair, an uppercase absolute-form target and a repeated query key beating a POST body (B367), dot segments including `%2e`, a path semicolon and an encoded slash (B368), a backslash path separator, trailing dot segments, an uppercase encoded dot segment and an encoded trailing slash (B369), an absolute target without a path or with a fragment, an encoded route letter, question mark or hash, a double-encoded slash, a root dot-dot segment and a mixed encoded dot, an empty, case-shifted or double-encoded query, an IPv6 absolute target, and HEAD/POST on `/healthz` (B370), a wildcard `/kv/:id` route with encoded colon, space, letter, slash, backslash and dot-dot in the path parameter (B371), plus a trailing slash, double encoding, an encoded question mark, hash and plus, and a query on the wildcard route (B372), plus a 28-probe path, query, framing and content-type sweep: encoded trailing dot and dot-dot segments, a lowercase or mixed encoded dot, an encoded trailing space, a backslash in the query, a key-only query, an empty key, leading and trailing ampersands, a double question mark, a semicolon pair, an encoded key letter, uppercase `APPLICATION/JSON`, a space before the media-type semicolon, a POST body with no declared length (Go and Python answer 201, Node 400), an empty chunked body, a chunk-size overflow, a quoted chunk extension, a malformed trailer and an extension on the final zero chunk, GET with an empty chunked body, absolute-form `https`/explicit port/host mismatch/no query, a duplicate `Connection` and PATCH (B373), plus 33 probes (B374): dot, dot-dot, dot and parent segments and a doubled slash in the wildcard path, an encoded slash in a path parameter (Go 404), an invalid UTF-8 path parameter (Node 404), an absolute-form root, doubled slash, backslash path (Go now splits it as WHATWG), encoded route letter, non-numeric port and bare IPv6 authority, duplicate `Expect`, `Expect` with a chunked or empty body and an uppercase expectation value, TRACE/OPTIONS with a body, DELETE with a chunked body, mixed-case `Content-Length`, `Content_Length` (not a length), `Content-Length: 0` with stray bytes after the headers, mixed-case method, uppercase Host, a DEL byte in the query and an encoded NUL in the route, plus 30 probes (B375): an encoded single dot, an encoded parent pair, a literal backslash, an encoded percent and double-encoded dot in the wildcard path, a UTF-8 path parameter, a parent segment before a sibling, a doubled slash in the path, a double-encoded route letter, a lone or truncated percent and a truncated UTF-8 sequence, an encoded LF, vertical tab and lowercase plus in the query, an absolute-form userinfo password, empty authority, mixed-case scheme and empty query, a POST with no, text/plain or duplicated Content-Type, a trailing semicolon in the media type, a chunk with a missing CRLF and a dotted chunk size, a GET with a non-empty chunked body, a differing comma Content-Length, and a header name with parentheses or an at sign, plus 26 probes (B376): a lowercase encoded slash, an encoded backslash, NUL or space in the wildcard path, a parent segment with a query, an uppercase route letter, a trailing dot after the route and a doubled leading slash, a raw hash, equals, encoded equals or plus in the query, a mixed-case repeated key, a Cyrillic UTF-8 query value, JSON bodies that are an empty object, a wrong field type, invalid JSON, null (Go now refuses it like Node and Python), an array, trailing data, a unicode escape, a duplicate key, an extra field or whitespace, a single leading-zero Content-Length and an uppercase absolute host, plus 22 probes (B377): JSON root strings, numbers, booleans, trailing whitespace, a BOM (Python now refuses it like Node and Go), problem+json and ld+json media types, a latin1 charset, an unknown or empty Expect value (empty is 417 in Node while Go and Python answer 201), raw UTF-8 in the query or wildcard path (Node 400, Go and Python 200), gzip-then-chunked and identity transfer codings, empty and bare-equals chunk extensions, PUT/DELETE on the wildcard route, PROPFIND, absolute userinfo with a port, an uppercase Host with a port and an empty Connection header, plus 37 probes (B378): a trailing or doubled slash on the echo route, a bare, truncated or bad-hex percent in the wildcard path (Python decodes it and Go rejects it with 400 while Node answers 404), an encoded NUL inside the wildcard key, an empty query and a doubled question mark, a space before a header colon, an empty header name, an obs-fold continuation line, a duplicate Host, an empty Host, an empty port or a space in Host, a signed, negative, empty, hex or tab-padded Content-Length, a capitalised or space-padded chunked coding, HTTP/1.2 and a lowercase version, OPTIONS * and GET *, a lowercase method, an empty JSON body and a null JSON text field, extra Content-Type parameters and a tab after its colon, an uppercase hex chunk size, an LF-only chunked body (Go closes without a reply), a Content-Length trailer after the last chunk (Node refuses it, Go and Python answer 201), a chunk size with a leading space, and HTTP/1.0 with and without Host, plus 39 probes (B379): leading JSON whitespace, a trailing JSON newline, duplicate keys ending in null or text, an escaped key letter, a NUL or newline escape, a surrogate pair, a raw tab and a lone surrogate (Go replaces it with U+FFFD while Node and Python echo the escape), quoted, empty, missing-equals and empty-name Content-Type parameters, a double semicolon, a comma media type, a space after equals, an uppercase FILENAME parameter, `*/*` and a trailing slash in the media type, an encoded NUL in a query value or key, a double trailing ampersand, a trailing semicolon, an uppercase query key, a repeated key whose last value is empty and an encoded ampersand key, a leading-comma or trailing-comma chunked coding (Go 501, Node and Python 400), the unknown `foo` coding, a trailing space or tab in Content-Length, a bracketed IPv6 Host, a two-colon Host, a comma Host, a hyphenated M-SEARCH method, a digit in M2 (Node 400, Go and Python 405), a whitespace-only header line and an uppercase percent in an absolute query, plus 31 probes (B380): plus, encoded space, encoded plus, equals, empty value and encoded ampersand in a query value, an encoded uppercase key letter, dot and parent segments on the echo route, encoded trailing slashes, a semicolon path parameter, an encoded trailing space and a doubled trailing slash, JSON `/` and tab escapes, a trailing NUL byte and an extra closing brace, duplicate, space-before and trailing Content-Type parameters and an uppercase charset, a leading-zero chunk size, junk after the final zero chunk (Node 400, Go and Python 201), an invalid or nameless chunk trailer, a bracketed IPv6 Host with port, Host port 65535, an absolute dot segment and encoded slash query, duplicate Connection close and close-then-keep-alive, plus 46 probes (B381): the root and `/healthz?x=1` (Node alone names its built-in kv driver while Go and Python answer only status and service), an unknown route, a trailing slash on the echo route, an underscore method (Node 400, Go and Python 405), HEAD with a query, a tab after the version, a bare CR in the request line, uppercase `CLOSE`, keep-alive-then-close, duplicate differing Content-Type headers, a leading-zero Host port and 65536, a Trailer header with a real trailer, an underscore header name, a literal plus and semicolon in the wildcard path, an encoded percent, a lowercase and a doubled encoded slash, an encoded equals and a literal slash in the query, an uppercase and an encoded wildcard route, JSON trailing comma, missing colon, unquoted key, empty and single-space strings, escaped quote and backslash, true, nested object and array values, a big number, CRLF whitespace, a trailing tab, a lone low surrogate (Go U+FFFD, Node and Python keep the escape), a chunk per byte, multiple chunk extensions, a chunk extension with a trailing semicolon (Node 400, Go and Python 201), an extension on the final zero chunk, a Connection trailer and an uppercase `D` chunk size, and a body split inside a JSON key, plus 48 probes (B382): an absolute target with an empty host and port, an encoded host letter (Go 400), a single slash after the scheme (Node 400), a version followed by an extra token, an asterisk with a query (Go 400), encoded CRLF, tab and backslash in a query, an IPv6 Host zone, `close` with another Connection token, keep-alive alone, a colon inside a header value, Content-Length with many zeros, a float, exponent or `0x` prefix, an Expect list whose second token is unknown (Python 417, Node and Go 201), a `TE` request header, parentheses, an encoded or double-encoded slash and an encoded parent slash in the wildcard path, an encoded NUL and bad hex in the query, encoded and raw brackets, a raw brace and a double equals, dot-segment routes to `/healthz` (including an encoded dot) whose body keeps the Node-only kv field, an escaped JSON key letter, a trailing CR, a leading tab, a raw DEL byte, a nested array of objects, negative, exponent and leading-plus numbers, a deep array, ascii and uppercase CHARSET parameters, quoted, unclosed, empty and empty-name chunk extensions, an empty extension name, a gzip-then-chunked coding, multiple trailers and whitespace before an extension name (Node 400, Go and Python 201), plus 44 probes (B383): a text query followed by a bare key, a semicolon in a query value, a repeated key whose second form has no equals, encoded dot-dot, URL, encoded question and encoded hash in query, an overlong slash and a UTF-8 surrogate in the wildcard path (Node 404, Go and Python 200), a dotted, hidden and double-dot file name, `/.well-known`, a trailing comma in Content-Length, chunked with Content-Length 0 (Go takes chunked, Node and Python 400), Upgrade/websocket headers, Host with a space before the port, an empty or 99999 IPv6 port, IPv4 with and without port, port 00080, a single-dot and a leading-hyphen Host, multiline and tab-indented JSON, a lowercase surrogate pair, invalid and short unicode escapes, raw LF and CR in a JSON string, a trailing junk newline, negative zero, 1.0, NaN (Python 201 echoing NaN, Node and Go 400), 1e400 (Node null, Python Infinity, Go 400), leading-zero, leading-dot and trailing-dot numbers, an uppercase and a padded JSON key, a negative chunk size, an escaped quote in a chunk extension, and OPTIONS on `/healthz`, plus 39 probes (B384): an encoded-space query key, an encoded NUL key, multiple equals, a doubled ampersand, an emoji, an overlong slash and a UTF-8 surrogate in query, `%u0041`, an encoded equals, an overlong wildcard slash (Node 404, Go and Python 200), `/healthz/..` and `/v1/echo/..`, Host `x:80 ` (Python 400), an uppercase IPv6 Host and an unencoded zone, quoted and plain utf-16le charsets, Accept-Encoding gzip, Range, Connection Upgrade alone, `PRI * HTTP/2.0` (Python 505, Node and Go 400), a request without Connection, MKCOL, a NUL after the version, HTTP/1.0 absolute-form and asterisk, a `\u0041` escape, a trailing backslash, backspace and line-separator escapes, false, 0, a negative exponent, an escaped quote in a key, a junk letter after JSON, an escaped unicode in the middle, a quoted-semicolon and tab-before-semicolon chunk extension, and a double-semicolon chunk extension (Node 400, Go and Python 201), plus 52 probes (B385): a tab before the version, HTTP/1.01 and HTTP/1, a trailing space after the version, a leading space before the method, identical and differing duplicate Host headers, a trailing-dot Host with port, an underscore or leading-dot Host, a trailing tab in a header value, a leading-space header name, a colon-only header line, `Close,close` Connection, a capitalised 100-Continue expectation, Content-Length duplicated as 2 and 0 or given empty, GET with a two-byte body, a tab before a chunk size, quoted-equals, uppercase and backslash chunk extensions (Node 400, Go and Python 201), an empty-name, space-before-colon (Go 201) or colonless trailer, an inner double slash and uppercase route, an empty query key with a value, a raw quote in query, an absolute target with query only, a trailing-dot or underscore absolute host and an IPv6 authority with port, a raw space or tab in the wildcard path, a JSON escaped solidus, uppercase E and plus exponents, negative-zero float, empty key, nested empty arrays, vertical-tab and NUL escapes, raw form feed in a string and trailing form feed, single-quoted JSON and a comment, a huge integer, repeated, equals-less and empty Content-Type charset parameters and a json-patch suffix media type, plus 50 probes (B386): a tab before a header colon, many leading spaces and a trailing space in a header value, a numeric-start header name, a Host with an unmatched bracket, a single hyphen, double or only dots, an IPv4 trailing dot, `[::]` and a bracket with trailing junk, a trailing tab after the version, HTTP/1.10 and HTTP/01.1, a decoded space, only encoded space, a double-encoded space, a lowercase euro hex, raw plus as space, an encoded plus, a raw semicolon pair, URL characters in query, a dot segment before the route, an encoded trailing dot and encoded route digits, a double-encoded dot-dot, raw and encoded semicolons, an encoded tilde and asterisk in the wildcard path, JSON escapes for U+001F, DEL, U+0080 and U+FFFF, an ES6 unicode escape, an x escape and a single-quote escape, an empty array, an array trailing comma, a trailing CRLF, a tiny and a 1e21 float, a leading-zero chunk size and a space before a chunk extension, and quoted, trailing-semicolon, vendor-suffix, text/json and json+foo Content-Type variants, plus 46 probes (B387): an HTTP/1.0 chunked POST (Go now forwards a chunked HTTP/1.0 head as HTTP/1.1 so net/http decodes the body like Node and Python), an HTTP/1.0 keep-alive header, POST length and Expect, an absolute target with empty userinfo password, a doubled path slash or an encoded dot segment, an IPv6 zone authority (Node 404, Go and Python 200), an empty query value, another parameter before text, a plus in a query key, a UTF-8 BOM, overlong NUL, NBSP and a truncated UTF-8 query (Go emits two replacement characters), a lowercase hex slash, a route extra segment, `/v1`, `/v1/`, two wildcard segments, `/healthz/.` and a capitalised `/Healthz`, PATCH/PUT on healthz and OPTIONS/HEAD on the wildcard route, a JSON high surrogate followed by a letter and a reversed surrogate pair (Go U+FFFD), 1e309 and -1e400 (Python Infinity, Go 400, Node null), a subnormal 5e-324, lone minus/plus, bare and plus exponent tokens, deep nested arrays, two JSON objects, a key without a value, uppercase NULL, Content-Type with boundary, mixed case or a list value, Transfer-Encoding identity then chunked, Content-Length with TE identity (Node 400, Go and Python 501), a multi-range Range header, and a chunk extension with a second equals (Node 400, Go and Python 201), plus 49 probes (B388): a header name with a space before the colon, a double colon, an empty and a whitespace-only header value, a Host port with plus or minus and a trailing tab (Python 400), spaces around Host (Python 400), a target that is only `?` or `#` (Go 404 on `#`), an absolute target with an empty query or fragment only (Go 404), method tokens with a colon or a hash (Node 400, Go and Python 405 for `M#`), an encoded ampersand, encoded-space key, encoded slash, literal percent, single, doubled and encoded plus, truncated euro and emoji (Go extra replacement characters), an emoji, NBSP and uppercase dot-dot in the wildcard path, an encoded trailing space or semicolon tail on the echo route, a semicolon tail on healthz, JSON pairs of unicode escapes, a surrogate pair before and after a letter, an escaped surrogate key, 0.0, 1.50, 1e20, whitespace escapes, a leading form feed, a trailing BOM and a whitespace-only body, Content-Type with a trailing charset space, quoted utf-16 with a UTF-8 body and charset with boundary, PUT on echo, a chunk size with a trailing tab, chunk extensions with spaces and semicolons (Node 400, Go and Python 201), duplicate trailers and an extension on the final chunk; the chunked reply parser now frames on UTF-8 bytes so multibyte bodies no longer leak the terminating chunk — to all three kits at once and fails naming the kit and the request on any difference (divergences are spelled out per request in `known` with their exact status: Go TE+CL/duplicate-TE framing, Go's plain-text 505 body while all three answer 505 on HTTP/2.0, Go's 400 on HTTP/0.9 and on a double space, and identical repeated `Content-Length` which net/http and Python accept while llhttp refuses, and a POST body with no declared length which Go and Python answer 201 while Node 400, plus Go's 404 on an encoded slash path parameter, Node's 404 on an invalid UTF-8 path parameter and on an authority that is not a URL, Go's 400 on a non-numeric absolute port, stray bytes after headers for any method or a look-alike `Content_Length`, and an empty absolute authority (`http:///v1/echo`) that Go and Python route while Node's URL parser moves the first segment into the host and answers 404). It runs in seconds without docker.

A header field name is a token and its value may not carry NUL, DEL or another
control byte: a space inside a name (`X Y: v`) or a control byte in a value is
`400 Invalid` in all three kits (B341). Node and go refused those lines; the
Python email parser kept the value and folded the spaced name into a defect the
handler ignored.

One request carries one `Host` field: a repeated `Host` is a `400 Invalid`
(`multiple Host headers`) in all three kits. net/http and the python kit already
refused it; llhttp kept the first value and let node reach the route.

An operation with named parameters takes a JSON object: an array, a scalar or
`null` as the whole body is a 400 `Invalid`, not a call with every parameter
missing (python and go always refused it; node used to answer 201 with nulls).
A write reads its body even when every parameter came from the path or the
query: a non-JSON payload with nothing left to fill is a 400 `Invalid` in all
three kits, and the bytes are drained (node used to answer 201 and leave them
on a keep-alive socket, where they became the next request).

Every parameter without `?` is required: a request that carries it neither in
the path, the query string nor the JSON body is a 400 `Invalid` naming it
(`missing parameter q`), and node, python and go answer the same. `?q=` is the
empty string, not a missing parameter; a `?`-suffixed parameter may be absent
and reads as `null` (Go used to demand it too, while node and python answered
null — the three runtimes now share one rule).

A parameter may declare a default: `limit: number = 20`. That declaration is
part of the contract — OpenAPI already published such a parameter as optional
and the service answered 400 `missing parameter limit`, so the document and the
service disagreed. Now the boundary fills the declared literal for an omitted
parameter, and node, python and go read the same value. Only an omission takes
the default: an explicit value wins, and an explicit `null` on a parameter
without `?` is a 400 `Invalid` (`parameter currency must not be null`) — a
non-optional declaration never admits null, defaulted or not. The literal is
resolved once, from the same rule a record field default uses, and `A118` names
a default that is not a literal of the parameter type (including `null` on a
non-`?` parameter). A request with no body at all carries no parameter, so a
POST without a body reads the default like a missing key.

Checks: `A037` no `route`; `A038` `uses` or effects declared for a foreign
service; `A039` bound to something other than `endpoint`; `W026` called but no
address configured.

The process on the developer machine must listen on `0.0.0.0`: on `127.0.0.1`
the container gets `Connection refused`.

### Where the service lives

Capability and deployment are different axes. Capability says what the service
uses (`bind store -> redis`), deployment says where the service itself runs:

```arcod
environment dev  { ... deploy docker }
environment prod { ... deploy yandex(region: "ru-central1", folder: "arcod-prod") }
```

`docker` produces a local `docker-compose.yml`; `kubernetes` and `helm`
render the same topology as cluster objects (`k8s/` or `helm/` next to the
compose file); `aws` and `yandex` produce a declarative `deploy.<env>.json`
manifest (`"executed": false`: no credentials, no API calls). Unknown provider
is `A028`, unknown argument is `W019`. Compose is built from the local
environment; prod bindings never leak into it.

```bash
arcod deploy . --env prod          # target and artifact
arcod deploy . --env prod --json   # the manifest
```

**Image names are a contract.** Every service gets `arcod/<module>-<service>:<spec version>`
unless the environment names a `registry`, a `repository` or pins `image`. Semver build metadata is sanitized into a legal tag (`0.2.0+build.7` →
`0.2.0-build.7`). The manifest carries the parts (`registry`, `repository`,
`tag`, `image`) per service and in an `images` map, so a CI job builds the
same name the runners pull — arcod still pushes nothing itself. `arcod k8s`
and `arcod helm` render the same name by default; `--env` picks which
environment's contract they use. `.github/workflows/images.yml` builds that
image on a tag or on demand — and stops there: pushing to a registry is a
release action, not something a generator does.

`arcod terraform` renders the cloud view of the same environment: a network
and subnet, a managed cluster per `postgres`/`redis` bind, a bucket per `s3`,
and every credential as a `variable` marked `sensitive`, so the plan never
holds a password. It targets Yandex Cloud or AWS, whichever the `deploy` names,
and refuses any other target instead of half-rendering it. The AWS plan renders
the VPC, two zoned subnets, a security group, an RDS instance per
`postgres`/`mysql` bind (password from a variable, address/port in the
outputs), one ElastiCache redis cluster per `redis` bind, a private versioned
and encrypted S3 bucket per `s3`, and the network/service outputs. A provider
the plan cannot provision (`mariadb`) is named in a comment instead of being
wired to nothing, and `check` reports it as W046. The aws plan also writes
`backend.tf`: state in S3 with a DynamoDB lock, the bucket passed as
`-backend-config` so no plan commits a name that does not exist —
[docs/terraform-state.md](docs/terraform-state.md) is the one-time bootstrap;
[docs/terraform-aws.md](docs/terraform-aws.md) walks the AWS plan bind by bind. The plan reads the
same provider registry `check` uses, so a provider declared by a plugin appears
as an external dependency: the plan states who declared it and turns each of
its secrets into a `sensitive` input, rather than dropping the bind silently.
A provider no one declares is reported in a comment. The state backend is the
owner's choice; no state is generated. A managed service has no container to
address, so the plan exports the endpoint the cloud assigns — `db_host` /
`db_port` for postgres, `kv_host` / `kv_port` for redis — and names in a
comment any `host`, `port` or `expose` it cannot honor. `check` reports the
same gap as `W044`, so a binding copied from the docker environment never looks
applied when it is not. One managed service per provider: two redis binds in one
environment render a single cluster (a duplicate block is a plan terraform
refuses) and `W045` names the second alias instead of pretending it was
provisioned.

The outputs are the wiring contract: `network_id`, `subnet_id`, `image`, and
one endpoint pair per managed bind. A module with several internal services
adds `image_<service>` for each one after the first, so the pipeline builds
every container and not just the front one. A cloud runtime reads the address from
`terraform output`, never from the bind's `host`/`port` — those are container
instructions (`W044`).

A Kubernetes manifest rendered for a cloud environment follows the same rule:
every app env entry that addresses a managed provider moves into a `Secret`
named `<app>-endpoints`, and the pod reads each one with a `secretKeyRef`. That
includes the shapes a container address hides in — a URL (`DATABASE_URL`,
`REDIS_URL`) and the bare `KV_HOST`/`KV_PORT` the kv driver also reads — so no
entry keeps pointing at a compose service the plan never creates. The service
manifest prints the shape each key must carry, with the cloud-assigned parts
left as placeholders, so the wiring step is written down where the pod is
applied:

```
# After `terraform apply`, create it in the namespace:
#   kubectl -n arcod-shop create secret generic arcod-shop-endpoints
#   key database_url  <-  postgres://<user>:<password>@<db_host>:<db_port>/arcod
#   key kv_host  <-  terraform output kv_host
#   key redis_url  <-  redis://<kv_host>:<kv_port>
```

A `docker` environment keeps the literal URL: there the host name is a service
compose really starts.

A managed service is not drawn twice. When the plan provisions the endpoint, the
manifest starts no `postgres` or `redis` workload for it and names the providers
it left to the plan in the same comment.

The manifest is rendered from the environment it names (`arcod k8s
--environment prod`), not from the local docker view: the providers, the URLs
and the workloads are that environment's binds. A module that keeps mysql at
home and postgres in the cloud therefore renders a postgres manifest for prod.

**Scaling** is the application's: `--replicas n` (`replicaCount` in the chart,
seeded from the flag) sizes the app Deployment and the web tier. A stateless
service on an external SQL database — a cloud-managed endpoint or one shared
provider Service — can run several replicas: the Postgres store pools sockets
(`ARCod_DB_POOL_*`), the schema is applied once by the `migrate-job.yaml` Job
(or Helm hook) and replicas carry `ARCod_MIGRATE=0`. Keep exactly one replica
when state lives in the process or on a local disk: the in-process
`websocket` stream, local blob/blob-preview files, in-memory queues, and a
service on a `sql` provider whose image is single-instance (mysql on a
`ReadWriteOnce` claim) still share one store and one volume. A provider
workload itself keeps one replica — the images are single-instance software
(redis with no cluster configuration, mysql on a `ReadWriteOnce` claim), so
two of them behind one Service would answer from two different stores. For the
same reason a provider Deployment rolls as `Recreate`: the old pod releases the
volume before the new one mounts it, and the two never serve side by side.

**Secrets** are declared by the providers, not guessed from names: `postgres`
marks `POSTGRES_PASSWORD` and `DATABASE_URL` sensitive, `s3` marks
`S3_SECRET_KEY`, `vault` marks `VAULT_TOKEN`, and so on.
The Kubernetes target writes them to a `Secret`, never to the `ConfigMap`.
Bind a `secrets` capability to replace that Secret with an `ExternalSecret`
(external-secrets.io) sourced from Vault, so no credential is written to disk:

```arcod
environment prod {
  bind db   -> postgres()
  bind keys -> vault(path: "secret/data/shop", store: "vault-backend")
  deploy kubernetes(image: "ghcr.io/acme/shop:1.0.0", host: "shop.example.com")
}
```

### Background work and its dependencies

A single scheduled task is a `job` inside a service contract. Several tasks with
dependencies are a `workflow`: a graph of steps with typed ports.

```arcod
workflow Nightly {
  trigger cron("0 3 * * *", tz: "Europe/Moscow")
  overlap: skip          // if the previous run is still going
  catchup: last          // catch up only the latest miss
  retry: 2
  timeout: 30m

  step prepare() -> Snapshot {
    call: Reports.prepare
    effects: store.set
  }

  step render(snapshot: Snapshot) -> Report {
    call: Reports.render
    needs: prepare
  }

  step send(report: Report) -> Receipt {
    call: Reports.send
    needs: render
    onFail: stop
  }
}
```

Rules:

- edges are explicit only: `needs`; a step without `needs` starts right after
  the trigger;
- an input port is filled by the output of **exactly one** step from `needs` —
  by type, never by guessing;
- cycles are rejected (`A030`), unknown edges are `A029`, a port without a
  producer is `A031`;
- `onFail: stop | skip | retry | continue`; `onFail: skip` on a step others
  depend on is `W020`;
- triggers: `cron(...)`, `event(...)`, `manual`, `after Other`,
  `after <duration>` (a delay such as `after 30s`) and `at(<instant>)` (a
  one-shot start). An instant is ISO-8601 with an explicit zone, written bare
  (`at(2026-11-18T12:00:05Z)`) or quoted; a typo, an impossible date or a
  missing zone is `A034`, a non-positive or unitless delay is `A034` too.

`examples/nightly` is the demo: the three operations the steps call live in a
service — `prepare` stores a snapshot, `render` reads it back through a
record-typed parameter, `send` answers — so `arcod test` runs them over HTTP
while the workflow runs the same bodies. `examples/workflow-triage` shows
branching after a step (`retry` and `onFail: continue`), a typed join and an
`after 500ms` timer.

Building in impl mode emits a Node runner for workflows whose steps all call
implemented operations of one local service and whose trigger is `cron`,
`manual`, `event("topic")` (when the service uses queue and a message lands
on that topic), `after <duration>`, `after <Job>` (started when that scheduled job
finishes) or `at(<instant>)`. A manual workflow starts on
`POST /v1/workflows/<name>/run`, which answers `202` with the new run id and
drives the graph in the background. Each run is a record under
`workflow:run:<id>` in the service store: ready steps follow `needs`, typed
ports carry the producer's output, retries and `onFail` come from the graph,
and a restart recovers a step left `running`. A failed attempt is not retried
immediately: its next attempt is scheduled through the step's persisted
`dueAt` with 250 ms doubling, capped at 30 s (the queue's backoff). The runner
does not poll the store; it arms one timer for the earliest pending `dueAt`
and sweeps once on boot to recover a crash. A terminal run appends one
`workflow.<Name>.<status>` event through the outbox (with an outbox-capable
store). Steps that cannot be driven yet — a non-queue `event` trigger or
missing bodies — keep the `W022` warning. The graph also
lands in `deploy.<env>.json` with the trigger as data: `kind`, `args`, and
for the delayed forms `at` (the instant) or `afterSeconds` (the delay).

The `at`/`after` triggers are one-shot: the runner fires them once per
workflow (a persisted `workflow:triggered:<name>` marker stops a restart from
re-firing), and `after <duration>` counts from process start. A step waits on
a timer through its `dueAt`, persisted with the run: a retry backoff sets it,
and the runner reads the earliest `dueAt` from the stored runs to wake the
right step on time. An impossible
instant, a missing zone or a non-positive delay is rejected at build time
(`A034`). For a delay an operation really needs, `io.queuePublishLater(topic,
message, seconds)` hands the wait to the broker instead.

### Files, sign-in and rights

`examples/files` — a service where a user signs in through Keycloak, uploads a
file to S3 and picks visibility: everyone, authenticated users, or a list of
users. An administrator sees a file at any visibility.

```arcod
uses store: sql(ttl: 31536000s)
uses auth:  identity
uses files: blob

environment dev {
  bind auth  -> keycloak(host: "idp", import: "realm.json")
  bind files -> s3(host: "s3")
}
```

`io.actor()` verifies the JWT against the provider JWKS and returns
`{ id, name, admin }`; `io.users()` reads the user list from the admin API;
`request()` is the HTTP request itself — `{ method, path, query, headers }`
with header names lowercased and the path without the query string — so a body
routes by `X-Api-Key` or by a path the contract never declared. It is not an
effect: a job has no request and sees `null` (B207). A wildcard route says
`route: "ANY /gateway/*"`: it answers every method, takes the rest of the path
(the route pattern must end in `/*`), and leaves that remainder in
`request().suffix` while `request().path` stays whole; an exact route declared
next to it always wins. A wildcard route answers 200 when the body names no
outcome (a relay may be serving a read, so the write default 201 would be a
lie), and `openapi` publishes it as `x-arcod-any` on `/prefix/{rest}` so
`adopt` restores the same `ANY` route instead of dropping it. A relay that
passes the upstream's answer through adds `relay: status`: the transport code
is then the `status` field of the operation's own result (it must be numeric),
so a 502 from the host is answered as 502 rather than as a local 200, and a
result without a code is a 500 that names the operation. Codes the contract
does not declare are still sent but logged, and `openapi` publishes them as a
`default` response. The clause needs a wildcard route — `check` refuses it
elsewhere (`A132`).
`io.blobPut/blobGet` store and read text objects under the key the body names
(`BLOB_PREFIX`, empty by default, is the deployment namespace the adapter adds);
`io.blobPutBytes/io.blobGetBytes`
(`files.putBytes`/`files.getBytes`) move binary payloads byte-for-byte — no
base64 or UTF-8 in between, and the S3 driver signs the same bytes it sends.
`io.blobList(prefix, limit, cursor)` answers one page of `{ key, size, type }`
with `next` for the following page, so a body never keeps its own manifest;
`io.blobStat(key)` is a HEAD: size and type without the bytes; and
`io.blobSign(key, method, ttlSeconds)` returns a presigned URL, so a browser
uploads or downloads without the service in the path. A listing carries no
content type (S3 ListObjectsV2 has none), so `type` is `null` there and
`blobStat` is the call that names it.
An object bigger than the process takes a stream instead (B274):
`io.blobPutStream(key, source, type)` consumes any async iterable of bytes (a
`Readable` included) and `io.blobReadStream(key)` answers one, or `null` when
the key is absent. The S3 driver uploads through a multipart upload in 8 MiB
parts, so memory is one part whatever the object size; the memory driver keeps
the chunks, and `io.blobGetBytes` still sees what a stream wrote.
A body that returns bytes (a Buffer or Uint8Array) answers them as the
response body with `application/octet-stream`, not as JSON of a Buffer.
An operation that *is* a download says so in the contract, so the client never
parses a JSON wrapper and never invents the file name:

```arcod
public op exportCsv(id: uuid) -> bytes {
  route: "GET /v1/exports/:id"
  file: "text/csv", "report.csv"
  errors: NotFound
}
```

`file:` takes the media type and the download name; the media type may carry
parameters (`file: "text/plain; charset=utf-8", "note.txt"`), and the whole
string is the `content-type` the client sees. A newline or another control
character is refused at `check`: a header cannot carry it, and the service
would otherwise answer 500 when it writes the response. The runtime answers the
body's bytes (or its string as UTF-8) with that `content-type`, a
`content-disposition: attachment; filename=...` and the exact byte length. A
name in another alphabet travels as `filename*=UTF-8''...` (RFC 6266) with an
ASCII fallback, so `отчёт.csv` keeps its letters. OpenAPI publishes the type
with `format: binary`. An operation without the
clause keeps its JSON/text answer.
The provider is still chosen in the
environment: neither Keycloak nor the S3 endpoint is named in the model.

Effects are declared explicitly: `effects: store.get, files.get`.
The planner derives the procedure from effects and type shapes, not from
operation names; without a declaration, effects are inferred from shape (uuid →
read, bytes → object, list → list).

`allow store.*` grants every effect of one capability in a single entry. An
allow/deny entry that names no effect of the declared capability (or of another
service) is `A044`, so a typo cannot pass for a guard.

Access control is declarative, and the generated runtime enforces it before the
body runs:

- `public op` — no actor required (the anonymous caller gets the visibility
  matrix below);
- `auth op` — an authenticated actor is required; anonymous gets `401`;
- `roles: admin, manager` — the token must carry one of the roles declared in
  the service `roles:` vocabulary, otherwise `403`;
- `owner: id` — the record loaded by parameter `id` must belong to the actor,
  otherwise `403` (administrators bypass; a missing record is `404`, never a
  leak).

The runtime raises `Unauthorized`, `Forbidden`, `NotFound`, `Conflict` and the
rest of the built-in set itself, so a contract does not have to declare them to
get their status: an `auth op` with no `errors:` answers `401` (it used to
answer `500`, because the table was built from `errors:` alone). Declaring the
error is still what attaches fields to the body — the declared entry wins.

An error of the module has no place in that table, so it says its status
where it is declared: `error InvalidCredentials status 401`. Without the
clause the name keeps answering `500` (B212); the code must be `4xx` or `5xx`,
anything else is a parse error. The declared number is the one the contract
publishes too: the openapi response, the GraphQL field description and the
gRPC code all read it, so a client sees the same status the runtime answers.

The operation name is yours to choose. The generated module keeps its own
dispatcher (`handleRequest`), so the per-operation wrappers carry the prefix —
`arcodHandle<Op>` — and an operation called `request` builds and loads instead
of declaring `handleRequest` twice.

Standard checks (`401`/`403`/ownership) therefore never appear in bodies. The
identity and role guards run before the body is read, so an anonymous caller
gets the same `401` for an empty and a full body and never learns the schema
from a `400` that names a parameter; the `owner:` check runs after the
parameters are read, because it needs the record id. The
visibility matrix is not a standard guard, so it stays in one place —
`canRead` in the operation bodies:

| Who | public | authenticated | restricted |
|---|---|---|---|
| anonymous | yes | no | no |
| authenticated | yes | yes | only if listed |
| administrator | yes | yes | yes |

The UI page is derived from the contract as well: a form per public operation,
fields from parameters, the result from the response shape.

### A presentation: one page, two audiences

`layout: presentation` is one page for two audiences: the host opens it on a
screen, participants join from their phones by a code or the QR on the host
screen. Slides are declared in the model, so the page never guesses what to
show. Interactive widgets (poll/rating/comments) were deliberately left out of
v0.1: they are a product feature, not language core, and will come back as a
separate package once the plugin model exists.

```arcod
ui Stage {
  kind:    spa
  route:   "/"
  layout:  presentation
  start:   Live.start
  join:    Live.join
  state:   Live.state
  advance: Live.advance
  uses     Live.start, Live.join, Live.state, Live.advance

  slide "Who are you?" {
    body: "Developers, QA, product — the host asks, the room answers out loud."
  }
  slide "Join" {
    body: "Open the link shown on the big screen or scan the code."
  }
}
```

Rules:

- `start`, `join`, `state`, `advance` are mandatory (`A040`): the host creates
  a session, a guest joins by code, both read state, the host moves the deck;
- `A041` catches an empty deck;
- the join QR is drawn on the client from the link to the current session; the
  code is generated by the service, so the QR always points at a live room; the
  encoder is vendored into the page (MIT, no CDN), so the presentation works
  offline;

Live example: `examples/quiz`. The host gets a code and a QR and moves through
the deck; guests follow the slides live. Updates arrive over websocket: the
service publishes an event after every mutation, the page reads `state`. Idle
traffic is zero; if the socket cannot be opened, the page falls back to polling
every 3 s.

### An event stream over websocket

The model asks for a stream, the environment answers with a transport — the same
way as `kv` and `redis`.

```arcod
service Live : http {
  uses stream: stream
  effects {
    allow store.get, store.set, stream.publish
  }
  contract {
    public op vote(...) -> Ack {
      route: "POST /v1/sessions/:id/votes"
      effects: store.get, store.set, stream.publish
    }
  }
}

environment dev {
  bind stream -> websocket()
}
```

Inside the operation body:

```js
await io.publish('room:' + session.code, { type: 'changed', index: session.index });
```

`publish` returns the number of listeners: `0` is not an error, the host simply
has not opened the screen yet. A topic is a plain string chosen by the body.

What is generated:

- **a server on the same port**, path `/ws?topic=...`: handshake, text frames,
  ping/pong and close per RFC 6455, vendored into a single file — there is no
  `ws` dependency;
- **subscription by topic**: a message reaches only those listening to that room;
- **the handshake carries the actor**: a service that declares `identity`
  checks the token from `?token=` or `Authorization: Bearer` before the
  upgrade and answers `401` (with `WWW-Authenticate`) instead of `101`, so a
  private room is no longer protected by its name alone (B210);
- **topic membership is a body**: declare
  `auth stream op canJoin(topic: string) -> bool` and the handshake calls it
  with the actor from `io.actor()` before `101`; `false` answers `403`, one
  guard per service, and `check` keeps its shape (`A131`). The guard reads the
  same request the `401` check did, so a browser that can only carry
  `?token=` is a member by that token — the owner is no longer answered `403`
  (B265);
- **nginx** gets `location /ws` with `Upgrade` and a one hour
  `proxy_read_timeout`;
- **the page** listens, reconnects with a 1→10 s backoff and polls every 3 s
  while the socket is down. A presentation without `stream` gets `W028`.

**Several replicas.** `bind stream -> websocket()` keeps events in-process —
one replica, demo scale. `bind stream -> redis(...)` puts pub/sub between the
replicas: every instance publishes to the broker and subscribes to the topics
its own websocket clients listen to (the broker URL comes from the bind that
carries the `stream` capability, so a second redis kept as a cache is not
mistaken for the broker), so a client may sit on any replica and
still see every event exactly once. Reconnects re-subscribe automatically,
including after a broker restart or an attempt that never connected: the new
connection announces every topic that still has a listener, and the retry
repeats every 500 ms while a listener remains, so a websocket that subscribed
during an outage starts receiving once redis is back. A subscription is not
lost and not left pending on a socket that failed to connect.

### A queue: publish in one operation, consume in a job

The model declares both ends. An operation publishes:

```arcod
uses events: queue

public op submit(entry: string) -> bool {
  route: "POST /v1/submit"
  effects: events.publish
}
```

A job consumes — the runtime owns the lifecycle, the body is a plain function
of the message:

```arcod
job audit(entry: string) {
  on: events.jobs
  retry: 3
  effects: store.set
}
```

Semantics, enforced by the generated runtime rather than written in bodies:

- the consumer starts before the http server and stops on `SIGINT`/`SIGTERM`,
  finishing the message in flight (ack by completion, nack by requeue);
- a failing body — an exception or `{ error: ... }` — is retried up to
  `retry` times (default 3) with an exponential pause before each requeue
  (250ms, then doubling, capped at 30s), then moved to the dead letter queue, readable
  with `io.dead(topic)` — the name the `queue` capability declares — and
  `io.queueDead` is the same method under the spelling the runtime grew first
  (the Python kit carries both aliases too);
  `io.drop(topic, payload)` (`io.queueDeadDrop` likewise) takes the first
  entry carrying that payload out of the list (`false` when there is
  none), so a replayed message does not sit there forever; every kit hands an
  entry as the contract's `{ payload, attempts, lastError }`: a line that is
  not an envelope (the runtime wrote the text as given) reads as that payload
  with `attempts` 0 and an empty `lastError`, and `drop` compares payloads as
  JSON regardless of key order; the cancel effect is
  named `cancel` (`effects: events.cancel`), while `cancelJob` is the method the
  body calls, and `io.messageId` / `io.signal` exist only inside a job — an
  operation sees `null` for each; a running job can be cancelled from an
  operation: the publisher stamps an id on every message
  (in a Go body the same id is `io.MessageID()`, in Python `io.message_id`;
  outside a job Go answers the empty string and Python `None`, the `null`
  above), `io.cancelJob(topic, id)` raises the flag,
  the consumer polls it while the body runs and aborts `io.signal`, which a body
  hands to `io.remote(..., { signal: io.signal })`; a cancelled message is acked
  — no retry, no dead letter, one log line with the topic and no payload; every requeue and
  every dead letter writes one line to the service log — topic, attempt number,
  `lastError` — and never the payload; a failing `receive` (a broker restart)
  is retried instead of ending the consumer loop, with one line at the start of
  the outage and one at recovery; a silent broker (accepts, never answers) is
  the same outage: every command has a deadline (`ARCod_QUEUE_TIMEOUT_MS`,
  falling back to `ARCod_STORE_TIMEOUT_MS`, default `5000` ms), so the consumer
  retries instead of blocking forever;
- the body always receives the input mapping and the io facade —
  `export async function audit(input, io)` in Node, `def audit(input, io)` in
  Python — never a field value as a positional argument. A job that declares
  `entry: string` reads `input.entry` (Python: `input["entry"]`): one declared
  parameter puts that payload field under its own name, and a payload without
  such a field arrives whole under that key; several parameters map by name and
  a missing one is `null`/`None`. A payload with a key the job never declared
  is still processed — the job gets the parameters it declares — and the
  consumer writes one line naming the extra keys, never their values, in every
  runtime: Node, Go and Python say the same sentence; `W057`
  reports the same disagreement at `check` when the publisher wrote a literal;
- a job that declares a result (`job audit(entry: string) -> Report`)
  promises one: a body that returns nothing is a failed attempt
  (`consumer returned no result for its input`), so a lookup that returned
  `null` retries instead of acking and hiding the work. A bare job has no
  result to promise: its `return;` after the effects is success, and the work
  is not repeated by a retry; a `{ error: ... }` or an exception still fails.
- delivery is at-least-once; a consumer body should be idempotent;
- without a redis binding the queue is in-process (memory driver), and
  `KV_DRIVER=memory` keeps it there even when a redis URL is in the env; with
  `bind events -> redis(...)` messages live in the broker and any replica may
  consume them. Three broker drivers live in the emitted Node runtime:
  Redis lists, RabbitMQ AMQP 0-9-1 and Kafka. A service with `AMQP_URL`
  selects the RabbitMQ driver (`src/emit/amqp.ts`: PLAIN handshake,
  queue.declare, basic.qos, basic.publish, basic.get, ack/nack, content
  frames; a delivery stays unacked while the handler runs and is acked only
  after success, failed jobs are republished then the original is acked, and
  the consumer polls only up to `ARCod_AMQP_PREFETCH` (default 8) unacked
  deliveries so a crash redelivers instead of losing the message; dead letters
  live in a durable `arcod.q.<topic>.dead` queue; `test/amqp-client.test.ts`).
  A service with `KAFKA_BROKERS` selects the Kafka driver
  (`src/emit/kafka.ts`: Metadata v1, Produce/Fetch v0 with the legacy message
  set, FindCoordinator/JoinGroup/SyncGroup/Heartbeat/OffsetCommit v2/
  OffsetFetch v1/LeaveGroup consumer groups; ack commits offset+1, requeue
  and dead-letter publish then commit, dead letters live in
  `arcod.<topic>.dead`, `removeDead` is a no-op because the Kafka log is
  append-only; `test/kafka-client.test.ts`). `rabbitmq` and `kafka` no
  longer carry `noRuntime` and `A083` is gone for queue binds; delayed
  messages are timer-held in-process in both broker drivers;
- a broker restart does not stall the consumer: a closed socket fails the call
  in flight (`redis connection closed`) and the next one opens a fresh
  connection. The same rule holds for the `kv` Redis client.

A one-parameter job is still `(input, io)`; its field is a key in `input`:

```arcod
job importRows(rows: string) {
  on: events.imports
}
```

```js
// impl/importRows.mjs — Node
export async function importRows(input, io) {
  const lines = String(input.rows).split("\n").filter(Boolean);
  return { result: { lines: lines.length } };
}
```

```python
# impl/importRows.py — Python
def importRows(input, io):
    lines = [line for line in str(input["rows"]).splitlines() if line]
    return {"lines": len(lines)}
```

`input.rows` is the declared field, not the first argument: a body written
`importRows(rows, io)` receives the whole `{ rows: … }` object in `rows` and
fails on `.split`.

When a service uses `sql`, both the MySQL and the Postgres store keep a
bounded pool of sockets (`ARCod_DB_POOL_MIN`, `ARCod_DB_POOL_MAX`,
`ARCod_DB_POOL_IDLE_MS`, `ARCod_DB_POOL_HEALTH_MS`, `ARCod_DB_POOL_WAIT_MS`):
parallel requests use separate sockets up to the max, idle sockets are swept
and health-checked with `SELECT 1`, and a request over the max waits or fails
with `connection pool wait timeout`. An explicit transaction pins one socket
from `BEGIN`/`START TRANSACTION` to `COMMIT`/`ROLLBACK` (so PgBouncer
transaction pooling works), and the MySQL changelog takes one socket for the
whole pass because `GET_LOCK` is session-scoped. Statements queued on one
MySQL socket still never interleave: concurrent `io` calls share the pool, and
two statements that land on the same socket run in arrival order. `Promise.all`
answers the same rows as a sequential run.

A transactional operation (one that writes a fact and publishes through the
outbox) holds the whole store for its body: other requests wait until it
commits or rolls back, so a second `BEGIN` never lands inside the open
transaction and a loser's rollback cannot discard the winner's row.

An operation can ask for the same guarantee explicitly: `transactional op`
opens one transaction around the whole body, so every store effect in it
commits together or not at all (a thrown or declared error rolls back). The
clause needs a `sql` store (A125) and names a body that declares no store
write as a warning (A126), because an empty transaction would only serialize
the service. All three kits carry the clause: Node opens the transaction on
its store, Python on the handler thread's SQL connection, and Go pins one
connection with `BeginTx`; a declared error rolls back. `publish` inside
such a body still goes through the outbox and commits with the rows.

When a service uses `queue` on the `sql` driver, a publish in an operation that
also writes a fact goes through the **outbox**: the body runs in a transaction,
the event is appended to `arcod_outbox` in the same transaction, and a
dispatcher relays the committed rows to the broker on its own connection. A
crash between the fact write and the hand-off cannot lose the event, and a
replica that dies mid-relay finds the row still pending on restart; a failing
poll or hand-off leaves the row pending and writes at most one log line per
30 seconds, not one per row per sweep. See
`examples/orders`. Identifiers are always quoted (`q()`), so a record type
named `Order` (table `order`) is safe.

Checked by the compiler: `on:` is a job-only clause (`A051`), the source must
be a declared `queue` alias (`A052`), `retry` without `on:` is an error
(`A053`), and a queue-backed job is executed — so the `W017` "jobs are not
executed" warning no longer applies to it.

### A periodic job: every or cron

A job with `every: 30s` or `cron: "0 3 * * *"` is scheduled by the runtime
itself (B271): it starts with the service, runs once on boot and then on the
interval (or at the next matching minute), and a restart starts the chain again
with no external HTTP call. One timer per job and an in-flight guard mean a
slow body is never launched twice; a failing body is logged and the timer stays
armed. `every` accepts `ms`/`s`/`m`/`h`/`d`; `cron` is five fields (minute
hour day month weekday). The check validates both (`A146`), refuses two
schedules on one job and an operation with a schedule; the scheduler lives in all three runtimes (node, python, go).

### A saga: multi-step with compensation

A saga is a linear, multi-step operation the runtime executes itself — unlike a
`workflow`, which is an external-runner contract. Each step runs an operation
and may name a compensating operation:

```arcod
saga checkout {
  step reserve {
    call: reserve          // own op, in-process
    compensate: release
  }
  step charge {
    call: Billing.charge   // external service, via remoteCall
    compensate: Billing.refund
    retry: 2
  }
}
```

A job drives it: `job run_checkout(label: string) { on: events.checkout
saga: checkout }`. The runner executes steps in order, retries a failing step
up to `retry` (default one attempt), and on final failure compensates the
completed steps in reverse order. Compensation is the terminal state — the
message is not retried. See `examples/saga`.

Checked by the compiler: a step's `call`/`compensate` must name a real
operation (`A057`), and a job's `saga:` must name a declared saga (`A058`).

A step that is nobody's business but the saga's is an `internal op`: it has no
route, no OpenAPI path and no client, and the runner calls its body in the
same process. Before B273 every operation was published, so an internal step
went out as an admin route anyone could call.

```arcod
internal op reserve(orderId: string) -> string { effects: store.insert }
```

`A139` refuses a `route:` on an internal op — the route would promise a door
the emitter never builds. All three kits emit the body and run it in-process
(Node `OWN_OPS`, Python `dispatch()`, Go `callInternal`) (B392).

A compensated saga is a terminal state, so it needs one place a reader can
find it besides the log. `on failure: <op>` names an own operation the runtime
calls once, after the compensations, with `{ step, error }`:

```arcod
job run_checkout(label: string) {
  on: events.checkout
  saga: checkout
  on failure: recordFailure
}

op recordFailure(step: string, error: string) -> Failure {
  route: "POST /v1/failures"
  effects: store.insert
}
```

The hook runs exactly once per failed saga, never per retry, and its own
failure is logged and swallowed — the saga is already terminal, so retrying it
would re-run the compensation. Without the clause the behaviour is unchanged:
the outcome stays in the metrics (`saga.<name>.compensated`) and the log. A
hook with no `saga:` on its job is `A116`; a hook naming an operation the
service does not declare is `A117`.

### The contract as OpenAPI

`arcod openapi` renders the same model as an OpenAPI 3.1 document on stdout —
the contract other teams, SDK generators and API gateways read, with no compiler
in the loop:

```bash
arcod openapi examples/files > openapi.json
arcod openapi . --service FileShare   # a spec with several services
```

Paths come from `route`; request and response schemas from `types` (a declared
type becomes a `$ref` under `components/schemas`); status codes from the same
error mapping the runtime uses — `Invalid` is `400`, `Unauthorized` `401`,
`Forbidden` `403`, `NotFound` `404`, `Unavailable` `503`; and the
`examples` block attaches as named examples, including error examples produced
by `then { e is Invalid }`. Providers and hosts never appear in the document:
the model is not allowed to name them (`A003`), so neither does the contract.

What it does not describe: no `servers` — the address belongs to the
environment, not to the contract. Authentication is described when the model
has it: a service that uses `auth: identity` publishes a `bearerAuth` scheme
(`http`, `bearer`, JWT) and applies it to the whole document, while a `public`
operation opts out with an explicit `security: []`. A spec without an identity
capability has no `security` key at all, so the document never promises a
token the runtime would not check. Roles and ownership have no OpenAPI keyword,
so a `roles:`/`owner:` clause lands in the operation `description` — the client
author reads what the runtime enforces before the body runs.

### The contract as GraphQL

`arcod graphql` renders the same contract as GraphQL SDL. The runtime still
speaks HTTP — the schema is the client-side view, so codegen (Apollo,
graphql-codegen, `graphql` itself) has something real to read:

```bash
arcod graphql examples/tasks-sql                    # SDL on stdout
arcod graphql . --service TaskBoard --out schema.graphql
```

The split follows the REST method the spec already declares, never a naming
convention: a `GET` route becomes a **Query** field, any other method a
**Mutation**. Arguments come from operation params (`uuid` → `ID`, `int` →
`Int`, `datetime` → `DateTime`, optional → nullable), return types from
`-> Type`. GraphQL cannot use an output type as input, so each type that appears
as an argument also gets an `<Name>Input` twin; a body param carries it, scalar
params stay plain arguments:

```graphql
type Query {
  """
  HTTP: GET /v1/tasks
  Errors: Invalid (400)
  """
  list(status: String, sort: String, limit: Int, cursor: String): ListResult!
}

type Mutation {
  create(task: TaskInput!): Task!
}
```

A union survives the trip: `type Result = OkBody | ErrBody` is emitted as
`union Result = OkBody | ErrBody`, and a client selects on the concrete
variant. GraphQL has no input unions, so in an argument position the same
declaration becomes `input ResultInput` with the merged fields of every
variant, all nullable: a value of any one variant satisfies the argument.
A variant named through an alias (`type Item = Task`) contributes `Task`'s
fields, because the alias is the same shape on both sides. A union with a
scalar or enum variant (`type R = Task | string`) has a member GraphQL cannot
hold, so the position is emitted as `JSON` — a hole the schema admits to
rather than SDL no server accepts.

Each field's description carries the HTTP route and the error codes mapped by
the same table the runtime uses, so REST and GraphQL cannot drift apart. The
emitted SDL is validated with `buildSchema` from the `graphql` package in the
test suite — for every example, not just a fixture.

### The contract as gRPC

`arcod grpc` renders the same contract as a proto3 file. This is the one view
that does not speak HTTP at all, so the mechanical part matters: every type has
to land on a proto type that means the same thing, or clients inherit a lie.

```bash
arcod grpc examples/tasks-sql                       # proto3 on stdout
arcod grpc . --service TaskBoard --out proto/tasks.proto
```

| arcod | proto3 |
|---|---|
| `string`, `uuid` | `string` |
| `bytes` | `bytes` |
| `int` | `int64` (the language does not bound it) |
| `float`, `number` | `double` |
| `decimal` | `string` — a `double` would round money away |
| `bool` | `bool` |
| `datetime` | `google.protobuf.Timestamp` |
| `json` | `google.protobuf.Value` |
| `map<K,V>` | `map<K,V>` for scalar keys and values, `Struct` otherwise |
| `list<T>` | `repeated T` |
| `T?` | `optional T` (proto3 field presence) |
| `enum` | `enum` with a `<NAME>_UNSPECIFIED = 0` member |
| record | `message` |

proto3 requires the first enum member to be zero and arcod enums carry no
numbers, so the emitter adds `<NAME>_UNSPECIFIED = 0` and numbers the declared
values from 1 with the enum name as a prefix — the wire needs a zero, the
contract keeps every declared value.

Each routed operation becomes one rpc named after it; every parameter (path,
query and body alike — gRPC has no URL) lands in `<Op>Request`, and the return
value in `<Op>Response.result`; a `-> void` operation gets an empty response.
The HTTP route and the gRPC error codes (mapped from the same status table the
runtime uses) stay in comments, so neither transport drifts:

```proto
service TaskBoard {
  // HTTP: POST /v1/tasks
  // Errors: Invalid (INVALID_ARGUMENT), Conflict (ABORTED)
  rpc Create(CreateRequest) returns (CreateResponse);
}

message CreateRequest {
  Task item = 1;
}

message CreateResponse {
  Task result = 1;
}
```

One file covers one service, because `package` and message names have to stay
unique; `--service` picks it, and a module with several services emits one file
per service. A service named like a record it owns (`type Rotation` and
`service Rotation`, as in `examples/crew-rotation`) is emitted as
`RotationService`: proto keeps messages, enums and services in one namespace,
and protoc refuses two symbols with one name. The file says why in a comment,
and a name that is free keeps its spelling.

### Records, not blobs: unique, filter, keyset pages

A record type is also a store. `rules { unique Task.title }` is enforced by the
adapter, so a second task with the same title is the declared `Conflict` (409),
not a 500:

```arcod
type Task = {
  id: TaskId, title: string, status: Status,
  priority: int, createdAt: datetime, dueAt: datetime?
}

service TaskBoard : http {
  uses store: kv(ttl: 604800s)
  rules {
    unique Task.title      // a claim: duplicates are Conflict
    index Task.dueAt       // a query fact: KEY in the generated DDL
  }
}
```

A service that names more than one `sql` store binds each entity to one alias
explicitly — `store <Record> -> <alias>`:

```arcod
service Archive : http {
  uses main: sql
  uses archive: sql
  rules {
    store Task -> main
    store AuditLog -> archive
  }
}
```

There is no "first bind wins": an entity without a `store` rule has no base,
and `check` names it (A114) instead of letting every write land in whichever
alias happened to be listed first. The rule is parsed, formatted and validated;
the generated service opens one client and one pool per alias and its store is
a proxy that sends each entity call to the base the record is bound to (an
unbound table throws instead of writing to base one). This multi-store shape is
carried by the Node kit; Go (A134) and Python (A115) refuse a second sql alias
instead of sending its tables to the first database. Each base gets its own migration plan (B100.2c-2d) and `/healthz` names every
base, answering 503 when any is down; a plan applied to both bases would create
the schema in the wrong database, so the plan is split by the same `store` rules
that route the writes.

Bodies ask for a page instead of scanning and slicing themselves:

```js
const page = await io.find('Task', {
  where: { status: 'open', priority: { gte: 2 } },
  order: 'priority desc, createdAt asc',
  limit: 20,
  cursor: input.cursor,
});
// { items: [ …records… ], next: 'eyJ2Ijpb…' | null }
```

A unique rule may name a tuple: `unique Fence.(name, fence)` (also written
`unique Fence.name, Fence.fence`) makes the pair unique, so the same `name` on
another `fence` is fine while the same pair is `Conflict`. The kv claim is keyed
by the tuple and SQL emits one composite `UNIQUE KEY (name, fence)`.

A successful call answers what the method implies: `GET`/`HEAD` 200, a write 201 — `DELETE` included, the way the runtime has always answered it (the OpenAPI document used to publish 200 for a delete); both read the same rule now. An operation that is a `POST` but creates nothing (`cancel`, `replay`) declares `status: 200`, and both the runtime and OpenAPI answer it; the clause takes any body-carrying 2xx — 204/205 has no body while every handler builds one, and a 4xx/5xx is an error, not a success answer (`A097`). One operation may also declare several named answers and let the body choose: `status: created 201, existed 200`, with `out = { result, status: 'existed' }`; a body that names none gets the first outcome, an undeclared name is a 500 that names the operation and the name, and a literal of an undeclared name is a `check` error. That is how an idempotent POST tells a create from a repeat (issue #56): the first call answers 201, the replay 200 with the same body, and OpenAPI lists both codes under their names. A string result is the declared string: any operation returning `-> string` answers it as a `text/plain` body, which is what OpenAPI promises. The one-time-message envelope `{ id, expiresIn }` belongs to the contract, not to the method: an operation that declares `Gone` says the value expires and a second read is an error, and only there does the envelope describe the answer.

An error may declare payload fields: `error Conflict { fence: int }`. A body
that returns `{ error: 'Conflict', fence: lease.fence }` gets a 409 carrying
`fence` next to `error`/`message`; only declared names are copied, so a body
cannot add arbitrary properties, and an error without fields keeps the classic
two-key body.

`io.insert`, `io.fetch`, `io.update` and `io.remove` keep the unique claim in
step with the record (claiming the new value before releasing the old one). A unique group with an absent value is never claimed: two rows may leave a nullable unique field out, exactly as a unique index compares no `NULL`s, and clearing such a field releases the claim it held (the old value used to stay taken forever while no row carried it). The claim also carries the record's `ttl`: when the row expires, its value is free again, so a name nobody holds is not a permanent `Conflict`; a store without `ttl` keeps the claim as long as the row.
`io.find` filters (`eq`, `ne`, `in`, `gt`/`gte`/`lt`/`lte`, `contains`), sorts,
and pages by a keyset cursor — the last row's sort values and id, base64url
encoded — so a page does not shift when rows are inserted above it. A nullable
sort field has a rank as well as a value: `ASC` ends with the `NULL` rows and
`DESC` starts with them on every driver (MySQL used to sort them the other
way), and the cursor names that rank, so the null tail of a page is served
instead of being skipped. A cursor that does not belong to the order — a
different number of sort values, or a value that does not decode — is
`Invalid`: it used to count as "no cursor" and answer page one again, so a
client following `next` looped forever. The cursor also names the store that minted it — kv spells a moment as an epoch number, MySQL as `2026-01-01 00:00:00.000`, Postgres as `2026-01-01 00:00:00` — so a cursor handed to another store is `Invalid` (ask for page one) instead of comparing a foreign spelling and paging through the wrong rows; a cursor minted before the tag existed still continues. Under `arcod test` the sql driver's memory store is the same kv store, so its cursors are `kv`-tagged too. An operator outside that list is `Invalid` at runtime (the message names it) and `W038` in `check`; on `kv` a filter is a namespace scan with an in-memory match, on SQL it becomes a `WHERE` clause. `in` takes a list: an empty list matches nothing, and any other value is `Invalid` with the field and the received type (a dropped clause used to answer every row). A field the entity does not declare is `Invalid` too, naming the declared ones — a typo in `where` used to return every row on SQL and an empty page on `kv`. The same goes for an unknown sort key in `order` (was: a no-op sort on `kv`, a driver error on SQL). A `list`/record field has no order — `order` names a scalar field — and asking for one is `Invalid` on both drivers (kv used to sort its `String()`, SQL the JSON text). Comparing with `null` is `Invalid` — a null never matches — and a record whose field is null satisfies no filter at all (`gt`/`gte`/`lt`/`lte`/`contains`/`ne`/`in`), on every driver: `col <> 'x'` is not true for a NULL column, and kv used to read an absent field as "different from x". A `list` or record field compares by value — a record ignores key order, a list keeps its order — so `eq`/`ne`/`in` answer the same on `kv` and SQL. `gt`/`gte`/`lt`/`lte` need a scalar field: a range over JSON text is not an order, and both drivers answer `Invalid` with the field. `contains` casts the column to text on SQL, so it also works on an `int` field; a `datetime` is refused — every store spells the same instant its own way (`2026-01-01T00:00:00Z` on kv, `2026-01-01 00:00:00.000` on MySQL, `2026-01-01 00:00:00` on Postgres), so the same text search found different rows. A moment has an order: name the window with `gt`/`gte`/`lt`/`lte`. A `decimal` or `float` field is refused as well — `DECIMAL(30,6)` casts to `1.500000` where `kv` holds `1.5`, and each store picks its own exponent — so compare numbers with `eq`/`ne`/`in` or a range. A `list` or record field is JSON text, so `contains` looks for a substring of that text on both drivers — match a value, not the punctuation between elements. `contains` on a `bool` searches `1`/`0`, the text the column holds, and on a `bytes` field it is refused: bytes have no text form (kv holds the value, MySQL the raw BLOB, Postgres a `\x68\x69` bytea escape), so compare them with `eq`/`ne`/`in`. A `%` or `_` in the needle is that character, not a wildcard: the pattern is escaped and the clause names `ESCAPE '!'`, so `contains: "100%"` finds the row holding a percent sign instead of every row that starts with `100` — which is what mysql and postgres used to match while `kv` compared the text. An `io.insert`/`io.update` record may only carry declared fields: an extra key is `Invalid` (kv kept it, the sql stores silently dropped it). A field declared without `?` is required: a record that leaves it out on insert, or sets it to null, is `Invalid` naming the field (kv used to keep the absence while a NOT NULL column failed inside the sql driver). A declared container keeps its shape: a `list` field takes an array, a `map` and a named record take an object, and anything else is `Invalid` naming the field (kv used to store a bare string in a `list<string>`, so the row contradicted its own type). Only the shape is checked at the record — the element type belongs to the contract. An `enum` field holds one of its declared members: a record built inside a body never crosses the op boundary, so `status: "statuz"` is `Invalid` naming the field and the members instead of a stored string the declaration never allowed. An `email` or `url` field keeps its format for the same reason: a record that stores `"alice"` or `"example.com"` is `Invalid` naming the field. The record itself must be an object: a body that hands `null` or a string to `io.insert`/`io.update` gets `Invalid` naming the call (kv used to spread the string into numbered fields, and a null died on `.id` as a 500). `io.remove` answers whether a record was deleted: `false` for an id that is not there, on every driver (the sql stores used to report success unconditionally). An optional field with no value reads back as `null` on every driver: kv used to leave the key out while a nullable column answered `NULL`, so one fetch returned two shapes.

A read-modify-write is not atomic when the body does it: `fetch` then
`update` reads the same snapshot in two requests and one step vanishes.
`io.updateWhere` is the write that closes it — match, lock, re-read, then write:

```js
const { updated, record } = await io.updateWhere('Counter', { name: 'jobs' }, { seq: { inc: 1 } });
```

The patch carries literals and arithmetic steps: `{ inc: n }` / `{ dec: n }`
on a numeric field, anything else is `Invalid` naming the field (an unknown
field too). `where` takes the same operators as `io.find`. The answer is
`{ updated, record }`: `updated` is 0 when nothing matched and `record` is the
last row written (`null` then). Two racing conditional writes see exactly one
winner, because the loser re-reads the winner's row under the lock and no
longer matches; parallel `{ inc: 1 }` steps are serialized per record, so none
is lost. The lock is a lease: a writer that dies mid-write holds a record for
5 s, not forever, and a caller that waits longer than 10 s gets `Conflict`.
A `sql` service takes the same call: the rows come from the same `where` as a
`find`, each one is re-read under its lease, and the write goes through the
typed table (`UPDATE`), so the unique keys stay the table's business. Reading it
needs `store.updateWhere` in `effects` on either store.

A counter needs no `where`: `io.incr(entity, id, field, by)` adds to one numeric
field and answers the new total. The step is one store operation — a Lua script
on `redis`, one tick on the same map entry in memory, `UPDATE … SET field =
COALESCE(field, 0) + n` on `sql` — so ten racing callers end at 10 and no step
is lost. A missing record is `NotFound`; an unknown field, a non-numeric field
and a non-finite step are `Invalid`. Reading it needs `store.incr` in `effects`.

`io.update` takes the same guard as a fourth argument when the body already
holds the row it wants to change:

```js
const row = await io.fetch('Doc', id);
// ... compute the next text ...
const next = await io.update('Doc', id, { version: row.version + 1, text }, { if: { version: row.version } });
```

`if` names the values the stored record must still hold; the record is
re-read under a lease and written only when they do, so the loser of a race
gets `Conflict` (409) and the row is untouched instead of one step being
overwritten. An unknown key under the fourth argument, an `if` that is not an
object, or an empty `if` is `Invalid` naming the call — a guard that guards
nothing is a caller mistake, not an unconditional write. A body that wants the
write to land retries on `error.error === 'Conflict'` by re-reading the row;
ten parallel read-modify-writes then end at version 10 with every character,
instead of the version 2 that the lost-update bug left behind. The guard needs
no extra effect: it is the same `store.update`, on `kv` and `sql` alike, and
`{ inc }`/count semantics stay `io.updateWhere`'s job.

The retry is the difference between a 409 the client sees and a step that
lands. Ten parallel edits of one document, each retrying on `Conflict`, end at
version 10 with every character:

```js
export async function append(input, io) {
  const ch = String(input.ch);
  for (let attempt = 0; attempt < 200; attempt++) {
    const row = await io.fetch('Doc', input.id);
    try {
      return await io.update('Doc', input.id,
        { version: row.version + 1, text: row.text + ch },
        { if: { version: row.version } });
    } catch (error) {
      if (!error || error.error !== 'Conflict') throw error;
      // another writer won this version; re-read and try again
    }
  }
  return { error: 'Conflict' };
}
```

A total is a separate call, not a page you fold yourself:

```js
const total = await io.count('Task', { where: { status: 'open' } });
```

`io.count` returns a number and ignores `limit`/`cursor`: SQL runs one
`COUNT(*)` with the same `WHERE`, kv counts the namespace after the same
in-memory match, so a counter never walks pages or stops at a ceiling. Reading
it needs `store.count` in `effects`.

A sum is a call too — folding pages in the body is the bug this replaces:

```js
const due = await io.aggregate('Invoice', { field: 'amount', op: 'sum', where: { paid: false } });
const top = await io.aggregate('Invoice', { field: 'amount', op: 'max' });
```

`op` is `sum`, `avg`, `min` or `max` over one numeric field, with the same
`where` operators as `find`/`count`. SQL runs a single `SUM/AVG/MIN/MAX`
statement and returns no rows; kv folds the filtered namespace. `sum` of nothing
is `0`, `avg`/`min`/`max` of nothing is `null`. An unknown `op`, an unknown
field or a non-numeric field — decided by its declared type, so an empty table
or a text column of digits is still `Invalid` — is `Invalid` with the name in the
message — a
report never goes quiet and never guesses. Reading it needs `store.aggregate`
in `effects`.

`examples/tasks` (Redis, with `KV_DRIVER=memory` for tests) and
`examples/tasks-sql` (MySQL) share the same bodies and both pass
`arcod test --impl`. What is not there yet: the filter runs in the adapter over
one entity namespace (`scan` plus in-memory match), which is honest for
thousands of rows, not millions. Schema-aware SQL tables and declared indexes
are in place; query pushdown is the next step.

### An analytical store: ClickHouse

`olap` is the second store: append-only rows and aggregates over them.

```arcod
uses events: olap(orderBy: "day", ttl: 30d)

effects {
  allow events.append, events.select, events.sql
}

public op record(id: string, day: string, bytes: int) -> { ok: bool } {
  route: "POST /v1/record"
  effects: events.append
}
```

The tables come from the bodies: `io.olapAppend("DeliveryEvent", …)` and
`io.olapSelect("DeliveryEvent", …)` name their table, and only those record
types get DDL and a place in the adapter map, so a DTO returned by an operation
stays a DTO. A computed name, a raw `io.olapSql`, or a build without bodies
keeps every record type: the compiler cannot know which tables such a body
reaches, and a table missing from the schema would turn a write into a 500.
Bodies that never mention the capability name no table at all, and `arcod
migrate` then removes the schema an earlier run wrote instead of leaving tables
nothing writes to. The
adapter carries the same map, so a body cannot write a shape the compiler never
saw. `orderBy` names
the sorting key; `ttl: <duration>` expires rows `<duration>` after the record's `datetime`
column, and a record without one is reported as a problem instead of guessed.

- `io.olapAppend(entity, record, { idempotencyKey })` is `INSERT … FORMAT JSONEachRow`.
  Append is at-least-once: a retried job writes the row twice, so a metric that
  must not inflate asks for `distinct` — or the body names the batch, and the
  retry lands once: the key becomes ClickHouse's `insert_deduplication_token`,
  so the engine drops the second identical insert (no marker table, no
  cross-store transaction). A key that is not a non-empty string is `Invalid`;
  without one the old behaviour stays. `io.olapAppendMany(entity, records,
  { idempotencyKey })` is the same insert with a list: 200 rows are one round
  trip, every row is checked before the request, and one bad column refuses the
  whole batch.
- `io.olapSelect(entity, { where, groupBy, metrics, order, limit })` is the
  typed path: `sum`/`count`/`avg`/`min`/`max` (with `distinct`), the same
  `where` operators as `find`, values sent as `{pN:Type}` parameters and never
  interpolated. An unknown entity, column, metric or operator is `Invalid`
  (400) before a byte leaves the service. A bool column is `UInt8`, so a
  boolean value travels as `1`/`0` — the text ClickHouse parses and the same
  value a `JSONEachRow` row lands — including inside an `in` list; `true`
  would be `457 CANNOT_PARSE` and the read a 503.
- `io.olapSql(sql, params)` is one read-only `SELECT`/`WITH`, values through
  `params`, with `readonly=1`, `max_execution_time=30` and `max_result_rows`
  (10k, `OLAP_MAX_RESULT_ROWS`); a write keyword is refused before the network.
  This is the escape hatch, and `W054` says so: the query is ClickHouse's, not
  the model's; `check` refuses a statement woven out of `input`, `request()` or
  `io.actor()` (`A130`) and points at `params`.

The Python kit carries the same adapter in `arcodio.py` (B353):
`io.olapAppend`, `io.olapAppendMany`, `io.olapSelect` and `io.olapSql` are
bound to the same `OLAP_TABLES` map built from the module's record types, read
`CLICKHOUSE_URL`/`OLAP_URL`, `OLAP_TIMEOUT_MS`, `CLICKHOUSE_USER` and
`CLICKHOUSE_PASSWORD`, refuse an unknown table, column, metric or operator as
`Invalid` and an unreachable store as `Unavailable`, and `/healthz` reports
`olap: up|down`. `test/python-olap-live.test.ts` drives a generated Python
service against the same in-process ClickHouse.

`arcod build` and `arcod migrate` write `.arcod/build/clickhouse/schema.sql`
(`CREATE TABLE IF NOT EXISTS`, `ENGINE = MergeTree`, `ORDER BY` from the use
clause). `arcod migrate --olap-url http://host:8123` (or `CLICKHOUSE_URL`)
creates the tables, one statement per request; `CLICKHOUSE_USER` and
`CLICKHOUSE_PASSWORD` travel as `x-clickhouse-user`/`x-clickhouse-key`.
Compose runs clickhouse with a `/ping` healthcheck and hands the service the
same user; `/healthz` answers `olap: up|down` (503 when down). The build
directory also rides the image's init hook: a fresh volume mounts
`.arcod/build/clickhouse/initdb` at `/docker-entrypoint-initdb.d`, and that
one file carries every olap service's DDL, so the first `up` creates all the
tables without a manual step. The hook runs once per volume —
a changed schema on an existing volume is `arcod migrate --olap-url`'s job.
That command reaches the container over HTTP, and compose publishes the port
only when the bind says so: `bind events -> clickhouse(expose: true)` puts
`8123:8123` (and `9000:9000`) on the host, while the default binding keeps
them private and the service still reaches clickhouse by its compose name.
Without the published port the same DDL runs inside the container:
`docker compose exec -T clickhouse clickhouse-client --multiquery < .arcod/build/clickhouse/schema.sql`.
The column
types: int → `Int64`, number/float → `Float64`, decimal → `Decimal(30,6)`,
datetime → `DateTime64(3)`, bool → `UInt8`, string/uuid/json → `String`,
list → `Array(T)`, optional → `Nullable(T)`; a named type expands to its base,
and a type outside this table is reported instead of becoming `String`.

### One model, different providers

`kv` and `sql` are the same record by id over different providers. Operation
bodies do not change:

```arcod
uses store: kv(ttl: 999s)     // redis
uses store: sql(ttl: 999s)    // mysql, postgres
```

`ttl` is the only `uses` parameter an adapter executes, and what it expires
depends on the driver. With no `ttl` nothing expires: the default is no expiry,
so a task written today is still there tomorrow. With an explicit `ttl`, `kv`
applies it to every record — entity rows included (`SET … PX`) — and `sql`
bounds the adapter's own rows (`msg:`, `outbox:`); entity tables have no expiry
column and live until removed. One-time messages have their own key: the
generated `CONFIG.instant` carries the same explicit `ttl` and is `0` (no
expiry) when the spec names none, so a link with no `ttl` does not silently die
after 16 minutes. Any other name (`consistency: strong`, for
instance) is kept in the spec and printed by `fmt`, but nothing reads it —
`W033` says so. Provider
options belong to `bind alias -> provider(args)`, where they configure the
backend connection. A provider reads a fixed set of them: `arcod providers
--json` lists the names under `options`, and `W035` reports an argument no
provider reads. `host`, `port`, `expose` and `import` are accepted by every
binding. `image` is listed for every provider that runs a container: it pins the
container to an exact reference (`bind store -> redis(image: "redis:7.4")`)
both in the compose file and in the k8s Deployment, instead of the built-in tag,
and `A084` refuses a value that is not a plain reference.

The `io` adapter is what changes: the MySQL client parameterises queries so a
value from a request never concatenates into SQL; `take` runs as a transaction
with `SELECT … FOR UPDATE`.

A service can keep both stores at once: a sql store for entities and a kv alias
on redis for a TTL cache, a dedupe window or a rate limit. List the sql store
first (that is the service's `store`), then the kv alias, and bind the alias to
redis:

```arcod
uses store: sql(ttl: 31536000s)   // entities, no row expiry
uses cache: kv(ttl: 900s)         // dedupe window and response cache

environment dev {
  bind store -> mysql
  bind cache -> redis
}
```

The emitter then runs two adapters: `io.insert/fetch/update/…` use the sql
tables, while `io.get/set/load/save/del/has/seen/takeIf/scan` use the alias, so
`arcod_kv` in the database stays empty and the alias's `ttl` (900 s above) is
the one the cache honours. Without a redis bind the alias keeps its old
behaviour: the sql store's `arcod_kv` table serves it, with the store's ttl.

Live examples: `examples/project1` (Redis) and `examples/project1-mysql`
(MySQL) — the same spec, two lines differ.

A provider can be external: `bind errors -> sentry(dsn: "...")` creates no
container. It is not only an environment variable: the generated Node service
reports a failed operation and an uncaught exception to Sentry itself — a
Sentry envelope over `fetch`, no SDK. The body never names the vendor, and an
empty `SENTRY_DSN` leaves the reporter dormant. What an event carries and what
it deliberately omits: `docs/sentry.md`.

## Build modes

```bash
arcod build              # scaffold: handlers return 501, bodies marked TODO
arcod build --reference  # reference: CRUD bodies derived from the contract
arcod build --impl       # bodies from impl/*.mjs through the io adapter
arcod run                # reference, so the demo works
arcod run --impl         # run the service with the model's own bodies
arcod run --scaffold     # run the skeleton: healthz works, operations are 501
```

Scaffold is what the compiler actually derives from the model: routes, config,
adapters, errors, limits and infrastructure. Operation bodies are not part of it.

## Prompts and the local model

The compiler does more than write code: it emits **deterministic prompts**, one
per operation.

```bash
arcod build              # .arcod/build/prompts/<op>.md + manifest.json
arcod prompts --json     # prompts only, with token counts and sha256
```

The prompt folder is an artifact: `arcod prompts` and `arcod make` delete an
`<op>.md` the current contract no longer declares, and a contract with no
operations leaves no prompt and no `prompts.json` behind. `arcod prompts`
also refreshes `prompts/manifest.json` in place — the same file `arcod build`
writes — so a rerun cannot leave the build's older task list behind. A build
publishes both manifests too: `prompts/manifest.json` and `prompts.json` at
the root of the build, so `arcod make` cannot lose the loose file when the
build step replaces the tree.

A module with several internal services gets one prompt set per service:
`prompts/<service>/<op>.md`, with a `service` field in every manifest task, so
two services sharing an operation name cannot overwrite each other. One
service keeps the flat `<op>.md` paths. The prompt names the body path it
expects: `impl/<op>.mjs` for one service, `impl/<service>/<op>.mjs` for
several (`.py` for a `language: python` service), and `arcod impl` writes the
body where the prompt says — the build
reads the per-service folders, so a multi-service module is generated like any
other. A `language: go` service is hand-written: its tasks are reported as
`skipped: go body is hand-written`, no file is written under the go service,
and the node and python bodies beside it are still generated; the command
ends with exit 0 when at least one body was written.

A prompt is a function signature, not a service description:

```text
create(input, io)
in: { body: string /* 1..65536 bytes */, password: string | null /* 1..128 chars */ }
out: { result: string } | { error: "Invalid" }
io: new() -> id; hash(password); set(id, value)
value: {b: string, h: string|null}; h = password hash or null
```

A call into an `external service` is spelled in the same io list: `remote("Ledger", "record", input) -> { status, body }`. The alias has no capability signature, so without that line a body would have to guess how the other service is reached.

Reuse across specs has three seams today: a capability and its providers come from a plugin package (`use capability`, `docs/plugin-registry.md`), calling another service is `external service` + `endpoint(url)` + `io.remote`, and a vendored spec module is `use module <name> @<version>` resolved from `arcod.lock` + `arc_modules/` (`arcod deps add`, `docs/rfc-dependencies.md`). A resolved module exposes its types as `name.Type` and its public ops as `name.Service.op` for workflow calls; check reports `A152`-`A155` when the lock, hashes, graph or module source are wrong (`A122` remains for check callers without a resolver). A locked module is bundled into the build: every internal service of the module gets `modules/<name>/<version>/<serviceKey>/` with generated Node (`index.mjs`), Python (`main.py`) or Go (`main.go`, `ops.go`) source, bodies spliced from `arc_modules/<name>/<version>/impl/`, and `modules.json` records each service with the sha256 of its primary file (B396 slice 5, `examples/shared-module`).

115 tokens for `create`, 197 for `read` in the password example; `--full` pays
353 and 395 for the header, contract, io list and storage shape. No routes, no
other operations, no infrastructure: everything constant ("one file, no
imports, no HTTP") lives in the system prompt, so the per-operation payload
stays small.

```bash
ollama pull qwen2.5-coder:7b
```

There are no cloud providers by default: the endpoint is local, a non-local
address is rejected without `--allow-remote`. No tokens are spent.

The compiler derives the procedure for a body (`src/plan-body.ts`) from the
model: a `uuid` parameter gives `load`, `ids.new`+`kv.set` give `new` and
`save`, `once` and `atomic` give `takeIf`, and `on error E: store.has(id)`
means "the check does not consume the record" and puts `verify` before
consumption. Operation names are not used. An operation with no effect and no
result still gets one step, `return {}`: the emitted handler answers `null` for
an undefined result and treats a falsy return as `Internal`, so a body that
returns nothing is the one body that cannot work. If a step cannot be derived,
prompt generation fails with `unresolved` instead of guessing.

Bodies are wired in with `arcod build --impl`: the compiler inlines them into the
service, builds the `io` adapter (records `{b, h}`, compare-and-delete through
`takeIf`, scrypt) and keeps routes, statuses and limits to itself.

Bodies share one module, so a helper belongs in `impl/lib.mjs`: it is bundled
once, before the bodies, and every body calls its functions as top-level names.
Shared code with its own exports can also live in a module file,
`impl/lib/tokenize.mjs`, and be imported by name from any body: each file keeps
its own scope, the module is emitted once, and a module may import another one
as long as nothing forms a cycle. `impl/lib.mjs` itself cannot import: it is spliced into the service as it is, so a relative specifier would name a file the build never writes, and `check`/`build` refuse it with `A109`.
The file is not the body of an operation called `lib`, and a body that declares
the same name is refused as `A093` with both file names (issue #39). The lib is
held to the same sandbox and appears in the provenance manifest.

`arcod impl` writes bodies into `impl/` next to the spec (that is what
`--impl` reads). Bodies are cached by prompt hash, so a rerun only asks the model
for what changed. In `examples/*/impl/` the bodies were generated by
qwen2.5-coder:7b and verified by tests, so the demo reproduces without Ollama.

### From zero to a service with a local model

```bash
node scripts/e2e-local-model.mjs
# arcod new demo -> arcod impl demo -> arcod build demo --impl -> arcod test demo --impl
```

The script is the whole promise in one command: scaffold a spec, generate every
body with a local model, build the service with those bodies and run its
examples. It probes `OLLAMA_ENDPOINT` (default `http://localhost:11434`) first;
when no model is reachable it prints one `SKIP e2e-local-model: ...` line and
exits `0` — a machine without a model is a configuration fact, not a red test.
Set `ARC_MODEL` to try another model, `ARC_E2E_KEEP=1` to keep the temp dir.

`node scripts/model-harness.mjs [example ...]` measures the model instead of
trusting it: it copies each example to a temp dir, generates every body, runs
that spec's own examples and writes `docs/model-report.md` — per-example body
coverage, examples green/red, wall time. It skips with the same one-line exit
when no model is reachable, and never touches the checked-in `impl/` bodies.

## What is generated

For `examples/onetimemessage` and `examples/onetimemessage-pwd`: what comes from
the model and what stays a template is described in "Build modes".

The two examples differ in the model only: `create(body, password?)`,
`read(id, password?)`, the `WrongPassword` error,
`on error WrongPassword: store.has(id)` and the `hash(scrypt)` capability.
Routes, TTL, limits and infrastructure are identical.

- `.arcod/build/service/index.mjs` — an HTTP service on Node with no
  dependencies and an adapter per capability: a RESP client for `kv`, a MySQL
  client for `sql`, JWKS for `identity`, S3 for `blob`, an OpenAI-compatible
  chat for `llm`, a websocket hub and pub/sub for `stream`, a queue runtime
  with retry and dead letters for `queue` (Redis lists, or in-process when no
  broker is bound);
- the router matches a path by segment: a `:name` capture is a position, not a
  name, the method is case-insensitive, and a `HEAD` request is answered by the
  `GET` route with the same headers and no body (RFC 9110); a method the path
  does not declare is a `405 MethodNotAllowed` with `Allow` naming the methods
  it does (`GET` implies `HEAD`, `/healthz` and `/metrics` are reads), while a
  path nobody declared stays a `404 NotFound` — the same answer in all three
  kits, as `net/http` gives it; the asterisk-form target answers a bare `200`
  to `OPTIONS *` and a `400` to any other method, again like `net/http`;
- `.arcod/build/web/` — a static frontend and nginx proxying the roots of
  declared routes (`/api`, `/v1`) and `/ws` when `stream` is used (only when a
  `ui` block is declared);
- `.arcod/build/plugins/<provider>.mjs` — runtime adapters copied from plugin
  packages that declare `runtime.adapter`, with `plugins.json` recording
  `{provider, package, source, target, export}`; the service imports each one
  at boot, calls `createAdapter(io)` once and answers the capability's declared
  signatures through it, so a broken adapter fails startup with the provider
  named;
- `.arcod/build/docker-compose.override.yml` — yours, not the build's: a
  compose patch (a mock service, an extra network) copied from the module's
  root `compose.override.yml` (which wins when both exist; B337), carried into
  the new tree untouched, and `arcod run` merges after the base file; a
  container declared here answers the service by its compose name, so no
  `host.docker.internal` route is needed (issue #143, #144);
- `.arcod/build/docker-compose.yml` — providers + service + frontend, with
  content-addressed local image tags (`arcod/<module>-service:<hash>` over
  `service/`, `arcod/<module>-web:<hash>` over `web/`; `arcod build` prints
  them): editing an `impl/*.mjs` body changes the tag, so a plain
  `docker compose up` builds and recreates the container instead of keeping the
  old one, while a rebuild with unchanged files keeps the tag and reuses the
  image;
- `.arcod/build/k8s/` (or `helm/`) — the same topology as Kubernetes objects:
  a Namespace, a ConfigMap for the non-secret env, a `Secret` for credentials
  (an `ExternalSecret` when a `secrets` capability is bound), a
  Deployment+Service per bound provider, the service with `/healthz` probes,
  the web tier and an Ingress; written when an environment says
  `deploy kubernetes` or `deploy helm`. A managed service in a cloud
  environment keeps its endpoint in the `<app>-endpoints` Secret and starts no
  workload of its own, and each tree is rendered from its own environment, so
  `k8s-<env>/` never describes a sibling's binds;
- `.arcod/build/migrations/` — the plan the service applies on boot, written
  from the same call as the embedded copy: `changelog.json` plus
  `NNNN_<table>.up.sql` / `.down.sql`; a rebuild replaces the directory, so it
  cannot carry SQL from an older schema; a second internal service keeps its
  own plan in `migrations-service-<name>/` next to it, and a service whose
  store is kv gets no plan at all — its rows live in redis, so SQL it never
  applies is not written (B141); a scaffold build has no
  bodies to read, so there every record type is a table — the same rule `arcod migrate`
  applies without evidence;
- `.arcod/build/prompts/` — one prompt per operation (`<service>/<op>.md` when
  the module has several services) and a `manifest.json` with
  the model hash and token budget;
- `.arcod/build/deploy.<env>.json` — a manifest per environment with `deploy`.

The tree is published as a whole: it is written into `.arcod/build.tmp-<pid>` and
renamed into `.arcod/build` after the last file. A build that fails leaves the
previous output untouched (never a half-written service), and a first build that
fails leaves no `.arcod/build` at all. A staging tree left by a killed build is
swept by the next one, unless its process is still alive.

`budget { concurrency: N }` produces an in-flight limiter: above the limit — `503`.

`atomic read { get; del }` switches the read to an atomic Lua script; without
the rule, separate `GET` and `DEL` are generated. `once(read, by: id, else: Gone)`
sets the second-read error — the emitter takes it from the model, not a constant.

Rules become behaviour: `atomic read { get; del }` becomes a Lua script with a
get and a delete, `once(read, by: id)` becomes a tombstone key that yields
`Gone` on a repeated read.

## Observability

Every generated HTTP service ships with a production baseline out of the box —
no dependencies, no config required:

- **Structured access log.** One JSON line per request on stdout:
  `method`, `route` (the declared path template, not the concrete URL),
  `status`, `latency_ms`, `request_id`, `actor_id` (when identity is used)
  and `operation`. A 5xx also logs the stack (`request failed: <stack>`), so the
  access line is never the only trace of a failure; the response keeps one
  sentence from the service's own `Internal` error (for example
  `unknown entity "Workflow"; declared: WorkflowRec`) and never echoes an
  arbitrary exception message.
- **Request id.** An incoming `x-request-id` header (or a generated UUID) is
  echoed on the response and propagated to every external call through
  `AsyncLocalStorage`, so one trace crosses service boundaries.
- **`/metrics`.** Prometheus text format:
  `arcod_requests_total` (by method/route/status),
  `arcod_request_duration_seconds` (histogram with fixed buckets),
  `arcod_errors_total` (by operation), `arcod_inflight_requests` (gauge) and
  `arcod_capability_calls_total` (`store.insert`, `store.find`, `remote.*`).
- **`/healthz`.** On `GET`/`HEAD` only, pings the store the service actually
  uses and names it in the answer: `{"status":"ok","service":"Tasks","kv":"up"}` on kv,
  `{"status":"ok","service":"Tasks","sql":"up"}` on sql; a failed ping is
  `503` with the same key set to `"down"`.
- **Store deadlines.** The redis client bounds the connect attempt and every
  command (default `5000` ms, `ARCod_STORE_TIMEOUT_MS`): a blackholed broker
  cannot hold `/healthz` or a request open past that deadline — the probe
  answers `503`, the stalled socket is dropped, and its late reply cannot be
  handed to the next call. The postgres client bounds a statement the same way
  (`ARCod_SQL_TIMEOUT_MS`, falling back to `ARCod_STORE_TIMEOUT_MS`): a server
  that stops answering fails the statement, and because a late reply could be
  read as the next statement's the connection is dropped and reopened by the
  next query. The mysql client uses the same deadline for connect, handshake
  and every statement, so a server that accepts the socket and then says
  nothing fails with `mysql: connect timeout` / `mysql: query timeout` and the
  next operation opens a fresh connection.
- **Request timeouts.** `server.requestTimeout`/`headersTimeout` and an
  `AbortSignal.timeout` on external calls, driven by `ARCod_TIMEOUT_MS`
  (default `30000`).
- **Traces.** Every operation runs in a server span, every store call in a
  client span (`store.<op>` with `capability` and `entity` attributes) and
  every external call in a client span, parented through `AsyncLocalStorage`. With
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` set, spans are flushed as OTLP/JSON
  (`POST <endpoint>/v1/traces`) in batches — zero dependencies, opt-in.

```bash
curl -s localhost:8091/metrics | head
# arcod_requests_total{method="POST",route="/v1/tasks",status="201"} 1
# arcod_capability_calls_total{capability="store.insert"} 1
```

## Migrations

`arcod migrate [dir]` turns the data model into an ordered, checksummed
changelog in `.arcod/build/migrations/`. A record type becomes a real table:
scalar fields get typed columns (`uuid` → `CHAR(36)`, `datetime` →
`DATETIME(3)`, `int` → `BIGINT`, `decimal` → `DECIMAL(30,6)`, strings →
`TEXT`, unique strings → `VARCHAR(191)`), `id` is the primary key and each
`rules { unique ... }` becomes a `UNIQUE KEY`. A field default becomes the
column's `DEFAULT` (`done: bool = false` → `DEFAULT 0`), so a row inserted
outside the generated service still gets the declared value. A `datetime`
default is an instant, so it carries a zone (`at: datetime =
"2026-01-01T02:00:00+02:00"`); MySQL's literal has none and receives the UTC
spelling (`DEFAULT '2026-01-01 00:00:00'`), and the runtime codec converts an
offset the same way instead of dropping it. The default published to the
runtime is the stored spelling too (`2026-01-01T00:00:00Z`), so a row that
predates the field reads back the same on `kv` and SQL; a default finer than a
millisecond is `A059`, because `DATETIME(3)` would cut it and every insert
relying on the default would then be refused. Inline records, unions and
`list`/`map` land in `JSON` columns.

Only entities become tables: `arcod migrate` (and the migrations the service
carries) reads `impl/` and takes the table set from the record names the bodies
pass to `io.insert`/`fetch`/`update`/`remove`/`find`, so a DTO such as
`AlertAck { ok, id }` returned by a storing operation gets no table. A scaffold
project with no bodies keeps the older rule (every record type is a table),
because nothing says which shape is stored. A string field that is a key (the
`id` column, a `unique` member or a plain `index`) is `VARCHAR(191)`, never
`TEXT` — a TEXT key is MySQL error 1170 and hides every later migration. A
declared bound (`string(max: 40)`) wins; a bound wider than 191 keeps its
VARCHAR and the MySQL index takes a 191-character prefix.

Each migration carries a `version`, a `checksum` (sha256 of up+down) and
`up`/`down` SQL. The generated service applies them on boot (sql driver):
it records applied versions in `arcod_migrations` under the service that owns
them — the row is `(service, version)`, so two sql services of one module can
both have a `0002` (`assignment` here, `rotation` there) on the same database;
a table written by an older build is upgraded in place and its rows are adopted
by the first service whose checksum matches. A re-run is a no-op, and a
migration that was edited after being applied refuses to start the service;
the refusal names the service and both checksums (applied and current).
`ARCod_MIGRATE=only-forward` is the rolling-update escape hatch: an already
applied version with a changed checksum is reported and skipped while newer
versions still apply.
For a rolling update, declare `migrations: manual` on the service (or set
`ARCod_MIGRATE=0`): the replica then skips the boot pass and an operator (a
pre-deploy Job or `arcod migrate`) owns the DDL. Kubernetes renders an sql
service with `migrate-job.yaml`: the same image runs `migrate` once before the
Deployment (a Helm pre-install/pre-upgrade hook), and the replica Deployment
takes `ARCod_MIGRATE=0` so no pod applies DDL while old replicas serve.
`arcod migrate --check` prints the full checksums without writing files and
refuses destructive DDL (DROP, TRUNCATE, RENAME, type change) with an
expand/contract hint; `check` reports the same class as A149.

The DDL is dialect-shaped: `--dialect postgres` emits double-quoted identifiers,
`TIMESTAMPTZ`, `BOOLEAN`, `CONSTRAINT ... UNIQUE` and `CREATE INDEX` instead of
`ENGINE=InnoDB` and `KEY` (see `src/dialects.ts`).

`arcod build --dialect postgres` carries that dialect into the service: the
build embeds the Postgres wire client and a `PgStore` with the full store
contract (entity CRUD/find, kv/claim/take, outbox, transactions) plus the
Postgres migration changelog, and defaults `DATABASE_URL` to
`postgres://...@postgres:5432/...`. A build speaks one dialect: a
`DATABASE_URL` of the other scheme stops startup with a named error. MySQL
remains the default output, byte for byte. See `docs/postgres-runtime.md`.

The dialect also follows the environment: a spec that binds
`store -> postgres` builds the Postgres client, a bind to `postgres`, `mysql` or
`mariadb` decides the DDL of `arcod migrate` without any flag, and
`arcod build` prints the resolved dialect.

Each sql base also has an alias-shaped variable: compose writes
`DATABASE_URL_<ALIAS>` for every `sql` bind (the plain `DATABASE_URL` stays for
a single-store build and an older env file), and the generated service reads its
own alias first. In a chart, that key moves into the same endpoint Secret as
`DATABASE_URL`, so a cloud address never leaks a docker host name.

`arcod build` and `arcod migrate` write one migration plan per base under
`migrations/<alias>/` (the first service) or
`migrations-service-<name>/<alias>/` (a later one), so a table is created only
in the database its records are written to. A single-store build keeps the flat
`migrations/` directory it always had.

An explicit `--dialect` that disagrees with a bind is refused
(`--dialect mysql conflicts with bind store -> postgres`, exit 2) instead of
shipping a client the database rejects; two sql binds of different dialects in
one spec are refused the same way. A spec without an sql bind keeps the old
default.

```bash
arcod migrate examples/tasks
# migrations for TaskBoard (2):
#   0001 arcod_kv   checksum 46ec9741e862
#   0002 task       checksum b2d653261189
# artifact: .arcod/build/migrations/ — changelog.json + up/down .sql
```

On the `sql` driver the runtime writes straight into these typed tables: a
record is a row, `unique` is the table's `UNIQUE KEY` (a duplicate is the
database's ER_DUP_ENTRY, surfaced as the declared `Conflict`), and `find` is
pushed into SQL (`WHERE`/`ORDER BY`/`LIMIT` with a keyset predicate). The
`kv` driver (memory/Redis) keeps the blob store and claim keys, so the same
bodies run unchanged on both.

## Checks

`arcod check` returns `1` when there are errors and `0` when the model is clean.

Errors:

- `A002` a capability is not bound in `environment`;
- `A003` a provider, host or secret is mentioned in the model;
- `A004` an effect is used but not allowed; a body call counts too — `io.<method>` in `impl/*.mjs` whose `alias.method` is not in `effects { allow … }` names the body file and line. The read family of a store (`get`, `fetch`, `has`, `seen`, `takeIf`, `scan`, `find`, `count`, `aggregate`) stays covered by the `uses store` line itself;
- `A005` a write call inside an invariant;
- `A007` a declared error is neither handled nor covered by an example;
- `A008` a budget without a metric;
- `A009` a duplicate alias;
- `A010` a cycle in `ordering`;
- `A018` `ui` references a missing operation or an operation without `route`;
- `A019` `ui` with an unsupported `kind` (v0.1: only `spa`);
- `A020` an effect is both allowed and denied;
- `A021` a denied effect is used;
- `A022` `once(..., else: E)` references an error outside the contract;
- `A023` unknown provider; `A024` provider does not implement the capability;
  `A025` one alias bound twice; `A026` a provider requires an argument the
  bind omits — all four are checked in every environment, not only the one
  `--env` selects;
- `A027` an operation names an effect whose alias is not declared in `uses`; a body call counts too — `io.mailSend` with no `uses …: mail` names the method and the missing capability;
- `A028` unknown deployment provider; `W019` unknown provider argument;
- `A029` `needs` references an unknown step;
- `A030` a cycle in the workflow graph;
- `A031` an input port has no single producer;
- `A032` a step is declared twice;
- `A033` a workflow without a trigger or with an unknown trigger;
- `A034` a delayed trigger without a schedulable argument: `at` without one
  ISO-8601 instant carrying a zone (or with an impossible date), `after`
  without a positive duration or job name, or an unknown duration unit;
- `A036` `layout: chat` without `history`/`send` or pointing at a non-public operation;
- `A037` an external service operation has no `route`;
- `A038` `uses` or effects declared for an external service;
- `A039` an external service is bound to something other than `endpoint`;
- `A040` a module declares more than one `ui`; v0.1 emits one page per module;
- `A040` `layout: presentation` lacks `start`/`join`/`state`/`advance`;
- `A041` a presentation without slides;
- `A042` slides on a page whose `layout` is not `presentation` — the page
  would drop them, so the text never reaches the browser;
- `A066` two declarations of one name (a record or error field, an enum
  value, an operation, a parameter, a service, a type, an enum, an error, a
  workflow or an environment) — every emitter keys by name, so the second
  would silently replace the first;
- `A078` an error name nothing declares (`errors: NotFound` with no
  `error NotFound`): the emitter would turn the typo into a handler target and
  an OpenAPI error — declare the error or fix the name;
- `A074` a route path with a query string or fragment (`GET /v1/x?limit=10`):
  the router matches `url.pathname`, which carries neither, so no client can
  ever reach the operation — declare the value as a parameter;
- `A075` an OpenAPI-style capture in a route (`GET /v1/items/{id}`): arcod
  spells a capture `:id`, so the braces are a literal segment, the parameter is
  never bound and the operation answers 404 — write `:id` (`arcod adopt`
  converts an OpenAPI document for you);
- `A077` `dim` in an llm binding is not a positive integer: the width is a
  promise every reader of the vector relies on, and a fractional or string
  value cannot be enforced — write `dim: 768`;
- `A076` a `uses` alias whose capability has no effects and no adapter
  (`uses analytics: olap`): a provider can declare the capability
  (`clickhouse`), but the generated service has nothing to call, so the alias
  is dead weight and the container is provisioned for nothing — remove the
  use or install a plugin that declares its effects;
- `A073` a literal route declared after a capture route of the same shape:
  the router tries routes in declaration order and `:id` matches any segment,
  so `GET /v1/t/new` after `GET /v1/t/:id` never runs — declare the literal
  route first or move it to a segment the capture cannot match;
- `A072` the same `:name` twice in one route (`/v1/locks/:name/:name`):
  the router assigns captures in segment order, so the last segment wins and
  the earlier value is read by nobody — a two-segment key needs two names;
- `A071` a route segment `:name` that is not a parameter of the operation:
  the router captures a value nobody reads and the argument the body uses is
  never bound (a typo such as `:tid` for `id`);
- `A070` a `route` is not `"METHOD /path"` with a known HTTP method (GET,
  POST, PUT, PATCH, DELETE, HEAD, OPTIONS): a bare path used to fall through
  to `GET /` in OpenAPI and in the router, so the operation answered a URL
  nobody wrote. The method is matched case-insensitively and emitted
  uppercased, so `route: "post /v1/x"` serves `POST`;
- `A069` two operations of one service answer the same method and path: the
  generated router keeps the first and the second is unreachable, so the
  second op never runs and no other diagnostic mentions it. The path is
  compared the way the router reads it: a capture is a position, not a name
  (`/v1/t/:id` and `/v1/t/:tid` collide), and empty segments are dropped
  (`/v1/x/` is `/v1/x`);
- `A068` `bind alias -> local` for a capability the bundled runtime does not
  serve: `local` is the compiler's own runtime (ids, hash), so a storage or
  queue alias bound to it provisions nothing and the service starts without an
  address;
- `A067` one operation declares the same clause twice (`route`, `effects`,
  `retry`, `on error E`): the AST keeps both, every reader takes the first,
  and the second would do nothing at all;
- `A045` `--env` names an environment the module does not declare (the hint
  lists the declared ones, instead of reporting every binding as missing);
- `A044` an `allow`/`deny` entry that names no effect of the declared
  capability (a typo such as `store.gett`) or of another service;
- `A043` a `ui` clause the chosen layout does not read (`history`/`send` need
  `layout: chat`; `start` needs chat or presentation; `join`/`state`/`advance`
  need presentation) — the clause would be ignored, not rendered;
- `A046` `auth`/`roles`/`owner` on an operation of a service without the
  `identity` capability — a guarded operation needs an actor source;
- `A047` a `roles:` entry outside the service `roles:` vocabulary;
- `A048` a `public` operation requires an actor (`roles:`/`owner:` clause or an
  identity effect) — declare it `auth op`;
- `A049` `owner:` references a parameter the operation does not have;
- `A050` a `public` operation has no `route`;
- `A051` `on: alias.topic` on something that is not a `job`;
- `A052` a consumer source that is not a declared `queue` alias;
- `A053` `retry` without an `on:` consumer;
- `A054` `unique` does not name a field of a record type;
- `A055` `unique` without a declared `Conflict` error to return;
- `A056` `unique` without a `kv`/`sql` store to keep the claim;
- `A062` `index` does not name a field of a record type;
- `A057` a saga step's `call`/`compensate` names an unknown operation;
- `A058` a job's `saga:` names an undeclared saga;
- `A116` a job declares `on failure:` without running a saga: no failure can
  ever call the hook, so the clause is dead text;
- `A117` a job's `on failure:` names an operation the service does not declare
  (the hook is a name, not a call — a missed rename would surface only at 3am);
- `A118` a parameter default is not a literal of the parameter type (or a
  `null` on a non-`?` parameter): the value is compiled into every runtime, so a
  computed one cannot mean one thing in three of them;
- `A119` an example's `is` names something that is not a declared error (
  `x is true`): `is` takes an error name, so a value there was never a
  comparison — check used to stay quiet and `arcod test` answered `got false`,
  which reads as a wrong value instead of a wrong spec; use `==`;
- `A120` a `language: python` kv body calls an io method the Python kit does
  not carry: the kv facade carries
  `get/set/load/save/delete/has/counter/seen/scan/takeIf/fetch/insert/update/
  remove/find/count/aggregate/updateWhere/incr`, so check names the gap instead
  of letting the first request answer 500. The family is complete (B193), so the
  list is empty today; the code stays the seam the next contract word lands in;
- `A121` a `language: python` queue body calls an io name the Python facade
  does not define — `io.publsh` or a spelling the kit lacks
  (`cancelJob`, `signal`): the queue facade carries
  `publish/publishLater/queuePublish/queuePublishLater/dead/drop/queueDead/queueDeadDrop`
  (the last two are Node's names for dead/drop), and check
  names the call with its file and line instead of letting AttributeError reach
  the dead letter. The gate is the queue-only surface today; a service that also
  uses kv or sql is left to its own kit's check until the surfaces merge;
- `A122` a module writes `use module <name>` and check runs without lock
  resolution (direct `check()`, LSP): the CLI resolves from `arcod.lock` and
  `arc_modules/` first and reports `A152`-`A155` instead; reuse is the registry
  (`use capability` + a plugin package, `docs/plugin-registry.md`), `external
  service` + `endpoint(url)` + `io.remote`, or a vendored module
  (`docs/rfc-dependencies.md`);
- `A123` a body calls `io.digest`/`io.hmac` with a literal algorithm other than
  `sha256`/`sha512`, or calls either in a service with no `hash` capability:
  check names the call and its line, because the runtime would answer Invalid
  on every request; a computed algorithm stays a runtime Invalid;
- `A124` a body calls `io.blobSign` while its blob alias is bound to a provider
  that does not sign URLs (or the service declares no `blob` capability at
  all): the runtime would accept the call and fail while a browser is already
  uploading, so check names the provider and the binding;
- `A125` an operation is marked `transactional` in a service without a `sql`
  store: only a SQL connection opens a transaction, so the word would be a
  silent no-op; check names the op and the missing store;
- `A126` (warning) a `transactional` operation declares no write to its store:
  the transaction would wrap nothing while still keeping other requests out.
  The service's `effects { allow ... }` is the base list, so a write the
  service already allows counts; a service `deny` keeps its veto;
- `A128` a `transactional` operation is named in-process by a saga step, a
  compensation or a job's `on failure` hook: the runner calls the body
  directly, so no transaction opens (a qualified `Service.op` call goes over
  http and keeps it);
- `A130` a body builds the first argument of `io.olapSql` out of untrusted
  text — a template literal or a concatenation that names `input`, `request()`
  or `io.actor()`: the adapter binds values in the second argument, so a value
  woven into the statement becomes SQL. A literal statement and the same value
  passed in `params` stay clean (a value first stored in a local and only then
  glued in is beyond a line scan);
- `A131` an `auth stream op` guard has the wrong shape: it must take exactly
  one `topic: string`, answer `bool`, declare no route, and the service needs
  both `uses stream` and an identity cap; one guard per service;
- `A132` `relay: status` is used on a route that is neither `ANY` nor ends in
  `/*`, or the operation's return type has no numeric `status` field: the
  clause says the transport code is the result's own code, so there must be a
  code there; a relay on one concrete path would let the body invent a status
  the contract never published;
- `A133` an operation is `auth`, carries `roles:` or `owner:`, but the service
  is `go` or `python`: those kits carry no identity and never ask for an actor,
  so the guard would not exist and the route would answer everyone;
- `A134` a `language: go` service declares a feature the Go kit does not carry (an `llm`, `graphql`, a ui page); `stream` is carried since B392 (`arcodio/stream.go`: `/ws` handshake, topic hub, `io.Publish`), and so are a saga and a job that drives one (`runSaga` in the consumer process over `callInternal`): `build` refused them and `check` stayed silent, so the editor showed nothing until a build ran. A call to another service is carried (`io.Call`, B227), `auth: identity` with `auth op`/`roles`/`owner` is carried (B305), and neither is refused. The mysql-vs-postgres `store: sql` stays a build decision (both are carried by Go and Python since B392), because `check` sees no environment;
- `A135` a `language: python` body in a service that has both `sql` and `kv` calls a bare store word (`io.insert`, `io.get`, `io.counter`): the two stores disagree on what that name means, so the kit carries `io.sql.<method>` and `io.kv.<method>` and the call must pick a door. The diagnostic names both spellings for the method it caught; `io.new`/`io.publish` stay bare because one kit owns each;
- `A136` a Node body (`impl/<op>.mjs`, and the shared `impl/lib.mjs`) does not parse as JavaScript (`return` at the top level, an unclosed brace): the emitter splices the body into the generated module, so the error used to surface only when the container started (and since B252 only at `build`). `check` parses the body after the same `export` rewrite the emitter applies and names the file and line; the import statements the bundler removes are stripped first (line-neutral), so a body that imports a module is parsed too and a broken brace under an import no longer waits for `build` (a shape the bundler refuses stays with A109);
- `A137` a Python body (`impl/<op>.py`) does not parse: `check` read only its `def` signature, so a body the interpreter rejects surfaced at build (B255) or at container start. The probe parses the body in memory with the host's `python3` (`ast.parse`, no `__pycache__`) and names the file and line; a host without `python3` skips it, as `build` does;
- `A138` a Go body (`impl/<service>/<op>.go`) does not parse: the same gap as A137 for `language: go` (B256). The probe wraps the body in a `package` clause — that is how `build` splices it into `ops.go` — and parses it with the host's `gofmt -e`, naming the body's line rather than the wrapper's; a host without `gofmt` skips it;
- `A139` an `internal op` declares a `route:`: the op is not published, so the route would promise an http door the emitter never builds (B273). The openapi document and the client ignore it, and the route table omits it; drop one of the two;
- `A142` `readOnly` and `migrations` are sql store options and must be literals (`readOnly: true|false`, `migrations: true|false`) (B287, B354): on any other capability (`kv(readOnly: true)`) or on a computed value the word would be dropped and the service would look constrained while still owning its writes; `readOnly: true` together with `migrations: false` is also refused, because the first forbids writes and the second allows them without DDL;
- `A143` a `uses store: sql(readOnly: true)` or `uses store: sql(migrations: false)` service names a table that no writer on the same alias creates, or uses an alias no service in the module writes (B287, B354): the reader's plan is empty by design — the database belongs to the writer — so a table it does not find fails at the first query; name the table in the writer's plan or move the reader to the base that has it;
- `A144` a `uses store: sql(readOnly: true)` service still declares a write effect on the alias it reads (`store.insert`, `store.remove`, `store.updateWhere`, `store.incr`, …) (B287; `migrations: false` allows those writes and is not refused): the flag empties the plan and drops the migrations, but it does not take the verb away — the body can still call it, and a role that allows the write would change a table the reader does not own. check names the effect and the alias; drop it from `effects` and from the body, or make the service a writer with `uses store: sql`;
- `A145` a Go body still declares the pre-B305 two-argument signature `func op<Name>(io *arcodio.IO, in map[string]any) (any, error)` (B336): the generated `main.go` already calls it with three arguments (the third is `actor *arcodio.Actor`), so the body is valid Go by itself and the failure surfaced only at Docker build time as `too many arguments`. check names the file and the expected signature `func op<Name>(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error)`; `build --impl` refuses the same text with the same words before Docker;
- `A146` a job schedule is malformed or misplaced (B271): `job ... { every: 30s }` needs a positive duration with a known unit (`ms`, `s`, `m`, `h`, `d`), `job ... { cron: "0 3 * * *" }` needs five valid fields (minute hour day month weekday), a job may declare only one of `every`/`cron`, and an operation or a queue consumer cannot carry either;
- `A147` a `ui` with `assets` names an invalid path or mixes in generated-page clauses: the path must be relative inside the project without `..`/`.` or backslashes, the directory must carry `index.html`, and `layout`, `render`, `locale`, `locales`, `theme`, `start/join/state/advance`, `history/send`, `slide`, `screens` and `route != "/"` cannot be combined with `assets`;
- `A148` a `ui` screen or component is invalid: unknown component or icon, unknown/missing or wrongly typed property, a non-field child in `Form`, duplicate or empty screen, `every` below 250 ms, a non-GET `data`, or screens combined with `layout`, `slides`, `render: ssr` or `locales`;
- `A149` a generated migration contains destructive DDL (`DROP`, `TRUNCATE`, `RENAME`, or an `ALTER ... COLUMN` type change): applying it while old replicas serve breaks a rolling update. Rewrite the change as expand/contract — add the new shape, backfill, switch readers/writers, then remove the old one in a later release; the same lint runs in `arcod migrate --check`;
- `A150` a `pre:`/`post:` predicate cannot be evaluated as a runtime guard (B394): the generated service evaluates literals, parameters, `result` in post, member access, arithmetic, comparisons, logic, `in` over lists and storage capability calls; calls to anything else, `is` (an error check), record literals, duration literals and unknown names are reported here, with a hint to write a plain predicate or enforce the rule inside the body;
- `A151` a workflow step calls a Go or Python service (B395): the built-in workflow runner is emitted only for Node, so the build refuses instead of warning `W022`;
- `A152` `use module <name> @<version>` is not resolved from `arcod.lock`: the lock is missing or invalid, the name/version has no lock entry, or the requested version differs from the locked one. Vendor the module with `arcod deps add <name>@<version> --from <dir>` and commit `arcod.lock` + `arc_modules/` (B396 slice 4);
- `A153` the vendored module tree does not match `arcod.lock`: a file is missing, changed (sha256 mismatch) or unexpected. Restore `arc_modules/<name>/<version>/` or re-vendor it; check never builds from a tampered module;
- `A154` the `requires` graph in `arcod.lock` is unbuildable: a module requires a missing module, a different version than the locked one, or the requirements form a cycle. Fix the lock entries or re-vendor the modules;
- `A155` a locked module cannot be loaded: `main.arc` is absent from the lock entry, the module source fails to load/parse, or its `module <name> @<version>` header disagrees with the lock entry;
- `A156` a service declares more than one kv alias: bodies reach kv through one door and the generated service opens one kv client from `KV_URL`/`REDIS_URL` (or `KV_HOST`/`KV_PORT`), so a second alias would silently share the first store. Keep one kv alias, or split the service in two when the aliases need separate data; one kv alias beside a sql store stays valid (B117);
- `A157` a service declares more than one queue alias: the generated service opens one queue client from `AMQP_URL`, `KAFKA_BROKERS` or `QUEUE_REDIS_URL` and sends topics by bare name, so a second alias would silently share the first broker while its bind is ignored. Keep one queue alias, or split the service in two when the aliases need separate brokers;
- `A159` a service declares more than one alias for blob, vector, olap, mail, identity or llm: the generated service reads one env block per capability (`S3_ENDPOINT`/`S3_BUCKET`, `VECTOR_URL`, `CLICKHOUSE_URL`/`OLAP_URL`, `SMTP_HOST`, `KEYCLOAK_URL`, `LLM_BASE_URL`/`LLM_MODEL`), so a second alias would silently share the first client and backend. Keep one alias, or split the service in two;
- `A160` a Go or Python service binds a queue alias to `rabbitmq` or `kafka`: the RabbitMQ and Kafka queue drivers live only in the Node kit, while the Go and Python queue clients read `QUEUE_REDIS_URL`/`KV_URL`/`REDIS_URL` and speak the Redis list protocol, so the service would start and lose every message. Bind the queue alias to `redis()`, or keep the service in node;
- `A158` a service declares more than one stream alias: the generated service builds one pub/sub client from `STREAM_REDIS_URL` and channels carry no alias, so a second alias would silently share the first broker (or its in-process hub) and its channel namespace. Keep one stream alias, or split the service in two when the aliases need separate brokers;
- `A141` two sql services of one module declare the same sql alias and their plans write the same table with different DDL: a sql alias is one database, each service applies its own plan, and `CREATE TABLE IF NOT EXISTS` makes the second plan a silent no-op, so its rules (unique keys, indexes) never reach the table. check names the table and both services (B279); keep the table in one plan, or give the service its own alias and binding;
- `A059` a field default is not a literal of the field type;
- `A060` a field default violates the constrained type (`email`, `url`, `enum`) or
  its integer `min`/`max`;
- `A061` `string(format: ...)` names an unknown format;
- `A063` an example passes a literal the parameter cannot accept (a list where
  a `string` is declared, a number where a `list<T>` is, `null` for a
  non-optional parameter);
- `A064` an `on error E` expression names a member field that `E` does not
  declare;
- `A065` an error declares a payload field that its `on error` clause never
  fills (the response would always omit it).
- `A080` an example call passes more arguments than the operation has
  parameters: `arcod test` invokes by position, so the extra ones were dropped
  without a word.
- `A082` an operation declares a singleton clause twice (`route:`, `roles:`,
  `owner:`): the router, OpenAPI, the auth guard and the generated client all
  read the first one, so the second was dead text that looked live.
- `A083` a service uses `queue` on a provider that declares the capability
  but marks itself `noRuntime`: the broker container starts, jobs run in
  process and messages are lost on restart. The hint names the providers that
  can serve it. (No built-in provider is in that state since B393.)
- `A084` a bind argument `image` is not an image reference: the compose emitter
  writes the value into the image line verbatim, and a spec string may carry a
  line break, so a malformed one rewrote the file instead of pinning it.
- `A085` two binds pin different images to one container host: compose and k8s
  key a container by its host, so the second key overwrote the first and one
  bind talked to an image that was never started.
- `A086` arguments refine a builtin name (`string(max: 80)`, `list<Item>`);
  written on a declared type they were dropped: `check` stayed silent while
  the resolver read the alias declaration and the schema lost the bound.
- `A087` a builtin type is given an argument no emitter reads (`string(mx: 80)`,
  `bool(max: 5)`, `list<A, B>`): the schema and the runtime carried no bound, so
  the model promised a limit it never enforced. A bound that is not a literal
  number (`string(max: unlimited)`) is the same code. The hint lists what the
  builtin takes.
- `A088` a type name is neither a builtin nor declared in the module: OpenAPI
  emitted `{}`, so a typo accepted any value and GraphQL had no field type. The
  hint names the declaration that would fix it.
- `A090` a lower bound is above its upper bound (`int(min: 10, max: 5)`): the
  type admits no value, so every caller gets a 400 and every default is A060
  while the schema promises the type as usable. A size unit is part of the
  bound — `bytes(min: 2kb, max: 1kb)` is 2048 against 1024 — and the message
  quotes the bound as it was written. A use site counts too: with `type Slug =
  string(max: 40)`, `Slug(min: 50)` narrows to min 50 against max 40 and is
  the same A090.
- `A091` a `unique` rule names a field with no index: `bytes`, `list`, `map` or
  `json` (MySQL cannot index a JSON column or an unprefixed BLOB, Postgres has
  no `json` equality), so the migration failed only when it reached the server.
- `A092` a route names `/healthz` or `/metrics`: the runtime health probe and
  the metrics scrape answer before the router, so the declared operation is
  never reached (`check` used to be silent and the build succeeded). The hint
  names a path that stays reachable.
- `A093` two `impl/*.mjs` bodies declare the same top-level name
  (`function subjectHash` in `impl/create.mjs` and `impl/seed.mjs`): the bodies
  are concatenated into one module, so the duplicate was a load-time
  `SyntaxError` that only `build` reported. The diagnostic names both files.
- `A096` an `impl/*.mjs` body does not match the call the emitter makes.
  Every operation body is bundled as `async function impl<Op>(input, io)` and
  called with `(input, io)`, so a body written as `function totals(io)` builds
  clean and then answers 500 `io.aggregate is not a function` — the single
  parameter was the input. The same diagnostic names an export whose name
  differs from the file (the handler would call an undefined function) and a
  second parameter that is not named `io` while the body reads `io.*`. The same
  diagnostic names a file with nothing to rename: a body that only declares a
  helper, an operation exported as a `const` arrow, a function without
  `export`, or an `export default` builds clean and leaves every request calling
  an undefined `impl<Op>`; each case is named as itself, so a default export is
  not reported as a missing function.
- `A095` a `list` or `map` parameter sits on a route without a body
  (`GET`/`HEAD`/`DELETE`): a query string carries one value per name, so the
  service handed the body a string (`?tag=a&tag=b` arrived as `"a"`) while the
  contract promised a list, and an alias of a list was accepted the same way.
  The hint asks for a `POST` body or a scalar.
- `A097` an operation declares a success `status` that is not a body-carrying
  2xx: a 4xx/5xx would turn a successful call into an error, and 204/205 has no
  body while every handler of this runtime builds one. The same code names a
  `status` on a job: a job is consumed from a queue, never requested. The hint
  asks for a 2xx on an operation.
- `A098` the module header declares a language version this compiler does not
  know (`@9.9.9`): the spec may use rules the emitters do not implement, so the
  file was reported clean and then built with 0.1.0 semantics, while `arcod
  upgrade` called the same file "unknown language version". The hint names the
  versions this compiler knows. A header without `@version` is untouched.
- `A099` a bound carries a time unit (`bytes(max: 5s)`, `string(min: 2h)`): a
  bound is a count or a size, so the number was read and the unit dropped —
  `check` stayed clean, OpenAPI published five bytes and the runtime enforced
  five bytes; a unit that is not a size (`bytes(max: 5q)`) lost the same way.
  The hint asks for a size (`bytes(max: 64kb)`) or a plain count.
- `A100` an `enum` declares no values. That is not a narrow type but one that
  admits nothing: OpenAPI published `"enum": []`, which JSON Schema forbids
  (the keyword needs at least one element), and the boundary rejected every
  value with an empty "must be one of " list — neither answer named the
  declaration. The hint asks for a value or a plain `string`.
- `A101` a chain of aliases never reaches a shape (`type A = B` with
  `type B = A`, or `type A = A`). OpenAPI published `A: {"$ref": "B"}` and
  `B: {"$ref": "A"}`, a model no tool can dereference, and an operation
  returning A had nothing the service could build. The hint names the chain
  and asks for a record, a builtin or an enum; a cycle through a record is a
  recursive shape and stays legal.
- `A102` a declared name is `__proto__` (a type, an enum, an error, a service,
  an operation, a parameter, a field or a ui). Every generated metadata map is
  an object literal keyed by name, and this key sets the prototype instead of a
  property: a field of this name was stored and migrated but silently missing
  from OpenAPI (`properties` and `required`), and a *type* of this name crashed
  `arcod build` with `uniques.some is not a function` after `check` had called
  the file clean. The hint suggests `proto` or `metadata`; `constructor` and
  `toString` are ordinary keys and stay legal.
- `A103` `language:` names a language the compiler cannot generate
  (`language: rust`): the value chooses the emitter, so a typo must refuse
  rather than silently generate the Node service the author did not ask for.
  The hint lists `node`, `go` and `python`.
- `A104` `language:` sits on an `external` service: an external declaration
  describes someone else's API and is never generated, so there is no emitter
  to choose. The hint asks to drop the clause or move it to a service the
  build owns.
- `A105` a Go or Python service has an `.mjs` body: the build bundles `*.mjs`,
  so the container would run Node code under a Go label. The error names the
  service and the file; the hint asks for `impl/<service>/<op>.go` (or `.py`),
  whether the Node body sat flat or under the service folder.
- `A106` a flat `impl/*.mjs` sits in a module whose services mix languages: a
  flat file cannot say which service it belongs to, so one code per body asks
  for `impl/<service>/<op>.<ext>`.
- `A107` one operation has a flat body and a per-service body
  (`impl/totals.mjs` and `impl/api/totals.mjs`): the flat file cannot say
  which service it serves, so one of the two would never run. Two services may
  each own `stats` through `impl/api/stats.mjs` and `impl/worker/stats.mjs`
  — those are different bodies and not a duplicate. The error names the
  operation and both files, and the build refuses the pair before emitting
  anything.
- `A108` a `file:` clause sits on a job or on an operation that returns a
  record: a job answers no HTTP call, and the runtime would stringify a record
  into the download, so the client reads `[object Object]` where the contract
  promised a file. The hint asks for `-> bytes`/`-> string` or for dropping the
  clause.
- `A109` a body's relative import cannot be resolved before a build: the
  module is missing, the specifier leaves `impl/`, the two modules import each
  other, or the form is not supported (`import * as`, default import,
  `export default`). The error names the file that wrote the import and the import's own line, not the top of the file; the shared `impl/lib.mjs` may not import at all.
- `A114` a service names two `sql` stores and a record has no `store` rule: one store would take the record by default, two have no default, so the table would land in whichever base the build picked. The error names the record, the aliases and the rule to write (`store Doc -> main`); a service with one `sql` store is unchanged.
- `A111` a `store` rule names something that is not a record type (`store Taskk -> main`): the binding has no table to point at, so it is a typo, not a default. The hint spells the rule out with a declared record.
- `A112` a `store` rule names an alias that is not a `sql` store of this service (`store Log -> cold` where the service declares `main` and `archive`): the entity would be bound to a base the service does not open. The message lists the aliases that exist.
- `A115` a `language: python` service declares a feature the Python kit does not carry (a `ui page`, a capability or a `sql` effect outside the facade): `build --impl` refused it, and `check` used to stay silent, so the gap surfaced only at the build. `check` now names the feature with the build's words before a build starts (a `job` is carried since B143.2; sagas are carried since B392). `sql` and `kv` in one service are carried since B203: the kit exposes `io.sql.<method>` and `io.kv.<method>`, and a body that calls a bare store word is A135 instead of a refusal. `olap` is carried since B353 (`arcodio.py` with `olapAppend`/`olapAppendMany`/`olapSelect`/`olapSql`). `stream` is carried since B392: `main.py` answers the RFC 6455 handshake on `/ws` with `?topic=`, sends the `ready` frame and `io.publish` delivers JSON to the in-process topic hub.
- `A113` two `store` rules put one entity in two bases (`store Doc -> main` and `store Doc -> archive`): one record type becomes one table in one database, so a disagreement is refused instead of letting the last rule win.
- `A089` a type or enum is declared with a builtin name (`type int = string`):
  OpenAPI listed the declaration under components while every use site resolved
  the builtin, so one module stated two contracts at once and the runtime, the
  migration and GraphQL each picked a side. The hint suggests the rename.
- `A081` an example calls a name that is not an operation of the service (and
  is not the `uuid(...)` builtin), or a rule (`once(...)`, `atomic name`) names
  an operation the contract does not declare. `arcod test` used to resolve the
  name after the service started and report "unknown function" or "operation
  not found" in the report instead of on the line with the typo.

Warnings:

- `W011` a capability is declared but never used; a `job` consuming its
  topic (`on: events.payment`) counts as a use;
- `W012` an operation without examples;
- `W013` no budget — only with `--strict`, budgets are optional by default;
- `W015` an error is declared but never used;
- `W016` `deny` for a whole capability (e.g. `deny store`) is not enforced in
  v0.1; native denies (`net`, `fs`, `exec`) are enforced — bodies are validated
  to have no imports (a Python body may import the stdlib allow-list, B202), no
  raw network and no environment access;
- `W017` `job` is not executed in v0.1 (unless it declares an `on:` queue consumer);
- `W018` operation bodies are not in the spec: they come from `arcod impl`,
  `--reference` or a TODO in the scaffold;
- `W020` `onFail: skip` on a step others depend on;
- `W022` a workflow trigger or step is not driven by the emitted Node runner yet;
- `W023` a step's `call` is not declared in the module;
- `W024` a step without `call`: its body would have to be generated;
- `W026` an external service is called but no address is configured;
- `W028` a presentation without `stream`: the page will poll state;
- `W029` a plugin provider ships a runtime adapter but its capability declares no signatures (the service cannot dispatch it).
- `W030` `ui { render: ssr }` has no first-screen data: no public `GET` operation without a path parameter can be rendered into the page.
- `W032` a bind declares `guarantees [...]`: the clause is kept in the spec and
  printed by `fmt`, but nothing checks or enforces it — it reads like a
  durability contract, so the checker says what it is.
- `W033` a `uses` declares a parameter nothing reads (`consistency: strong`):
  only `ttl` on `kv`/`sql` is executed; every other name stays a note for the
  reader, so the checker says so instead of letting it read as a guarantee.
- `W034` a bind or deploy argument is not a literal
  (`bind store -> redis(host: host)`, `deploy yandex(region: zone)`): emitters
  read `host`, `port`, `expose` and provider options from literals only, so
  the expression would silently fall back to a default or to the string
  `'<expr>'`.
- `W035` a bind passes an argument its provider does not read
  (`bind store -> redis(host: "kv", bogus: 1)`): every provider declares a
  fixed option set, so the argument was accepted and dropped. The hint lists
  the known ones; `host`, `port`, `expose` and `import` belong to every
  binding. A plugin provider without an `args` map is exempt, because there is
  nothing to compare against.
- `W036` a body names an entity no record type declares
  (`io.insert('Workflow', row)` with only `WorkflowRec` declared): the runtime
  would answer `500 Internal` on the first request and write nothing. `check`
  reads `impl/` (the only place a body names an entity) and reports the literal,
  the body file and every declared record type. A block with `check --json`
  carries the same message.
- `W038` `io.find` uses a `where` operator outside `eq`, `ne`, `in`, `contains`,
  `gt`, `gte`, `lt`, `lte`: the store used to drop the condition and return
  every row. The runtime answers `400 Invalid` with the operator name; `check`
  reads the literal in `impl/` and warns before the request.
- `W040` an `invariant` whose predicate `arcod test` cannot run: a typo
  (`oncee(read, ...)`) or a predicate v0.1 does not execute. `arcod test` now
  prints the rule as `skip` and counts it apart instead of dropping it from the
  report, so a green run never hides an invariant that was only a comment.
- `W047` a service declares a role no operation names. The vocabulary is
  enforced (`A047` rejects a role the service never declared), so an unused
  entry reads like an access rule that works: drop it, or name it in an
  operation's `roles:` clause.
- `W050` an operation has no body in `impl/` while other bodies exist: its
  route answers `501 NotImplemented`, which looks like a server bug from the
  client's side. An external service describes someone else's API and a saga job
  is orchestrated by its steps, so neither is reported. A file that exists but
  declares no function is not "missing": `A096` names it with the line.
- `W051` a file in `impl/` is not a body the build reads: the build reads
  `impl/<op>.mjs`, so `impl/totals.js` was never bundled and its operation
  looked bodiless. A warning that names the file and the extension its
  service's language reads — `.mjs`, `.go` for a Go service, `.py` for a
  Python one — so the rename it asks for is the file the build will read. The same code names a `subdirectory` of `impl/` that holds `.mjs`
  files: bodies are read one level deep, so `impl/ops/totals.mjs` is dead
  weight — shared code belongs in the file `impl/lib.mjs`, not a `lib/`
  directory — and with no top-level body `W050` stays quiet. An empty
  directory is not reported. A folder named after a service is a body folder
  instead (`impl/api/totals.mjs`), so it is read and not warned about; a
  non-`.mjs` file inside it is named with that folder (`impl/api/totals.js`)
  and the hint asks to rename it there.
- `W052` a service has no body at all: no `impl/` directory, or one with no
  `.mjs` body, means every route answers `501 NotImplemented` and `W050` had
  no operation to name. One warning per service names it, so "forgot the
  bodies" and "has not started" stop looking the same. A project with some
  bodies keeps the per-operation `W050`. A `language: go` service counts its
  own `impl/<service>/<op>.go` files: only a service with no Go body at all
  gets `W052`, and its hint names the `.go` layout. In a module with services
  in more than one language the hint names `impl/<service>/<operation>.mjs`,
  because A106 refuses a flat body there; a one-language module keeps the
  flat `impl/<operation>.mjs`.
- `W053` a literal `io.call` would fail every request: the path carries a
  scheme or a leading `//` (a host the binding does not own, answered `403
  Forbidden`), it does not start with `/`, its alias names no `endpoint` bind in
  the environment (answered `503 Unavailable`), or the method is outside
  GET/POST/PUT/PATCH/DELETE/HEAD (answered `400 Invalid`). The runtime keeps the guarantee for
  a computed path; the check reads the literal while the body is in hand.
- `W054` a body calls `io.olapSql`: the query is ClickHouse's, not the model's,
  so the DDL and the typed calls can no longer be kept in step with it. The
  warning names the body once; `io.olapAppend`/`io.olapSelect` keep the shape
  model-checked, and raw SQL stays the read-only escape hatch.
- `W057` a literal `io.queuePublish('<topic>', { ... })` and the
  parameters of the job that consumes that topic disagree: a key the publisher
  sends is not a parameter (the consumer reads only its parameters and acks the
  message, so the field disappears) or a declared parameter is absent from the
  literal. A payload variable or a spread is left alone — the shape is only
  knowable when both sides are written down.
- `W056` a literal `io.publish` names a topic a job consumes from the queue
  (`on: events.<topic>`): in Node that verb is the live websocket, so the
  message reaches no consumer and never lands in the dead letter;
  `io.queuePublish` is the queue side. The same warning names
  `io.queuePublish` on a live topic, when the operation's effects declare a
  `<stream>.publish`.
- `W049` an `impl/*.mjs` body is named after no operation: only the bodies the
  service contract declares are bundled, so `impl/total.mjs` (a typo of
  `totals`) was loaded and then dropped — `totals` answered `501
  NotImplemented` while its body looked present. A warning that names the file
  and lists the operations the contract declares.
- `W048` an operation names an effect that can be refused on the far side — a
  model endpoint (`llm.chat`, `llm.embed`) or a foreign service
  (`Ledger.record`) — and declares no error covering the refusal. An undeclared throw becomes the
  generic `500 {"error":"Internal"}`: the far side's status and message never
  reach the client, and the contract never said the call could fail. Add
  `Unavailable` (or `RateLimited`/`Forbidden`) to `errors:` with an
  `on error` handler, or catch the failure in the body. A warning: a body may
  answer a result instead. The body counts: a call wrapped in `try/catch` (or
  `try/except` in a python service, not `finally`) is handled, and only a call
  the body leaves bare warns. A Go body counts too: `answer, err := io.Call(...)`
  followed by `if err != nil` whose branch returns a result (`return 502, nil`)
  is handled; `answer, _ := io.Call(...)` drops the failure, and
  `return nil, err` passes it on unchanged, so both warn (B228).
- `W046` a cloud environment binds a stateful provider the plan cannot
  provision (`mysql`, `mariadb` have no yandex resource): the plan would look
  complete and create nothing for that bind. Bind `postgres` for a managed
  database, or keep `mysql` for docker and point the cloud environment at an
  external host. The plan names it under "No managed equivalent rendered for".
- `W045` two binds in one cloud environment name the same managed provider:
  the plan renders one cluster (the cloud assigns one endpoint), so the second
  binding would have shared a service it never got. Name the collision or give
  the second bind its own environment.
- `W044` a bind passes `host`, `port` or `expose` to a managed cloud service:
  `arcod terraform` provisions the `postgres`/`redis` cluster and the cloud
  assigns its address, so a binding copied from the docker environment would
  deploy a service pointed at the compose host name. The plan exports
  `db_host`/`db_port` (`kv_host`/`kv_port` for redis) and names the
  arguments it ignored in a comment.
- `W042` `once(...)` or `atomic <op>` names an operation with no `uuid`
  parameter: the generated body keys `takeIf`/`seen` by that parameter, so the
  rule degrades to nothing and the guarantee is only text.
- `W041` an example call omits a required argument: `arcod test` sends it as
  `undefined`, so a deliberate "missing field" case and a typo look the same in
  the report. A trailing parameter with a default or an optional type may be
  omitted silently.
- `W039` an `on error X` handler on an operation whose `errors:` does not
  list `X`: only the list reaches OpenAPI and the status map, so the fields
  filled by the handler are never shown to a client — list the error or drop
  the handler.
- `W037` an `io.insert` names a record type without an `id` field: the store
  keys every record by `id`, so each insert is a `400 Invalid` whose message now
  names the entity (`insert Room: missing id`). Add `id: string` (or a uuid) to
  the record, or give the insert a natural key.

### Examples are tests

`examples` in the model are not documentation but executable scenarios:
`arcod test` boots the service and runs them. Bodies come from `impl/` when it
has any (`--impl` forces that); an empty `impl/` falls back to the built-in
reference bodies derived from the contract. Reference covers the CRUD forms
over a record: `create` (the parameters, or one record parameter), `read` (a
lookup by the path id; it consumes only when the contract declares
`once(op, ...)`), `update`, `delete` and `list` (query parameters as equality
filters). A declared record type gives the entity-backed store
(`io.insert`/`fetch`/`update`/`remove`/`find`); an inline or anonymous record uses
the value pair (`io.set`/`load`/`takeIf`). Any other operation is a named gap:
`arcod test` says no body can be derived for it and how to generate one, rather
than building a service that cannot answer. A statement becomes a real request: a
`:path` capture fills the path, `GET`, `HEAD` and `DELETE` put the rest in the
query string, every other method sends a JSON body. A `HEAD` answer has no body,
so the statement evaluates to `null`. `page.hits[0].title` reads a list
element; a negative or out-of-range index fails the example with a path
(`index 99 out of range (len 3) in page.hits`).

`--url <base>` runs the same examples against a service that is already running —
a hand-written or non-Node one. Nothing is built or spawned, `.arcod/build` is
not touched, and `/healthz` is probed once so an unreachable address is
`cannot reach <base>` with exit 2. It cannot be combined with `--impl` or
`--reference`, and a module that declares examples for several services needs
`--service <name>`; `--json` adds `target: "url"` and the address
(`target: "build"` otherwise).

`arcod test` supplies every backend as a memory driver: records, blobs, identity,
the queue and the model. `LLM_DRIVER=memory` answers a chat with a deterministic
`memory: <prompt>` reply and an embedding that is a stable pseudo-random vector
of the declared `dim`, so a service that declares `llm.chat` or `model.embed`
runs on a machine with no model at all - it proves the wiring, not a similarity
model. A `dim` declared by the bind becomes `LLM_EMBED_DIM` in the test process
(the same variable `arcod run` sets), so a model that returns another width
fails the example instead of storing a vector that cannot be compared.

```arcod
service OneTimeMessage : http {
  // ...
  examples {
    example create_and_read {
      when { let id = create("hi") }
      then {
        read(id) == "hi"
        read(id) is Gone
      }
    }

    example rejects_empty {
      when { let e = create("") }
      then { e is Invalid }
    }
  }
}
```

`given` (state setup) and `when` call operations and bind results with `let`;
`then` asserts a comparison, `is <Error>`, `&&`, `||`, `!`. Arguments are the
literals the contract knows — strings, numbers, `true`/`false`, `null` and list
literals such as `["ann", "bob"]` for a `list<string>` parameter. `given` runs before
`when` and shares its bindings, so a seeded value can be read in `when`/`then`.
An operation without an example is `W012`; a declared error that is neither
handled nor covered by an example is `A007`.

## Editors and LSP

The `*.arc` extension lives in `editors/vscode`, and `arcod lsp` is a
standard Language Server Protocol server over stdio — built from the same
lexer/parser/check as the compiler, so the editor sees exactly what
`arcod check` sees. Opening or editing a document republishes diagnostics,
closing it forgets the buffer, and a message the server cannot serve is
answered with a JSON-RPC error rather than silence — a client that waits
forever looks like a hung editor. A method the server does not implement is
`-32601` with the method name in the message (it used to be `result: null`,
which a client reads as an empty answer), a body that is valid JSON but not a
request is `-32600`, and a body that is not JSON is `-32700`; the server keeps
serving after all three. `shutdown` is a promise: afterwards only `exit` is
served (anything else is `-32600`), and the process exits 0 only when
`shutdown` came first, 1 when a client tears it down without one.

VS Code (`editors/vscode`):

- TextMate highlighting: declarations, operations, clauses, effects, types and
  durations; providers and capabilities are coloured differently.
- Live diagnostics while you type, plus a status-bar counter.
- Completion: keywords, types, services, operations, errors, enums and `uses`
  aliases. Dead v0.1 keywords are never offered.
- Outline (a page nested by its slides, an environment by its binds),
  go-to-definition, find-references, hover and formatting (`arcod fmt`).

```bash
cd editors/vscode && npm install && npm run package
code --install-extension arcod-0.1.0.vsix --no-dependencies
```

Neovim (lspconfig) and any other LSP client:

```lua
vim.api.nvim_create_autocmd('FileType', {
  pattern = 'arcod',
  callback = function()
    vim.lsp.start({ name = 'arcod', cmd = { 'arcod', 'lsp' } })
  end,
})
```

JetBrains: point an LSP client (e.g. the LSP API plugin) at the command
`arcod lsp` for `*.arc` files.

Extension tests: `node --test test/*.test.mjs` (grammar via vscode-textmate and
the LSP client against the real server) and `node test/runTest.cjs` — starts a
real VS Code extension host.

## Structure

```
src/
  lexer.ts        tokens and positions
  parser.ts       hand-written recursive descent + Pratt for expressions
  ast.ts          canonical AST
  check.ts        static checks
  capabilities.ts effect signatures: what a capability can offer
  providers.ts    provider registry, ports and env variables
  plan.ts         task DAG
  plan-body.ts    what an operation body needs: steps and effects
  prompts.ts      deterministic prompts and token budget
  impl.ts         body generation with a local model
  pipeline.ts     the `arcod make` pipeline
  test.ts         runs `examples` against the generated service
  build.ts        builds into `.arcod/build`
  deploy.ts       deployment providers and manifest
  templates.ts    built-in guarded reference bodies
  cli.ts          commands and flags
  lsp.ts          language features (completion, symbols, navigation, fmt)
  lsp-server.ts   zero-dependency LSP server over stdio
  emit/contract.ts       routes, input kinds and outcomes every emitter shares
  emit/service.ts        service, adapters and `io`
  emit/sql-store.ts      MySQL client
  emit/identity.ts       Keycloak/JWKS
  emit/blob.ts           S3
  emit/llm.ts            OpenAI-compatible chat
  emit/stream.ts         websocket server (RFC 6455) and redis pub/sub
  emit/queue.ts          queue drivers (memory, redis) and consumers
  emit/openapi.ts        OpenAPI 3.1 from the same model
  emit/graphql.ts        GraphQL SDL from the same model
  emit/grpc.ts           proto3 from the same model
  emit/web.ts            frontend: forms
  emit/chat-page.ts      `layout: chat`
  emit/presentation-page.ts `layout: presentation`
  emit/qr-code.ts        vendored QR encoder
  emit/compose.ts        Dockerfile, compose and nginx
editors/vscode/ VS Code extension: grammar, completions, checks
examples/
  onetimemessage/      a one-time message
  onetimemessage-pwd/  the same, optional password
  project1/            message with an author, kv storage
  project1-mysql/      the same model on sql
  files/               sign-in, rights, S3 objects
  chat/                dialogue with a model, `layout: chat`
  payments/            somebody else's service: contract and address
  notes-ssr/           render: ssr — the page arrives with its first screen
  quiz/                a presentation and an event stream
  tasks/               a record store: unique, filter, keyset pages (kv)
  tasks-sql/           the same bodies on sql
  tasks-sql-py/        the same contract with Python bodies (language: python)
  geofence-pricing/    indexed string is a key: VARCHAR(191) + KEY on MySQL
  shelf/               Python bodies over kv entities: find, count, updateWhere
  mail/                mail + queue: three letters, retry, dead letter
  orders/              sql + queue: an atomic publish+fact via the outbox
  saga/                a saga: multi-step with compensation, run by the runtime
  nightly/             a workflow: typed ports, explicit `needs`, a cron trigger
test/             node --test
```

Running the tests:

```bash
npm test
```

On a small machine the whole suite in one run can starve: `npm run test:batches`
runs it in five groups and decides from each group's `ℹ fail` line, naming the
red tests. `npm test` stays the CI shape (one run, default concurrency).

The live half of the database contract runs in CI, where docker exists: job
`live-db` starts `mysql:8` and `postgres:16`, builds `examples/tasks-sql` for
each (`--env dev` speaks mysql, `--env ci_pg` speaks postgres), applies every
emitted migration with the server's own client, starts the service with
`DATABASE_URL` and runs `arcod test --url` — the same five examples on both
wire clients. The same job builds and runs `examples/tasks-sql-py` on Python
(`python3 main.py`, pymysql and psycopg) in its own database and runs the same
five examples there: one contract, Python bodies. The host needs no docker and
no system database.

The go half runs where a Go toolchain exists: the `live-go` job builds
`examples/payments-go` against a stub ledger (`test/payments-go-live.test.ts`)
and runs every shipped example with `ARCOD_REQUIRE_GO=1`. With that variable a
go demo that cannot start fails the job instead of passing as skipped — the
default skip is honest on a laptop, where Go may be absent, and is why
`counter-go` went unbuilt until B231.
The same job proves the rollback itself: `test/transactional-live.test.ts`
(env-gated by `ARCOD_LIVE_DB`) starts a ledger whose transactional body writes
two rows and publishes an event, repeats one id so the unique index aborts the
second statement, and checks that neither row nor the outbox event is left
behind — while a committed pair is visible whole and its event is delivered.
Each dialect runs in its own empty `arcod_tx` database; without
`ARCOD_LIVE_DB` the file is a single skip, so a host without a database stays
green.

Job `live-mail` is the same idea for the mail contract: it starts Mailpit,
builds `examples/mail` and posts three letters through the HTTP API — one with
a Cyrillic subject and body — reads them back from `/api/v1/messages`, stops the
container, and checks that the next letter retries twice and lands in the
dead-letter list. `test/live-mail.test.ts` proves the same path locally against
a socket, so the branch is covered without docker.

`npm run coverage` runs the same suite under `--experimental-test-coverage` and
prints line, branch and function percentages for `src/` — the TypeScript sources,
with the uncovered line ranges — so a gap is visible without a second tool.

The test matrix is split into thematic suites: `arcod.test.ts` (parser, checker,
planner, core emitter), `emit-openapi` / `emit-authz` / `emit-async` (emitters),
`impl.test.ts` (bodies and the sandbox), `tooling.test.ts` (fmt/diff/adopt/
versions), `lsp.test.ts` (language server), and the integration suites —
`authz.test.ts` (401/403), `contract.test.ts` (external services against a mock),
`soak.test.ts` (concurrency + latency) and `property.test.ts` (input fuzzing —
no input may cause a 500). Method behaviour has its own small suites:
`remote-methods` and `remote-capture` (what a remote call does with each method
and parameter), `head-example` (a HEAD operation reached from an example) and
`head-ui` (the SPA operation table). `test/harness.ts` builds a spec and runs the
generated service on a free port for the integration suites.

## v0.1 limitations

This is a vertical slice, not a finished language.

- **Scaffold without bodies** (`arcod build` without `--impl`) knows only
  `create` and `read`: there are no built-in templates for other operations.
  With `--impl` the emitter accepts any operations and any of the nine
  capabilities.
- `kv` in a real environment is Redis; the in-memory driver exists only for
  `arcod test`.
- A UTF-8 BOM at the start of a spec is ignored (a Windows editor adds one),
  and the canonical form never carries it: a file saved with a BOM is clean to
  `check` and "not formatted" to `fmt --check` until `--write` drops it. A CRLF
  file is the same document to `check` and to the language server — every
  diagnostic keeps its line — and `fmt` writes LF, so a Windows-saved file is
  "not formatted" once, until `--write`.
- `arcod fmt` is canonical and idempotent, but it re-lays out record types on one
  line. Empty braces are always tight (`type T = {}`, `enum C {}`, `let r = {}`),
  never `{  }`. Comments above declarations, fields, enum values, example statements,
  service `uses` lines, `allow`/`deny` lines, `budget` items and workflow step
  clauses survive, a comment inside a `saga` step turns that step from one line
  into a block, a comment on one effect name lists the effects one per line,
  a comment written inside the module header braces stays inside the
  block (printed after `meta` when one is declared), a comment inside
  `meta { ... }` stays with the entry it precedes (or at the end of the block),
  a comment inside a `workflow` or `ui` block stays on the clause it precedes
  (or at the end of that block, also when the clause itself is a dropped default
  such as `theme: auto`), the same holds for the last clause of a service or
  operation body, of the `contract`/`rules`/`effects`/`examples`/`budget`
  blocks (an empty `contract`/`rules`/`examples` block is dropped by fmt, but a
  block that carries a comment inside it, or trailing its opening or closing
  brace, is kept so the note is not lost), of a
  service `meta` block (an empty one is dropped unless it carries a comment), of an `example` body and of an
  `environment` block and a `given`/`when`/`then` section of an example, a
  comment written inside a `slide` stays in that
  slide (above its `body`, or after it before the closing brace), a comment
  after the last declaration is printed at the end of the file, a comment that trails
  code on the same line stays there (it is re-attached to the deepest node that
  starts on that line), and a comment after a closing brace stays on that brace:
  a service, an operation, a type or enum, a saga, an example and the
  `effects`/`rules`/`contract`/`examples`/`budget` blocks inside a service all
  keep `}  // note`, and a one-line record or enum keeps its shape instead of
  expanding. A comment written inside a record, error or enum body after its
  last field stays in that body, before the closing brace (it used to slide to
  the next declaration or the end of the file), and a multi-line block comment
  keeps its relative indentation, so a second `fmt` pass changes nothing: a
  whitespace-only line inside it is printed empty, and a block comment that
  trails code is collapsed to one line on that code's line.
  `arcod diff`
  compares canonicalized specs; `arcod adopt` imports OpenAPI 3.x JSON only; a Swagger 2.0 document is refused with its version instead of being adopted without its `basePath` and `definitions`. A property with `format: binary` (a file payload) or `format: byte` (the base64 form of one) becomes `bytes`, keeping its `minLength`/`maxLength` as the length arguments, because adopting it as `string` dropped the fact that the field is not text.
- of the rule predicates `arcod test` supports only `once`; any other
  predicate is reported as `skip` and counted apart in the summary (`W040`),
  never silently dropped.
- `unique` is checked and enforced (`A054`–`A056`, a duplicate returns the
  declared `Conflict`) for one field or a tuple on the same record. `ordering`
  is checked for cycles only and stays declarative.
- Generation targets JavaScript/Node only. PHP, Go and Python would be separate
  emitters.
- `change`, `policy`, `hint`, `impl`, `lifecycle` and `unknown` blocks, and
  the `idempotent`, `since`, `schedule` and `set` clauses, are rejected by the
  parser (`set` used to be parsed and dropped, so a change looked declared):
  they are not supported in v0.1 — a model must say what it means, not leave
  placeholders.
- `pre:` and `post:` compile into runtime guards on the generated Node service
  (B394): `pre:` runs before the body on the boundary input, a violation answers
  422 `PreconditionFailed`; `post:` runs on the result, a violation answers 500
  `Internal` and never sends the result. The evaluable subset is literals,
  parameters, `result` (post), member access, arithmetic, comparisons, logic,
  `in` over lists and storage capability calls such as `store.has(id)`; `check`
  rejects anything else with `A150`. `arcod build --guards off` leaves the
  clauses declarative. Python and Go evaluate the same subset (storage calls map to
  `IO.*` in Python, `io.KV`/`io.Store*` in Go for `has`, `get` and `counter`).
  `arcod test` synthesizes an input that violates each `pre:` and expects
  `PreconditionFailed`, and probes each `post:` with a valid input to catch a
  500 violation.
- a `job` without an `on:` consumer is still parsed but not executed
  (`W017`): there is no state model or selection condition yet. Queue-backed
  consumers do run, with retry and dead letters.
- **`find` on `kv` is a scan with a filter**, not a query planner: the adapter
  reads one entity namespace and matches in memory, which is fine for thousands
  of rows and wrong for millions. On `sql` the same `find` is pushed into
  `WHERE`/`ORDER BY`/`LIMIT`; `rules { index Task.dueAt }` becomes a `KEY` in
  the generated DDL (single-column indexes only).
- **A unique claim outlives the record**: the claim key has no TTL of its own,
  so a record that expires still holds its value until `io.remove`/`io.update`
  releases it. Update and delete keep the index in step; TTL cleanup is not
  there yet.
- **There are no operation bodies in the spec** (`W018`): `build` gives a
  scaffold with TODO, `--impl` takes bodies from `impl/`, `--reference`
  substitutes a built-in demo template.

## Versioning and releases

Two things carry a version:

- **The CLI** (`arcod --version`, `package.json`). Semantic versioning; while
the project is 0.x, a minor bump may break the command surface.
- **The language** (the module's `@x.y.z`). A language-version bump is a
migration: `arcod upgrade` rewrites a spec across versions through the registry
in `src/versions.ts`. Today only `0.1.0` exists, so the migration engine is
identity plus rejection of unknown or downgrade targets.

Publishing: `npm pack` ships `bin` + `src` + README + LICENSE (TypeScript source,
Node >= 24 runs it natively). Pushing a `v*` tag runs `.github/workflows/release.yml`
— tests, `npm publish` (secret `NPM_TOKEN`), and a GitHub release.

## License

Apache-2.0 — see `LICENSE` and `NOTICE`.

The code you generate from your own `.arc` specs belongs to you: the license
covers the compiler and its runtime, not the output. The Arcod name and logo
are not covered by the license (Apache-2.0, section 6).
