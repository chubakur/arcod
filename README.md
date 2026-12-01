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
it. Every rule a record must satisfy before it is stored — and the message each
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
2200 bytes, and the 400 says `bytes` rather than `characters`. The schema,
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
| `arcod test [dir]` | boots every internal service that declares examples and runs the model's `examples` (a multi-service report prefixes each name with its service); `--json` prints the report (`{examples, rules}`, plus `diagnostics` when the spec does not pass check, `{error, missing, advice}` when a body is missing) and never prose; `--url <base>` skips build and spawn and runs the same examples against a running service (one `/healthz` probe, exit 2 when it does not answer; `--impl`/`--reference` cannot be combined, a module with several services needs `--service`) |
| `arcod make [dir]` | the whole cycle in one command: check → prompts → bodies → build → test |
| `arcod run [dir]` | build + `docker compose up --build`; the `docker info` probe gives up after 15 s and says the daemon is not answering instead of hanging |
| `arcod run --down` | stop what this project started (`docker compose down --remove-orphans`); no rebuild, the `.arcod/build` artifacts stay |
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
fails with the file that wrote it. Each body is hashed into
`.arcod/build/impl-manifest.json`, and generated bodies carry a
`// @arcod generated:` header with the prompt hash and model, so provenance is
never lost. All bodies land in one module, so a top-level name declared by two
files (`const LINES` in both `impl/create.mjs` and `impl/list.mjs`) is refused
at build time, naming both files, instead of surfacing as a `SyntaxError` when
the container starts. A body's file name is its operation: `impl/totals.mjs`
declares `export async function totals(input, io)`, and `check` reports the two
ways that contract breaks (`W049` a file no operation is named after, `W050` an
operation with no file) so a typo does not turn into a silent `501`.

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
`io.new()` for a uuid. A queue-bound service adds `io.queuePublish(topic, message)`,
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
consume, retry, dead letter) and `ids`/`hash`, which bind to
`local` — the compiler's own runtime. `local` provisions nothing and serves
only those two: binding `kv`, `sql` or `queue` to it is `A068`. `hash` answers
`io.hash`/`io.verify` (scrypt, a fresh salt per call) as soon as it is used,
not only when an operation takes a `password`.

`rabbitmq` and `kafka` also declare `queue` and are provisioned, but the
emitted adapter speaks only the Redis list protocol. Binding a service's
`queue` to either is `A083`: the container would start, jobs would run
in-process and messages would vanish on restart, so `check` refuses instead.
`arcod providers` prints the same reason next to the row. Bind `queue` to
Redis for delivery across processes.

**Infrastructure only** — the provider is provisioned in compose, but the
capability has no effect signatures yet and no adapter reaches the service:
`document` (mongodb), `proxy` (nginx),
`migrations` (liquibase), `metrics` (prometheus),
`errors` (sentry), `tracing` (jaeger), `dashboards` (grafana), `secrets`
(vault). `olap` (clickhouse) is served instead: the generated service carries
an adapter for `append`/`select`/`sql` over HTTP 8123, `/healthz` probes it
with `SELECT 1`, and `arcod build`/`arcod migrate` write
`.arcod/build/clickhouse/schema.sql` from the declared records. A bind that
serves `olap` is no longer `A083`. `endpoint` and `websocket` create no container at all: the first is an
address of somebody else's service, the second is a server inside the service
itself.

`mail` is served: `uses mail: mail` with `effects { allow mail.send }` calls
`io.mailSend({ from, to, subject, text })`, and the environment binds `mailpit`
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

