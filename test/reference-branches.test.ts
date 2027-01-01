// Branches of reference mode that the CRUD happy path never reaches: the
// refusal reasons for malformed CRUD forms, optional returns answering null,
// page-shaped lists and the default consume error of a once() rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { referenceBodies } from '../src/reference.ts';
import { startService } from './harness.ts';

const HEAD = [
  'module refbr @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'type Task = { id: uuid, title: string, status: string }',
  'type Other = { title: string, status: string }',
  'type Total = { total: int }',
  'type Page = { items: list<Task>, next: string? }',
  'error NotFound',
  'error Gone',
  'service S : http {',
  '  uses store: kv',
  '  effects { allow store.insert, store.find, store.update, store.del, store.get, store.set, store.scan }',
];

function spec(contract: string, rules = ''): string {
  return [
    ...HEAD,
    '  contract {',
    contract,
    '  }',
    rules,
    '}',
    'environment dev { bind store -> redis(host: "kv", port: 6379) deploy docker }',
  ].join('\n');
}

function derived(contract: string, rules = '') {
  const mod = parse(spec(contract, rules), 'main.arc');
  return referenceBodies(mod, mod.services[0]!);
}

function gapOf(contract: string): string {
  const out = derived(contract);
  assert.equal(Object.keys(out.bodies).length, 0, contract);
  assert.equal(out.gaps.length, 1, contract);
  return out.gaps[0]!.reason;
}

test('a CRUD operation that cannot be derived is a named gap', () => {
  assert.equal(gapOf('public op create(title: string) -> Task { }'), 'the operation has no route');
  assert.equal(gapOf('public op create(id: uuid, title: string) -> Task { route: "POST /v1/tasks/:id" }'), 'create carries a path parameter');
  assert.equal(gapOf('public op read(id: uuid) -> string { route: "GET /v1/tasks/:id" errors: NotFound }'), 'read does not return a record or an optional record');
  assert.equal(gapOf('public op read(id: uuid) -> Task { route: "GET /v1/tasks" errors: NotFound }'), 'read needs exactly one path parameter (the id)');
  assert.equal(gapOf('public op update(id: uuid) -> Task { route: "PATCH /v1/tasks/:id" errors: NotFound }'), 'update has no fields to patch');
  assert.equal(gapOf('public op update(id: uuid, title: string) -> string { route: "PATCH /v1/tasks/:id" errors: NotFound }'), 'update does not return a record');
  assert.equal(gapOf('public op list() -> list<Task> { route: "GET /v1/tasks/:id" }'), 'list carries a path parameter');
  assert.equal(gapOf('public op list() -> Total { route: "GET /v1/tasks" }'), 'list does not return a list of records');
  assert.equal(gapOf('public op list() -> string { route: "GET /v1/tasks" }'), 'list does not return a list of records');
});

test('an optional return answers null instead of needing a declared NotFound', () => {
  const out = derived('public op read(id: uuid) -> Task? { route: "GET /v1/tasks/:id" }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.read!, /io\.fetch\("Task", id\)/);
  assert.match(out.bodies.read!, /if \(record === null\) return \{ result: null \};/);
  assert.doesNotMatch(out.bodies.read!, /NotFound/);
});

test('read, update and delete with neither NotFound nor an optional result are gaps', () => {
  const reason = 'the contract names no error and no optional result for a missing record';
  assert.equal(gapOf('public op read(id: uuid) -> Task { route: "GET /v1/tasks/:id" }'), reason);
  assert.equal(gapOf('public op update(id: uuid, title: string) -> Task { route: "PATCH /v1/tasks/:id" }'), reason);
  assert.equal(gapOf('public op delete(id: uuid) -> Task { route: "DELETE /v1/tasks/:id" }'), reason);
});

test('a declared page type with items list<T> derives find and answers items/next', () => {
  const out = derived('public op list(status: string?) -> Page { route: "GET /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Task']);
  assert.match(out.bodies.list!, /io\.find\("Task"/);
  assert.match(out.bodies.list!, /return \{ result: \{ items, next: \(found && found.next\) \|\| null \} \};/);
});

test('an inline page return is accepted too', () => {
  const out = derived('public op list(status: string?) -> { items: list<Task>, next: string? } { route: "GET /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Task']);
  assert.match(out.bodies.list!, /return \{ result: \{ items, next: \(found && found.next\) \|\| null \} \};/);
});

