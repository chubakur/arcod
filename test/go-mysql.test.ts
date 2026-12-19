// The MySQL half of the Go kit (B392), live: the generated service speaks
// handshake v10, caching_sha2_password (fast auth), COM_QUERY text protocol —
// column definitions, text rows, OK/ERR packets — to a server in this process,
// and its Store* facade reads and writes the same arcod_kv rows and typed table
// the Node runtime writes. Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { arcodioMysqlSource } from '../src/emit/arcodio-mysql.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const kvSpec = `module vault @0.1.0 {}

use capability arcod.std.sql @1

type Key = string
error NotFound

service Vault : http {
  language: go
  uses store: sql

  contract {
    public op read(key: Key) -> { body: string } {
      route: "GET /v1/kv/:key"
      errors: NotFound
    }

    public op write(key: Key, body: string) -> { ok: bool } {
      route: "PUT /v1/kv/:key"
      status: 201
      errors: none
    }

    public op drop(key: Key) -> { removed: bool } {
      route: "DELETE /v1/kv/:key"
      status: 200
      errors: none
    }

    public op list() -> { items: list<{ key: string, value: string }> } {
      route: "GET /v1/kv"
      errors: none
    }
  }
}

environment dev {
  bind store -> mysql(host: "db", port: 3306)
  deploy docker
}
`;

const readBody = `func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	body, found, err := io.StoreGet(key)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, ErrNotFound
	}
	return map[string]any{"body": body}, nil
}
`;

const writeBody = `func opWrite(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	body, _ := in["body"].(string)
	if err := io.StoreSet(key, body, 0); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

const dropBody = `func opDrop(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	key, _ := in["key"].(string)
	removed, err := io.StoreDel(key)
	if err != nil {
		return nil, err
	}
	return map[string]any{"removed": removed}, nil
}
`;

const listBody = `func opList(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	items, err := io.StoreScan("")
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, map[string]any{"key": item.Key, "value": item.Value})
	}
	return map[string]any{"items": out}, nil
}
`;

const recordSpec = `module ledger @0.1.0 {}

use capability arcod.std.sql @1

error NotFound
error Conflict

service Ledger : http {
  language: go
  uses store: sql

  contract {
    public op create(id: string, title: string) -> { created: bool } {
      route: "POST /v1/tasks"
      status: 201
      errors: Conflict
    }

    public op read(id: string) -> { id: string, title: string, done: bool } {
      route: "GET /v1/tasks/:id"
      errors: NotFound
    }

    public op finish(id: string) -> { id: string, title: string, done: bool } {
      route: "PUT /v1/tasks/:id/finish"
      errors: Conflict, NotFound
    }

    public op remove(id: string) -> { removed: bool } {
      route: "DELETE /v1/tasks/:id"
      errors: none
    }
  }
}

environment dev {
  bind store -> mysql(host: "db", port: 3306)
  deploy docker
}
`;

const createRecordBody = `func opCreate(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	title, _ := in["title"].(string)
	_, err := io.StoreInsert("tasks", arcodio.StoreRecord{"id": id, "title": title, "done": false})
	if err != nil {
		if mysqlErr, ok := err.(*arcodio.MySQLError); ok && mysqlErr.Conflict() {
			return nil, ErrConflict
		}
		return nil, err
	}
	return map[string]any{"created": true}, nil
}
`;

const readRecordBody = `func opRead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	task, found, err := io.StoreFetch("tasks", id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, ErrNotFound
	}
	return task, nil
}
`;

const finishRecordBody = `func opFinish(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	task, err := io.StoreUpdate("tasks", id, arcodio.StoreRecord{"done": true})
	if err != nil {
		if mysqlErr, ok := err.(*arcodio.MySQLError); ok {
			if mysqlErr.NotFound() {
				return nil, ErrNotFound
			}
			if mysqlErr.Conflict() {
				return nil, ErrConflict
			}
		}
		return nil, err
	}
	return task, nil
}
`;

const removeRecordBody = `func opRemove(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	removed, err := io.StoreRemove("tasks", id)
	if err != nil {
		return nil, err
	}
	return map[string]any{"removed": removed}, nil
}
`;

type FakeMysql = {
  port: number;
  rows: Map<string, { value: string; expires: number }>;
  tasks: Map<string, { id: string; title: string; done: string }>;
  queries: string[];
  close: () => Promise<void>;
};

function lenenc(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.from([0xfc, value & 255, (value >> 8) & 255]);
  return Buffer.from([0xfd, value & 255, (value >> 8) & 255, (value >> 16) & 255]);
}

function lenencStr(value: string | Buffer): Buffer {
  const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([lenenc(body.length), body]);
}

function packet(seq: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = payload.length & 255;
  head[1] = (payload.length >> 8) & 255;
  head[2] = (payload.length >> 16) & 255;
  head[3] = seq & 255;
  return Buffer.concat([head, payload]);
}

function okPacket(affected: number): Buffer {
  return Buffer.from([0x00, affected & 255, 0x00, 0x02, 0x00, 0x00, 0x00]);
}

function errorPacket(code: number, message: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, code & 255, (code >> 8) & 255, 0x23]),
    Buffer.from('HY000', 'ascii'),
    Buffer.from(message, 'utf8'),
  ]);
}

