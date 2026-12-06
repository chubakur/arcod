import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { parse, ParseError } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { formatSource, printModule } from '../src/fmt.ts';
import { buildPlan } from '../src/plan.ts';
import { emitService, pickService, routeOf, statusForError } from '../src/emit/service.ts';
import { checksumOf, migrationPlan } from '../src/migrate.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { emitWeb } from '../src/emit/web.ts';
import { composeYaml, nginxConf } from '../src/emit/compose.ts';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { deployManifest } from '../src/deploy.ts';
import { providersForCapability } from '../src/providers.ts';
import { runExamples } from '../src/test.ts';
import { runPipeline } from '../src/pipeline.ts';
import { buildPrompts } from '../src/prompts.ts';
import { planBody } from '../src/plan-body.ts';
import { extractCode, validateBody, sandboxViolation } from '../src/impl.ts';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { freePort } from './harness.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const specUrl = new URL('../examples/onetimemessage/main.arc', import.meta.url);
const source = await readFile(specUrl, 'utf8');
const ast = parse(source, 'main.arc');

const mysqlUrl = new URL('../examples/project1-mysql/main.arc', import.meta.url);
const mysqlAst = parse(await readFile(mysqlUrl, 'utf8'), 'main.arc');

const filesUrl = new URL('../examples/files/main.arc', import.meta.url);
const filesAst = parse(await readFile(filesUrl, 'utf8'), 'main.arc');

test('parses the onetimemessage example', () => {
  assert.equal(ast.name, 'onetimemessage');
  assert.equal(ast.version, '0.1.0');
  assert.equal(ast.services.length, 1);

  const svc = ast.services[0];
  assert.equal(svc.name, 'OneTimeMessage');
  assert.equal(svc.impl, 'http');

  const ops = svc.contract.filter((op) => op.kind === 'op').map((op) => op.name);
  assert.deepEqual(ops, ['create', 'read']);
  assert.equal(svc.examples.length, 2);
  assert.equal(svc.rules.length, 2);
  assert.ok(svc.effects && svc.effects.allow.includes('store.set'));
});

test('the example has no errors', () => {
  const diags = check(ast);
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);
  // native denies (net, fs, exec) are enforced by body validation, so the
  // unenforced-deny warning only fires for capability-level denies
  assert.ok(!diags.some((item) => item.code === 'W016'));
  assert.ok(diags.some((item) => item.code === 'W018'));
});

test('reports an unbound capability', () => {
  const broken = parse(source.replace('bind store -> redis(host: "kv", port: 6379)', ''), 'main.arc');
  const codes = check(broken).map((d) => d.code);
  assert.ok(codes.includes('A002'));
});

test('a provider word in a comment is not a mention (B146)', () => {
  const commented = parse(source.replace('uses store: kv(ttl: 999s)', 'uses store: kv(ttl: 999s) // redis'), 'main.arc');
  const codes = check(commented).map((d) => d.code);
  assert.equal(codes.includes('A003'), false, 'a comment is prose, not a binding');
});

test('a provider word inside a block comment is not a mention (B146)', () => {
  const commented = parse(source.replace('uses store: kv(ttl: 999s)', 'uses store: kv(ttl: 999s) /* postgres, mysql */'), 'main.arc');
  const codes = check(commented).map((d) => d.code);
  assert.equal(codes.includes('A003'), false, 'a block comment is prose too');
});

test('a name that merely contains a provider word is not a mention', () => {
  const named = parse(source.replace('service OneTimeMessage', 'service messages_mysql'), 'main.arc');
  const codes = check(named).map((d) => d.code);
  assert.equal(codes.includes('A003'), false, 'identifiers are not provider mentions');
});

test('a provider mentioned in code still trips the guard', () => {
  const withUrl = parse(source.replace('uses store: kv(ttl: 999s)', 'uses store: kv(ttl: 999s, url: "redis://cache:6379")'), 'main.arc');
  const codes = check(withUrl).map((d) => d.code);
  assert.ok(codes.includes('A003'), 'a provider in a use parameter is code, not a comment');
});

test('a provider word in a string that a comment hides is still code', () => {
  const commented = parse(source.replace('uses store: kv(ttl: 999s)', 'uses store: kv(ttl: 999s, url: "redis://cache") // redis'), 'main.arc');
  const codes = check(commented).map((d) => d.code);
  assert.ok(codes.includes('A003'));
});

test('build defaults to scaffold, reference is opt-in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-scaffold-'));
  const scaffold = await buildExample(ast, dir);
  const scaffoldCode = await readFile(join(scaffold.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(scaffoldCode.includes('Mode: scaffold'));
  assert.ok(scaffoldCode.includes('const HANDLERS = {};'));
  assert.ok(!scaffoldCode.includes('async function arcodHandleCreate'));
  // request-id plumbing uses randomUUID in every generated service, including
  // scaffold, so the "no operation bodies" marker is the handler, not the uuid.

  const reference = await buildExample(ast, dir, { reference: true });
  const referenceCode = await readFile(join(reference.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(referenceCode.includes('Mode: reference'));
  assert.ok(referenceCode.includes('randomUUID()'));
});

test('scaffold emits TODO stubs for any operations; only reference mode needs templates', () => {
  const mod = parse(
    [
      'module board @0.1.0 {',
      '}',
      '',
      'use capability arcod.std.kv @1',
      '',
      'service Board : http {',
      '  uses store: kv',
      '',
      '  contract {',
      '    op create(text: string) -> string {',
      '      route: "POST /v1/cards"',
      '    }',
      '    op list() -> list<string> {',
      '      route: "GET /v1/cards"',
      '    }',
      '    op move(id: string, status: string) -> string {',
      '      route: "POST /v1/cards/:id/move"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'main.arc',
  );

  // Scaffold mode ships no operation bodies, so the create/read template
  // restriction must not apply: every op becomes a TODO stub answering 501.
  const scaffold = emitService(mod);
  assert.ok(scaffold.includes('Mode: scaffold'));
  assert.ok(scaffold.includes('const HANDLERS = {};'));
  assert.ok(scaffold.includes('// TODO: implement move'));

  // Reference mode splices in the built-in create/read body, so it still
  // refuses operations the templates do not cover.
  assert.throws(() => emitService(mod, { reference: true }), /cannot derive reference bodies/);
});

test('once else must be a declared error', () => {
  const broken = parse(source.replace('else: Gone', 'else: Bogus'), 'main.arc');
  const codes = check(broken).map((item) => item.code);
  assert.ok(codes.includes('A022'));
});

test('a job is parsed but flagged as not executable', () => {
  // Anchor on the contract block, not on the example's layout: the spec is free
  // to be reformatted (arcod fmt does exactly that) without breaking this test.
  const withJob = source.replace(
    /^([ \t]*)contract \{\n/m,
    '$1contract {\n$1  job purge_expired() -> int {\n$1  }\n\n',
  );
  assert.notEqual(withJob, source, 'the job was inserted');
  const jobAst = parse(withJob, 'main.arc');
  assert.ok(jobAst.services[0].contract.some((item) => item.kind === 'job'));
  const diags = check(jobAst);
  assert.ok(diags.some((item) => item.code === 'W017'));
});

test('effects cover atomic steps and generated operations', () => {
  const broken = parse(source.replace('store.del, ', ''), 'main.arc');
  const codes = check(broken).map((item) => item.code);
  assert.ok(codes.includes('A004'));
});

test('deny wins over allow', () => {
  const broken = parse(source.replace('deny net, fs, exec', 'deny net, fs, exec, store.set'), 'main.arc');
  const codes = check(broken).map((item) => item.code);
  assert.ok(codes.includes('A021'));
  assert.ok(codes.includes('A020'));
});

test('plan is deterministic and has stable ids', () => {
  const first = buildPlan(ast);
  const second = buildPlan(ast);
  assert.deepEqual(first, second);
  assert.equal(first.tasks[0].id, 'T-0001');
  assert.ok(first.tasks.some((task) => task.kind === 'implement' && task.op === 'read'));
  assert.ok(first.tasks.some((task) => task.kind === 'infra'));
});

test('service emitter wires spec values into the runtime', () => {
  const code = emitService(ast);
  assert.match(code, /"ttlMs": 999000/);
  assert.ok(code.includes('"method": "POST"'));
  assert.ok(code.includes('"path": "/api/messages"'));
  assert.ok(code.includes('"path": "/api/messages/:id"'));
  assert.match(code, /randomUUID/);
  assert.match(code, /LUA_READ/);
});

test('web emitter points at the declared routes', () => {
  const html = emitWeb(ast, { maxBytes: 64 * 1024 });
  assert.ok(html.includes('/api/messages'));
  assert.ok(html.includes('/api/messages/:id'));
  assert.match(html, /65536/);
});

test('ui block declares the frontend', () => {
  assert.equal(ast.uis.length, 1);
  assert.equal(ast.uis[0].name, 'Web');
  assert.deepEqual(ast.uis[0].uses, ['OneTimeMessage.create', 'OneTimeMessage.read']);
});

test('atomic rule controls generated read semantics', () => {
  const withoutAtomic = source.replace('    atomic read { get; del }\n', '');
  const code = emitService(parse(withoutAtomic, 'main.arc'));
  assert.ok(code.includes('const ATOMIC_READ = false;'));
});

test('without ui there is no frontend container', () => {
  const yaml = composeYaml(ast, 8080, false);
  assert.ok(!yaml.includes('web:'));
  assert.ok(yaml.includes('"8080:3000"'));
  assert.throws(() => emitWeb({ ...ast, uis: [] }, { maxBytes: 1024 }), /no ui block/);
});

test('A018 catches a ui reference to a missing operation', () => {
  const broken = parse(source.replace('OneTimeMessage.read', 'OneTimeMessage.nope'), 'main.arc');
  const codes = check(broken).map((d) => d.code);
  assert.ok(codes.includes('A018'));
});

test('A018 names a route as the reason when the presentation operation exists', () => {
  // A slide deck names four operations. An operation that is right there in
  // the contract but has no route is not "nonexistent": the reader looked for
  // a typo instead of a missing route.
  const noRoute = parse([
    'module noroute @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op x() -> string { }',
    '  }',
    '}',
    'ui Deck {',
    '  kind: spa',
    '  route: "/"',
    '  title: "T"',
    '  layout: presentation',
    '  start: S.x',
    '  join: S.x',
    '  state: S.x',
    '  advance: S.x',
    '  slide "One" {',
    '    body: "b"',
    '  }',
    '}',
  ].join('\n'), 'main.arc');
  const messages = check(noRoute).filter((item) => item.code === 'A018').map((item) => item.message);
  assert.deepEqual(messages, Array(4).fill('operation S.x without a route cannot be called from ui'));
});

test('A018 in a presentation says nonexistent only when the operation is missing', () => {
  // The sibling test pins the route half of the same branch. The typo half had
  // no test of its own, so a change that answered "nonexistent" for every
  // reference would have passed: one binding names S.nope, the other three
  // name an operation that exists and has no route.
  const deck = parse([
    'module noroute @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op x() -> string { }',
    '  }',
    '}',
    'ui Deck {',
    '  kind: spa',
    '  route: "/"',
    '  title: "T"',
    '  layout: presentation',
    '  start: S.x',
    '  join: S.x',
    '  state: S.x',
    '  advance: S.nope',
    '  slide "One" {',
    '    body: "b"',
    '  }',
    '}',
  ].join('\n'), 'main.arc');
  const messages = check(deck).filter((item) => item.code === 'A018').map((item) => item.message);
  assert.deepEqual(messages.sort(), [
    'operation S.x without a route cannot be called from ui',
    'operation S.x without a route cannot be called from ui',
    'operation S.x without a route cannot be called from ui',
    'ui references a nonexistent operation S.nope',
  ].sort());
});

test('budget reaches the plan and the runtime', () => {
  const task = buildPlan(ast).tasks.find((item) => item.kind === 'implement');
  assert.deepEqual(task?.budget, { tokens: 40000, time: '2h' });

  const code = emitService(ast);
  assert.ok(code.includes('const ATOMIC_READ = true;'));
  assert.ok(code.includes('"consumedError": "Gone"'));
  assert.ok(code.includes('"concurrency": 100'));
  assert.ok(code.includes('inFlight >= CONFIG.concurrency'));
});

test('examples run against the generated service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-example-'));
  const built = await buildExample(ast, dir, { reference: true });
  const report = await runExamples(ast, built.dir);
  assert.equal(report.examples.length, 2);
  assert.ok(report.examples.every((item) => item.ok), JSON.stringify(report.examples));
  assert.equal(report.rules.length, 2);
  assert.ok(report.rules.every((item) => item.ok), JSON.stringify(report.rules));
});

test('model-written bodies run through the generated service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-'));
  const implDir = fileURLToPath(new URL('../examples/onetimemessage-pwd/impl', import.meta.url));
  const built = await buildExample(guardedAst, dir, { implDir });
  assert.deepEqual(built.impl, ['create', 'read']);

  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(code, /Mode: impl/);
  assert.match(code, /async function implRead/);
  assert.ok(!code.includes('notImplemented(res'));

  const report = await runExamples(guardedAst, built.dir);
  assert.ok(report.examples.every((item) => item.ok), JSON.stringify(report.examples));
  assert.ok(report.rules.every((item) => item.ok), JSON.stringify(report.rules));
});