test('a page list over the value store answers empty next', () => {
  const out = derived(
    'public op create(title: string) -> string { route: "POST /v1/notes" }\npublic op list(title: string?) -> { items: list<{ id: string, title: string }>, next: string? } { route: "GET /v1/notes" }',
  );
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, []);
  assert.match(out.bodies.list!, /io\.scan\(\)/);
  assert.match(out.bodies.list!, /return \{ result: \{ items: filtered, next: null \} \};/);
});

test('once without an else answers the default Gone', () => {
  const out = derived(
    'public op read(id: uuid) -> Task { route: "GET /v1/tasks/:id" errors: NotFound }',
    '  rules { invariant r: once(read, by: id) }',
  );
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.read!, /io\.remove\("Task", id\)/);
  assert.match(out.bodies.read!, /return \{ error: "Gone" \};/);
});

test('two records that both cover the parameters are ambiguous: no entity, value store', () => {
  const out = derived(
    'public op create(title: string, status: string) -> string { route: "POST /v1/tasks" }\npublic op read(id: uuid) -> Task { route: "GET /v1/tasks/:id" errors: NotFound }',
  );
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Task'], 'read still names its entity; create falls back to the value store');
  assert.match(out.bodies.create!, /io\.set\(id, record\)/);
});

test('a derived list without the optional filter lists every row; an optional read answers null', async () => {
  const contract = [
    '    public op create(title: string, status: string) -> Task { route: "POST /v1/tasks" }',
    '    public op read(id: uuid) -> Task? { route: "GET /v1/tasks/:id" }',
    '    public op list(title: string?) -> { items: list<Task>, next: string? } { route: "GET /v1/tasks" }',
  ].join('\n');
  const svc = await startService(spec(contract), { reference: true });
  try {
    const created = await fetch(svc.base + '/v1/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'alpha', status: 'open' }),
    });
    assert.equal(created.status, 201);
    const task = await created.json();

    const page = await (await fetch(svc.base + '/v1/tasks')).json();
    assert.equal(page.items.length, 1, 'omitted optional filter lists every row');
    assert.equal(page.items[0].title, 'alpha');
    assert.equal(page.next, null);

    const filtered = await (await fetch(svc.base + '/v1/tasks?title=beta')).json();
    assert.equal(filtered.items.length, 0, 'a supplied filter still applies');

    const found = await (await fetch(svc.base + '/v1/tasks/' + task.id)).json();
    assert.equal(found.title, 'alpha');

    const missing = await fetch(svc.base + '/v1/tasks/00000000-0000-0000-0000-000000000000');
    assert.equal(missing.status, 200);
    assert.equal(await missing.json(), null);
  } finally {
    await svc.stop();
  }
});


test('an inline record parameter still chooses the entity and stores the fields', () => {
  const out = derived('public op create(body: { title: string, status: string }) -> Task { route: "POST /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Task']);
  assert.match(out.bodies.create!, /io\.insert\("Task", record\)/);
});

test('a non-invariant rule before once() is skipped, not read as a consume rule', () => {
  const out = derived(
    'public op read(id: uuid) -> Task { route: "GET /v1/tasks/:id" errors: NotFound }',
    '  rules {\n    unique Task.title\n    invariant r: once(read, by: id)\n  }',
  );
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.read!, /io\.remove\("Task", id\)/);
});

