// B100.2b: a service with two sql aliases opens one client per alias and
// routes every entity call to the base its record is bound to (`store Doc ->
// archive`). The generated store is a proxy over those clients; an entity
// method whose table has no binding throws instead of silently using base one,
// while kv keys, the outbox and probes keep the first alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitService } from '../src/emit/service.ts';
import { parse } from '../src/parser.ts';

const HEAD = `module multi @0.1.0 {}

use capability arcod.std.sql @1

type Doc = { id: string, body: string }
type Note = { id: string, text: string }
`;

const TWO = HEAD + `
service Archive : http {
  uses main: sql
  uses archive: sql

  rules {
    store Doc -> main
    store Note -> archive
  }

  effects {
    allow main.find, archive.find
  }

  contract {
    public op read(id: string) -> Doc {
      route: "GET /v1/docs/:id"
      effects: main.find
    }
  }
}

environment dev {
  bind main -> mysql
  bind archive -> mysql
}
`;

const ONE = HEAD + `
service Single : http {
  uses main: sql

  effects {
    allow main.find
  }

  contract {
    public op read(id: string) -> Doc {
      route: "GET /v1/docs/:id"
      effects: main.find
    }
  }
}

environment dev {
  bind main -> mysql
}
`;

test('B100.2b: two sql aliases open two clients, each from its own variable', () => {
  const code = emitService(parse(TWO, 'main.arc'));
  assert.match(code, /const sqlStores = \{/);
  assert.match(code, /"main": spannedStore\([\s\S]*?DATABASE_URL_MAIN \|\| process\.env\.DATABASE_URL/);
  assert.match(code, /"archive": spannedStore\([\s\S]*?DATABASE_URL_ARCHIVE \|\| process\.env\.DATABASE_URL/);
  // One MemoryStore per alias too: a memory run is two separate bases.
  const memoryStores = code.match(/new MemoryStore\(\)/g) ?? [];
  assert.ok(memoryStores.length >= 2, 'each alias gets its own MemoryStore');
  assert.match(code, /const TABLE_STORE = \{"doc":"main","note":"archive"\};/);
  assert.match(code, /const store = routedSqlStore\(sqlStores, TABLE_STORE, "main"\);/);
});

test('B100.2b: a single sql alias keeps the old shape, no proxy', () => {
  const code = emitService(parse(ONE, 'main.arc'));
  assert.doesNotMatch(code, /routedSqlStore/);
  assert.doesNotMatch(code, /sqlStores/);
  assert.match(code, /const store = spannedStore\(process\.env\.SQL_DRIVER === 'memory'/);
});

// The proxy is generated text, so it is tested as text: extract the emitted
// function and run it over fake clients. This is the routing decision the
// service makes on every entity call.
function routed(code: string): { routedSqlStore: (stores: Record<string, any>, tableStore: Record<string, string>, fallback: string) => any } {
  const start = code.indexOf('const SQL_ENTITY_METHODS');
  const end = code.indexOf('const store = routedSqlStore');
  assert.ok(start >= 0 && end > start, 'the routing section is emitted');
  const factory = new Function(code.slice(start, end) + '\nreturn routedSqlStore;');
  return { routedSqlStore: factory() as any };
}

test('B100.2b: entity calls follow the table, kv and probes keep the first base', () => {
  const code = emitService(parse(TWO, 'main.arc'));
  const { routedSqlStore } = routed(code);
  const main = {
    entityFetch: (table: string) => 'main:' + table,
    get: (key: string) => 'main-kv:' + key,
    ping: () => 'main-ping',
  };
  const archive = {
    entityFetch: (table: string) => 'archive:' + table,
    get: (key: string) => 'archive-kv:' + key,
    ping: () => 'archive-ping',
  };
  const store = routedSqlStore({ main, archive }, { doc: 'main', note: 'archive' }, 'main');
  assert.equal(store.entityFetch('doc', [], '1'), 'main:doc');
  assert.equal(store.entityFetch('note', [], '1'), 'archive:note');
  assert.equal(store.get('msg:1'), 'main-kv:msg:1');
  assert.equal(store.ping(), 'main-ping');
});

test('B100.2b: an unbound table is refused, never sent to the first base', () => {
  const code = emitService(parse(TWO, 'main.arc'));
  const { routedSqlStore } = routed(code);
  const calls: string[] = [];
  const main = { entityInsert: (table: string) => { calls.push('main:' + table); return true; } };
  const archive = { entityInsert: (table: string) => { calls.push('archive:' + table); return true; } };
  const store = routedSqlStore({ main, archive }, { doc: 'main', note: 'archive' }, 'main');
  assert.throws(() => store.entityInsert('tag', [], {}, []), /no sql store for table tag/);
  assert.deepEqual(calls, [], 'nothing reached a base');
});

// B100.2c: the probe names every base. A single-store service keeps the old
// body (kv: up / sql: up); a two-store service reports `stores` and answers
// 503 when any of them is down, so one healthy base cannot stand in for two.
test('B100.2c: /healthz names each sql store, 503 when one is down', () => {
  const code = emitService(parse(TWO, 'main.arc'));
  const i = code.indexOf("if (url.pathname === '/healthz'");
  const block = code.slice(i, i + 1200);
  assert.match(block, /for \(const \[alias, client\] of Object\.entries\(sqlStores\)\)/);
  assert.match(block, /const health = \{ status: ok \? 'ok' : 'degraded', service: CONFIG\.service, stores \};/);
  assert.match(block, /send\(res, ok \? 200 : 503, JSON\.stringify\(health\)\);/);
  // The single-store body is unchanged: healthz-store.test.ts pins it live.
  const one = emitService(parse(ONE, 'main.arc'));
  const j = one.indexOf("if (url.pathname === '/healthz'");
  assert.match(one.slice(j, j + 900), /health\[CONFIG\.store\] = 'up';/);
});

// B100.2c: each base gets the tables of the records bound to it, not every
// table of the service. A plan applied to both bases would create doc in the
// archive database (and note in main) — the split is checked by migrationPlans.
import { migrationPlans } from '../src/migrate.ts';

test('B100.2c: one migration plan per sql alias, each with its own tables', () => {
  const plans = migrationPlans(parse(TWO, 'main.arc'), parse(TWO, 'main.arc').services[0]!);
  assert.deepEqual(plans.map((entry) => entry.alias), ['main', 'archive']);
  const up = (alias: string) => plans.find((entry) => entry.alias === alias)!.plan.migrations.map((m) => m.up).join('\n');
  assert.match(up('main'), /CREATE TABLE IF NOT EXISTS `doc`/);
  assert.doesNotMatch(up('main'), /CREATE TABLE IF NOT EXISTS `note`/);
  assert.match(up('archive'), /CREATE TABLE IF NOT EXISTS `note`/);
  assert.doesNotMatch(up('archive'), /CREATE TABLE IF NOT EXISTS `doc`/);
  // Every base still carries the kv blob: arcod_kv and the outbox live there.
  assert.match(up('main'), /arcod_kv/);
  assert.match(up('archive'), /arcod_kv/);
});

test('B100.2c: a single sql alias keeps the one unnamed plan', () => {
  const mod = parse(ONE, 'main.arc');
  const plans = migrationPlans(mod, mod.services[0]!);
  assert.equal(plans.length, 1);
  assert.equal(plans[0]!.alias, null);
  assert.match(plans[0]!.plan.migrations.map((m) => m.up).join('\n'), /CREATE TABLE IF NOT EXISTS `doc`/);
});

// Live proof of 2b+2c over the memory driver: each alias is its own base, so a
// row written through main's route is not visible through archive's, /healthz
// names both, and two MemoryStore instances are what makes that observable.
import { startService } from './harness.ts';

const LIVE = `module multi @0.1.0 {}

use capability arcod.std.sql @1
use capability arcod.std.ids @1

type Doc = { id: string, body: string }
type Note = { id: string, text: string }

service Archive : http {
  uses main: sql
  uses archive: sql
  uses uuid: ids

  rules {
    store Doc -> main
    store Note -> archive
  }

  effects {
    allow main.insert, main.find, archive.insert, archive.find, uuid.new
  }

  contract {
    public op createDoc(body: string) -> Doc {
      route: "POST /v1/docs"
      effects: main.insert
    }
    public op listDocs() -> { items: list<Doc> } {
      route: "GET /v1/docs"
      effects: main.find
    }
    public op createNote(text: string) -> Note {
      route: "POST /v1/notes"
      effects: archive.insert
    }
    public op listNotes() -> { items: list<Note> } {
      route: "GET /v1/notes"
      effects: archive.find
    }
  }
}

environment dev {
  bind main -> mysql
  bind archive -> mysql
}
`;

const BODIES: Record<string, string> = {
  createDoc: "export async function createDoc(input, io) { const doc = { id: io.new(), body: String(input.body || '') }; const stored = await io.insert('Doc', doc); return { result: stored }; }",
  listDocs: "export async function listDocs(input, io) { const page = await io.find('Doc', { where: {}, order: 'id asc', limit: 20 }); return { result: page }; }",
  createNote: "export async function createNote(input, io) { const note = { id: io.new(), text: String(input.text || '') }; const stored = await io.insert('Note', note); return { result: stored }; }",
  listNotes: "export async function listNotes(input, io) { const page = await io.find('Note', { where: {}, order: 'id asc', limit: 20 }); return { result: page }; }",
};

test('B100.2b/2c live: two sql bases, writes do not cross, healthz names both', async () => {
  const svc = await startService(LIVE, { impl: BODIES });
  try {
    const health = await fetch(svc.base + '/healthz', { signal: AbortSignal.timeout(1000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      status: 'ok',
      service: 'Archive',
      stores: { main: 'up', archive: 'up' },
    });

    const created = await fetch(svc.base + '/v1/docs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'hello' }),
    });
    assert.equal(created.status, 201);
    const doc = await created.json();
    assert.equal(doc.body, 'hello');

    // The row lives in main: the archive-side list must not see it.
    const notes = await (await fetch(svc.base + '/v1/notes')).json();
    assert.deepEqual(notes.items, []);
    const docs = await (await fetch(svc.base + '/v1/docs')).json();
    assert.deepEqual(docs.items.map((item: { body: string }) => item.body), ['hello']);
  } finally {
    await svc.stop();
  }
});

// B100.2c: the build writes each base's plan under migrations/<alias>/, and a
// table appears only in the base its record is bound to. `arcod migrate` uses
// the same plans, so the two artifacts cannot disagree.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';

test('B100.2c: a two-store build writes migrations/<alias>/ with its own tables', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-multi-'));
  const built = await buildExample(parse(TWO, 'main.arc'), dir);
  const mainDoc = await readFile(join(built.dir, 'migrations', 'main', '0002_doc.up.sql'), 'utf8');
  assert.match(mainDoc, /CREATE TABLE IF NOT EXISTS `doc`/);
  const archiveNote = await readFile(join(built.dir, 'migrations', 'archive', '0002_note.up.sql'), 'utf8');
  assert.match(archiveNote, /CREATE TABLE IF NOT EXISTS `note`/);
  // The wrong pairing does not exist on disk.
  await assert.rejects(readFile(join(built.dir, 'migrations', 'main', '0002_note.up.sql')));
  await assert.rejects(readFile(join(built.dir, 'migrations', 'archive', '0002_doc.up.sql')));
});

// B100.2c: the CLI answers the same split the build writes. --json for a
// two-store service is { service, bases: [{alias, migrations}] }; the old flat
// object is kept for one store (cli-json-paths.test.ts covers that shape).
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

test('B100.2c: arcod migrate --json answers one entry per base', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-migrate-'));
  await writeFile(join(dir, 'main.arc'), TWO);
  const child = spawnSync(process.execPath, ['bin/arcod.mjs', 'migrate', dir, '--json'], {
    cwd: new URL('..', import.meta.url).pathname,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const body = JSON.parse(child.stdout);
  assert.equal(body.service, 'Archive');
  assert.deepEqual(body.bases.map((entry: { alias: string }) => entry.alias), ['main', 'archive']);
  const up = (alias: string) => body.bases
    .find((entry: { alias: string }) => entry.alias === alias)
    .migrations.map((migration: { up: string }) => migration.up).join('\n');
  assert.match(up('main'), /CREATE TABLE IF NOT EXISTS `doc`/);
  assert.doesNotMatch(up('main'), /CREATE TABLE IF NOT EXISTS `note`/);
  assert.match(up('archive'), /CREATE TABLE IF NOT EXISTS `note`/);
});
