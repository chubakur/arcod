# Sentry error reporting

`bind errors -> sentry(dsn: "...")` is data: the provider is external, so
compose starts no container and the service receives `SENTRY_DSN` (and
`SENTRY_ENVIRONMENT`, when the bind names one) in its environment. The second
half lives in the generated Node service: a failed operation and a process
crash become Sentry events without an SDK and without the body knowing a
vendor.

## What is reported

| Where | What becomes an event |
| --- | --- |
| an operation body throws | `Error` with the stack, status 500 |
| the request handler catches anything else | the same, with the route |
| the process hits an uncaught exception | the exception, then exit 1 |

A client mistake is not an event: 400/401/403/404/409/429 answers come from the
contract and would only teach the collector to ignore the project.

Under Node's default `--unhandled-rejections=throw`, an unhandled rejection
arrives as an uncaught exception, so one handler covers both. The handler still
exits non-zero; it only gives the event a bounded chance to reach the collector
first.

## What an event carries

- `release`: the module version, `name@version`;
- `environment`: `SENTRY_ENVIRONMENT`, else `NODE_ENV`, else `development`;
- tags: `service`, `operation`, `route`, `method`, `status`, `request_id`;
- `transaction`: the operation name;
- `request.url`: the path only — the query string is dropped, because a token
  in a URL is not a thing to ship to a third party; the body and the headers are
  never read;
- `extra`: `request_id`, `actor_id` when the request had an identity;
- `exception.values[0].stacktrace.frames`: V8 frames reversed to the order
  Sentry expects, `in_app` false for `node:` frames.

## Wire format

The service posts a Sentry envelope with plain `fetch`:

```
{"event_id":"…","sent_at":"…"}
{"type":"event","content_type":"application/json","length":N}
{"event_id":"…","platform":"node",…}
```

to `<scheme>://<host>/api/<project>/envelope/`, with

```
x-sentry-auth: Sentry sentry_version=7, sentry_key=<key>, sentry_client=arcod/0.1.0
```

The DSN's userinfo is the public key; a `public:secret` form is accepted and
only the public part is sent.

Reporting can never change an answer: the capture path catches its own errors,
an unreachable collector drops the event instead of retrying forever, and a 401
or 403 stops further attempts (a wrong key does not become right). The queue is
capped at 50 events.

## When the code is emitted

The emitter includes the reporter when any environment binds a provider whose
capability is `errors`. A build for `dev` that never mentions Sentry keeps the
code dormant, so a later deployment can add the bind and the DSN without a
rebuild. Without `SENTRY_DSN` the reporter does nothing.

Only the Node emitter carries this runtime today; Go and Python services receive
the environment variables but report nothing.

`test/sentry-runtime.test.ts` proves both halves: a build without the bind has no
reporter, and a 500 reaches a mock collector as one well-formed envelope with its
context.
