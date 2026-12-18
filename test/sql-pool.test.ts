// B391: the generated Postgres store runs a bounded pool of sockets. These
// tests drive PgStore against a fake backend that delays answers, so parallel
// requests, max/wait bounds, idle sweep, health check and env options are
// exercised without a live database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PG_STORE_SOURCE, PG_SQL_STORE_SOURCE } from '../src/emit/pg-store.ts';

let loaded: any = null;
async function loadStore() {
  if (loaded) return loaded;
  const stubs = [
    'class ArcodError extends Error { constructor(name) { super(name); this.name = name; } }',
    'const MIGRATIONS = [];',
    'function parseOrder(order) { return Array.isArray(order) ? order : []; }',
    'function encodeCursor() { return null; }',
    'function decodeCursor() { return { v: [false], id: "a" }; }',
    '',
  ].join('\n');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-sqlpool-'));
  const file = join(dir, 'store.mjs');
  await writeFile(file, stubs + PG_STORE_SOURCE + '\n' + PG_SQL_STORE_SOURCE + '\nexport { PgStore };\n', 'utf8');
  loaded = await import(pathToFileURL(file).href);
  return loaded;
}

function int32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value, 0);
  return b;
}
function cstr(value: string): Buffer {
  return Buffer.concat([Buffer.from(String(value), 'utf8'), Buffer.from([0])]);
}
function message(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([head, payload]);
}
function rowDescription(columns: string[]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)];
  parts[0].writeInt16BE(columns.length, 0);
  for (const name of columns) {
    parts.push(cstr(name), int32(0), Buffer.alloc(2), int32(0), Buffer.alloc(2), int32(0), Buffer.alloc(2), int32(0), Buffer.alloc(2));
  }
  return message('T', Buffer.concat(parts));
}
function dataRow(values: string[]): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)];
  parts[0].writeInt16BE(values.length, 0);
  for (const value of values) {
    const bytes = Buffer.from(value, 'utf8');
    parts.push(int32(bytes.length), bytes);
  }
  return message('D', Buffer.concat(parts));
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
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 5) {
        const tag = String.fromCharCode(buffer[0]);
        const typed = tag === 'p' || tag === 'Q' || tag === 'X';
        const length = buffer.readInt32BE(typed ? 1 : 0);
        const total = typed ? length + 1 : length;
        if (buffer.length < total) return;
        const packet = buffer.subarray(typed ? 5 : 4, total);
        buffer = buffer.subarray(total);
        if (!started) {
          started = true;
          socket.write(Buffer.concat([message('R', int32(0)), message('Z', Buffer.from('I'))]));
          continue;
        }
        if (tag !== 'Q') continue;
        const sql = packet.toString('utf8').replace(/\x00$/, '');
        seen.push(sql);
        inFlight += 1;
        if (inFlight > peak) peak = inFlight;
        const answer = () => {
          inFlight -= 1;
          if (/^SELECT 1/.test(sql)) {
            socket.write(Buffer.concat([rowDescription(['?column?']), dataRow(['1']), message('C', cstr('SELECT 1')), message('Z', Buffer.from('I'))]));
          } else {
            socket.write(Buffer.concat([message('C', cstr('OK')), message('Z', Buffer.from('I'))]));
          }
        };
        const delay = options.delayMs || 0;
        if (delay > 0) setTimeout(answer, delay);
        else answer();
      }
    });
  });
  return {
    server,
    seen,
    connections: () => connections,
    peak: () => peak,
    sockets,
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

test('pgPoolOptions reads min, max, idle, health and wait from the env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-poolopts-'));
  const file = join(dir, 'pg.mjs');
  await writeFile(file, PG_STORE_SOURCE, 'utf8');
  const mod = await import(pathToFileURL(file).href);
  const opts = mod.pgPoolOptions({
    ARCod_DB_POOL_MIN: '2',
    ARCod_DB_POOL_MAX: '8',
    ARCod_DB_POOL_IDLE_MS: '1500',
    ARCod_DB_POOL_HEALTH_MS: '900',
    ARCod_DB_POOL_WAIT_MS: '250',
  });
  assert.deepEqual(opts, { min: 2, max: 8, idleMs: 1500, healthMs: 900, waitMs: 250 });
  const clamped = mod.pgPoolOptions({ ARCod_DB_POOL_MIN: '9', ARCod_DB_POOL_MAX: '3' });
  assert.equal(clamped.max, 3);
  assert.equal(clamped.min, 3, 'min never exceeds max');
});

