// The generated service has no dependencies: this is a minimal MySQL client
// speaking the text protocol over node:net. Values travel as hex literals, so
// nothing from a request is ever concatenated into SQL unescaped.
export const SQL_STORE_SOURCE = `// ---------- mysql ----------

// Connect, handshake and every query share one deadline (B99). A server that
// accepts the socket and then says nothing used to hold the request forever.
const SQL_TIMEOUT_MS = Number(process.env.ARCod_SQL_TIMEOUT_MS || process.env.ARCod_STORE_TIMEOUT_MS || 5000);

// B391: pool bounds, same env names as the Postgres pool so one deployment
// configuration works for either dialect. The ARCod_ spelling is historic and
// stays accepted next to the plain ARCOD_ one.
function mysqlPoolOptions(env) {
  const source = env || (typeof process !== 'undefined' && process.env ? process.env : {});
  const pick = (names, fallback) => {
    for (const name of names) {
      const raw = source[name];
      if (raw !== undefined && raw !== '') {
        const value = Number(raw);
        if (Number.isFinite(value) && value >= 0) return value;
      }
    }
    return fallback;
  };
  const max = Math.max(1, Math.floor(pick(['ARCod_DB_POOL_MAX', 'ARCOD_DB_POOL_MAX', 'ARCod_MYSQL_POOL_MAX'], 10)));
  const min = Math.min(max, Math.floor(pick(['ARCod_DB_POOL_MIN', 'ARCOD_DB_POOL_MIN', 'ARCod_MYSQL_POOL_MIN'], 1)));
  const idleMs = pick(['ARCod_DB_POOL_IDLE_MS', 'ARCOD_DB_POOL_IDLE_MS'], 30000);
  const healthMs = pick(['ARCod_DB_POOL_HEALTH_MS', 'ARCOD_DB_POOL_HEALTH_MS'], 30000);
  const waitMs = pick(['ARCod_DB_POOL_WAIT_MS', 'ARCOD_DB_POOL_WAIT_MS'], SQL_TIMEOUT_MS || 5000);
  return { min, max, idleMs, healthMs, waitMs };
}

const MIGRATIONS_TABLE = 'CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL, PRIMARY KEY (service, version)) ENGINE=InnoDB';

// B279: the ledger lives in one database, the changelog is written per service.
// Keyed by version alone, two services of one module both numbered their plan
// from 0001, and the second startup died on a checksum mismatch: 0002 was
// assignment in one and rotation in the other. The row carries the service
// now, so the same version number means different SQL in different services.
// A table written by an older build is upgraded in place: its rows keep the
// empty owner, and the first service whose checksum matches adopts them.
const MIGRATIONS_UPGRADE = "ALTER TABLE arcod_migrations ADD COLUMN service VARCHAR(64) NOT NULL DEFAULT '', DROP PRIMARY KEY, ADD PRIMARY KEY (service, version)";

// Applies the generated changelog deterministically. A fresh database ends in
// exactly the state the service expects; a re-run is a no-op; and a migration
// that was edited after it was applied refuses to start the service.
// B279: the ledger row names the service that owns the version. The store
// source is also loaded on its own in tests, where the service config does not
// exist, so the name is read lazily and an empty owner keeps that shape.
function migrationService() {
  return typeof CONFIG === 'undefined' ? '' : CONFIG.service;
}

// B390: a replica that starts during a rolling update must not run DDL while
// old replicas still serve traffic. ARCod_MIGRATE=0 turns the boot pass off;
// the operator applies the changelog with arcod migrate (or a Job) first.
function migrationsEnabled() {
  if (typeof CONFIG !== 'undefined' && CONFIG.migrateOnBoot === false) return false;
  if (typeof process === 'undefined' || !process.env) return true;
  const flag = String(process.env.ARCod_MIGRATE ?? process.env.ARCOD_MIGRATE ?? '').trim().toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off' && flag !== 'manual';
}

// B390: only-forward lets a new replica boot beside old ones when an applied
// migration's checksum changed; the default stays strict.
function migrationMode() {
  if (typeof process === 'undefined' || !process.env) return 'strict';
  const flag = String(process.env.ARCod_MIGRATE ?? process.env.ARCOD_MIGRATE ?? '').trim().toLowerCase();
  return flag === 'only-forward' ? 'only-forward' : 'strict';
}

async function applyMigrations(connection, service) {
  const owner = String(service || '');
  // Two services on one schema used to race the first CREATE TABLE and the
  // loser died on a duplicate table. GET_LOCK serializes the changelog on
  // the database itself; the second runner waits, then finds the version
  // already applied and does nothing.
  const held = await connection.run("SELECT GET_LOCK('arcod_migrations', 30) AS held");
  if (held.rows.length === 0 || utf8Of(held.rows[0][0]) !== '1') {
    throw new Error('arcod_migrations: another service holds the migration lock');
  }
  try {
    await connection.run(MIGRATIONS_TABLE);
    try {
      await connection.run(MIGRATIONS_UPGRADE);
    } catch (error) {
      // 1060 is "duplicate column": this table already carries the owner.
      if (!/1060|Duplicate column/i.test(String(error && error.message))) throw error;
    }
    for (const migration of MIGRATIONS) {
      const rows = (await connection.run(
        'SELECT service, checksum FROM arcod_migrations WHERE version = ' + literal(hexOf(migration.version))
      )).rows;
      const mine = rows.find((row) => utf8Of(row[0]) === owner);
      if (mine) {
        if (utf8Of(mine[1]) !== migration.checksum) {
          const report = 'migration ' + migration.version + ' (' + migration.name + ') was edited after it was applied on service ' + (owner || 'unknown') + ': checksum mismatch (applied ' + utf8Of(mine[1]) + ', current ' + migration.checksum + ')';
          if (migrationMode() === 'only-forward') {
            console.warn('arcod migrate (only-forward): ' + report + '; keeping the applied schema and moving forward');
            continue;
          }
          throw new Error(report + '; add an expand/contract migration instead of editing an applied file');
        }
        continue;
      }
      // A row from before the ledger carried its service: identical checksum
      // means the same SQL, so adopting it is exact. A different one is a real
      // collision of version numbers on this database.
      const legacy = rows.find((row) => utf8Of(row[0]) === '');
      if (legacy) {
        if (utf8Of(legacy[1]) !== migration.checksum) {
          throw new Error('migration ' + migration.version + ' (' + migration.name + ') collides with another service on this database: that version was applied with a different checksum');
        }
        await connection.run(
          'UPDATE arcod_migrations SET service = ' + literal(hexOf(owner)) + ' WHERE service = ' + literal(hexOf('')) + ' AND version = ' + literal(hexOf(migration.version))
        );
        continue;
      }
      // B279: the raw driver error reached 'docker compose logs' without naming
      // the migration or the service, so a failed boot read like a driver fault.
      // The reason now carries the plan: 'migration 0002 (assignment) failed on
      // service Assignment: Table assignment already exists'.
      try {
        await connection.run(migration.up);
      } catch (error) {
        throw new Error('migration ' + migration.version + ' (' + migration.name + ') failed on service ' + (owner || 'unknown') + ': ' + (error && error.message ? error.message : String(error)));
      }
      await connection.run(
        'INSERT INTO arcod_migrations (service, version, checksum, applied_at) VALUES (' + literal(hexOf(owner)) + ', ' + literal(hexOf(migration.version)) + ', ' + literal(hexOf(migration.checksum)) + ', ' + Date.now() + ')'
      );
      console.log('migration applied: ' + migration.version + ' ' + migration.name);
    }
  } finally {
    // A dead connection has already released its locks with the session.
    await connection.run("SELECT RELEASE_LOCK('arcod_migrations')").catch(() => {});
  }
}

const CLIENT_FLAGS = 0x00000001 | 0x00000004 | 0x00000008 | 0x00000200 | 0x00002000 | 0x00008000 | 0x00080000;

function hexOf(value) {
  return Buffer.from(String(value), 'utf8').toString('hex');
}

function literal(value) {
  return "UNHEX('" + value + "')";
}

// LIKE reads % and _ as wildcards and a backslash as its escape, so a search
// for "100%" matched every row that starts with "100" and a row whose text
// really holds a percent sign did not have to match. The needle is escaped
// with '!' -- the character the ESCAPE clause names -- so a pattern only ever
// means the text the caller asked for.
function likeNeedle(value) {
  let out = '';
  for (const ch of String(value)) {
    if (ch === '!' || ch === '%' || ch === '_') out += '!';
    out += ch;
  }
  return out;
}

// A geometry column holds text, so a spatial predicate converts both sides:
// mysql 8 knows ST_Contains/ST_Intersects and ST_GeomFromText, and a GeoJSON
// operand goes through ST_GeomFromGeoJSON. The SRID= prefix is a label the
// in-memory predicate ignores as well, so it is stripped, not compared: the
// same filter answers the same rows on kv and here.
function geometryOperand(value) {
  const text = String(value).trim();
  const srid = /^SRID\\s*=\\s*\\d+\\s*;/i.exec(text);
  const body = srid ? text.slice(srid[0].length).trim() : text;
  return body.charAt(0) === '{' ? 'ST_GeomFromGeoJSON(' + literal(hexOf(body)) + ')' : 'ST_GeomFromText(' + literal(hexOf(body)) + ')';
}

function geometryColumn(colSql) {
  return \"(CASE WHEN UPPER(LEFT(LTRIM(\" + colSql + \"), 4)) = 'SRID' AND LOCATE(';', \" + colSql + \") > 0 THEN ST_GeomFromText(SUBSTRING_INDEX(\" + colSql + \", ';', -1)) WHEN LEFT(LTRIM(\" + colSql + \"), 1) = '{' THEN ST_GeomFromGeoJSON(\" + colSql + \") ELSE ST_GeomFromText(\" + colSql + \") END)\";
}

// JSON columns reject a binary-charset string (mysql 3144). A hex literal with
// a utf8mb4 introducer is still byte-exact, but arrives as text.
function utf8Literal(value) {
  return '_utf8mb4 0x' + hexOf(value);
}

function utf8Of(cell) {
  return cell == null ? null : cell.toString('utf8');
}

// ---------- typed entity codec ----------
//
// Records live in real tables when the driver is sql. A value is written as a
// literal of its column type and read back through the same base type, so a
// field can never drift between schema and runtime.

function normalizeDateTime(value) {
  const text = String(value);
  if (!/(Z|[+-]\\d{2}:?\\d{2})$/.test(text)) return text.replace('T', ' ');
  const at = Date.parse(text.replace(/([+-]\\d{2})(\\d{2})$/, '$1:$2'));
  if (Number.isNaN(at)) return text.replace('T', ' ').replace(/Z$/, '');
  const iso = new Date(at).toISOString();
  const fraction = iso.slice(20, 23);
  return iso.slice(0, 19).replace('T', ' ') + (fraction === '000' ? '' : '.' + fraction);
}

function isoDateTime(value) {
  return String(value).replace(' ', 'T') + 'Z';
}

function sqlLiteral(base, value) {
  if (value === null || value === undefined) return 'NULL';
  if (base === 'bool' || base === 'boolean') return value ? '1' : '0';
  if (base === 'int' || base === 'float' || base === 'number' || base === 'decimal') {
    return typeof value === 'number' ? String(value) : literal(hexOf(String(value)));
  }
  if (base === 'datetime') return literal(hexOf(normalizeDateTime(value)));
  if (base === 'json' || base === 'list' || base === 'map') return utf8Literal(JSON.stringify(value));
  return literal(hexOf(String(value)));
}

function readCell(base, cell) {
  if (cell === null || cell === undefined) return null;
  const text = cell.toString('utf8');
  if (base === 'int' || base === 'float' || base === 'number' || base === 'decimal') {
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  if (base === 'bool' || base === 'boolean') return text === '1';
  if (base === 'datetime') return isoDateTime(text);
  if (base === 'json' || base === 'list' || base === 'map') {
    try { return JSON.parse(text); } catch (ignored) { return null; }
  }
  return text;
}

function rowToObject(columns, row) {
  const obj = {};
  for (let index = 0; index < columns.length; index += 1) {
    // defineProperty, not an index: a column named __proto__ would otherwise
    // set the prototype of the returned record and vanish from the object.
    Object.defineProperty(obj, columns[index].name, {
      value: readCell(columns[index].base, row[index]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

// Model identifiers are safe, but they can collide with MySQL reserved words
// (a record type named Order becomes table "order"). Quote every identifier;
// String.fromCharCode keeps the backtick out of the template literal source.
function q(name) {
  return String.fromCharCode(96) + String(name) + String.fromCharCode(96);
}


function xorBytes(left, right) {
  const out = Buffer.alloc(left.length);
  for (let index = 0; index < left.length; index += 1) {
    out[index] = left[index] ^ right[index % right.length];
  }
  return out;
}

function readLenencInt(buf, offset) {
  const first = buf[offset];
  if (first < 0xfb) return { value: first, next: offset + 1 };
  if (first === 0xfb) return { value: null, next: offset + 1 };
  if (first === 0xfc) return { value: buf.readUIntLE(offset + 1, 2), next: offset + 3 };
  if (first === 0xfd) return { value: buf.readUIntLE(offset + 1, 3), next: offset + 4 };
  return { value: Number(buf.readBigUInt64LE(offset + 1)), next: offset + 9 };
}

function readLenencBytes(buf, offset) {
  const first = buf[offset];
  if (first === 0xfb) return { value: null, next: offset + 1 };
  let length = first;
  let start = offset + 1;
  if (first === 0xfc) {
    length = buf.readUIntLE(offset + 1, 2);
    start = offset + 3;
  } else if (first === 0xfd) {
    length = buf.readUIntLE(offset + 1, 3);
    start = offset + 4;
  } else if (first === 0xfe) {
    length = Number(buf.readBigUInt64LE(offset + 1));
    start = offset + 9;
  }
  return { value: buf.subarray(start, start + length), next: start + length };
}

function mysqlError(packet) {
  const code = packet.readUInt16LE(1);
  const message = packet.subarray(3).toString('utf8').replace(/^#..../, '');
  return new Error('mysql ' + code + ': ' + message);
}

class MySqlConnection {
  constructor(url) {
    const parsed = new URL(url);
    this.host = parsed.hostname;
    this.port = Number(parsed.port || 3306);
    this.user = decodeURIComponent(parsed.username || 'root');
    this.password = decodeURIComponent(parsed.password || '');
    this.database = decodeURIComponent(parsed.pathname.replace(/^[/]/, '')) || 'arcod';
    this.buffer = Buffer.alloc(0);
    this.seq = 0;
    this.pending = null;
    this.connecting = null;
    this.ready = false;
    this.socket = null;
    this.salt = Buffer.alloc(0);
    this.plugin = 'mysql_native_password';
    // One socket carries one packet sequence at a time: a second statement
    // that starts while the first awaits its rows would overwrite the single
    // pending waiter and reset seq, and the callers would read each other's rows.
    this.queue = Promise.resolve();
  }

  reset() {
    if (this.pending && this.pending.timer) clearTimeout(this.pending.timer);
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch (ignored) {}
    }
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = null;
    this.connecting = null;
    this.ready = false;
  }

  pump() {
    while (this.pending && this.buffer.length >= 4) {
      const length = this.buffer.readUIntLE(0, 3);
      if (this.buffer.length < 4 + length) return;
      const packet = this.buffer.subarray(4, 4 + length);
      this.seq = this.buffer[3] + 1;
      this.buffer = this.buffer.subarray(4 + length);
      const waiter = this.pending;
      this.pending = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(packet);
    }
  }

  readPacket(label = 'mysql: query timeout') {
    return new Promise((resolve, reject) => {
      // One waiter, one deadline. On expiry the socket is dropped: a late reply
      // must never be read as the answer to the next statement.
      const pending = { resolve, reject, timer: null };
      if (SQL_TIMEOUT_MS > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending !== pending) return;
          this.pending = null;
          this.reset();
          reject(new Error(label));
        }, SQL_TIMEOUT_MS);
      }
      this.pending = pending;
      this.pump();
    });
  }

  writePacket(payload) {
    const header = Buffer.alloc(4);
    header.writeUIntLE(payload.length, 0, 3);
    header[3] = this.seq % 256;
    this.seq = (this.seq + 1) % 256;
    this.socket.write(Buffer.concat([header, payload]));
  }

  async ensure() {
    if (this.ready) return;
    if (!this.connecting) {
      this.connecting = this.handshake().then(() => {
        this.ready = true;
      }).catch((error) => {
        this.reset();
        throw error;
      });
    }
    await this.connecting;
    this.connecting = null;
  }

  async handshake() {
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setNoDelay(true);
      const connectTimer = SQL_TIMEOUT_MS > 0
        ? setTimeout(() => { socket.destroy(); reject(new Error('mysql: connect timeout')); }, SQL_TIMEOUT_MS)
        : null;
      socket.once('connect', () => { if (connectTimer) clearTimeout(connectTimer); resolve(); });
      socket.once('error', reject);
      socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.pump();
      });
      socket.on('close', () => {
        this.ready = false;
        this.connecting = null;
        if (this.pending) {
          const waiter = this.pending;
          this.pending = null;
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.reject(new Error('mysql connection closed'));
        }
      });
      socket.on('error', () => {});
    });

    const greeting = await this.readPacket('mysql: connect timeout');
    if (greeting[0] === 0xff) throw mysqlError(greeting);

    let offset = 1;
    offset = greeting.indexOf(0, offset) + 1;
    offset += 4;
    const salt1 = greeting.subarray(offset, offset + 8);
    offset += 8 + 1;
    const capsLow = greeting.readUInt16LE(offset);
    offset += 2 + 1 + 2;
    const capsHigh = greeting.readUInt16LE(offset);
    offset += 2;
    const caps = capsLow | (capsHigh << 16);
    const authLength = greeting[offset];
    offset += 1 + 10;
    const salt2Length = Math.max(13, authLength - 8);
    const salt2 = greeting.subarray(offset, offset + salt2Length - 1);
    offset += salt2Length;

    let plugin = 'mysql_native_password';
    if (caps & 0x00080000) {
      const end = greeting.indexOf(0, offset);
      plugin = greeting.subarray(offset, end < 0 ? greeting.length : end).toString('utf8') || plugin;
    }
    this.salt = Buffer.concat([salt1, salt2]);
    this.plugin = plugin;

    const auth = this.scramble(plugin);
    const header = Buffer.alloc(4 + 4 + 1 + 23);
    header.writeUInt32LE(CLIENT_FLAGS, 0);
    header.writeUInt32LE(0x01000000, 4);
    header[8] = 45;
    this.seq = 1;
    this.writePacket(Buffer.concat([
      header,
      Buffer.from(this.user, 'utf8'), Buffer.from([0]),
      Buffer.from([auth.length]), auth,
      Buffer.from(this.database, 'utf8'), Buffer.from([0]),
      Buffer.from(plugin, 'utf8'), Buffer.from([0]),
    ]));

    let reply = await this.readPacket('mysql: connect timeout');
    for (let step = 0; step < 4; step += 1) {
      if (reply[0] === 0x00 || reply[0] === 0xff) break;
      if (reply[0] === 0xfe) {
        const end = reply.indexOf(0, 1);
        const switched = reply.subarray(1, end < 0 ? reply.length : end).toString('utf8') || 'mysql_native_password';
        this.plugin = switched;
        this.salt = reply.subarray(end + 1, end + 1 + 20);
        this.writePacket(this.scramble(switched));
        reply = await this.readPacket('mysql: connect timeout');
        continue;
      }
      if (reply[0] === 0x01 && reply[1] === 0x03) {
        reply = await this.readPacket('mysql: connect timeout');
        continue;
      }
      if (reply[0] === 0x01 && reply[1] === 0x04) {
        this.writePacket(Buffer.from([0x02]));
        const key = await this.readPacket('mysql: connect timeout');
        const pem = key[0] === 0x01 ? key.subarray(1) : key;
        const publicKey = createPublicKey(pem.toString('utf8'));
        const secret = Buffer.from(this.password + String.fromCharCode(0), 'utf8');
        const encrypted = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING }, xorBytes(secret, this.salt));
        this.writePacket(encrypted);
        reply = await this.readPacket('mysql: connect timeout');
        continue;
      }
      throw new Error('mysql: unexpected auth packet ' + reply[0]);
    }
    if (reply[0] === 0xff) throw mysqlError(reply);
    if (reply[0] !== 0x00) throw new Error('mysql: authentication failed');
  }

  scramble(plugin) {
    const password = Buffer.from(this.password, 'utf8');
    if (password.length === 0) return Buffer.alloc(0);
    if (plugin === 'caching_sha2_password') {
      const stage1 = createHash('sha256').update(password).digest();
      const stage2 = createHash('sha256').update(stage1).digest();
      const stage3 = createHash('sha256').update(Buffer.concat([stage2, this.salt])).digest();
      return xorBytes(stage1, stage3);
    }
    const stage1 = createHash('sha1').update(password).digest();
    const stage2 = createHash('sha1').update(stage1).digest();
    const stage3 = createHash('sha1').update(Buffer.concat([this.salt, stage2])).digest();
    return xorBytes(stage1, stage3);
  }

  // Every statement takes the connection queue: concurrent io calls are
  // serialized on the wire and each one reads the result set of its own query.
  run(sql) {
    const next = this.queue.then(() => this.runSerial(sql));
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  alive() {
    return Boolean(this.ready && this.socket && !this.socket.destroyed);
  }

  end() {
    this.reset();
  }

  async runSerial(sql) {
    if (!this.socket) throw new Error('mysql: not connected');
    this.seq = 0;
    this.writePacket(Buffer.concat([Buffer.from([0x03]), Buffer.from(sql, 'utf8')]));
    const first = await this.readPacket();
    if (first[0] === 0xff) throw mysqlError(first);
    if (first[0] === 0x00) return { rows: [], affected: readLenencInt(first, 1).value || 0 };
    const count = readLenencInt(first, 0).value;
    for (let index = 0; index < count; index += 1) await this.readPacket();
    await this.readPacket();
    const rows = [];
    while (true) {
      const packet = await this.readPacket();
      if (packet[0] === 0xff) throw mysqlError(packet);
      if (packet[0] === 0xfe && packet.length < 9) break;
      const row = [];
      let at = 0;
      for (let index = 0; index < count; index += 1) {
        const cell = readLenencBytes(packet, at);
        at = cell.next;
        row.push(cell.value);
      }
      rows.push(row);
    }
    return { rows, affected: 0 };
  }
}

// B391: a bounded pool of MySqlConnection sockets. Requests run in parallel up
// to ARCod_DB_POOL_MAX; idle sockets are reused, health-checked with SELECT 1
// and closed after the idle timeout while ARCod_DB_POOL_MIN stay warm. A
// transaction pins one socket from START TRANSACTION to COMMIT/ROLLBACK and
// migrations take one socket for the whole pass (GET_LOCK is session-bound).
class MySqlPool {
  constructor(url, options) {
    this.url = url;
    this.options = Object.assign(mysqlPoolOptions(), options || {});
    this.idle = [];
    this.all = new Set();
    this.waiters = [];
    this.closed = false;
    this.sweeping = false;
    const idle = this.options.idleMs;
    const health = this.options.healthMs;
    const tick = idle > 0 && health > 0 ? Math.min(idle, health) : Math.max(idle, health);
    if (tick > 0) {
      this.timer = setInterval(() => this.sweep(), Math.max(100, Math.min(1000, Math.floor(tick / 2) || 1000)));
      if (this.timer.unref) this.timer.unref();
    } else {
      this.timer = null;
    }
  }

  size() { return this.all.size; }

  primary() { return this.all.values().next().value || null; }

  wake() {
    if (this.waiters.length === 0) return;
    const waiter = this.waiters.shift();
    clearTimeout(waiter.timer);
    waiter.resolve(null);
  }

  discard(connection) {
    if (!connection) return;
    this.all.delete(connection);
    const index = this.idle.findIndex((slot) => slot.conn === connection);
    if (index !== -1) this.idle.splice(index, 1);
    try { connection.reset(); } catch (ignored) {}
    connection.ready = false;
    this.wake();
  }

  async takeIdle() {
    while (this.idle.length > 0) {
      const slot = this.idle.pop();
      const connection = slot.conn;
      if (!connection.alive()) { this.all.delete(connection); this.wake(); continue; }
      if (this.options.healthMs > 0 && Date.now() - slot.since >= this.options.healthMs) {
        try {
          await connection.run('SELECT 1');
        } catch (ignored) {
          this.discard(connection);
          continue;
        }
      }
      return connection;
    }
    return null;
  }

  async acquire(timeoutMs) {
    if (this.closed) throw new Error('mysql: connection pool is closed');
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : (this.options.waitMs || 5000);
    const deadline = Date.now() + limit;
    while (true) {
      const idle = await this.takeIdle();
      if (idle) return idle;
      if (this.all.size < this.options.max) {
        const connection = new MySqlConnection(this.url);
        this.all.add(connection);
        try {
          await connection.ensure();
          return connection;
        } catch (error) {
          this.all.delete(connection);
          this.wake();
          throw error;
        }
      }
      const remain = deadline - Date.now();
      if (remain <= 0) throw new Error('mysql: connection pool wait timeout');
      const handed = await new Promise((resolve, reject) => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) this.waiters.splice(index, 1);
          reject(new Error('mysql: connection pool wait timeout'));
        }, remain);
        this.waiters.push(waiter);
      });
      if (handed && handed.alive()) return handed;
      if (handed) this.discard(handed);
    }
  }

  release(connection) {
    if (!connection) return;
    if (this.closed || !connection.alive()) { this.discard(connection); return; }
    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(connection);
      return;
    }
    this.idle.push({ conn: connection, since: Date.now() });
  }

  sweep() {
    if (this.closed || this.sweeping) return;
    this.sweeping = true;
    (async () => {
      try {
        const now = Date.now();
        while (this.idle.length > 0 && this.options.idleMs > 0 && this.all.size > this.options.min) {
          let oldest = 0;
          for (let i = 1; i < this.idle.length; i += 1) {
            if (this.idle[i].since < this.idle[oldest].since) oldest = i;
          }
          const slot = this.idle[oldest];
          if (now - slot.since < this.options.idleMs) break;
          this.idle.splice(oldest, 1);
          this.all.delete(slot.conn);
          try { slot.conn.end(); } catch (ignored) {}
        }
        const stale = this.idle.filter((slot) => this.options.healthMs > 0 && now - slot.since >= this.options.healthMs);
        for (const slot of stale) {
          const index = this.idle.indexOf(slot);
          if (index === -1) continue;
          this.idle.splice(index, 1);
          try {
            await slot.conn.run('SELECT 1');
            if (this.closed) this.discard(slot.conn);
            else this.idle.push({ conn: slot.conn, since: Date.now() });
          } catch (ignored) {
            this.discard(slot.conn);
          }
        }
        while (!this.closed && this.all.size < this.options.min) {
          const connection = new MySqlConnection(this.url);
          this.all.add(connection);
          try { await connection.ensure(); }
          catch (ignored) { this.all.delete(connection); break; }
          this.idle.push({ conn: connection, since: Date.now() });
        }
      } finally {
        this.sweeping = false;
      }
    })();
  }

  reset() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const connections = Array.from(this.all);
    this.idle = [];
    this.all.clear();
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    for (const connection of connections) {
      try { connection.end(); } catch (ignored) {}
    }
  }

  async end() {
    this.closed = true;
    this.reset();
  }
}

class SqlStore {
  constructor(url) {
    this.url = url;
    this.connection = new MySqlConnection(url);
    this.pool = null;
    this.txConn = null;
    this.schema = null;
    // The live socket stays reachable as store.connection; reset closes the
    // pool sockets too, so a test that finishes does not leave an open handle.
    const store = this;
    const baseReset = this.connection.reset.bind(this.connection);
    this.baseReset = function () {
      baseReset();
      if (store.pool) store.pool.reset();
    };
    this.connection.reset = this.baseReset;
  }

  // Tests replace store.connection.run/ensure/reset with stubs; a store whose
  // connection was not touched talks to the pool.
  patched() {
    const c = this.connection;
    return c.run !== MySqlConnection.prototype.run ||
      c.ensure !== MySqlConnection.prototype.ensure ||
      c.reset !== this.baseReset;
  }

  ensurePool() {
    if (!this.pool) this.pool = new MySqlPool(this.url, mysqlPoolOptions());
    return this.pool;
  }

  async prepare() {
    if (this.schema) return this.schema;
    this.schema = (async () => {
      if (this.patched()) {
        let lastError = null;
        for (let attempt = 0; attempt < 10; attempt += 1) {
          try {
            await this.connection.ensure();
            if (migrationsEnabled()) await applyMigrations(this.connection, migrationService());
            return;
          } catch (error) {
            lastError = error;
            this.connection.reset();
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
        throw lastError;
      }
      const pool = this.ensurePool();
      let lastError = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        let connection = null;
        try {
          connection = await pool.acquire();
          // Migrations stay on one socket: GET_LOCK and the ledger belong to
          // that session, and the lock is released in its finally block.
          if (migrationsEnabled()) {
            const pinned = { run: (sql) => connection.run(sql) };
            await applyMigrations(pinned, migrationService());
          }
          pool.release(connection);
          return;
        } catch (error) {
          lastError = error;
          if (connection) pool.discard(connection);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
      throw lastError;
    })().catch((error) => {
      this.schema = null;
      throw error;
    });
    return this.schema;
  }

  async query(sql) {
    await this.prepare();
    if (this.patched()) return this.connection.run(sql);
    const pool = this.ensurePool();
    const verb = String(sql).trim().toUpperCase();
    const pinned = this.txConn;
    if (pinned) {
      // A transaction holds one socket from START TRANSACTION to COMMIT or
      // ROLLBACK, so every statement reaches the same backend.
      const result = await pinned.run(sql);
      if (verb === 'COMMIT' || verb === 'ROLLBACK') {
        this.txConn = null;
        if (pinned.alive()) pool.release(pinned);
        else pool.discard(pinned);
      }
      return result;
    }
    if (verb === 'START TRANSACTION' || verb === 'BEGIN') {
      const connection = await pool.acquire();
      try {
        const result = await connection.run(sql);
        this.txConn = connection;
        return result;
      } catch (error) {
        if (connection.alive()) pool.release(connection);
        else pool.discard(connection);
        throw error;
      }
    }
    const connection = await pool.acquire();
    try {
      return await connection.run(sql);
    } finally {
      if (connection.alive()) pool.release(connection);
      else pool.discard(connection);
    }
  }

  async set(key, value, ttlMs) {
    // B124: no declared ttl keeps the row. MAX_SAFE_INTEGER is the same
    // no-expiry stamp a unique claim writes, so every expires_at > now
    // filter keeps reading it as alive.
    const expiresAt = Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : 9007199254740991;
    await this.query(
      "INSERT INTO arcod_kv (k, v, expires_at) VALUES (" + literal(hexOf(key)) + ", " + literal(hexOf(value)) + ", " + expiresAt + ") " +
      "ON DUPLICATE KEY UPDATE v = VALUES(v), expires_at = VALUES(expires_at)"
    );
    return 'OK';
  }

  async get(key) {
    const found = await this.query(
      "SELECT v FROM arcod_kv WHERE k = " + literal(hexOf(key)) + " AND expires_at > " + Date.now() + " LIMIT 1"
    );
    if (found.rows.length === 0) return null;
    return utf8Of(found.rows[0][0]);
  }

  async del(key) {
    const result = await this.query("DELETE FROM arcod_kv WHERE k = " + literal(hexOf(key)));
    return result.affected;
  }

  // ---------- typed entity operations ----------

  async entityFetch(table, columns, id) {
    const names = columns.map((c) => q(c.name)).join(', ');
    const found = await this.query('SELECT ' + names + ' FROM ' + q(table) + ' WHERE ' + q('id') + ' = ' + literal(hexOf(String(id))) + ' LIMIT 1');
    if (found.rows.length === 0) return null;
    return rowToObject(columns, found.rows[0]);
  }

  async entityInsert(table, columns, record) {
    const names = columns.map((c) => q(c.name)).join(', ');
    // hasOwn first: a column named toString that the record omits would
    // otherwise bind the source text of Object.prototype.toString.
    const values = columns.map((c) => sqlLiteral(c.base, Object.hasOwn(record, c.name) ? record[c.name] : null)).join(', ');
    try {
      await this.query('INSERT INTO ' + q(table) + ' (' + names + ') VALUES (' + values + ')');
    } catch (error) {
      if (String(error && error.message).includes('mysql 1062')) throw new ArcodError('Conflict');
      throw error;
    }
  }

  async entityUpdate(table, columns, id, patch) {
    const current = await this.entityFetch(table, columns, id);
    if (current == null) throw new ArcodError('NotFound');
    const next = Object.assign({}, current, patch || {});
    const set = columns.map((c) => q(c.name) + ' = ' + sqlLiteral(c.base, Object.hasOwn(next, c.name) ? next[c.name] : null)).join(', ');
    try {
      await this.query('UPDATE ' + q(table) + ' SET ' + set + ' WHERE ' + q('id') + ' = ' + literal(hexOf(String(id))));
    } catch (error) {
      if (String(error && error.message).includes('mysql 1062')) throw new ArcodError('Conflict');
      throw error;
    }
    return next;
  }

  // B126: the step is one statement, so a writer that read the row earlier
  // cannot overwrite it. The row must exist and the column must be numeric.
  async entityIncr(table, columns, id, field, by) {
    const column = columns.find((c) => c.name === field);
    if (!column) throw new ArcodError('Invalid', { message: 'incr: unknown field ' + JSON.stringify(field) });
    if (!['int', 'float', 'number', 'decimal'].includes(column.base)) throw new ArcodError('Invalid', { message: 'incr: field ' + JSON.stringify(field) + ' is not numeric' });
    const step = Number(by);
    if (!Number.isFinite(step)) throw new ArcodError('Invalid', { message: 'incr: step must be a number' });
    const current = await this.entityFetch(table, columns, id);
    if (current == null) throw new ArcodError('NotFound');
    const before = current[field];
    if (before != null && !Number.isFinite(Number(before))) throw new ArcodError('Invalid', { message: 'incr: field ' + JSON.stringify(field) + ' is not numeric' });
    await this.query('UPDATE ' + q(table) + ' SET ' + q(field) + ' = COALESCE(' + q(field) + ', 0) + ' + String(step) + ' WHERE ' + q('id') + ' = ' + literal(hexOf(String(id))));
    const after = await this.entityFetch(table, columns, id);
    return after == null ? null : Number(after[field]);
  }

  // The affected-row count is the answer: io.remove reports whether a row was
  // actually deleted, so a missing id is false here instead of a silent
  // success the kv driver never gave.
  async entityRemove(table, columns, id) {
    const result = await this.query('DELETE FROM ' + q(table) + ' WHERE ' + q('id') + ' = ' + literal(hexOf(String(id))));
    return result.affected || 0;
  }

  // COUNT(*) with the same predicates find builds: the client asked for a
  // total, not a page, so nothing here reads rows or honours a limit.
  async entityCount(table, columns, query) {
    const opts = query || {};
    const where = [];
    for (const [field, cond] of Object.entries(opts.where || {})) {
      const col = columns.find((c) => c.name === field);
      if (!col) throw new ArcodError('Invalid', { message: 'where: unknown field "' + field + '"; declared: ' + columns.map((c) => c.name).join(', ') });
      where.push(...this.whereClauses(col, cond));
    }
    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
    const found = await this.query('SELECT COUNT(*) AS n FROM ' + q(table) + whereSql);
    const row = found.rows && found.rows[0];
    const value = row ? (Array.isArray(row) ? row[0] : row.n) : 0;
    return Number(value) || 0;
  }

  // SUM/AVG/MIN/MAX over one quoted column with the same predicates count
  // builds: one statement, no rows, so a report never walks the table. An
  // unknown op or a non-numeric cell is Invalid, never a quiet undefined.
  async entityAggregate(table, columns, query) {
    const opts = query || {};
    const field = String(opts.field || '');
    const op = String(opts.op || '');
    const fn = { sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' }[op];
    if (!fn) throw new ArcodError('Invalid', { message: 'aggregate: unknown op \"' + op + '\"; use sum, avg, min or max' });
    const col = columns.find((c) => c.name === field);
    if (!col) throw new ArcodError('Invalid', { message: 'aggregate: unknown field \"' + field + '\"' });
    if (!['int', 'float', 'number', 'decimal'].includes(col.base)) {
      throw new ArcodError('Invalid', { message: 'aggregate: field ' + JSON.stringify(field) + ' is not numeric' });
    }
    const where = [];
    for (const [name, cond] of Object.entries(opts.where || {})) {
      const target = columns.find((c) => c.name === name);
      if (!target) throw new ArcodError('Invalid', { message: 'where: unknown field "' + name + '"; declared: ' + columns.map((c) => c.name).join(', ') });
      where.push(...this.whereClauses(target, cond));
    }
    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
    const found = await this.query('SELECT ' + fn + '(' + q(field) + ') AS v FROM ' + q(table) + whereSql);
    const row = found.rows && found.rows[0];
    const value = row ? (Array.isArray(row) ? row[0] : row.v) : null;
    if (value === null || value === undefined) return op === 'sum' ? 0 : null;
    const number = Number(value);
    if (!Number.isFinite(number)) throw new ArcodError('Invalid', { message: 'aggregate: field \"' + field + '\" is not numeric' });
    return number;
  }

  async entityFind(table, columns, query) {
    const opts = query || {};
    // B276: distance order is the pgvector operator (<=>); MySQL has no
    // vector type, so the option is refused by name instead of ignoring the
    // order and answering a silently unordered page.
    if (opts.near != null) {
      throw new ArcodError('Invalid', { message: 'near: MySQL has no distance order; bind postgres with pgvector to search by vector' });
    }
    const requested = Number(opts.limit);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(500, Math.floor(requested)) : 50;
    const order = parseOrder(opts.order);
    for (const rule of order) {
      if (!columns.some((c) => c.name === rule.field)) {
        throw new ArcodError('Invalid', { message: 'order: unknown field "' + rule.field + '"; declared: ' + columns.map((c) => c.name).join(', ') });
      }
    }

    const where = [];
    for (const [field, cond] of Object.entries(opts.where || {})) {
      const col = columns.find((c) => c.name === field);
      if (!col) throw new ArcodError('Invalid', { message: 'where: unknown field "' + field + '"; declared: ' + columns.map((c) => c.name).join(', ') });
      where.push(...this.whereClauses(col, cond));
    }

    const at = opts.cursor ? decodeCursor(opts.cursor) : null;
    // A cursor from another order (or a corrupt one) used to vanish as if it
    // were no cursor at all: the query answered page one again and a client
    // that follows next looped forever. The shape is checked, not assumed.
    if (opts.cursor && (!at || !Array.isArray(at.v) || at.v.length !== order.length)) {
      throw new ArcodError('Invalid', {
      message: 'cursor: not a page of this order (expected ' + order.length + ' sort value' + (order.length === 1 ? '' : 's') + '); ask for the first page with this order',
      });
    }
    if (at) {
      // The values were spelled by the store that minted the cursor; comparing
      // another store's spelling would answer a silently wrong page.
      if (at.s && at.s !== 'mysql') {
        throw new ArcodError('Invalid', { message: 'cursor: issued by the ' + at.s + ' store; ask for the first page here' });
      }
      where.push(this.keysetClause(columns, order, at.v, at.id));
    }

    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
    // NULL is a rank, not a value. Postgres sorts ASC with NULL last and
    // DESC with NULL first by default and kv follows the same comparator;
    // MySQL is the odd one and puts NULL first on ASC. Spelling the rank
    // before the value makes one order on every store, and keysetClause
    // names that rank so a page boundary can hand over the null tail.
    const orderSql = order
      .map((r) => '(' + q(r.field) + ' IS NULL) ' + (r.dir < 0 ? 'DESC' : 'ASC')
        + ', ' + q(r.field) + ' ' + (r.dir < 0 ? 'DESC' : 'ASC'))
      .join(', ') + ', ' + q('id') + ' ASC';
    const names = columns.map((c) => q(c.name)).join(', ');

    const found = await this.query('SELECT ' + names + ' FROM ' + q(table) + whereSql + ' ORDER BY ' + orderSql + ' LIMIT ' + (limit + 1));
    const items = found.rows.map((row) => rowToObject(columns, row));
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;

    let next = null;
    if (hasMore && page.length > 0) {
      const tail = page[page.length - 1];
      next = encodeCursor(order.map((r) => (tail[r.field] == null ? null : tail[r.field])), tail.id, 'mysql');
    }
    return { items: page, next };
  }

  whereClauses(col, cond) {
    const clauses = [];
    const ops = (typeof cond === 'object' && cond !== null && !Array.isArray(cond)) ? cond : { eq: cond };
    for (const [op, value] of Object.entries(ops)) {
      const colSql = q(col.name);
      if (!['eq', 'ne', 'in', 'contains', 'intersects', 'gt', 'gte', 'lt', 'lte'].includes(op)) {
        throw new ArcodError('Invalid', { message: 'unknown where operator "' + op + '"' });
      }
      if (col.base === 'geometry') {
        if (op === 'contains' || op === 'intersects') {
          if (value === null || value === undefined || typeof value === 'object') {
            throw new ArcodError('Invalid', { message: 'where \"' + op + '\" on \"' + col.name + '\" needs a geometry as text' });
          }
          clauses.push((op === 'contains' ? 'ST_Contains(' : 'ST_Intersects(') + geometryColumn(colSql) + ', ' + geometryOperand(value) + ')');
          continue;
        }
        if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
          throw new ArcodError('Invalid', { message: 'where \"' + op + '\" on \"' + col.name + '\" has no order: a geometry is a shape; use eq/ne/in or contains/intersects' });
        }
      }
      // CAST a moment to text and every store spells it its own way: MySQL
      // writes "2026-01-01 00:00:00.000", Postgres "2026-01-01 00:00:00" and
      // kv "2026-01-01T00:00:00Z", so the same contains found different rows.
      // A moment has an order; a range names the window without guessing a
      // spelling.
      if (op === 'contains' && col.base === 'datetime') {
        throw new ArcodError('Invalid', {
          message: 'where "contains" on "' + col.name + '" searches text, and a datetime is spelled differently by each store; use gt/gte/lt/lte',
        });
      }
      // A BLOB cast to text is the raw bytes here and a bytea escape on
      // Postgres, and DECIMAL(30,6) prints "1.500000" where kv holds 1.5:
      // there is no text form both stores share, so contains on bytes and on a
      // non-integer number is refused instead of matching one store's spelling.
      if (op === 'contains' && (col.base === 'bytes' || col.base === 'decimal' || col.base === 'float' || col.base === 'number')) {
        throw new ArcodError('Invalid', {
          message: col.base === 'bytes'
            ? 'where "contains" on "' + col.name + '" needs text, and a bytes field has none: kv holds the bytes, MySQL the raw BLOB and Postgres a bytea escape; compare bytes with eq/ne/in'
            : 'where "contains" on "' + col.name + '" searches text, and a ' + col.base + ' column has no stable text: each store picks its own scale and exponent; compare numbers with eq/ne/in or a range',
        });
      }
      // A non-list under "in" used to fall through the chain: the clause
      // vanished and the query returned the whole table. An empty list is a
      // real filter that matches nothing, not "IN ()" (a syntax error).
      if (value === null && op !== 'in') {
        throw new ArcodError('Invalid', { message: 'where "' + op + '" on "' + col.name + '" compares with null; a null never matches, use a concrete value' });
      }
      if (op === 'in') {
        if (!Array.isArray(value)) {
          throw new ArcodError('Invalid', {
            message: 'where "in" on "' + col.name + '" needs a list, got ' + (value === null ? 'null' : typeof value),
          });
        }
        if (value.length === 0) {
          clauses.push('1 = 0');
          continue;
        }
      }
      if (op === 'eq') clauses.push(colSql + ' = ' + sqlLiteral(col.base, value));
      else if (op === 'ne') clauses.push(colSql + ' <> ' + sqlLiteral(col.base, value));
      else if (op === 'in' && Array.isArray(value)) clauses.push(colSql + ' IN (' + value.map((v) => sqlLiteral(col.base, v)).join(', ') + ')');
      else if (op === 'gt') clauses.push(colSql + ' > ' + sqlLiteral(col.base, value));
      else if (op === 'gte') clauses.push(colSql + ' >= ' + sqlLiteral(col.base, value));
      else if (op === 'lt') clauses.push(colSql + ' < ' + sqlLiteral(col.base, value));
      else if (op === 'lte') clauses.push(colSql + ' <= ' + sqlLiteral(col.base, value));
      // LIKE needs text: an int/date column used to be cast by mysql and
      // rejected by the driver elsewhere. Cast on both sides of the dialect.
      else if (op === 'contains') clauses.push('CAST(' + colSql + ' AS CHAR) LIKE ' + literal(hexOf('%' + likeNeedle(value) + '%')) + " ESCAPE '!'");
    }
    return clauses;
  }

  keysetClause(columns, order, values, id) {
    const terms = [];
    const eqs = [];
    for (let index = 0; index < order.length; index += 1) {
      const col = columns.find((c) => c.name === order[index].field);
      // entityFind rejects an unknown order field before it builds a cursor,
      // so this is unreachable through the HTTP surface. Skipping the term
      // would be worse than a 500: values is built from the same order, and
      // a dropped term pages over rows the caller already saw.
      if (!col) throw new ArcodError('Invalid', { message: 'order: unknown field "' + order[index].field + '"' });
      const rule = order[index];
      const colSql = q(rule.field);
      const value = values[index];
      const literalValue = sqlLiteral(col.base, value);
      const prefix = eqs.length > 0 ? eqs.join(' AND ') + ' AND ' : '';
      // col > NULL is NULL and never true, so a boundary beside a NULL
      // dropped the whole null tail: the cursor carried it but no term
      // matched it. The rank decides instead. A null boundary on DESC
      // (NULL first) is followed by every non-null row; a non-null
      // boundary on ASC (NULL last) is followed by the null rows before
      // the larger values. Two null boundaries tie and id continues.
      if (value === null || value === undefined) {
        if (rule.dir < 0) terms.push(prefix + colSql + ' IS NOT NULL');
      } else if (rule.dir < 0) {
        terms.push(prefix + colSql + ' < ' + literalValue);
      } else {
        terms.push(prefix + '((' + colSql + ' IS NULL) OR ' + colSql + ' > ' + literalValue + ')');
      }
      eqs.push(colSql + ' <=> ' + literalValue);
    }
    terms.push((eqs.length > 0 ? eqs.join(' AND ') + ' AND ' : '') + q('id') + ' > ' + literal(hexOf(String(id))));
    return '(' + terms.join(' OR ') + ')';
  }


  // Claiming a unique value must not race: INSERT IGNORE reports zero affected
  // rows when the key already exists, and the primary key decides the winner.
  // B130: the claim expires with the record it guards. An expired claim row
  // is cleared first (INSERT IGNORE would otherwise keep it forever), then the
  // insert decides the winner; no ttl keeps the claim for good.
  async claim(key, ttlMs) {
    const expiresAt = Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : 9007199254740991;
    await this.query("DELETE FROM arcod_kv WHERE k = " + literal(hexOf(key)) + " AND expires_at <= " + Date.now());
    const result = await this.query(
      "INSERT IGNORE INTO arcod_kv (k, v, expires_at) VALUES (" + literal(hexOf(key)) + ", " + literal(hexOf('1')) + ", " + expiresAt + ")"
    );
    return result.affected === 1;
  }

  // updateWhere's lease. The row already exists when a writer dies, so the
  // insert first clears an expired lease: INSERT IGNORE would otherwise keep
  // the row forever and the record would never be writable again.
  async lock(key, token, ttlMs) {
    await this.query("DELETE FROM arcod_kv WHERE k = " + literal(hexOf(key)) + " AND expires_at <= " + Date.now());
    const result = await this.query(
      "INSERT IGNORE INTO arcod_kv (k, v, expires_at) VALUES (" + literal(hexOf(key)) + ", " + literal(hexOf(String(token))) + ", " + (Date.now() + Number(ttlMs || 0)) + ")"
    );
    return result.affected === 1;
  }

  async unlock(key, token) {
    const result = await this.query("DELETE FROM arcod_kv WHERE k = " + literal(hexOf(key)) + " AND v = " + literal(hexOf(String(token))));
    return result.affected > 0;
  }

  async exists(key) {
    const found = await this.query(
      "SELECT 1 FROM arcod_kv WHERE k = " + literal(hexOf(key)) + " AND expires_at > " + Date.now() + " LIMIT 1"
    );
    return found.rows.length > 0;
  }

  async seen(key) {
    return this.exists(key);
  }

  async scan(prefix) {
    const found = await this.query("SELECT k, v FROM arcod_kv WHERE expires_at > " + Date.now());
    const out = [];
    for (const row of found.rows) {
      const key = utf8Of(row[0]);
      if (prefix && !key.startsWith(prefix)) continue;
      out.push({ key, value: utf8Of(row[1]) });
    }
    return out;
  }

  async takeIf(messageKey, goneKey, ttlMs, expected) {
    const key = literal(hexOf(messageKey));
    await this.query('START TRANSACTION');
    try {
      const found = await this.query(
        "SELECT v FROM arcod_kv WHERE k = " + key + " AND expires_at > " + Date.now() + " FOR UPDATE"
      );
      if (found.rows.length === 0 || utf8Of(found.rows[0][0]) !== String(expected)) {
        await this.query('ROLLBACK');
        return false;
      }
      await this.query("DELETE FROM arcod_kv WHERE k = " + key);
      await this.markGone(goneKey, ttlMs);
      await this.query('COMMIT');
      return true;
    } catch (error) {
      await this.rollback();
      throw error;
    }
  }

  async take(messageKey, goneKey, ttlMs, atomic) {
    const key = literal(hexOf(messageKey));
    await this.query('START TRANSACTION');
    try {
      const found = await this.query(
        "SELECT v FROM arcod_kv WHERE k = " + key + " AND expires_at > " + Date.now() + " FOR UPDATE"
      );
      if (found.rows.length > 0) {
        const value = utf8Of(found.rows[0][0]);
        await this.query("DELETE FROM arcod_kv WHERE k = " + key);
        await this.markGone(goneKey, ttlMs);
        await this.query('COMMIT');
        return { state: 'ok', value };
      }
      const gone = await this.query(
        "SELECT 1 FROM arcod_kv WHERE k = " + literal(hexOf(goneKey)) + " AND expires_at > " + Date.now() + " LIMIT 1"
      );
      await this.query("DELETE FROM arcod_kv WHERE k = " + key);
      await this.query('COMMIT');
      return { state: gone.rows.length > 0 ? 'gone' : 'missing' };
    } catch (error) {
      await this.rollback();
      throw error;
    }
  }

  async markGone(goneKey, ttlMs) {
    const expiresAt = Date.now() + Number(ttlMs || 0);
    await this.query(
      "INSERT INTO arcod_kv (k, v, expires_at) VALUES (" + literal(hexOf(goneKey)) + ", " + literal('1') + ", " + expiresAt + ") " +
      "ON DUPLICATE KEY UPDATE v = VALUES(v), expires_at = VALUES(expires_at)"
    );
  }

  async rollback() {
    try {
      await this.query('ROLLBACK');
    } catch (ignored) {}
  }

  async begin() {
    await this.query('START TRANSACTION');
  }

  async commit() {
    await this.query('COMMIT');
  }

  // Outbox: the body appends the event here (inside the ambient transaction, if
  // any), and the dispatcher relays it to the queue broker once the row is
  // committed. published_at is the delivery mark.
  async outboxAppend(id, topic, payload, dueAt) {
    // created_at is the moment the relay may publish the row, not the wall
    // clock of the write: publishLater stores a future moment and pending()
    // below waits for it. The column predates the delay, so it is reused
    // rather than migrated (an applied migration cannot change its text).
    await this.query(
      'INSERT INTO arcod_outbox (id, topic, payload, created_at) VALUES (' +
      literal(hexOf(String(id))) + ', ' + literal(hexOf(String(topic))) + ', ' + literal(hexOf(String(payload))) + ', ' + (Number(dueAt) > 0 ? Number(dueAt) : Date.now()) + ')'
    );
    return true;
  }

  async outboxPending(limit) {
    const found = await this.query(
      'SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= ' + Date.now() + ' ORDER BY created_at LIMIT ' + Number(limit || 100)
    );
    return found.rows.map((row) => ({ id: utf8Of(row[0]), topic: utf8Of(row[1]), payload: utf8Of(row[2]) }));
  }

  async outboxMark(id) {
    await this.query('UPDATE arcod_outbox SET published_at = ' + Date.now() + ' WHERE id = ' + literal(hexOf(String(id))));
    return true;
  }

  async ping() {
    await this.query('SELECT 1');
    return 'PONG';
  }
}
`;
