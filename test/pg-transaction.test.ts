// B206 on the postgres path: the transaction is three statements on the one
// connection the store owns. There is no server on this host, so the test
// drives the generated store with a stub query and reads the SQL it sends —
// the wire itself is covered by pg-wire.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PG_SQL_STORE_SOURCE, PG_STORE_SOURCE } from '../src/emit/pg-store.ts';

const load = (): Record<string, any> =>
  new Function(
    PG_STORE_SOURCE.replace(/^import .*$/gm, '').replace(/^export /gm, '') + String.fromCharCode(10) + PG_SQL_STORE_SOURCE + String.fromCharCode(10) + 'return { PgStore };',
  )();

const stub = () => {
  const { PgStore } = load();
  const store = Object.create(PgStore.prototype);
  const seen: string[] = [];
  const fail: { on: string | null } = { on: null };
  store.query = async (sql: string) => {
    seen.push(sql);
    if (fail.on && sql.startsWith(fail.on)) throw new Error('connection gone');
    return { rows: [], affected: 0 };
  };
  return { store, seen, fail };
};

test('begin, commit and rollback are one statement each on the same store', async () => {
  const { store, seen } = stub();
  await store.begin();
  await store.commit();
  await store.begin();
  await store.rollback();
  assert.deepEqual(seen, ['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK'], 'the transaction is plain SQL, in order');
});

test('a rollback whose statement fails does not throw', async () => {
  const { store, seen, fail } = stub();
  await store.begin();
  fail.on = 'ROLLBACK';
  await store.rollback();
  assert.deepEqual(seen, ['BEGIN', 'ROLLBACK'], 'the store still tried to release the transaction');
});

test('a failing BEGIN reaches the caller, so the body never runs', async () => {
  const { store, fail } = stub();
  fail.on = 'BEGIN';
  await assert.rejects(() => store.begin(), /connection gone/);
});