test('parallel queries use two sockets up to the pool max instead of queuing on one', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 80 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '2', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_WAIT_MS: '1000' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      const started = Date.now();
      await Promise.all([store.ping(), store.ping(), store.ping(), store.ping()]);
      const elapsed = Date.now() - started;
      assert.equal(db.peak(), 2, 'two statements were in flight at once, never more than max');
      assert.ok(elapsed < 300, 'four 80ms statements finished in about two waves, elapsed ' + elapsed);
      assert.ok(db.connections() <= 2, 'no more than two sockets were opened');
    });
  } finally {
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});

test('a query over the max waits, then times out with a clear pool error', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 180 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '1', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_WAIT_MS: '50' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      const first = store.ping();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await assert.rejects(() => store.ping(), /connection pool wait timeout/);
      assert.equal(await first, 'PONG');
    });
  } finally {
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});

test('idle sockets above min close after the idle timeout; min stays warm', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '3', ARCod_DB_POOL_MIN: '1', ARCod_DB_POOL_IDLE_MS: '40', ARCod_DB_POOL_HEALTH_MS: '0' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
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
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});

test('an idle socket is health-checked with SELECT 1 and replaced when it died', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '2', ARCod_DB_POOL_MIN: '0', ARCod_DB_POOL_IDLE_MS: '0', ARCod_DB_POOL_HEALTH_MS: '30' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      assert.equal(await store.ping(), 'PONG');
      const before = db.connections();
      // The server drops the idle socket; the health check notices on checkout
      // (or on the sweep) and the query runs on a fresh socket.
      for (const socket of db.sockets) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(await store.ping(), 'PONG');
      assert.ok(db.connections() >= before, 'a fresh socket served the query after the drop');
      assert.ok(db.seen.filter((sql) => /^SELECT 1/.test(sql)).length >= 2, 'SELECT 1 ran for health checks and ping');
    });
  } finally {
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});

test('pool soak: repeated parallel batches stay within max and close every socket on end', async () => {
  const mod = await loadStore();
  const db = backend({ delayMs: 5 });
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '4', ARCod_DB_POOL_MIN: '1', ARCod_DB_POOL_WAIT_MS: '2000' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      for (let round = 0; round < 20; round += 1) {
        const answers = await Promise.all(Array.from({ length: 6 }, () => store.ping()));
        assert.deepEqual(answers, ['PONG', 'PONG', 'PONG', 'PONG', 'PONG', 'PONG']);
      }
      assert.ok(db.peak() >= 2 && db.peak() <= 4, 'parallel batches used between 2 and 4 sockets, peak ' + db.peak());
      assert.ok(db.connections() <= 4, 'the pool never opened more than max sockets');
      assert.ok(store.pool.size() >= 1 && store.pool.size() <= 4, 'idle pool stays within min..max');
      await store.connection.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(store.pool.size(), 0, 'end() released every pooled socket');
      assert.equal(db.sockets.size, 0, 'the server saw every socket close');
    });
  } finally {
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});

test('a transaction pins one pooled socket through BEGIN, statements and COMMIT', async () => {
  const mod = await loadStore();
  const db = backend();
  await new Promise<void>((resolve) => db.server.listen(0, '127.0.0.1', resolve));
  const port = (db.server.address() as { port: number }).port;
  let store: any = null;
  try {
    await withEnv({ ARCod_DB_POOL_MAX: '3', ARCod_DB_POOL_MIN: '0' }, async () => {
      store = new mod.PgStore('postgres://arcod:arcod@127.0.0.1:' + port + '/arcod');
      await store.prepare();
      const connectionsBefore = db.connections();
      await store.begin();
      await store.set('k', 'v', 1000);
      await store.commit();
      assert.equal(db.connections(), connectionsBefore, 'the whole transaction reused the pooled socket');
      assert.deepEqual(db.seen.slice(-3).map((sql) => sql.split(' ')[0]), ['BEGIN', 'INSERT', 'COMMIT']);
      // After COMMIT the socket is back in the pool and serves ordinary work.
      assert.equal(await store.ping(), 'PONG');
      assert.equal(db.connections(), connectionsBefore);
    });
  } finally {
    try { if (store) await store.connection.end(); } catch (ignored) {}
    await db.close();
  }
});
