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
| blob store | yes | yes | yes |
| sql store, Postgres | yes | yes | yes |
| sql store, MySQL | yes | no at build (goUnsupported) | yes |
| transactional op | yes | no (A127) | no (A127) |
| internal op | yes | no (A140) | no (A140) |
| wildcard / ANY route | yes | no (A129) | no (A129) |
| stream / websocket | yes | no (A134) | no (A115) |
| vector capability | yes | no (A134) | no (A115) |
| saga | yes | no (A134) | no (A115) |
| llm capability | yes | no (A134) | no (A115) |
| ui page | yes | no (A134) | no (A115) |

Notes:

- Go refuses a mysql `sql` store at build time (`goUnsupported` names
  `store: sql`), while `check` defers the dialect to the build because it sees
  no environment; the matrix test pins both facts.
- A Python/Go service that declares a refused feature still gets its other
  diagnostics; the table names the diagnostic that marks the missing runtime.
- Rows move to `yes` only with an e2e/runtime test for that language, never by
  editing this table alone.