test('read and list without a route are gaps; create keeps the first of two record params', () => {
  assert.equal(gapOf('public op read(id: uuid) -> Task { errors: NotFound }'), 'the operation has no route');
  assert.equal(gapOf('public op list() -> list<Task> { }'), 'the operation has no route');
  const out = derived('public op create(a: Task, b: Task) -> Task { route: "POST /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Task']);
  assert.match(out.bodies.create!, /const record = \{ \.\.\.input\.a, id: io\.new\(\) \};/);
});

test('create answers the stored id when the contract returns a scalar', () => {
  const out = derived('public op create(t: Task) -> string { route: "POST /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.create!, /io\.insert\("Task", record\)/);
  assert.match(out.bodies.create!, /return \{ result: stored\.id \};/);
});

test('a job in the contract is a gap of its own and leaves the create body alone', () => {
  const out = derived('public op create(title: string) -> string { route: "POST /v1/notes" }\njob tick() { every: 30s }');
  assert.equal(out.gaps.length, 1);
  assert.equal(out.gaps[0]!.reason, 'a job has no HTTP body to derive');
  // title is covered by both Task and Other, so create falls back to the value store.
  assert.match(out.bodies.create!, /io\.set\(id, record\)/);
  assert.match(out.bodies.create!, /return \{ result: id \};/);
});

test('a value-store create keeps the called id and answers id or record by the return type', () => {
  const idOnly = derived('public op create(id: uuid, total: int) -> string { route: "POST /v1/t" }');
  assert.deepEqual(idOnly.gaps, []);
  assert.deepEqual(idOnly.entities, []);
  assert.match(idOnly.bodies.create!, /const id = String\(input\.id\);/);
  assert.match(idOnly.bodies.create!, /await io\.set\(id, record\);/);
  assert.match(idOnly.bodies.create!, /return \{ result: id \};/);
  const asRecord = derived('public op create(id: uuid, total: int) -> { id: uuid, total: int } { route: "POST /v1/t" }');
  assert.deepEqual(asRecord.gaps, []);
  assert.match(asRecord.bodies.create!, /return \{ result: record \};/);
});

test('a create with an id parameter keeps it instead of minting a second one', () => {
  const out = derived('public op create(id: uuid, title: string) -> Task { route: "POST /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.create!, /const record = \{ id: input\.id, title: input\.title \};/);
  assert.doesNotMatch(out.bodies.create!, /io\.new\(\)/);
});

test('a list passes an optional limit through to the query', () => {
  const out = derived('public op list(status: string?, limit: int?) -> Page { route: "GET /v1/tasks" }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.list!, /limit: input\.limit/);
});


test('a field covered by exactly one record chooses it as the entity', () => {
  const out = derived('public op create(total: int) -> string { route: "POST /v1/t" }');
  assert.deepEqual(out.gaps, []);
  assert.deepEqual(out.entities, ['Total']);
  assert.match(out.bodies.create!, /io\.insert\("Total", record\)/);
});

test('a required list filter compares directly, in the entity and the value store', () => {
  const entity = derived('public op list(status: string) -> Page { route: "GET /v1/tasks" }');
  assert.deepEqual(entity.gaps, []);
  assert.match(entity.bodies.list!, /where: \{ status: input\.status \}, limit: null/);
  const value = derived('public op list(title: string) -> { items: list<{ id: string, title: string }>, next: string? } { route: "GET /v1/n" }');
  assert.deepEqual(value.gaps, []);
  assert.match(value.bodies.list!, /item\.title === input\.title/);
  assert.doesNotMatch(value.bodies.list!, /input\.title == null/);
});

test('a delete that returns the record answers it, not null', () => {
  const out = derived('public op delete(id: uuid) -> Task { route: "DELETE /v1/tasks/:id" errors: NotFound }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.delete!, /return \{ result: record \};/);
});


test('a delete that returns a scalar answers null', () => {
  const out = derived('public op delete(id: uuid) -> string { route: "DELETE /v1/tasks/:id" errors: NotFound }');
  assert.deepEqual(out.gaps, []);
  assert.match(out.bodies.delete!, /return \{ result: null \};/);
});