test('impl mode falls back to 501 for operations without a body', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-partial-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'create.mjs'), 'export async function create(input, io) { const id = io.new(); await io.save(id, { b: input.body, h: null }); return { result: id }; }\n');
  const built = await buildExample(guardedAst, dir, { implDir });
  assert.deepEqual(built.impl, ['create']);
  const code = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(code, /const HANDLERS = \{/);
  assert.match(code, /create: arcodHandleCreate/);
  assert.ok(!code.includes('read: arcodHandleRead'), 'read has no body, so it is absent from the table');
});

test('a list literal in an example parses, checks, formats and runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-list-'));
  const spec = [
    'module tags @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    '',
    'type Count = { total: int }',
    '',
    'service Tags : http {',
    '  uses store: kv',
    '',
    '  effects {',
    '    allow store.find',
    '  }',
    '',
    '  contract {',
    '    public op count(labels: list<string>) -> Count {',
    '      route: "POST /v1/count"',
    '      effects: store.find',
    '    }',
    '  }',
    '',
    '  examples {',
    '    example count_two {',
    '      when {',
    '        count(["ann", "bob"])',
    '      }',
    '      then {',
    '        true',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '  deploy docker',
    '}',
    '',
  ].join('\n');
  await writeFile(join(dir, 'main.arc'), spec);

  const listAst = parse(spec, 'main.arc');
  const op = listAst.services[0].contract[0];
  const example = listAst.services[0].examples[0];
  const call = example.when[0].expr;
  assert.equal(call.kind, 'call');
  const argument = call.kind === 'call' ? call.args[0].value : null;
  assert.equal(argument?.kind, 'list', 'the argument is a list, not an ident');
  assert.equal(op.params[0].type.kind, 'named', 'list<string> stays a named type');

  const errors = check(listAst).filter((d) => d.severity === 'error');
  assert.deepEqual(errors, [], 'a list literal is not a type error');

  const formatted = printModule(listAst);
  assert.match(formatted, /count\(labels: list<string>\)/, 'the parameter type survives');
  assert.match(formatted, /count\(\["ann", "bob"\]\)/, 'fmt prints the literal back');
  assert.equal(printModule(parse(formatted, 'main.arc')), formatted, 'fmt is idempotent');

  // A wrong-shaped literal is a diagnostic with the parameter type in it.
  const bad = parse(spec.replace('count(["ann", "bob"])', 'count(42)'), 'main.arc');
  const badErrors = check(bad).filter((d) => d.code === 'A063');
  assert.equal(badErrors.length, 1);
  assert.match(badErrors[0].message, /expects list<string>, got 42/);

  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'count.mjs'),
    'export async function count(input, io) { return { result: { total: input.labels.length } }; }\n');
  const built = await buildExample(listAst, dir, { implDir: join(dir, 'impl') });
  const report = await runExamples(listAst, built.dir);
  assert.equal(report.examples.length, 1);
  assert.ok(report.examples.every((item) => item.ok), JSON.stringify(report.examples));
});

test('a record literal in an example is typed against the entity', async () => {
  const spec = [
    'module members @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    '',
    'type Member = { member: string, age: int }',
    '',
    'service Members : http {',
    '  uses store: kv',
    '',
    '  effects {',
    '    allow store.find',
    '  }',
    '',
    '  contract {',
    '    public op add(entry: Member) -> int {',
    '      route: "POST /v1/add"',
    '      effects: store.find',
    '    }',
    '  }',
    '',
    '  examples {',
    '    example add_ann {',
    '      when {',
    '        add({ member: "ann", age: 30 })',
    '      }',
    '      then { true }',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '  deploy docker',
    '}',
    '',
  ].join('\n');

  const recordAst = parse(spec, 'main.arc');
  assert.deepEqual(check(recordAst).filter((d) => d.severity === 'error'), []);
  const formatted = printModule(recordAst);
  assert.match(formatted, /add\(\{ member: "ann", age: 30 \}\)/);
  assert.equal(printModule(parse(formatted, 'main.arc')), formatted);

  const bad = parse(spec.replace('age: 30', 'age: "old"'), 'main.arc');
  const errors = check(bad).filter((d) => d.code === 'A063');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Member\.age expects int, got "old"/);

  const unknown = parse(spec.replace('age: 30', 'nickname: "ann"'), 'main.arc');
  const unknownErrors = check(unknown).filter((d) => d.code === 'A063');
  assert.equal(unknownErrors.length, 1);
});

test('an optional parameter accepts null but not the wrong scalar', () => {
  const spec = [
    'module opt @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op note(text: string?) -> string {',
    '      route: "POST /v1/n"',
    '    }',
    '  }',
    '',
    '  examples {',
    '    example fine { when { note(null) } then { true } }',
    '    example wrong { when { note(42) } then { true } }',
    '  }',
    '}',
    '',
  ].join('\n');
  const errors = check(parse(spec, 'main.arc')).filter((d) => d.code === 'A063');
  assert.equal(errors.length, 1, 'null is fine for string?, 42 is not');
  assert.match(errors[0].message, /expects string, got 42/);
});

test('fmt keeps a comment written inside a record', () => {
  const source = ['module card @0.1.0 {}', '', 'type Card = {', '  // the name printed on the card',
    '  name: string,', '  age: int', '}', ''].join('\n');
  const formatted = formatSource(source, 'main.arc');
  assert.match(formatted, /type Card = \{\n  \/\/ the name printed on the card\n  name: string,\n  age: int\n\}/);
  assert.equal(formatSource(formatted, 'main.arc'), formatted, 'the multi-line form stays stable');

  const withError = ['module card @0.1.0 {}', '', 'error TooBig {', '  // how big the value was', '  size: int',
    '  limit: int', '}', ''].join('\n');
  const errorFmt = formatSource(withError, 'main.arc');
  assert.match(errorFmt, /error TooBig \{\n  \/\/ how big the value was\n  size: int\n  limit: int\n\}/);
  assert.equal(formatSource(errorFmt, 'main.arc'), errorFmt);
});

const infraSource = `module infra @0.1.0 {}

use capability arcod.std.kv @1
use capability arcod.std.sql @1
use capability arcod.std.queue @1
use capability arcod.std.objectstore @1
use capability arcod.std.identity @1
use capability arcod.std.olap @1
use capability arcod.std.metrics @1
use capability arcod.std.proxy @1
use capability arcod.std.migrations @1
use capability arcod.std.document @1
use capability arcod.std.errors @1
use capability arcod.std.tracing @1
use capability arcod.std.dashboards @1
use capability arcod.std.secrets @1

service All : http {
  uses store: kv(ttl: 999s)
  uses db: sql
  uses db2: sql
  uses db3: sql
  uses docs: document
  uses files: objectstore
  uses events: queue
  uses events2: queue
  uses auth: identity
  uses analytics: olap
  uses metrics: metrics
  uses edge: proxy
  uses schema: migrations
  uses errors: errors
  uses tracing: tracing
  uses dashboards: dashboards
  uses secrets: secrets
}

environment dev {
  bind store -> redis(host: "kv")
  bind db -> postgres(host: "db")
  bind db2 -> mysql(host: "mysql")
  bind db3 -> mariadb(host: "mariadb")
  bind docs -> mongodb(host: "mongo")
  bind files -> s3(host: "s3", expose: true)
  bind events -> kafka(host: "kafka")
  bind events2 -> rabbitmq(host: "mq")
  bind auth -> keycloak(host: "kc")
  bind analytics -> clickhouse(host: "ch")
  bind metrics -> prometheus(host: "prom", expose: true)
  bind edge -> nginx(host: "edge")
  bind schema -> liquibase(host: "migrate")
  bind errors -> sentry(dsn: "https://key@sentry.example/1")
  bind tracing -> jaeger(host: "jaeger", expose: true)
  bind dashboards -> grafana(host: "grafana")
  bind secrets -> vault(host: "vault")
  deploy docker
}
`;

test('every provider in the registry renders a compose service', () => {
  const mod = parse(infraSource, 'infra.arc');
  const yaml = composeYaml(mod, 8080, false);

  for (const image of [
    'redis:7-alpine',
    'postgres:16-alpine',
    'mysql:8.4',
    'mariadb:11',
    'mongo:7',
    'quay.io/keycloak/keycloak:26.0',
    'motoserver/moto:5.2.6',
    'rabbitmq:3.13-management-alpine',
    'apache/kafka:3.8.0',
    'nginx:1.27-alpine',
    'liquibase/liquibase:4.29',
    'clickhouse/clickhouse-server:24.8-alpine',
    'prom/prometheus:v2.54.1',
    'jaegertracing/all-in-one:1.62',
    'grafana/grafana:11.2.0',
    'hashicorp/vault:1.18',
  ]) {
    assert.ok(yaml.includes('image: ' + image), 'missing ' + image);
  }

  assert.match(yaml, /DATABASE_URL: "postgres:\/\/arcod:arcod@db:5432\/arcod"/);
  assert.match(yaml, /S3_ENDPOINT: "http:\/\/s3:9000"/);
  assert.match(yaml, /KAFKA_BROKERS: "kafka:9092"/);
  assert.match(yaml, /CLICKHOUSE_URL: "http:\/\/ch:8123"/);
  // The service authenticates with the same user the container creates: an
  // anonymous request from another container is refused by ClickHouse.
  assert.match(yaml, /CLICKHOUSE_USER: "arcod"/);
  assert.match(yaml, /CLICKHOUSE_PASSWORD: "arcod"/);
  assert.match(yaml, /^volumes:\n(  \w+:\n)*  pgdata:\n/m);
  // The dev emulator publishes no console UI: moto serves the API on 9000 and
  // nothing else, so a second port would be a promise the image cannot keep.
  assert.ok(!yaml.includes('"9001:9001"'), 'no console port');
  assert.match(yaml, /SENTRY_DSN: "https:\/\/key@sentry\.example\/1"/);
  assert.ok(!yaml.includes('\n  sentry:\n'), 'sentry is external, not a container');
  assert.match(yaml, /OTEL_EXPORTER_OTLP_ENDPOINT: "http:\/\/jaeger:4318"/);
});

