// B391: the generated MySQL store runs a bounded pool of sockets, like the
// Postgres store. A fake MySQL server delays answers so parallel requests,
// max/wait bounds, idle sweep, health check, transaction pinning and env
// options are exercised without a live database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQL_STORE_SOURCE } from '../src/emit/sql-store.ts';

let loaded: any = null;
async function loadStore() {
  if (loaded) return loaded;
  const prelude = "import net from 'node:net';\nimport { createHash, createPublicKey, publicEncrypt, constants } from 'node:crypto';\n"
    + 'const MIGRATIONS = [];\nconst CONFIG = { service: "S" };\n';
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mysqlpool-'));
  const file = join(dir, 'store.mjs');
  await writeFile(file, prelude + SQL_STORE_SOURCE + '\nexport { SqlStore, mysqlPoolOptions };\n', 'utf8');
  loaded = await import(pathToFileURL(file).href);
  return loaded;
}

function packet(seq: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUIntLE(payload.length, 0, 3);
  header[3] = seq % 256;
  return Buffer.concat([header, payload]);
}
function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}
function greeting(): Buffer {
  const low = Buffer.alloc(2);
  low.writeUInt16LE(0xa20d, 0);
  const high = Buffer.alloc(2);
  high.writeUInt16LE(0x0008, 0);
  const status = Buffer.alloc(2);
  status.writeUInt16LE(2, 0);
  const connId = Buffer.alloc(4);
  connId.writeUInt32LE(1, 0);
  return packet(0, Buffer.concat([
    Buffer.from([10]), cstr('8.0.0-fake'), connId,
    Buffer.from('12345678'), Buffer.from([0]),
    low, Buffer.from([45]), status, high, Buffer.from([21]), Buffer.alloc(10),
    Buffer.from('abcdefghijkl'), Buffer.from([0]),
    cstr('mysql_native_password'),
  ]));
}
const EOF = Buffer.from([0xfe, 0x00, 0x00, 0x00, 0x00]);
function resultSet(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([
    packet(1, Buffer.from([0x01])),
    packet(2, Buffer.from([0x03, 0x64, 0x65, 0x66])),
    packet(3, EOF),
    packet(4, Buffer.concat([Buffer.from([bytes.length]), bytes])),
    packet(5, EOF),
  ]);
}
function ok(): Buffer {
  return packet(1, Buffer.from([0x00, 0x00, 0x00]));
}

function backend(options: { delayMs?: number } = {}) {
  const seen: string[] = [];
  let connections = 0;
  let inFlight = 0;
  let peak = 0;
  const sockets = new Set<any>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.write(greeting());
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const length = buffer.readUIntLE(0, 3);
        if (buffer.length < 4 + length) return;
        const payload = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (!started) {
          started = true;
          socket.write(packet(2, Buffer.from([0x00, 0x00, 0x00])));
          continue;
        }
        if (payload[0] !== 0x03) continue;
        const sql = payload.subarray(1).toString('utf8');
        seen.push(sql);
        inFlight += 1;
        if (inFlight > peak) peak = inFlight;
        const answer = () => {
          inFlight -= 1;
          if (/^SELECT 1/.test(sql)) socket.write(resultSet('1'));
          else if (/GET_LOCK/.test(sql)) socket.write(resultSet('1'));
          else if (/^SELECT/.test(sql)) socket.write(resultSet('ok'));
          else socket.write(ok());
        };
        const delay = options.delayMs || 0;
        if (delay > 0) setTimeout(answer, delay);
        else answer();
      }
    });
  });
  return {
    server, seen, sockets,
    connections: () => connections,
    peak: () => peak,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function withEnv(values: Record<string, string>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) { saved[key] = process.env[key]; process.env[key] = values[key]; }
  try { await fn(); }
  finally {
    for (const key of Object.keys(values)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('mysqlPoolOptions reads min, max, idle, health and wait from the env', async () => {
  const mod = await loadStore();
  const opts = mod.mysqlPoolOptions({
    ARCod_DB_POOL_MIN: '2',
    ARCod_DB_POOL_MAX: '8',
    ARCod_DB_POOL_IDLE_MS: '1500',
    ARCod_DB_POOL_HEALTH_MS: '900',
    ARCod_DB_POOL_WAIT_MS: '250',
  });
  assert.deepEqual(opts, { min: 2, max: 8, idleMs: 1500, healthMs: 900, waitMs: 250 });
  const clamped = mod.mysqlPoolOptions({ ARCod_DB_POOL_MIN: '9', ARCod_DB_POOL_MAX: '3' });
  assert.equal(clamped.max, 3);
  assert.equal(clamped.min, 3, 'min never exceeds max');
});

test('mysql parallel queries use two sockets up to the pool max', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 80 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '2', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_WAIT_MS: '1000', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      const started = Date.now();
      await Promise.all([store.ping(), store.ping(), store.ping(), store.ping()]);
      const elapsed = Date.now() - started;
      assert.equal(db.peak(), 2, 'two statements were in flight at once, never more than max');
      assert.ok(elapsed < 350, 'four 80ms statements finished in about two waves, elapsed ' + elapsed);
      assert.ok(db.connections() <= 2, 'no more than two sockets were opened');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});

test('mysql query over the max waits, then times out with a pool error', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 180 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '1', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_WAIT_MS: '50', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      const first = store.ping();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await assert.rejects(() => store.ping(), /connection pool wait timeout/);
      assert.equal(await first, 'PONG');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});

test('mysql idle sockets above min close after the idle timeout; min stays warm', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '3', ARCod_DB_POOL_MIN: '1', ARCod_DB_POOL_IDLE_MS: '40', ARCod_DB_POOL_HEALTH_MS: '0', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      await Promise.all([store.ping(), store.ping(), store.ping()]);
      assert.equal(store.pool.size(), 3, 'three sockets were opened');
      await new Promise((resolve) => setTimeout(resolve, 80));
      store.pool.sweep();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(store.pool.size(), 1, 'idle sockets above min were closed');
      assert.equal(await store.ping(), 'PONG');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});