function columnPayload(name: string, type: number): Buffer {
  const head = Buffer.concat([
    lenencStr('def'), lenencStr(''), lenencStr('t'), lenencStr('t'), lenencStr(name), lenencStr(name),
  ]);
  const tail = Buffer.alloc(1 + 2 + 4 + 1 + 2 + 1 + 2);
  tail[0] = 0x0c;
  tail.writeUInt16LE(45, 1);
  tail.writeUInt32LE(1024, 3);
  tail[7] = type;
  return Buffer.concat([head, tail]);
}

function rowPayload(cells: Array<string | null | Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const cell of cells) {
    if (cell === null) parts.push(Buffer.from([0xfb]));
    else parts.push(lenencStr(cell));
  }
  return Buffer.concat(parts);
}

const eofPacket = (): Buffer => Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);

function sendResult(socket: Socket, fields: Array<{ name: string; type: number }>, rows: Array<Array<string | null | Buffer>>): void {
  let seq = 1;
  socket.write(packet(seq++, lenenc(fields.length)));
  for (const field of fields) socket.write(packet(seq++, columnPayload(field.name, field.type)));
  socket.write(packet(seq++, eofPacket()));
  for (const row of rows) socket.write(packet(seq++, rowPayload(row)));
  socket.write(packet(seq++, eofPacket()));
}