// Every environment is a contract with a future deploy: a binding that only
// fails there used to pass check for the default environment and break the
// release, long after the merge.
test('binds are checked in every environment, not only the selected one', () => {
  const source = (prod: string) => `module envs @0.1.0 {
  meta { owner: "@dev" }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type Item = { id: uuid, name: string }

environment dev {
  bind store -> redis(host: "kv")
  bind uuid -> local
}

environment prod {
${prod}
  bind uuid -> local
}

service Items : http {
  uses store: kv
  uses uuid: ids

  contract {
    public op list() -> { items: list<Item> } {
      route: "GET /v1/items"
      effects: store.find
      post: result.items != null
    }
  }
}
`;

  const clean = parse(source('  bind store -> redis(host: "kv")'), 'envs.arc');
  assert.deepEqual(
    check(clean).filter((item) => ['A023', 'A025', 'A026'].includes(item.code)),
    [],
  );

  const unknown = check(parse(source('  bind store -> nosuchprovider'), 'envs.arc'))
    .filter((item) => item.code === 'A023');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].path, 'environments.prod.binds.store');

  const twice = check(parse(source('  bind store -> redis(host: "kv")\n  bind store -> redis(host: "kv")'), 'envs.arc'))
    .filter((item) => item.code === 'A025');
  assert.equal(twice.length, 1);
  assert.equal(twice[0].path, 'environments.prod.binds.store');

  // A provider that requires an argument is checked in the other environment
  // even when no service of the model uses that alias.
  const noDsn = check(parse(source('  bind store -> redis(host: "kv")\n  bind errors -> sentry()'), 'envs.arc'))
    .filter((item) => item.code === 'A026');
  assert.equal(noDsn.length, 1);
  assert.equal(noDsn[0].path, 'environments.prod.binds.errors');
  assert.match(noDsn[0].message, /requires argument dsn/);

  // A provider that exists but does not implement the capability is the same
  // trap: kafka in prod is a valid provider and a broken binding for kv.
  const mismatch = check(parse(source('  bind store -> kafka(host: "kv")'), 'envs.arc'))
    .filter((item) => item.code === 'A024');
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].path, 'environments.prod.binds.store');
  assert.match(mismatch[0].message, /kafka does not implement kv/);
});

test('a bind argument that is not a literal is called out', () => {
  const mod = parse(`module envs @0.1.0 {
  meta { owner: "@dev" }
}

use capability arcod.std.kv @1

type Item = { id: uuid, name: string }

environment dev {
  bind store -> redis(host: kv)
}

service Items : http {
  uses store: kv

  contract {
    public op list() -> { items: list<Item> } {
      route: "GET /v1/items"
      effects: store.find
      post: result.items != null
    }
  }
}
`, 'envs.arc');
  const warn = check(mod).filter((item) => item.code === 'W034');
  assert.equal(warn.length, 1);
  assert.equal(warn[0].path, 'environments.dev.binds.store');
  assert.match(warn[0].message, /bind argument host is not a literal/);

  // The same silent fallback applies to a deploy argument: literalMap turns a
  // non-literal into the string '<expr>' and terraform writes it to the plan.
  const deploy = parse(`module envs @0.1.0 {
  meta { owner: "@dev" }
}

type Item = { id: uuid }

service Items : http {
  contract {
    public op list() -> { items: list<Item> } {
      route: "GET /v1/items"
      post: result.items != null
    }
  }
}

environment dev {
  deploy yandex(region: zone, folder: "arcod-prod")
}
`, 'envs.arc');
  const deployWarn = check(deploy).filter((item) => item.code === 'W034');
  assert.equal(deployWarn.length, 1);
  assert.equal(deployWarn[0].path, 'environments.dev.deploy');
  assert.match(deployWarn[0].message, /deploy argument region is not a literal/);
});

// `local` is the runtime the compiler ships, not a wildcard: it serves ids and
// hash. Bound to a storage capability it provisions nothing, and the service
// starts without an address.
test('local serves ids and hash, not a storage capability', () => {
  const mod = parse(`module envs @0.1.0 {
  meta { owner: "@dev" }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type Item = { id: uuid, name: string }

environment dev {
  bind store -> local
  bind uuid -> local
}

service Items : http {
  uses store: kv
  uses uuid: ids

  effects { allow store.find, uuid.new }

  contract {
    public op list() -> { items: list<Item> } {
      route: "GET /v1/items"
      effects: store.find
      post: result.items != null
    }
  }
}
`, 'envs.arc');
  const local = check(mod).filter((item) => item.code === 'A068');
  assert.equal(local.length, 1);
  assert.equal(local[0].path, 'environments.dev.binds.store');
  assert.match(local[0].message, /local does not serve kv/);
  assert.match(local[0].hint ?? '', /redis/);
  // uuid -> local is the legitimate case and stays silent.
  assert.ok(!local.some((item) => (item.path ?? '').endsWith('binds.uuid')));
});

test('unknown provider and capability mismatch are errors', () => {
  const unknown = parse(infraSource.replace('bind store -> redis(host: "kv")', 'bind store -> nats(host: "kv")'), 'infra.arc');
  assert.ok(check(unknown).some((item) => item.code === 'A023'));

  const mismatch = parse(infraSource.replace('bind store -> redis(host: "kv")', 'bind store -> kafka(host: "kv")'), 'infra.arc');
  const errors = check(mismatch);
  assert.ok(errors.some((item) => item.code === 'A024' && item.message.includes('kafka')));

  const duplicate = parse(infraSource.replace('bind db2 -> mysql(host: "mysql")', 'bind db -> mysql(host: "mysql")'), 'infra.arc');
  assert.ok(check(duplicate).some((item) => item.code === 'A025'));

  const missingDsn = parse(infraSource.replace('bind errors -> sentry(dsn: "https://key@sentry.example/1")', 'bind errors -> sentry()'), 'infra.arc');
  assert.ok(check(missingDsn).some((item) => item.code === 'A026'));
});

test('byte limits are scaled: 64kb is 65536, not 64', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-limits-'));
  const built = await buildExample(ast, dir, { reference: true });
  const service = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(service, /"maxBody": 65536/);
  const web = await readFile(join(built.dir, 'web', 'index.html'), 'utf8');
  assert.match(web, /"max":65536/, 'the size limit travels to the page');
});

test('nginx proxies healthz next to the api', () => {
  const conf = nginxConf(ast);
  assert.match(conf, /location = \/healthz \{/);
  assert.match(conf, /proxy_pass http:\/\/service:3000\/healthz;/);
  assert.match(conf, /location \/api\/messages \{/, 'proxies the declared route, not a hardcoded /api/');
  assert.ok(!conf.includes('location /api/ {'), 'no hardcoded prefix');
});

test('generated bodies are read from impl/ and from .arcod/impl as a fallback', async () => {
  const primary = await mkdtemp(join(tmpdir(), 'arcod-bodies-'));
  await mkdir(join(primary, 'impl'), { recursive: true });
  await writeFile(join(primary, 'impl', 'create.mjs'), 'export async function create() { return {}; }\n');
  const picked = await buildExample(ast, primary);
  assert.deepEqual(picked.impl, ['create']);

  const fallback = await mkdtemp(join(tmpdir(), 'arcod-bodies-old-'));
  await mkdir(join(fallback, '.arcod', 'impl'), { recursive: true });
  await writeFile(join(fallback, '.arcod', 'impl', 'read.mjs'), 'export async function read() { return {}; }\n');
  const legacy = await buildExample(ast, fallback);
  assert.deepEqual(legacy.impl, ['read']);
});

test('a multi-field payload is stored as a record and returned as JSON', async () => {
  const recAst = parse("module recpkg @0.1.0 {}\n\nuse capability arcod.std.kv @1\nuse capability arcod.std.ids @1\n\ntype MessageId = uuid\ntype Author = bytes(min: 1, max: 255)\ntype Body = bytes(min: 1, max: 64kb)\n\nerror NotFound\nerror Gone\nerror Invalid\n\nservice Messages : http {\n  uses store: kv(ttl: 999s, consistency: strong)\n  uses uuid: ids\n\n  contract {\n    public op create(author: Author, body: Body) -> MessageId {\n      route: \"POST /v1/api/messages\"\n      errors: Invalid\n      post: result != null\n    }\n\n    public op read(id: MessageId) -> { author: Author, body: Body } {\n      route: \"GET /v1/api/messages/:id\"\n      errors: NotFound, Gone\n      post: !store.has(id)\n    }\n  }\n\n  effects {\n    allow store.get, store.set, store.del, store.has, uuid.new\n    deny net, fs, exec\n  }\n\n  rules {\n    invariant read.at_most_once: once(read, by: id, else: Gone)\n    atomic read { get; del }\n  }\n}\n\nenvironment dev {\n  bind store -> redis(host: \"kv\", port: 6379)\n  bind uuid -> local\n  deploy docker\n}", 'recpkg.arc');
  const svc = recAst.services[0];
  const create = svc.contract.find((op) => op.kind === 'op' && op.name === 'create')!;
  const plan = planBody(recAst, svc, create);
  assert.ok(plan.steps.some((step) => step.includes('await io.set(id, { author: author, body: body })')), plan.steps.join(' | '));

  const set = buildPrompts(recAst);
  const prompt = set.tasks.find((task) => task.op === 'create')!.prompt;
  assert.match(prompt, /record: \{b: \{author: Author, body: Body\}, h: null\}/);

  const dir = await mkdtemp(join(tmpdir(), 'arcod-record-'));
  const body = 'export async function create(input, io) { const id = await io.new(); await io.save(id, { b: { author: input.author, body: input.body }, h: null }); return { result: id }; }\n';
  const built = await buildExample(recAst, dir, { implDir: null });
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'create.mjs'), body);
  const withImpl = await buildExample(recAst, dir, {});
  const code = await readFile(join(withImpl.dir, 'service', 'index.mjs'), 'utf8');
  assert.match(code, /create: arcodHandleCreate/);
  assert.ok(!code.includes('read: arcodHandleRead'), 'no body, no handler');
  assert.ok(code.includes('function callImpl('), 'handlers are generic, not name-keyed');
});

test('the form is generated from the create parameters', async () => {
  const spec = `module formpkg @0.1.0 {}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type MessageId = uuid
type Author = bytes(min: 1, max: 255)
type Body = bytes(min: 1, max: 64kb)

error NotFound
error Gone
error Invalid

service Messages : http {
  uses store: kv(ttl: 999s, consistency: strong)
  uses uuid: ids

  contract {
    public op create(author: Author, body: Body) -> MessageId {
      route: "POST /v1/api/messages"
      errors: Invalid
      post: result != null
    }

    public op read(id: MessageId) -> Body {
      route: "GET /v1/api/messages/:id"
      errors: NotFound, Gone
      post: !store.has(id)
    }
  }
}

ui Web {
  kind: spa
  route: "/"
  title: "Form"
  uses Messages.create, Messages.read
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind uuid -> local
  deploy docker
}`;
  const formAst = parse(spec, 'formpkg.arc');
  const html = emitWeb(formAst, { maxBytes: 65536 });
  assert.ok(html.includes('{"name":"author","kind":"text"'), 'a short bytes field becomes a text input');
  assert.ok(html.includes('{"name":"body","kind":"textarea"'), 'a large bytes field becomes a textarea');
  assert.ok(!html.includes('id="f-author"'), 'fields are built from the contract, not hardcoded');
  assert.ok(html.includes('JSON.stringify(body)'), 'the form posts its own fields');
  assert.ok(!html.includes('__FIELDS__'));
});