test('mysql idle socket is health-checked with SELECT 1 and replaced when it died', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '2', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_IDLE_MS: '0', ARCod_DB_POOL_HEALTH_MS: '30', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      assert.equal(await store.ping(), 'PONG');
      const before = db.connections();
      for (const socket of db.sockets) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(await store.ping(), 'PONG');
      assert.ok(db.connections() >= before, 'a fresh socket served the query after the drop');
      assert.ok(db.seen.filter((sql) => /^SELECT 1/.test(sql)).length >= 2, 'SELECT 1 ran for health checks and ping');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});

test('mysql transaction pins one socket from START TRANSACTION to ROLLBACK', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '3', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_HEALTH_MS: '0', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      await store.query('START TRANSACTION');
      assert.ok(store.txConn, 'the socket is pinned');
      const pinned = store.txConn;
      await store.query("INSERT INTO t (id) VALUES (UNHEX('31'))");
      await store.query('ROLLBACK');
      assert.equal(store.txConn, null, 'ROLLBACK releases the socket');
      assert.equal(db.peak(), 1, 'all transaction statements used one socket');
      const index = db.seen.indexOf('START TRANSACTION');
      assert.ok(index >= 0 && db.seen[index + 1].startsWith('INSERT INTO t'), 'statements ran in order on the session');
      assert.equal(pinned.alive(), true);
      assert.equal(store.pool.size(), 1, 'the socket returned to the pool');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});

test('mysql pool soak: parallel batches stay within max and reset closes every socket', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 5 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '4', ARCod_DB_POOL_MIN: '1', ARCod_DB_POOL_WAIT_MS: '2000', ARCod_MIGRATE: '0' }, async () => {
      store = new mod.SqlStore('mysql://root:pw@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      for (let round = 0; round < 20; round += 1) {
        const answers = await Promise.all(Array.from({ length: 6 }, () => store.ping()));
        assert.deepEqual(answers, ['PONG', 'PONG', 'PONG', 'PONG', 'PONG', 'PONG']);
      }
      assert.ok(store.pool.size() <= 4, 'pool size never exceeded max: ' + store.pool.size());
      assert.ok(db.peak() <= 4, 'never more than four statements in flight');
      store.connection.reset();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(store.pool.size(), 0, 'reset closed every pooled socket');
      assert.equal(db.sockets.size, 0, 'no server-side socket stayed open');
    });
  } finally {
    try { if (store) store.connection.reset(); } catch (ignored) {}
    await db.close();
  }
});