// The fake server: greeting with caching_sha2_password (fast auth after the
// client's scramble), then COM_QUERY for the statements the facade writes. It
// verifies the sha256 scramble, so a client with a wrong salt or proof fails.
function fakeMysql(password = 'arcod'): Promise<FakeMysql> {
  const rows = new Map<string, { value: string; expires: number }>();
  const tasks = new Map<string, { id: string; title: string; done: string }>();
  const queries: string[] = [];
  const salt = Buffer.from('0123456789abcdefghij', 'ascii');
  const greeting = Buffer.concat([
    Buffer.from([0x0a]),
    Buffer.from('8.4.0\0', 'ascii'),
    Buffer.from([1, 0, 0, 0]),
    salt.subarray(0, 8),
    Buffer.from([0]),
    Buffer.from([0xff, 0xff]),
    Buffer.from([45]),
    Buffer.from([0x02, 0x00]),
    Buffer.from([0x0f, 0x00]),
    Buffer.from([21]),
    Buffer.alloc(10),
    salt.subarray(8, 20),
    Buffer.from([0]),
    Buffer.from('caching_sha2_password\0', 'ascii'),
  ]);
  const expected = (): Buffer => {
    const first = createHash('sha256').update(password).digest();
    const second = createHash('sha256').update(first).digest();
    const third = createHash('sha256').update(Buffer.concat([second, salt])).digest();
    const out = Buffer.alloc(first.length);
    for (let index = 0; index < first.length; index += 1) out[index] = first[index]! ^ third[index]!;
    return out;
  };
  const respond = (socket: Socket, sql: string): void => {
    const kvInsert = /^INSERT INTO arcod_kv \(k, v, expires_at\) VALUES \(UNHEX\('([0-9a-f]*)'\), UNHEX\('([0-9a-f]*)'\), (\d+)\) ON DUPLICATE KEY UPDATE/.exec(sql);
    if (kvInsert) {
      rows.set(Buffer.from(kvInsert[1]!, 'hex').toString('utf8'), {
        value: Buffer.from(kvInsert[2]!, 'hex').toString('utf8'),
        expires: Number(kvInsert[3]),
      });
      socket.write(packet(1, okPacket(1)));
      return;
    }
    const kvDelete = /^DELETE FROM arcod_kv WHERE k = UNHEX\('([0-9a-f]*)'\)$/.exec(sql);
    if (kvDelete) {
      const removed = rows.delete(Buffer.from(kvDelete[1]!, 'hex').toString('utf8'));
      socket.write(packet(1, okPacket(removed ? 1 : 0)));
      return;
    }
    const kvRead = /^SELECT (v|k) FROM arcod_kv WHERE k = UNHEX\('([0-9a-f]*)'\) AND expires_at > (\d+) LIMIT 1$/.exec(sql);
    if (kvRead) {
      const key = Buffer.from(kvRead[2]!, 'hex').toString('utf8');
      const row = rows.get(key);
      const alive = row !== undefined && row.expires > Number(kvRead[3]);
      sendResult(socket, [{ name: kvRead[1]!, type: 0xfc }], alive ? [[kvRead[1] === 'v' ? row.value : key]] : []);
      return;
    }
    const scan = /^SELECT k, v FROM arcod_kv WHERE expires_at > (\d+)$/.exec(sql);
    if (scan) {
      const now = Number(scan[1]);
      const alive = [...rows.entries()].filter(([, row]) => row.expires > now);
      sendResult(socket, [{ name: 'k', type: 0xfc }, { name: 'v', type: 0xfc }], alive.map(([key, row]) => [key, row.value]));
      return;
    }
    const recordInsert = /^INSERT INTO `tasks` \(`done`, `id`, `title`\) VALUES \(([01]), UNHEX\('([0-9a-f]*)'\), UNHEX\('([0-9a-f]*)'\)\)$/.exec(sql);
    if (recordInsert) {
      const id = Buffer.from(recordInsert[2]!, 'hex').toString('utf8');
      if (tasks.has(id)) {
        socket.write(packet(1, errorPacket(1062, "Duplicate entry '" + id + "' for key 'tasks.PRIMARY'")));
        return;
      }
      tasks.set(id, { id, title: Buffer.from(recordInsert[3]!, 'hex').toString('utf8'), done: recordInsert[1]! });
      socket.write(packet(1, okPacket(1)));
      return;
    }
    const recordFetch = /^SELECT \* FROM `tasks` WHERE `id` = UNHEX\('([0-9a-f]*)'\) LIMIT 1$/.exec(sql);
    if (recordFetch) {
      const id = Buffer.from(recordFetch[1]!, 'hex').toString('utf8');
      const row = tasks.get(id);
      sendResult(
        socket,
        [{ name: 'id', type: 0xfd }, { name: 'title', type: 0xfd }, { name: 'done', type: 0x01 }],
        row ? [[row.id, row.title, row.done]] : [],
      );
      return;
    }
    const recordUpdate = /^UPDATE `tasks` SET `done` = ([01]), `id` = UNHEX\('([0-9a-f]*)'\), `title` = UNHEX\('([0-9a-f]*)'\) WHERE `id` = UNHEX\('([0-9a-f]*)'\)$/.exec(sql);
    if (recordUpdate) {
      const id = Buffer.from(recordUpdate[4]!, 'hex').toString('utf8');
      const exists = tasks.has(id);
      if (exists) tasks.set(id, { id, title: Buffer.from(recordUpdate[3]!, 'hex').toString('utf8'), done: recordUpdate[1]! });
      socket.write(packet(1, okPacket(exists ? 1 : 0)));
      return;
    }
    const recordDelete = /^DELETE FROM `tasks` WHERE `id` = UNHEX\('([0-9a-f]*)'\)$/.exec(sql);
    if (recordDelete) {
      const removed = tasks.delete(Buffer.from(recordDelete[1]!, 'hex').toString('utf8'));
      socket.write(packet(1, okPacket(removed ? 1 : 0)));
      return;
    }
    if (sql.startsWith('SELECT GET_LOCK(') || sql.startsWith('SELECT RELEASE_LOCK(')) {
      sendResult(socket, [{ name: 'held', type: 0x08 }], [['1']]);
      return;
    }
    if (sql.startsWith('ALTER TABLE arcod_migrations')) {
      socket.write(packet(1, errorPacket(1060, "Duplicate column name 'service'")));
      return;
    }
    const ledgerRead = /^SELECT service, checksum FROM arcod_migrations WHERE version = UNHEX\('[0-9a-f]*'\)$/.exec(sql);
    if (ledgerRead) {
      sendResult(socket, [{ name: 'service', type: 0xfd }, { name: 'checksum', type: 0xfd }], []);
      return;
    }
    if (sql.startsWith('INSERT INTO arcod_migrations') || sql.startsWith('UPDATE arcod_migrations')) {
      socket.write(packet(1, okPacket(1)));
      return;
    }
    if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX')) {
      socket.write(packet(1, okPacket(0)));
      return;
    }
    sendResult(socket, [{ name: '?column?', type: 0x08 }], [['1']]);
  };
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
    // The server speaks first: greeting (seq 0) before any client packet.
    socket.write(packet(0, greeting));
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer[0]! | (buffer[1]! << 8) | (buffer[2]! << 16);
        if (buffer.length < 4 + length) return;
        const payload = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (!authenticated) {
          authenticated = true;
          const at = 32;
          const userEnd = payload.indexOf(0, at);
          const authLength = payload[userEnd + 1]!;
          const auth = payload.subarray(userEnd + 2, userEnd + 2 + authLength);
          if (!auth.equals(expected())) {
            socket.write(packet(2, errorPacket(1045, 'Access denied')));
            socket.end();
            return;
          }
          socket.write(packet(2, Buffer.from([0x01, 0x03])));
          socket.write(packet(3, okPacket(0)));
          continue;
        }
        if (payload[0] !== 0x03) continue;
        const sql = payload.subarray(1).toString('utf8');
        queries.push(sql);
        respond(socket, sql);
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        rows,
        tasks,
        queries,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