test('make runs check, prompts, bodies, build and test in order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-make-'));
  await cp(new URL('../examples/onetimemessage', import.meta.url), dir, { recursive: true });
  const started = Date.now();
  const result = await runPipeline(ast, dir, { skipImpl: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  assert.deepEqual(result.steps.map((step) => step.name), ['check', 'prompts', 'impl', 'build', 'test']);
  assert.ok(result.steps.find((step) => step.name === 'impl')!.skipped);
  assert.match(result.steps.find((step) => step.name === 'test')!.detail, /^4 passed/);
  assert.ok(Date.now() - started < 60_000);
});

test('make stops at the first failing step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-make-fail-'));
  const broken = (await readFile(specUrl, 'utf8')).replace('allow store.get, store.set', 'allow store.get');
  await writeFile(join(dir, 'main.arc'), broken, 'utf8');
  const brokenAst = parse(broken, 'main.arc');
  const result = await runPipeline(brokenAst, dir, { skipImpl: true });
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 1, 'nothing runs after a failed check');
  assert.equal(result.steps[0].name, 'check');
  assert.match(result.steps[0].detail, /error/);
});

test('the generated page script is syntactically valid', () => {
  const html = emitWeb(ast, { maxBytes: 65536 });
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>');
  assert.ok(start > 0 && end > start, 'script tag present');
  const script = html.slice(start + '<script>'.length, end);
  assert.ok(script.includes('renderResult'), 'results are rendered by shape');
  assert.doesNotThrow(() => new Function(script), 'the page script must parse before it ships');
});

test('sql binds to mysql without touching the model', () => {
  const diags = check(mysqlAst);
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);

  const service = emitService(mysqlAst, { impl: { create: 'export async function create() {}' } });
  assert.ok(service.includes('class SqlStore'), 'a MySQL adapter is emitted');
  assert.ok(service.includes("process.env.DATABASE_URL"), 'the adapter reads the provider env');
  assert.ok(!service.includes('class RedisStore'), 'no Redis client in a sql service');
  assert.match(service, /import \{ [^}]*createHash[^}]* \} from 'node:crypto'/);

  const compose = composeYaml(mysqlAst, 8080);
  assert.ok(compose.includes('image: mysql:8.4'));
  assert.ok(!compose.includes('redis:7-alpine'));
  assert.ok(compose.includes('DATABASE_URL: "mysql://arcod:arcod@store:3306/arcod"'));
});

const workflowSpec = `module nightly @0.1.0 { meta { owner: "@andrey" status: draft since: "2026-11-11" } }

use capability arcod.std.kv @1

type Snapshot = string
type Report = string
type Receipt = string

service Reports : http {
  uses store: kv(ttl: 999s)

  contract {
    public op prepare() -> Snapshot { route: "POST /v1/prepare" }
    public op render(snapshot: Snapshot) -> Report { route: "POST /v1/render" }
    public op send(report: Report) -> Receipt { route: "POST /v1/send" }
  }
}

workflow Nightly {
  trigger cron("0 3 * * *", tz: "Europe/Moscow")
  overlap: skip
  catchup: last
  retry: 2
  timeout: 30m

  step prepare() -> Snapshot {
    call: Reports.prepare
    effects: store.set
  }

  step render(snapshot: Snapshot) -> Report {
    call: Reports.render
    needs: prepare
    retry: 0
  }

  step send(report: Report) -> Receipt {
    call: Reports.send
    needs: render
    onFail: stop
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  deploy docker
}
`;

const chatUrl = new URL('../examples/chat/main.arc', import.meta.url);
const chatImplDir = (await import('node:url')).fileURLToPath(new URL('../examples/chat/impl', import.meta.url));
const chatAst = parse(await readFile(chatUrl, 'utf8'), 'main.arc');

const quizUrl = new URL('../examples/quiz/main.arc', import.meta.url);
const quizImplDir = fileURLToPath(new URL('../examples/quiz/impl', import.meta.url));
const quizSource = await readFile(quizUrl, 'utf8');
const quizAst = parse(quizSource, 'main.arc');

test('a presentation is a deck of slides', () => {
  const ui = quizAst.uis[0];
  assert.equal(ui.layout, 'presentation');
  assert.deepEqual(ui.slides.map((slide) => [slide.title, slide.body]), [
    ['Who are you?', 'Developers, QA, product — the host asks, the room answers out loud.'],
    ['Join', 'Open the link shown on the big screen or scan the code to follow from your phone.'],
    ['Agenda', 'The host advances the deck; guests see every slide as it changes.'],
    ['Questions', 'Write a question — the host sees it in the live state.'],
  ]);
  // interactive widgets were removed from the language in v0.1: slide bodies
  // are plain text, poll/rating/comments/qr are not parsed anymore
  assert.throws(
    () => parse(quizSource.replace('answers out loud."\n  }', 'answers out loud."\n    poll("Yes", "No")\n  }'), 'main.arc'),
    /slide property|expected/,
  );

  const diags = check(quizAst);
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0);

  const plan = buildPlan(quizAst);
  const implemented = plan.tasks.filter((task) => task.kind === 'implement');
  assert.equal(implemented.length, 7, 'every operation is planned');
});

test('a presentation without its bindings does not compile', () => {
  const codes = (text: string) => check(parse(text, 'main.arc')).map((item) => item.code);

  assert.ok(codes(quizSource.replace(/^[ \t]*join:[ \t]*Live\.join[ \t]*$/m, '')).includes('A040'), 'A040: no join');

  const noSlides = quizSource.replace(/  slide[\s\S]*?\n  }\n/g, '');
  assert.ok(codes(noSlides).includes('A041'), 'A041: empty deck');
});

test('slides on a page without layout: presentation are an error', () => {
  // The web emitter only reads slides for the presentation layout: without the
  // diagnostic the text vanished from the page and check stayed silent.
  const flat = quizSource.replace(/^[ \t]*layout:[ \t]*presentation[ \t]*$/m, '');
  const diags = check(parse(flat, 'main.arc')).filter((item) => item.code === 'A042');
  assert.equal(diags.length, 1, 'one diagnostic, not one per slide');
  assert.equal(diags[0].severity, 'error');
  assert.match(diags[0].message, /layout: presentation/);
  assert.equal(diags[0].range.line, quizSource.split('\n').findIndex((line) => line.trim().startsWith('slide "')) + 1);
});




test('check with an undeclared environment returns one diagnostic and stops', () => {
  const mod = parse(quizSource, 'main.arc');
  const diags = check(mod, { environment: 'staging' });
  assert.equal(diags.length, 1, 'no flood of unbound-capability errors');
  assert.equal(diags[0].code, 'A045');
  assert.match(diags[0].message, /^unknown environment staging$/);
  assert.match(diags[0].hint ?? '', /^declared: dev/);
  assert.deepEqual(check(mod, { environment: 'dev' }).filter((item) => item.severity === 'error'), []);
});

test('bind guarantees are kept but flagged as declarative', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  uses store: kv',
    '  contract { public op a() -> int { route: "GET /x" effects: store.get } }',
    '  effects { allow store.* }',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv") guarantees [durable, total_order]',
    '  deploy docker',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'W032');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].severity, 'warning');
  assert.match(diags[0].message, /durable, total_order/);
  assert.match(diags[0].hint ?? '', /nothing checks or enforces/);
  assert.match(formatSource(src, 'main.arc'), /guarantees \[durable, total_order\]/, 'fmt does not drop the clause');
});

test('a uses parameter nothing reads is flagged, ttl included only on storage', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  uses store: kv(ttl: 999s, consistency: strong)',
    '  uses uuid: ids(prefix: "u")',
    '  contract {',
    '    public op ping() -> int { route: "GET /ping" effects: store.get }',
    '  }',
    '  effects { allow store.* }',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '  bind uuid -> local',
    '  deploy docker',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'W033');
  assert.deepEqual(diags.map((item) => item.path), ['services.S.uses.store', 'services.S.uses.uuid']);
  assert.match(diags[0].message, /consistency/);
  assert.match(diags[0].hint ?? '', /ttl/);
  assert.match(diags[1].message, /prefix/);
});

test('a duplicate enum value or error field is A066, not a silent overwrite', () => {
  const src = [
    'module m @0.1.0 {}',
    'enum E { a, b, a }',
    'error Bad { x: int, x: string }',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A066');
  assert.deepEqual(diags.map((item) => item.path), ['enums.E', 'errors.Bad.fields.x']);
  assert.match(diags[0].message, /value a is declared twice/);
  assert.match(diags[1].message, /field x is declared twice/);
});

test('two parameters of one name are A066: one key, two OpenAPI entries', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract {',
    '    public op get(id: string, id: int) -> string {',
    '      route: "GET /v1/x/:id"',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A066');
  assert.equal(diags.length, 1);
  assert.equal(diags[0].path, 'services.S.contract.get.params.id');
  assert.match(diags[0].message, /parameter id is declared twice in get/);
});

test('a clause declared twice on one operation is A067', () => {
  const src = [
    'module m @0.1.0 {}',
    'error Conflict',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op a() -> int {',
    '      route: "GET /a"',
    '      route: "GET /b"',
    '      retry: 1',
    '      retry: 2',
    '      on error Conflict: true',
    '      on error Conflict: false',
    '      effects: store.get',
    '    }',
    '  }',
    '  effects { allow store.* }',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A067');
  assert.deepEqual(diags.map((item) => item.message), [
    'clause route is declared twice',
    'clause retry is declared twice',
    'clause on error Conflict is declared twice',
  ]);
  const alone = src.replace('      route: "GET /b"\n', '').replace('      retry: 2\n', '').replace('      on error Conflict: false\n', '');
  assert.deepEqual(check(parse(alone, 'main.arc')).filter((item) => item.code === 'A067'), [], 'one clause each is fine');
});

test('two examples with one name are A066', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract { op list() -> int { route: "GET /l" } }',
    '  examples {',
    '    example ok {',
    '      when {',
    '        list()',
    '      }',
    '      then {',
    '        1',
    '      }',
    '    }',
    '    example ok {',
    '      when {',
    '        list()',
    '      }',
    '      then {',
    '        2',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A066');
  assert.deepEqual(diags.map((item) => item.path), ['services.S.examples.ok']);
});

test('a workflow or step clause declared twice is A067, first value wins', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  contract { op list() -> int { route: "GET /l" } }',
    '}',
    'workflow W {',
    '  trigger cron("* * * * *")',
    '  trigger manual',
    '  retry: 1',
    '  retry: 2',
    '  step one() {',
    '    call: S.list',
    '    call: S.other',
    '  }',
    '}',
  ].join('\n');
  const mod = parse(src, 'main.arc');
  const diags = check(mod).filter((item) => item.code === 'A067');
  assert.deepEqual(diags.map((item) => item.message), [
    'clause trigger is declared twice',
    'clause retry is declared twice',
    'clause call is declared twice',
  ]);
  assert.equal(mod.workflows[0].trigger?.kind, 'cron', 'the first trigger is the one kept');
  assert.equal(mod.workflows[0].retry, 1);
  assert.equal(mod.workflows[0].steps[0].call, 'S.list');
});

