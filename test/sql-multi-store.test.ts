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