`language: python` (B108, first slice) builds the same contract for a
stdlib service: `main.py` with `ThreadingHTTPServer`, routes, path captures,
query/body merge, input coercion and success statuses read from the contract
IR, `/healthz` (it pings the kv store and answers `503 {"status":"degraded",
"kv":"down"}` when the store is gone, like the other runtimes), and one stub per
operation. A body at `impl/<op>.py` (or
`impl/<service>/<op>.py`) is a plain `def <op>(input, io)`; it returns the
result value and raises `ArcError(name)` for a declared error. With
`uses store: kv` the build also writes `arcodio.py`, and `io` is that facade:
`get(key)`, `set(key, value)`, `delete(key)` and `has(key)` over redis, spoken
as RESP from the stdlib so the image needs no pip install (`del` is a Python
keyword, hence `delete`). The key stays `msg:<key>` and the stored record stays
`{ b, h }`, byte for byte what the Node and Go runtimes write, so services in
two languages share one redis. With `uses bus: queue` (any alias) the same
facade also carries `publish(topic, message)`, `publishLater(topic, message,
delaySeconds)`, `dead(topic)` and `drop(topic, payload)` on the broker:
`RPUSH` on `arcod:q:<topic>` with the envelope `{ payload, attempts }`,
`arcod:q:<topic>:later` scored by the due millisecond, and
`arcod:q:<topic>:dead` for the dead letter — the Node runtime wire, so either
language drains the other's topics. A `job` with `on: <alias>.<topic>` runs as
a consumer thread beside the http server: the build writes `consume_<job>()`,
which drains `arcod:q:<topic>` on that wire (`LPOP` after promoting `:later`,
the `{payload, attempts}` envelope, the 250 ms·2^n backoff capped at 30 s, and
`:dead` with `lastError` once `retry` is spent), maps the payload onto the
declared parameters as the Node runtime does, and calls the body
`def <job>(input, io)`. A job that drives a saga is still refused: the kit has
no saga runner. A module with an `external service` also
gives the facade `remote(service, op, input)`: the route comes from the
contract, the base URL from `<ALIAS>_URL` (`endpointEnv`), path captures are
substituted, a GET/DELETE/HEAD sends the rest as a query (booleans as
`true`/`false`) and any other method as a JSON body; the answer is
`{ status, body }`; a 4xx/5xx answer with a JSON body is that value, and only a
connection failure or an unreadable body raises `RemoteError`. `uses uuid:
ids` adds `new()`, a v4 uuid from the stdlib, and every other name still goes
to the store facade underneath. Without a store, a queue or an external
service `io` is `None`;
a service that uses any other capability, a ui page, roles, a saga or `auth`
is refused by name at build time rather than answering half the contract. `arcod test` starts `main.py` with `python3`
and runs the declared `examples` over HTTP, like a Node service; `arcod test
--url` holds an already running Python service to the same examples. `arcod
impl` writes the body in the service's language: `impl/<op>.py` (`impl/
<service>/<op>.py` in a multi-service module) with a provenance comment, a
prompt that asks for a `def <op>(input, io)`, no imports and the declared
errors as `ArcError` names, and `py_compile` before the file is accepted — a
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
writes under `.arcod/build/migrations` — into `arcod_migrations`, so a fresh
base ends in the expected state and an edited migration refuses to start.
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
`arcodio` package, a postgres `store: sql` comes with `arcodio/pg.go`, and a
bound `queue` comes with both halves; a service that uses a mysql `sql`
store, `stream`, `graphql`, `olap`, `mail`,
a ui page, roles, a saga, a job that drives a saga, or `auth` is refused by
name at build time. A Go body at `impl/<op>.go` (or
`impl/<service>/<op>.go` beside other services) is spliced into `ops.go`
verbatim. In `build --impl` every declared operation must have one: an
operation with no `func op<Name>` in any file fails the build, naming the
operation and the `impl/` directory, instead of shipping a 501 stub the
author would take for an implementation. A plain `build` still writes the
named 501 stubs for the author to fill. The body belongs to the
operation its function declares, not to its file name: one file may carry two
bodies (`validate.go` with `opValidate` and `opArchive`), and a file named
otherwise than its function is still found by the symbol — it is spliced once,
never stubbed and never redeclared. Every body has the shape
`func op<Name>(io *arcodio.IO, in map[string]any) (any, error)`: `in` holds the
path captures, the query string and the JSON body after coercion, `io.KV` is
the declared kv store. `arcodio` (`arcodio/arcodio.go` in the build context,
copied by the `Dockerfile`) opens one RESP connection lazily to
`KV_HOST`/`KV_PORT` (or `REDIS_URL`) and carries `Get`, `Set` (with a
`time.Duration` TTL), `GetValue`/`SetValue` for a value that is not a string,
`Del`, `Has`, `Take` and `Incr` — the kv contract, not a general redis client.
Every record method takes an id and speaks the wire the Node and Python
runtimes write (B174): the key is `msg:<id>` and the value is the envelope
`{"b": …, "h": null}`, so `io.KV.Get(id)` in Go reads what `io.set(id, …)`
wrote in Node, and a Go body never spells the prefix. `Take(id, ttl)` is one
`EVAL`: GET, DEL and the `gone:<id>` marker share a step, so two concurrent
`atomic read` bodies cannot both see the record (B116); a plain Get-then-Del is
two round trips and loses that promise on a slow store. `Incr(key, by)` is the
exception: it is one `INCRBY` at the raw key with no prefix — a counter is one
integer, not a record — and it is the same namespace `io.counter(key, by)`
moves in Node and Python, so two languages number one resource. `Incr` is not
`store.incr`: that one counts a field inside a record. A service that binds a queue also gets
`arcodio/queue.go`: `io.QueuePublish(topic, message)` appends to
`arcod:q:<topic>` in the Node runtime's envelope (`{"payload":…,"attempts":0}`),
so a Go publisher and a Node consumer share one broker — the address comes
from `QUEUE_REDIS_URL` and falls back to the kv one. The consumer side is a
job operation: a job with `on: events.<topic>` and a body gets a
`consume<Name>` goroutine started before the http server. It drains
`arcod:q:<topic>` with `LPOP`, parses the Node envelope
(`{"payload":…,"attempts":n}`), maps the payload onto the declared
parameters — one parameter takes the field of that name, or the whole payload
when the payload has no such key — and runs the body. A failed attempt is
requeued with the Node backoff (250ms doubling, capped at 30s) and, once
`retry` is spent, written to `arcod:q:<topic>:dead` with the payload, the
attempt count and the last error: the same three places the Node runtime
writes, so either language drains a topic the other filled. An empty topic is
polled every 100ms rather than blocked on, because one socket serves the whole
service. A service without a queue carries no queue code and a call says
`arcodio.ErrNoQueue`. A service that declares `uses files: blob` carries
`arcodio/blob.go`: `io.BlobGet(key)` (string, found, error), `io.BlobGetBytes`,
`io.BlobPut`, `io.BlobPutBytes` and `io.BlobDelete`, spoken over S3 with the
same hand-written SigV4 canonical request as the Node runtime, so a Go job
reads an object a Node service wrote instead of carrying the file inside a
queue message. The settings are the Node ones — `S3_ENDPOINT` (default
`http://s3:9000`), `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`
— and `BLOB_DRIVER=memory` backs the store with maps. A service that
declares `uses store: sql` and binds postgres carries `arcodio/pg.go`: the
frontend/backend text protocol written by hand (startup, trust/cleartext/MD5/
SCRAM-SHA-256 auth, simple query), with no module in `go.mod`, because a CI
build has no network. `io.StoreSet(key, value, ttl)`, `StoreGet(key)`,
`StoreDel(key)`, `StoreHas(key)` and `StoreScan(prefix)` read and write the
same `arcod_kv` rows as the Node and Python runtimes (bytea cells, `ON
CONFLICT` upsert, the no-expiry stamp), so one database serves a writer of one
language and a reader of another; `PG.Query(sql)` is the raw escape hatch.
The URL is `DATABASE_URL` (or `PG_URL`). mysql is still refused by name: one
dialect in the kit, not two without a test. `test/go-pg-live.test.ts` builds
the service and drives it against an in-process postgres server that answers
the four statements the facade writes. A service without a store gets `IO{}`
and a store call returns `arcodio.ErrNoStore`. A body cannot add its own `import` line —
Go imports are per file, and `main.go`'s imports are invisible in `ops.go`.
The build instead adds the stdlib imports the body actually spells:
`encoding/json`, `errors`, `fmt`, `sort`, `strconv`, `strings`, `time`;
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
`language: python` passes
`check` and is reported by `build --json`, but `build` and `impl` refuse it
until B108. Silently generating the wrong runtime is worse
than stopping. `language:` on an `external` service is an error.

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