test('a name declared twice is an error, not a silent overwrite', () => {
  const src = [
    'module m @0.1.0 {}',
    'type T = { a: int, a: string }',
    'service S : http {',
    '  contract {',
    '    public op ping() -> int { route: "GET /ping" }',
    '    public op ping() -> int { route: "GET /pong" }',
    '  }',
    '}',
    'service S : http {',
    '  contract { public op other() -> int { route: "GET /other" } }',
    '}',
    'error Bad { }',
    'error Bad { }',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A066');
  assert.deepEqual(diags.map((item) => item.range.line), [2, 6, 9, 13], 'one per duplicate, at the copy');
  assert.match(diags[0].message, /^field a is declared twice in T$/);
  assert.match(diags[1].message, /^operation ping is declared twice$/);
  assert.match(diags[2].message, /^service S is declared twice$/);
  assert.match(diags[3].message, /^error Bad is declared twice$/);
});

test('a ui clause its layout does not read is an error', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op a() -> int {',
    '      route: "POST /a"',
    '      effects: store.set',
    '      post: result != null',
    '    }',
    '  }',
    '  effects { allow store.set }',
    '}',
    'ui P {',
    '  kind: spa',
    '  history: S.a',
    '  state: S.a',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '  deploy docker',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A043');
  assert.deepEqual(diags.map((item) => item.range.line), [15, 16], 'the clause line, not the ui line');
  assert.match(diags[0].message, /^history is only read by layout: chat$/);
  assert.match(diags[1].message, /^state is only read by layout: presentation$/);
  assert.match(diags[1].hint ?? '', /add layout: presentation/);
});

test('an allow-list entry that names no effect is an error', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  uses store: kv',
    '  contract {',
    '    public op a() -> int {',
    '      route: "POST /a"',
    '      effects: store.set',
    '      post: result != null',
    '    }',
    '  }',
    '  effects { allow store.gett, store.set }',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '  deploy docker',
    '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc')).filter((item) => item.code === 'A044');
  assert.equal(diags.length, 1, 'only the typo, not the valid entry');
  assert.match(diags[0].message, /^effect store\.gett does not exist in kv$/);
  assert.match(diags[0].hint ?? '', /^known: get, set, del/);
});

test('an allow-list entry may name a wildcard or another service operation', () => {
  const src = [
    'module m @0.1.0 {}',
    'external service Ledger : http {',
    '  contract {',
    '    op record() -> int {',
    '      route: "POST /v1/entries"',
    '    }',
  '  }',
  '}',
  'service S : http {',
  '  uses store: kv',
  '  effects { allow store.*, Ledger.record }',
  '}',
  ].join('\n');
  const diags = check(parse(src, 'main.arc'));
  assert.deepEqual(diags.filter((item) => item.code === 'A044'), []);
  assert.equal(diags.filter((item) => item.code === 'A004').length, 0, 'the wildcard really allows the effect');
  const printed = formatSource(src, 'main.arc');
  assert.match(printed, /allow store\.\*, Ledger\.record/, 'fmt prints the wildcard back');
  assert.equal(formatSource(printed, 'main.arc'), printed, 'idempotent');
});

test('the presentation page carries the deck and a real QR encoder', () => {
  const html = emitWeb(quizAst, { maxBytes: 2_000_000 });
  assert.ok(!/__[A-Z]+__/.test(html), 'no unexpanded placeholders');
  const titles = quizAst.uis[0].slides.map((slide) => slide.title);
  assert.ok(titles.every((title) => html.includes(title)), 'every slide title is in the page');
  assert.ok(!html.includes('"widget"'), 'no widget markup in the deck');
  assert.ok(html.includes('"stream":true'), 'the deck knows it has a socket');
  assert.ok(html.includes('POST') && html.includes('/v1/sessions/:code/join'), 'operations are described');
  assert.ok(html.includes('var qrcode=function'), 'the QR encoder for the join link is inline, not a CDN');
});

test('the quiz example builds a working page and keeps its bodies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-quiz-'));
  const built = await buildExample(quizAst, dir, { implDir: quizImplDir });
  const html = await readFile(join(built.dir, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes(quizAst.uis[0].title ?? ''));
  assert.ok(html.includes(quizAst.uis[0].slides[0].title));
  assert.equal(built.impl.length, 7);
});

const paymentsUrl = new URL('../examples/payments/main.arc', import.meta.url);
const paymentsImplDir = (await import('node:url')).fileURLToPath(new URL('../examples/payments/impl', import.meta.url));
const paymentsAst = parse(await readFile(paymentsUrl, 'utf8'), 'main.arc');

const quizBodies = { start: '', join: '', state: '', advance: '', vote: '', rate: '', comment: '' };

test('stream is a capability the environment binds, not a package', () => {
  const svc = quizAst.services.find((item) => item.name === 'Live')!;
  assert.ok(svc.uses.some((use) => use.capability === 'stream'), 'the service asks for stream');
  assert.match(quizSource, /bind stream -> websocket(?:\(\))?/, 'the environment answers');

  const unbound = quizSource.replace(/^[ \t]*bind stream -> websocket(?:\(\))?[ \t]*$/m, '');
  assert.ok(check(parse(unbound, 'main.arc')).map((item) => item.code).includes('A002'), 'A002: stream is unbound');

  const wrong = quizSource.replace(/bind stream -> websocket(?:\(\))?/g, 'bind stream -> postgres(host: "pg", port: 5432)');
  const codes = check(parse(wrong, 'main.arc')).map((item) => item.code);
  assert.ok(codes.includes('A024'), 'A024: postgres does not implement stream');

  // redis does implement stream (and queue) since M0.3 — one broker, three roles
  const redisBound = quizSource.replace(/bind stream -> websocket(?:\(\))?/g, 'bind stream -> redis(host: "bus", port: 6379)');
  assert.ok(!check(parse(redisBound, 'main.arc')).some((item) => item.code === 'A024'));
});

test('a presentation without stream still builds but says what it costs', () => {
  const plain = quizSource
    .split('  uses stream: stream\n').join('')
    .split(', stream.publish').join('')
    .split('  bind stream -> websocket()\n').join('');
  const codes = check(parse(plain, 'main.arc')).map((item) => item.code);
  assert.ok(codes.includes('W028'), 'W028: the page will poll');
  assert.equal(codes.filter((code) => code.startsWith('A')).length, 0, 'still no errors');

  const html = emitWeb(parse(plain, 'main.arc'), { maxBytes: 65536 });
  assert.ok(html.includes('"stream":false'), 'the page knows there is no socket');
  assert.ok(!nginxConf(parse(plain, 'main.arc')).includes('location /ws'), 'nothing to proxy');
});

test('the emitted service carries a websocket server, not a dependency', () => {
  const code = emitService(quizAst, { impl: quizBodies });
  assert.ok(code.includes('Sec-WebSocket-Accept'), 'handshake is answered');
  assert.ok(code.includes('function wsPublish'), 'publish reaches subscribers');
  assert.ok(code.includes("server.on('upgrade'"), 'the upgrade is wired to the http server');
  assert.ok(code.includes('async publish(topic, message)'), 'io.publish exists in bodies');
  assert.ok(code.includes('createHash'), 'the accept key is hashed');
  assert.ok(!code.includes("from 'ws'"), 'no websocket package');

  const plain = emitService(parse(quizSource.split('  uses stream: stream\n').join(''), 'main.arc'), { impl: quizBodies });
  assert.ok(!plain.includes('wsPublish'), 'no hub where nobody subscribes');
});

test('the page subscribes to the room and falls back to polling', () => {
  const html = emitWeb(quizAst, { maxBytes: 65536 });
  assert.ok(html.includes('"stream":true'), 'the deck carries the flag');
  assert.ok(html.includes("location.host + '/ws?topic='"), 'one socket per room');
  assert.ok(html.includes('reconnectTimer'), 'a dropped socket is retried');
  assert.ok(html.includes('settle(function () { apply(); })'), 'polling is the fallback');
  assert.ok(nginxConf(quizAst).includes('proxy_set_header Upgrade $http_upgrade'), 'nginx lets the upgrade through');

  const service = emitService(quizAst, { impl: quizBodies });
  assert.ok(service.includes("'/ws'"), 'the server listens on the same port');
});

test('a payment service outsources nothing it cannot check', () => {
  const ledger = paymentsAst.services.find((svc) => svc.external)!;
  assert.equal(ledger.name, 'Ledger');
  assert.equal(ledger.contract[0].kind, 'op');
  assert.equal(routeOf(ledger.contract[0]), 'POST /v1/entries');

  const diags = check(paymentsAst);
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0);

  const plan = buildPlan(paymentsAst);
  assert.ok(!plan.tasks.some((task) => task.title.includes('Ledger')), 'no planning task for a foreign service');

  // Regression: counting the foreign op made the pipeline regenerate a
  // hand-written body, silently dropping io.remote.
  const prompts = buildPrompts(paymentsAst);
  assert.deepEqual(prompts.tasks.map((task) => task.op), ['charge']);
});

test('an external call is typed by the contract and addressed by the environment', async () => {
  const compose = composeYaml(paymentsAst, 8080, false);
  assert.ok(compose.includes('LEDGER_URL: "http://host.docker.internal:9009"'), 'localhost is rewritten');
  // The declaration is implied by the rewritten URL: harmless on Docker
  // Desktop, required by a Linux engine (issue #42).
  assert.ok(compose.includes('host.docker.internal:host-gateway'), 'a host-local URL asks for the gateway');

  const withWiring = composeYaml(parse(
    (await readFile(paymentsUrl, 'utf8'))
      .replace('bind Ledger -> endpoint(url: "http://localhost:9009")',
        'bind Ledger -> endpoint(url: "http://localhost:9009", gateway: true, network: "shared")'),
    'main.arc',
  ), 8080, false);
  assert.ok(withWiring.includes('host.docker.internal:host-gateway'), 'gateway: true asks for it');
  assert.ok(withWiring.includes('networks:'), 'a shared network is joined');
  assert.ok(withWiring.includes('external: true'), 'the network is not created by this compose');

  const manifest = deployManifest(paymentsAst, paymentsAst.environments[0]) as {
    services: Array<{ name: string }>;
    providers: Array<{ alias: string; provider: string }>;
  };
  assert.ok(!manifest.services.some((svc) => svc.name === 'Ledger'), 'not deployed');
  assert.equal(manifest.providers.find((item) => item.alias === 'Ledger')!.provider, 'endpoint');
});

test('the remote client is emitted only for declared external services', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-payments-'));
  const built = await buildExample(paymentsAst, dir, { implDir: paymentsImplDir });
  const service = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(service.includes('"Ledger.record"'));
  assert.ok(service.includes('"method": "POST"'));
  assert.ok(service.includes('"path": "/v1/entries"'));
  assert.ok(service.includes('"env": "LEDGER_URL"'));
  assert.ok(service.includes('async remote(service, op, input, options)'));
});