test('the go kit carries the mysql wire protocol, not a driver', () => {
  const source = arcodioMysqlSource();
  assert.match(source, /func \(client \*MySQL\) Query\(/);
  assert.match(source, /caching_sha2_password/);
  assert.match(source, /func mysqlScramble/);
  assert.match(source, /func \(s \*IO\) StoreGet/);
  assert.match(source, /ON DUPLICATE KEY UPDATE v = VALUES\(v\)/);
  assert.match(source, /GET_LOCK\('arcod_migrations', 30\)/);
  assert.match(arcodioMysqlSource([], 'Docs', { Document: 'document' }), /"Document": "document",/);
  assert.match(arcodioMysqlSource([], 'Docs', {}, false), /var kitMigrateOnBoot = false/);
  assert.equal(/"golang\.org|"github\.com/.test(source), false);
});

test(
  'the go service reads and writes arcod_kv rows over the mysql wire',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomysql-'));
    const mysql = await fakeMysql();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'write.go'), writeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'drop.go'), dropBody, 'utf8');
      await writeFile(join(dir, 'impl', 'list.go'), listBody, 'utf8');
      const result = await buildExample(parse(kvSpec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'mysql.go'))), 'mysql.go is emitted');
      assert.equal(result.files.some((file) => file.endsWith(join('arcodio', 'pg.go'))), false, 'pg.go is not emitted');

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      mysql.rows.set('greeting', { value: 'hello', expires: 9007199254740991 });
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), DATABASE_URL: 'mysql://arcod:arcod@127.0.0.1:' + mysql.port + '/arcod' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      assert.ok(mysql.queries.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS arcod_migrations')), 'the kit creates the ledger at startup');
      assert.ok(mysql.queries.some((sql) => sql.includes('INSERT INTO arcod_migrations') && sql.includes(Buffer.from('Vault').toString('hex'))), 'the plan is recorded under the service');
      assert.ok(mysql.queries.some((sql) => sql.includes("GET_LOCK('arcod_migrations', 30)")), 'the changelog is serialized on the database');

      const read = await fetch(url + '/v1/kv/greeting');
      assert.equal(read.status, 200, 'read answered ' + read.status);
      assert.deepEqual(await read.json(), { body: 'hello' });

      const missing = await fetch(url + '/v1/kv/none');
      assert.equal(missing.status, 404);

      const write = await fetch(url + '/v1/kv/new', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'new', body: 'stored by go' }),
      });
      assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));
      assert.equal(mysql.rows.get('new')?.value, 'stored by go');

      const listed = (await (await fetch(url + '/v1/kv')).json()) as { items: Array<{ key: string; value: string }> };
      assert.deepEqual(listed.items.map((item) => item.key).sort(), ['greeting', 'new']);

      const dropped = await fetch(url + '/v1/kv/new', { method: 'DELETE' });
      assert.deepEqual(await dropped.json(), { removed: true });
      assert.equal(mysql.rows.has('new'), false);

      // The statements are the Node MySQL dialect: UNHEX literals, ON DUPLICATE KEY.
      assert.ok(mysql.queries.some((sql) => sql.includes("UNHEX('" + Buffer.from('stored by go').toString('hex') + "')")));
      assert.ok(mysql.queries.some((sql) => sql.includes('ON DUPLICATE KEY UPDATE v = VALUES(v)')));
    } finally {
      service?.kill('SIGKILL');
      await mysql.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'the go record verbs write and read a typed table over mysql',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomysql-rec-'));
    const mysql = await fakeMysql();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'create.go'), createRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'read.go'), readRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'finish.go'), finishRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'remove.go'), removeRecordBody, 'utf8');
      const result = await buildExample(parse(recordSpec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'mysql.go'))), 'mysql.go is emitted');

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), DATABASE_URL: 'mysql://arcod:arcod@127.0.0.1:' + mysql.port + '/arcod' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const created = await fetch(url + '/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 't1', title: 'Write the test' }),
      });
      assert.equal(created.status, 201, 'create answered ' + created.status + ': ' + (await created.text()));
      assert.deepEqual(mysql.tasks.get('t1'), { id: 't1', title: 'Write the test', done: '0' });

      const duplicate = await fetch(url + '/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 't1', title: 'Again' }),
      });
      assert.equal(duplicate.status, 409, 'a duplicate id is the declared Conflict');

      const read = await fetch(url + '/v1/tasks/t1');
      assert.equal(read.status, 200, 'read answered ' + read.status);
      assert.deepEqual(await read.json(), { id: 't1', title: 'Write the test', done: false });

      const missing = await fetch(url + '/v1/tasks/none');
      assert.equal(missing.status, 404, 'a missing row is the declared NotFound');

      const finished = await fetch(url + '/v1/tasks/t1/finish', { method: 'PUT' });
      assert.equal(finished.status, 201, 'finish answered ' + finished.status);
      assert.deepEqual(await finished.json(), { id: 't1', title: 'Write the test', done: true });

      const remove = await fetch(url + '/v1/tasks/t1', { method: 'DELETE' });
      assert.deepEqual(await remove.json(), { removed: true });
      const after = await fetch(url + '/v1/tasks/t1', { method: 'DELETE' });
      assert.deepEqual(await after.json(), { removed: false });

      assert.ok(mysql.queries.some((sql) => sql.includes('INSERT INTO `tasks` (`done`, `id`, `title`)')));
      assert.ok(mysql.queries.some((sql) => sql.includes('SELECT * FROM `tasks` WHERE `id` = ')));
    } finally {
      service?.kill('SIGKILL');
      await mysql.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
