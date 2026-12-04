// B215: the live half of the transaction contract. B206 proved BEGIN/COMMIT/
// ROLLBACK against the memory driver, which is a snapshot in one process; a
// real server is the only place where a second connection, a real unique index
// and a real outbox can disagree. The test is skipped unless ARCOD_LIVE_DB
// points at a running Postgres or MySQL (CI job `live-db` supplies one), so a
// developer machine without a database still gets a green run.
//
// What the three cases pin down:
//   1. a body that inserts two rows and fails on the second answers the
//      declared Conflict and leaves neither row behind — the first insert is
//      rolled back by the server, not by the memory driver;
//   2. the committed pair is visible through both rows at once — a reader never
//      sees half of a transaction;
//   3. the event published inside the transaction is rolled back with it, and
//      the one published by a committed body is delivered — the outbox row is
//      part of the same transaction, not a second write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startService } from './harness.ts';

const LIVE_DB = process.env.ARCOD_LIVE_DB ?? '';

// The generated store speaks one dialect and refuses a DATABASE_URL with the
// other scheme, so the spec's environment has to match the URL the caller gave.
function dialectOf(url: string): 'postgres' | 'mysql' {
  const scheme = url.slice(0, url.indexOf(':'));
  if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres';
  if (scheme === 'mysql') return 'mysql';
  throw new Error('ARCOD_LIVE_DB must start with postgres:// or mysql://, got: ' + scheme);
}

export function liveSpec(dialect: 'postgres' | 'mysql'): string {
  return [
    'module tx @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'use capability arcod.std.ids @1',
    'use capability arcod.std.queue @1',
    'type EntryId = uuid',
    'type Entry = { id: EntryId, slot: int }',
    'type Seen = { id: uuid, entry: uuid }',
    'error Conflict',
    'error NotFound',
    'service Ledger : http {',
    '  uses store: sql',
    '  uses uuid: ids',
    '  uses events: queue',
    '  effects { allow store.insert, store.fetch, store.find, uuid.new, events.publish }',
    '  rules { unique Entry.id }',
    '  contract {',
    '    transactional op pair(a: EntryId, b: EntryId) -> Entry {',
    '      route: "POST /v1/entries"',
    '      effects: store.insert, uuid.new, events.publish',
    '      errors: Conflict',
    '      on error Conflict: result == null',
    '    }',
    '    public op entry(id: EntryId) -> Entry {',
    '      route: "GET /v1/entries/:id"',
    '      effects: store.fetch',
    '      errors: NotFound',
    '      on error NotFound: id != null',
    '    }',
    '    public op seen() -> { items: list<Seen>, next: string | null } {',
    '      route: "GET /v1/seen"',
    '      effects: store.find',
    '    }',
    '    job record(entry: uuid) {',
    '      on: events.entries',
    '    }',
    '  }',
    '}',
    'environment live {',
    '  bind store -> ' + dialect,
    '  bind uuid -> local',
    '  bind events -> redis',
    '  deploy docker',
    '}',
  ].join(String.fromCharCode(10));
}

export const txBodies = {
  // Two inserts in one transaction. The same id twice trips the unique rule on
  // the second statement; the server aborts the transaction, so the first row
  // and the outbox row must both disappear.
  pair: [
    'export async function pair(input, io) {',
    '  const a = String(input.a);',
    '  const b = String(input.b);',
    "  await io.insert('Entry', { id: a, slot: 1 });",
    "  await io.queuePublish('entries', { entry: a });",
    "  await io.insert('Entry', { id: b, slot: 2 });",
    '  return { result: { id: b, slot: 2 } };',
    '}',
  ].join(String.fromCharCode(10)),
  entry: [
    'export async function entry(input, io) {',
    "  const rec = await io.fetch('Entry', input.id);",
    "  if (!rec) return { error: 'NotFound' };",
    '  return { result: rec };',
    '}',
  ].join(String.fromCharCode(10)),
  seen: [
    'export async function seen(input, io) {',
    "  return { result: await io.find('Seen', {}) };",
    '}',
  ].join(String.fromCharCode(10)),
  // The job records that the event arrived; the entry id travels in the payload,
  // so the assertion can tell the rolled-back publish from the committed one.
  record: [
    'export async function record(input, io) {',
    "  await io.insert('Seen', { id: io.new(), entry: String(input.entry) });",
    '  return { result: null };',
    '}',
  ].join(String.fromCharCode(10)),
};

async function seenEntries(base: string): Promise<Array<{ id: string; entry: string }>> {
  const response = await fetch(base + '/v1/seen');
  assert.equal(response.status, 200);
  const body = (await response.json()) as { items?: Array<{ id: string; entry: string }> };
  return body.items ?? [];
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

test('a live transaction rolls back both rows and publishes nothing', { skip: LIVE_DB === '' ? 'ARCOD_LIVE_DB is not set' : false }, async () => {
  const dialect = dialectOf(LIVE_DB);
  // Migrations run at startup, so each URL needs a database of its own: the
  // memory driver forgets between tests, the server does not. The CI step
  // creates a fresh arcod_tx for this run.
  const service = await startService(liveSpec(dialect), {
    impl: txBodies,
    env: { SQL_DRIVER: dialect, DATABASE_URL: LIVE_DB },
  });
  try {
    // 1. The same id twice: the second insert violates the unique rule.
    const id = randomUUID();
    const failed = await fetch(service.base + '/v1/entries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: id, b: id }),
    });
    assert.equal(failed.status, 409, 'the server aborts the transaction with the declared Conflict');

    const first = await fetch(service.base + '/v1/entries/' + id);
    assert.equal(first.status, 404, 'the first insert was rolled back by the server');

    // 2. The outbox row was in that transaction too: waiting past a dispatcher
    // tick must still show no event.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await seenEntries(service.base), [], 'the event of a rolled-back body is not delivered');

    // 3. A committed pair is visible as a pair.
    const left = randomUUID();
    const right = randomUUID();
    const created = await fetch(service.base + '/v1/entries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: left, b: right }),
    });
    assert.equal(created.status, 201);
    const both = await Promise.all([
      fetch(service.base + '/v1/entries/' + left),
      fetch(service.base + '/v1/entries/' + right),
    ]);
    assert.deepEqual(both.map((item) => item.status), [200, 200], 'both rows of one commit are visible');

    // 4. The committed body's event is delivered once its transaction is on disk.
    await waitFor(async () => (await seenEntries(service.base)).length === 1, 5000, 'the committed event');
    const seen = await seenEntries(service.base);
    assert.equal(seen[0].entry, left, 'the delivered payload is the committed entry');
  } finally {
    await service.stop();
  }
});