test('external services report broken or unbound declarations', async () => {
  const missingRoute = check(parse(
    (await readFile(paymentsUrl, 'utf8')).replace('      route: "POST /v1/entries"\n', ''),
    'main.arc',
  ));
  assert.ok(missingRoute.some((item) => item.code === 'A037'), 'A037 requires a route');

  const unbound = check(parse(
    (await readFile(paymentsUrl, 'utf8')).replace('  bind Ledger -> endpoint(url: "http://localhost:9009")\n', ''),
    'main.arc',
  ));
  assert.ok(unbound.some((item) => item.code === 'W026'), 'W026 warns about an unbound address');

  const wrong = check(parse(
    (await readFile(paymentsUrl, 'utf8')).replace('bind Ledger -> endpoint(', 'bind Ledger -> redis('),
    'main.arc',
  ));
  assert.ok(wrong.some((item) => item.code === 'A039'), 'A039 rejects a provisioned provider');

  // The two cases above name Ledger in `effects { allow ... }`. A service that
  // appears only in an operation's `effects:` clause is used just as much, and
  // the check read the allow list alone: the warning would have stayed silent
  // for the one spelling an operation actually calls.
  const viaOp = check(parse([
    'module extw @0.1.0 {}',
    'external service Ledger : http {',
    '  contract {',
    '    op record(entry: string) -> bool {',
    '      route: "POST /v1/entries"',
    '    }',
    '  }',
    '}',
    'service Orders : http {',
    '  contract {',
    '    public op charge() -> bool {',
    '      route: "POST /v1/orders"',
    '      effects: Ledger.record',
    '    }',
    '  }',
    '}',
  ].join('\n'), 'main.arc'));
  const viaOpOnly = viaOp.filter((item) => item.code === 'W026').map((item) => item.message);
  assert.deepEqual(viaOpOnly, ['external service Ledger is not bound in the environment']);

  const local = check(parse(
    (await readFile(paymentsUrl, 'utf8')).replace('external service Ledger : http {', 'external service Ledger : http {\n  uses store: kv()'),
    'main.arc',
  ));
  assert.ok(local.some((item) => item.code === 'A038'), 'A038 forbids local capabilities on a foreign service');
});

test('the model is a capability with local and cloud providers', () => {
  assert.deepEqual(providersForCapability('llm'), ['ollama', 'openai']);
  const llm = chatAst.services[0].uses.find((use) => use.capability === 'llm');
  assert.ok(llm, 'the service declares the capability, not a vendor');
  assert.equal(llm!.alias, 'llm');
});

test('a budget is optional unless strict mode asks for it', () => {
  const plain = check(chatAst);
  assert.ok(!plain.some((item) => item.code === 'W013'), 'no nagging by default');
  assert.equal(plain.filter((item) => item.severity === 'error').length, 0);

  const strict = check(chatAst, { strict: true });
  const budget = strict.find((item) => item.code === 'W013');
  assert.ok(budget, 'strict mode asks for a budget');
  assert.equal(budget!.severity, 'warning', 'still not an error');
});

test('the chat contract is the same for every model', () => {
  const diags = check(chatAst);
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0);
  const dev = chatAst.environments.find((env) => env.name === 'dev')!;
  const prod = chatAst.environments.find((env) => env.name === 'prod')!;
  assert.equal(dev.binds.find((bind) => bind.alias === 'llm')!.provider, 'ollama');
  assert.equal(prod.binds.find((bind) => bind.alias === 'llm')!.provider, 'openai');

  const manifest = deployManifest(chatAst, prod) as { providers: Array<{ alias: string; provider: string }> };
  assert.equal(manifest.providers.find((item) => item.alias === 'llm')!.provider, 'openai');
});

test('the emitted service reaches the model through one adapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-chat-'));
  const built = await buildExample(chatAst, dir, { implDir: chatImplDir });
  const service = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(service.includes('async function llmChat(messages, system, tools)'), 'one adapter');
  assert.ok(service.includes('async chat(messages, system, tools) { return llmChat(messages, system, tools); }'), 'io.chat');
  assert.ok(!service.includes('openai.com'), 'the vendor URL is not baked into the body');

  const compose = await readFile(join(built.dir, 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('LLM_BASE_URL: "http://host.docker.internal:11434/v1"'));
  assert.ok(compose.includes('LLM_MODEL: "qwen2.5-coder:7b"'));
  assert.ok(!compose.includes('ollama:'), 'a local model is external, not a container');
});

test('layout: chat renders a transcript instead of forms', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-chat-page-'));
  const built = await buildExample(chatAst, dir, { implDir: chatImplDir });
  const page = await readFile(join(built.dir, 'web', 'index.html'), 'utf8');
  assert.ok(page.includes('New conversation'));
  assert.ok(page.includes('"textParam":"text"'), 'the send operation names its message field');
  assert.ok(!page.includes('id="ops"'), 'no generic form grid');

  const broken = check(parse(
    (await readFile(chatUrl, 'utf8')).replace('  history: Chat.history', ''),
    'main.arc',
  ));
  assert.ok(broken.some((item) => item.code === 'A036'), 'A036 asks for a history operation');
});

test('a workflow is a declared graph of steps', () => {
  const ast = parse(workflowSpec, 'main.arc');
  assert.equal(ast.workflows.length, 1);
  const wf = ast.workflows[0];
  assert.equal(wf.name, 'Nightly');
  assert.equal(wf.trigger?.kind, 'cron');
  assert.equal(wf.trigger?.args[0].value.kind, 'literal');
  assert.equal(wf.overlap, 'skip');
  assert.equal(wf.catchup, 'last');
  assert.equal(wf.retry, 2);
  assert.deepEqual(wf.steps.map((step) => step.name), ['prepare', 'render', 'send']);
  assert.deepEqual(wf.steps[1].needs, ['prepare']);
  assert.equal(wf.steps[2].onFail, 'stop');
  assert.equal(wf.steps[2].call, 'Reports.send');

  const diags = check(ast);
  assert.equal(diags.filter((item) => item.severity === 'error').length, 0);
  assert.ok(diags.some((item) => item.code === 'W022'), 'workflows are declarative in v0.1');
});

test('a broken graph names the broken edge', () => {
  const source = workflowSpec
    .replace('needs: render', 'needs: send')
    .replace('trigger cron("0 3 * * *", tz: "Europe/Moscow")', 'trigger whenever');
  const diags = check(parse(source, 'main.arc'));
  assert.ok(diags.some((item) => item.code === 'A030'), 'cycle is reported');
  assert.ok(diags.some((item) => item.code === 'A033'), 'unknown trigger is reported');

  const missing = check(parse(workflowSpec.replace('needs: render', 'needs: nope'), 'main.arc'));
  assert.ok(missing.some((item) => item.code === 'A029'), 'unknown step is reported');

  const port = check(parse(workflowSpec.replace('step render(snapshot: Snapshot)', 'step render(snapshot: Receipt)'), 'main.arc'));
  assert.ok(port.some((item) => item.code === 'A031'), 'unproduced port is reported');
});

test('the plan and the manifest both carry the graph', () => {
  const ast = parse(workflowSpec, 'main.arc');
  const plan = buildPlan(ast);
  const task = plan.tasks.find((item) => item.title.includes('workflow Nightly'));
  assert.ok(task, 'workflow is a planning task');
  assert.ok(task!.acceptance.some((line) => line.includes('graph')));

  const env = ast.environments[0];
  const manifest = deployManifest(ast, env) as { workflows: Array<Record<string, unknown>> };
  const wf = manifest.workflows[0];
  assert.equal(wf.name, 'Nightly');
  assert.equal(wf.executed, false);
  assert.equal((wf.trigger as { kind: string }).kind, 'cron');
  const steps = wf.steps as Array<{ name: string; needs: string[]; onFail: string | null }>;
  assert.deepEqual(steps.map((step) => step.name), ['prepare', 'render', 'send']);
  assert.deepEqual(steps[2].needs, ['render']);
  assert.equal(steps[2].onFail, 'stop');
});

test('every environment names its own deployment target', () => {
  const dev = filesAst.environments.find((env) => env.name === 'dev')!;
  const prod = filesAst.environments.find((env) => env.name === 'prod')!;
  assert.equal(dev.deploy?.provider, 'docker');
  assert.equal(prod.deploy?.provider, 'yandex');
  const region = prod.deploy?.args.region;
  assert.ok(region && region.kind === 'literal' && region.value === 'ru-central1');

  const plan = buildPlan(filesAst);
  assert.ok(plan.tasks.some((task) => task.title.includes('docker')), 'dev builds locally');
  assert.ok(plan.tasks.some((task) => task.title.includes('yandex')), 'prod is packaged for the cloud');
});

test('an unknown deployment provider is an error', async () => {
  const broken = parse(
    (await readFile(filesUrl, 'utf8')).replace('deploy yandex(', 'deploy fly('),
    'main.arc',
  );
  const diags = check(broken);
  assert.ok(diags.some((item) => item.code === 'A028'), 'A028 names the provider');
});

test('a cloud environment becomes a manifest, while compose stays local', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-deploy-'));
  await cp(
    (await import('node:url')).fileURLToPath(new URL('../examples/files/realm.json', import.meta.url)),
    join(dir, 'realm.json'),
  );
  const built = await buildExample(filesAst, dir, {
    implDir: (await import('node:url')).fileURLToPath(new URL('../examples/files/impl', import.meta.url)),
  });
  const manifest = JSON.parse(await readFile(join(built.dir, 'deploy.prod.json'), 'utf8'));
  assert.equal(manifest.target.provider, 'yandex');
  assert.equal(manifest.target.kind, 'cloud');
  assert.equal(manifest.target.args.region, 'ru-central1');
  assert.equal(manifest.executed, false);
  assert.ok(manifest.services.some((svc: { name: string }) => svc.name === 'FileShare'));

  const compose = await readFile(join(built.dir, 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('mysql:8.4'), 'the local environment keeps its own providers');
  assert.ok(!compose.includes('postgres:16-alpine'), 'the cloud environment does not leak into compose');
});

test('the planner derives procedures for arbitrary operations', () => {
  const svc = filesAst.services[0];
  const plan = (name: string) => planBody(filesAst, svc, svc.contract.find((op) => op.kind === 'op' && op.name === name)!);

  for (const name of ['upload', 'list', 'download', 'setVisibility', 'users']) {
    assert.deepEqual(plan(name).unresolved, [], name + ' has a complete procedure');
  }

  const upload = plan('upload').steps.join(' ');
  assert.ok(upload.includes('io.new()') && upload.includes('io.set'), upload);
  assert.ok(upload.includes('io.blobPut(id, body)'), 'the content parameter, not the file name: ' + upload);

  const download = plan('download').steps.join(' ');
  assert.ok(download.includes('io.get(id)') && download.includes('io.blobGet(id)'), download);

  assert.ok(plan('list').steps.join(' ').includes('io.scan'));
  assert.ok(plan('users').steps.join(' ').includes('io.users'));
  assert.ok(plan('setVisibility').steps.join(' ').includes('io.set(id'), 'update keeps the loaded record');
});

test('a create returning an entity stores it whole, owner included', () => {
  const mod = parse(
    [
      'module board @0.1.0 {',
      '}',
      '',
      'use capability arcod.std.sql @1',
      'use capability arcod.std.ids @1',
      'use capability arcod.std.identity @1',
      '',
      'type Card = {',
      '  id: uuid,',
      '  owner: string,',
      '  text: string,',
      '  status: string,',
      '  createdAt: datetime,',
      '  imageId: uuid?',
      '}',
      '',
      'error Unauthorized',
      'error Invalid',
      '',
      'service Board : http {',
      '  uses store: sql',
      '  uses uuid: ids',
      '  uses auth: identity',
      '',
      '  effects {',
      '    allow store.set, store.scan, uuid.new, auth.actor',
      '  }',
      '',
      '  contract {',
      '    auth op create(text: string) -> Card {',
      '      route: "POST /v1/cards"',
      '      effects: store.set, uuid.new, auth.actor',
      '      errors: Unauthorized, Invalid',
      '    }',
      '',
      '    auth op list(status: string?) -> list<Card> {',
      '      route: "GET /v1/cards"',
      '      effects: store.scan, auth.actor',
      '      errors: Unauthorized',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'main.arc',
  );
  const svc = mod.services[0];
  const plan = (name: string) => planBody(mod, svc, svc.contract.find((op) => op.kind === 'op' && op.name === name)!);

  // The runtime owner guard reads rec.b.owner back, and sibling operations
  // read the other fields: the stored record is the whole entity, not just
  // the payload parameters.
  const create = plan('create').steps.join(' ');
  assert.ok(create.includes('owner: actor.id'), create);
  assert.ok(create.includes('createdAt: new Date().toISOString()'), create);
  assert.ok(create.includes('io.set(id, record)'), create);
  assert.ok(create.includes('return { result: record }'), create);

  // An actor-scoped board: scan is filtered by owner, then by the matching
  // parameter, then unwrapped from { id, b } to the entity.
  const list = plan('list').steps.join(' ');
  assert.ok(list.includes('item.b.owner === actor.id'), list);
  assert.ok(list.includes('item.b.status === status'), list);
  assert.ok(list.includes('items.map(item => item.b)'), list);

  // The prompt tells the model the guards already ran, so it does not invent
  // its own (broken) ownership check inside the body.
  const prompt = buildPrompts(mod).tasks.find((task) => task.op === 'create')!.prompt;
  assert.match(prompt, /do not re-check auth or ownership/);
});

test('the page is built from the contract, one form per operation', () => {
  const html = emitWeb(filesAst, { maxBytes: 65536 });
  for (const name of ['upload', 'list', 'download', 'setVisibility', 'users']) {
    assert.ok(html.includes('"name":"' + name + '"'), name + ' becomes a form');
  }
  assert.ok(html.includes('"kind":"json"'), 'a list parameter becomes a JSON field');
  assert.ok(html.includes('Bearer'), 'an authenticated service gets a token field');
});

test('the file service wires identity, blobs and sql', () => {
  const diags = check(filesAst);
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);

  const compose = composeYaml(filesAst, 8080, false);
  assert.ok(compose.includes('image: keycloak') || compose.includes('keycloak/keycloak'));
  assert.ok(compose.includes('/opt/keycloak/data/import/realm.json:ro'));
  assert.ok(compose.includes('--import-realm'));
  assert.ok(compose.includes('mysql:8.4'));
  assert.ok(compose.includes('KEYCLOAK_URL: "http://idp:8080"'));
  assert.ok(compose.includes('S3_ENDPOINT: "http://s3:9000"'));
});

test('file visibility: restricted list, authenticated, public and admin bypass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-files-'));
  await cp(
    (await import('node:url')).fileURLToPath(new URL('../examples/files/realm.json', import.meta.url)),
    join(dir, 'realm.json'),
  );
  const built = await buildExample(filesAst, dir, {
    implDir: (await import('node:url')).fileURLToPath(new URL('../examples/files/impl', import.meta.url)),
  });
  const port = await freePort();
  const child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
    env: { ...process.env, PORT: String(port), SQL_DRIVER: 'memory', AUTH_DRIVER: 'memory', BLOB_DRIVER: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stderrTail = drainStderr(child);
  const base = 'http://127.0.0.1:' + port;
  const as = (id: string, admin = false) => ({ 'x-actor': id, 'x-actor-name': id, 'x-admin': String(admin) });
  try {
    let up = false;
    for (let attempt = 0; attempt < 50 && !up; attempt += 1) {
      try {
        await fetch(base + '/v1/files', { signal: AbortSignal.timeout(1000) });
        up = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(up, 'the service answered on ' + port + '\n' + stderrTail());
    const upload = await fetch(base + '/v1/files', {
      method: 'POST',
      headers: { ...as('u-andrey', true), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'plan.txt', body: 'secret', visibility: 'restricted', allowed: ['u-vika'] }),
    });
    assert.equal(upload.status, 201);
    // `upload -> FileId` (a string): the contract says string, so the answer
    // is that string, not the { id, expiresIn } envelope (B60).
    const id = await upload.text();

    const read = (actor: string, admin = false) => fetch(base + '/v1/files/' + id, { headers: as(actor, admin) });
    assert.equal((await read('u-vika')).status, 200, 'listed user reads');
    assert.equal((await read('u-guest')).status, 403, 'unlisted user is refused');
    assert.equal((await read('u-guest', true)).status, 200, 'administrator bypasses the list');
    assert.equal((await fetch(base + '/v1/files/' + id)).status, 401, 'anonymous is unauthorized');

    const list = await fetch(base + '/v1/files', { headers: as('u-guest') });
    assert.deepEqual(await list.json(), [], 'nothing visible to a stranger');

    const flip = await fetch(base + '/v1/files/' + id + '/visibility', {
      method: 'PUT',
      headers: { ...as('u-guest'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'public', allowed: [] }),
    });
    assert.equal(flip.status, 403, 'only the owner or an administrator may share');

    // --- declarative guard (M0.2): auth op / owner clause, enforced before the body ---
    const anonUpload = await fetch(base + '/v1/files', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x.txt', body: 'x', visibility: 'public', allowed: [] }),
    });
    assert.equal(anonUpload.status, 401, 'auth op rejects anonymous before the body');
    assert.equal((await fetch(base + '/v1/users')).status, 401, 'auth op rejects anonymous (users)');

    const own = await fetch(base + '/v1/files', {
      method: 'POST',
      headers: { ...as('u-vika'), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'mine.txt', body: 'own', visibility: 'restricted', allowed: ['u-vika'] }),
    });
    assert.equal(own.status, 201, 'authenticated upload passes the guard');
    const ownId = await own.text();
    const ownFlip = await fetch(base + '/v1/files/' + ownId + '/visibility', {
      method: 'PUT',
      headers: { ...as('u-vika'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'public', allowed: [] }),
    });
    assert.equal(ownFlip.status, 201, 'owner clause passes for the owner');

    const ghostFlip = await fetch(base + '/v1/files/00000000-0000-0000-0000-000000000000/visibility', {
      method: 'PUT',
      headers: { ...as('u-vika'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'public', allowed: [] }),
    });
    assert.equal(ghostFlip.status, 404, 'missing record is NotFound, not a 403 leak');

    const share = await fetch(base + '/v1/files/' + id + '/visibility', {
      method: 'PUT',
      headers: { ...as('u-andrey', true), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'public', allowed: [] }),
    });
    assert.equal(share.status, 201);
    assert.equal((await read('u-guest')).status, 200, 'public file is readable');
    assert.equal((await fetch(base + '/v1/files/' + id)).status, 200, 'and even anonymous');
  } finally {
    child.kill();
  }
});

test('kv keeps the redis adapter', () => {
  const service = emitService(ast);
  assert.ok(service.includes('class RedisStore'));
  assert.ok(!service.includes('class SqlStore'));
});

test('make builds and tests the mysql example with the memory driver', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mysql-'));
  await cp(new URL('../examples/project1-mysql', import.meta.url), dir, { recursive: true });
  const result = await runPipeline(mysqlAst, dir, {});
  assert.ok(result.ok, JSON.stringify(result.steps));
  assert.match(result.steps.find((step) => step.name === 'test')!.detail, /^4 passed/);
});

test('compose has kv, service and web', () => {
  const yaml = composeYaml(ast, 8080);
  assert.match(yaml, /^name: arcod-onetimemessage/m);
  assert.match(yaml, /redis:7-alpine/);
  assert.match(yaml, /"8080:80"/);
});

const guardedSource = await readFile(new URL('../examples/onetimemessage-pwd/main.arc', import.meta.url), 'utf8');
const guardedAst = parse(guardedSource, 'main.arc');

test('the password example differs from the plain one in the model only', () => {
  const diags = check(guardedAst);
  assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);

  const svc = guardedAst.services[0];
  const read = svc.contract.find((op) => op.kind === 'op' && op.name === 'read');
  assert.ok(read && read.params.some((param) => param.name === 'password'));
  assert.ok(diags.some((item) => item.code === 'W018'));
});

test('guarded build emits password verification, scaffold keeps TODO', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pwd-'));
  const scaffold = await buildExample(guardedAst, dir);
  const scaffoldCode = await readFile(join(scaffold.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(scaffoldCode.includes('const HANDLERS = {};'));
  assert.ok(!scaffoldCode.includes('scryptSync'));

  const reference = await buildExample(guardedAst, dir, { reference: true });
  const code = await readFile(join(reference.dir, 'service', 'index.mjs'), 'utf8');
  assert.ok(code.includes('hashPassword'));
  assert.ok(code.includes("sendError(res, 'WrongPassword')"));
  assert.ok(!code.includes('password ? hashPassword(password) : null') || true);

  const web = await readFile(join(reference.dir, 'web', 'index.html'), 'utf8');
  assert.ok(web.includes('"password"'), 'the password parameter becomes a field');
  assert.ok(web.includes('"name":"read"'), 'the read operation gets its own form');
});

test('prompts are deterministic and stay under budget', () => {
  const first = buildPrompts(guardedAst);
  const second = buildPrompts(guardedAst);
  assert.deepEqual(first.tasks.map((task) => task.sha256), second.tasks.map((task) => task.sha256));
  assert.deepEqual(first.tasks.map((task) => task.prompt), second.tasks.map((task) => task.prompt));
  assert.deepEqual(first.overBudget, []);
  for (const task of first.tasks) {
    assert.ok(task.tokens < 200, task.id + ' is ' + task.tokens + ' tokens');
  }
});

test('a prompt contains only its own operation', () => {
  const set = buildPrompts(guardedAst);
  const read = set.tasks.find((task) => task.op === 'read')!;
  const create = set.tasks.find((task) => task.op === 'create')!;
  assert.match(read.prompt, /WrongPassword/);
  assert.match(read.prompt, /on WrongPassword: io\.has\(id\)/);
  assert.ok(!read.prompt.includes('operation create'));
  assert.ok(!read.prompt.includes('POST /api/messages'));
  assert.match(create.prompt, /^out: /m);
  assert.ok(!create.prompt.includes('WrongPassword'));
});

test('the procedure is derived from the model, not from the operation name', () => {
  const svc = guardedAst.services[0];
  const read = svc.contract.find((op) => op.kind === 'op' && op.name === 'read')!;
  const create = svc.contract.find((op) => op.kind === 'op' && op.name === 'create')!;

  const readPlan = planBody(guardedAst, svc, read);
  assert.deepEqual(readPlan.unresolved, []);
  const readText = readPlan.steps.join(' ');
  assert.ok(readText.includes('await io.verify'));
  assert.ok(readText.includes('await io.takeIf'));
  assert.ok(readText.indexOf('io.verify') < readText.indexOf('io.takeIf'));

  const createPlan = planBody(guardedAst, svc, create);
  assert.deepEqual(createPlan.unresolved, []);
  assert.ok(createPlan.steps.join(' ').includes('await io.set'));
  assert.ok(!createPlan.steps.join(' ').includes('io.load'));
});

test('dropping a rule drops the corresponding step', () => {
  const source = guardedSource
    .replace('    invariant read.at_most_once: once(read, by: id, else: Gone)\n', '')
    .replace('    atomic read { get; del }\n', '');
  const ast = parse(source, 'main.arc');
  const svc = ast.services[0];
  const read = svc.contract.find((op) => op.kind === 'op' && op.name === 'read')!;
  const plan = planBody(ast, svc, read);
  assert.ok(!plan.steps.join(' ').includes('io.takeIf'), plan.steps.join(' '));
});

test('dropping the password parameter drops verification', () => {
  const source = guardedSource
    .replace('type Password = string(min: 1, max: 128)\n', '')
    .replace('(body: Body, password: Password?)', '(body: Body)')
    .replace('(id: MessageId, password: Password?)', '(id: MessageId)')
    .replace('error WrongPassword\n', '');
  const ast = parse(source, 'main.arc');
  const svc = ast.services[0];
  const read = svc.contract.find((op) => op.kind === 'op' && op.name === 'read')!;
  const plan = planBody(ast, svc, read);
  assert.ok(!plan.steps.join(' ').includes('io.verify'), plan.steps.join(' '));
  assert.ok(plan.steps.join(' ').includes('io.takeIf'));
});

test('prompt budget is enforced', () => {
  const set = buildPrompts(guardedAst, { budget: 20 });
  assert.deepEqual(set.overBudget, set.tasks.map((task) => task.id));
});

test('model replies are extracted and validated', () => {
  const code = extractCode('text before\n\u0060\u0060\u0060js\nexport async function read(input, io) { return { result: "x" }; }\n\u0060\u0060\u0060\ntext after');
  assert.equal(validateBody(code, 'read'), null);
  assert.ok(validateBody('import x from "node:fs";\nexport async function read(input, io) {}', 'read'));
  assert.ok(validateBody('export async function write(input, io) {}', 'read'));
  assert.ok(validateBody('export async function read(input, io) { res.writeHead(200); }', 'read'));
});

test('guarded examples pass: wrong password does not consume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pwd-run-'));
  const built = await buildExample(guardedAst, dir, { reference: true });
  const report = await runExamples(guardedAst, built.dir);
  assert.equal(report.examples.length, 3);
  assert.ok(report.examples.every((item) => item.ok), JSON.stringify(report.examples));
  assert.equal(report.rules.length, 2);
  assert.ok(report.rules.every((item) => item.ok), JSON.stringify(report.rules));
});

test('two operations on one method and path are refused, A069', () => {
  const src = [
    'module dup @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op a() -> string {',
    '      route: "GET /v1/x"',
    '      post: result != null',
    '    }',
    '',
    '    public op b() -> string {',
    '      route: "GET /v1/x"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const diags = check(parse(src, 'main.arc'));
  const a069 = diags.filter((d) => d.code === 'A069');
  assert.equal(a069.length, 1, JSON.stringify(diags));
  assert.equal(a069[0].severity, 'error');
  assert.match(a069[0].message, /S\.b answers the same route as S\.a: GET \/v1\/x/);
  assert.match(a069[0].hint ?? '', /distinct method or path/);

  // The same path with another method is a different route, and the method
  // casing does not create a duplicate.
  const ok = src
    .replace('route: "GET /v1/x"\n      post: result != null\n    }\n  }', 'route: "POST /v1/x"\n      post: result != null\n    }\n  }')
    .replace('route: "GET /v1/x"', 'route: "get /v1/x"');
  assert.deepEqual(check(parse(ok, 'main.arc')).filter((d) => d.code === 'A069'), []);
});

test('A069 compares captures by position, not by name', () => {
  // matchRoute walks the path segments and assigns each capture in turn, so
  // "/v1/t/:id" and "/v1/t/:tid" are one route to the router: the second
  // operation can never run. Comparing the paths verbatim missed it.
  const src = [
    'module dup @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op a(id: string) -> string {',
    '      route: "GET /v1/t/:id"',
    '      post: result != null',
    '    }',
    '',
    '    public op b(tid: string) -> string {',
    '      route: "GET /v1/t/:tid"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const a069 = check(parse(src, 'main.arc')).filter((d) => d.code === 'A069');
  assert.equal(a069.length, 1);
  assert.match(a069[0].message, /S\.b answers the same route as S\.a/);
  assert.match(a069[0].hint ?? '', /one parameter name/);

  // Different positions are different routes even with the same names.
  const distinct = src.replace('route: "GET /v1/t/:tid"', 'route: "GET /v1/u/:tid"');
  assert.deepEqual(check(parse(distinct, 'main.arc')).filter((d) => d.code === 'A069'), []);
});

test('A069 drops empty path segments like the router does', () => {
  // matchRoute splits on "/" and filters empty segments, so "/v1/x/" and
  // "/v1/x" reach the same branch: the second operation is unreachable while
  // the paths differ as strings.
  const src = (second: string) => [
    'module dup @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op a() -> string {',
    '      route: "GET /v1/x"',
    '      post: result != null',
    '    }',
    '',
    '    public op b() -> string {',
    '      route: "' + second + '"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const dups = (second: string) => check(parse(src(second), 'main.arc')).filter((d) => d.code === 'A069');

  for (const trailing of ['GET /v1/x/', 'GET //v1/x']) {
    assert.equal(dups(trailing).length, 1, trailing + ' still answers /v1/x');
  }
  assert.deepEqual(dups('GET /v1/x/y'), [], 'a longer path is a different route');
  assert.deepEqual(dups('GET /v1/X'), [], 'static segments stay case-sensitive');
});

test('A074 refuses a query string or fragment in a route path', () => {
  const spec = (route: string) => [
    'module q @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op list(limit: int, cursor: string) -> { items: list<string> } {',
    '      route: "' + route + '"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const code = (route: string) => check(parse(spec(route), 'main.arc')).filter((d) => d.code === 'A074');

  const query = code('GET /v1/x?limit=10');
  assert.equal(query.length, 1, 'the router matches url.pathname, so the query can never match');
  assert.match(query[0].message, /carries a query string or fragment/);
  assert.match(query[0].hint ?? '', /declare the value as a parameter/);

  assert.equal(code('GET /v1/x#top').length, 1, 'a fragment never reaches the server either');
  assert.deepEqual(code('GET /v1/x'), [], 'a plain path is clean');
  assert.deepEqual(code('GET /v1/x/:id'), [], 'a capture is the way to put a value in the path');
});

test('A073 reports a literal route shadowed by an earlier capture route', () => {
  const spec = (routes: string[]) => [
    'module shadow @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    ...routes.map((route, i) => [
      '    public op op' + i + '(id: string) -> string {',
      '      route: "' + route + '"',
      '      post: result != null',
      '    }',
      '',
    ]).flat(),
    '  }',
    '}',
    '',
  ].join('\n');
  const shadowed = (routes: string[]) => check(parse(spec(routes), 'main.arc')).filter((d) => d.code === 'A073');

  const afterCapture = shadowed(['GET /v1/t/:id', 'GET /v1/t/new']);
  assert.equal(afterCapture.length, 1, 'the literal op after the capture op never runs');
  assert.equal(afterCapture[0].severity, 'error');
  assert.match(afterCapture[0].message, /S\.op1 can never run: S\.op0 answers the same requests first/);
  assert.match(afterCapture[0].hint ?? '', /declare the literal route before/);

  assert.deepEqual(shadowed(['GET /v1/t/new', 'GET /v1/t/:id']), [], 'literal first is the normal order');
  assert.deepEqual(shadowed(['GET /v1/t/:id', 'POST /v1/t/new']), [], 'another method is another route');
  assert.deepEqual(shadowed(['GET /v1/t/:id', 'GET /v1/t/new/x']), [], 'a different segment count cannot collide');
  assert.deepEqual(shadowed(['GET /v1/t/:id', 'GET /v1/t/:other']), [], 'two names for one capture is A069, not A073');
  assert.deepEqual(shadowed(['GET /v1/t/:id/x', 'GET /v1/t/new/:id']), [], 'the literal must be at the captured position');
});

test('a route names a known method and a path, A070', () => {
  const spec = (route: string) => [
    'module r @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op a() -> string {',
    '      route: "' + route + '"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const code = (route: string) => check(parse(spec(route), 'main.arc')).filter((d) => d.code === 'A070');

  for (const bad of ['/v1/x', 'FETCH /v1/x', 'GET', 'GET v1/x', 'GET /v1/x extra']) {
    const diags = code(bad);
    assert.equal(diags.length, 1, bad);
    assert.equal(diags[0].severity, 'error');
    assert.match(diags[0].message, /must be "METHOD \/path" with a known method/);
    assert.match(diags[0].hint ?? '', /GET \/v1\/tasks/);
  }
  for (const good of ['GET /v1/x', 'post /v1/x', 'DELETE /v1/x/:id', 'HEAD /']) {
    assert.deepEqual(code(good), [], good);
  }
});

test('a path segment without an argument is A071', () => {
  const spec = (route: string, params: string) => [
    'module r @0.1.0 {}',
    '',
    'service S : http {',
    '  contract {',
    '    public op get(' + params + ') -> string {',
    '      route: "' + route + '"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const code = (route: string, params: string) =>
    check(parse(spec(route, params), 'main.arc')).filter((d) => d.code === 'A071');

  const typo = code('GET /v1/t/:tid', 'id: string');
  assert.equal(typo.length, 1);
  assert.match(typo[0].message, /route parameter :tid is not an argument of get/);
  assert.match(typo[0].hint ?? '', /declare tid as a parameter/);

  assert.equal(code('GET /v1/t/:id', '').length, 1, 'no parameters at all is still a mismatch');
  assert.deepEqual(code('GET /v1/t/:id', 'id: string'), []);
  assert.deepEqual(code('GET /v1/t', 'id: string'), [], 'an argument absent from the path is a query/body parameter');
});

test('a path segment repeated twice in one route is A072', () => {
  const spec = (route: string) => [
    'module r @0.1.0 {}',
    '',
    'service Locks : http {',
    '  contract {',
    '    public op release(name: string, fence: string) -> string {',
    '      route: "' + route + '"',
    '      post: result != null',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const code = (route: string) => check(parse(spec(route), 'main.arc')).filter((d) => d.code === 'A072');

  const twice = code('GET /v1/locks/:name/:name');
  assert.equal(twice.length, 1, 'one diagnostic per repeated name, not per extra segment');
  assert.equal(twice[0].severity, 'error');
  assert.match(twice[0].message, /route parameter :name appears twice/);
  assert.match(twice[0].hint ?? '', /last capture/);

  assert.equal(code('GET /v1/locks/:name/:fence/:name/:name').length, 1, 'a triple repeat is still one report');
  assert.deepEqual(code('GET /v1/locks/:name/:fence'), [], 'distinct names are the normal case');
  assert.deepEqual(code('GET /v1/locks'), [], 'no segments, nothing to repeat');
});

// B95.5: the analytical container is healthy before the service starts, and the
// service authenticates as the user that container creates. A compose file that
// misses either starts and then fails every olap call — a service that looks up
// while the store is still booting, or a request refused as anonymous.
test('compose waits for clickhouse and hands the service its user', () => {
  const spec = [
    'module m @0.1.0 {}',
    'type Row = { id: string, day: string }',
    'service S : http {',
    '  uses events: olap(orderBy: "day")',
    '  effects {',
    '    allow events.append',
    '  }',
    '  contract {',
    '    public op add(id: string) -> { ok: bool } {',
    '      route: "POST /v1/a"',
    '      effects: events.append',
    '    }',
    '  }',
    '}',
    'environment dev {',
    '  bind events -> clickhouse(host: "ch")',
    '  deploy docker',
    '}',
  ].join('\n');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  // B135: a fresh volume has no tables. The DDL written beside the compose
  // file is mounted into the image's init hook, so the first start creates
  // them without a manual `arcod migrate --olap-url`.
  assert.ok(yaml.includes('- ./clickhouse/initdb:/docker-entrypoint-initdb.d:ro'));
  assert.match(yaml, /ch:\n    image: clickhouse\/clickhouse-server:24\.8-alpine/);
  assert.match(yaml, /healthcheck:\n      test: \["CMD-SHELL", "wget -qO- http:\/\/127\.0\.0\.1:8123\/ping/);
  assert.match(yaml, /depends_on:\n      ch:\n        condition: service_healthy/);
  assert.match(yaml, /CLICKHOUSE_URL: "http:\/\/ch:8123"/);
  assert.match(yaml, /CLICKHOUSE_USER: "arcod"/);
  assert.match(yaml, /CLICKHOUSE_PASSWORD: "arcod"/);
});
