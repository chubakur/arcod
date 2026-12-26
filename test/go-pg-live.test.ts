// The sql half of the Go kit (B144), live: the generated service speaks the
// postgres frontend/backend text protocol to a server in this process — startup,
// authentication, simple query, RowDescription/DataRow — and its
// StoreGet/StoreSet/StoreDel/StoreScan read and write the same arcod_kv rows the
// Node and Python runtimes use. The fake server answers the four statements the
// facade writes, so the SQL text and the wire are both under test; a facade that
// drifted from the Node dialect would ask for a row the fake does not hold.
//
// docker is not on this VM, so postgres is an in-process TCP server. Skipped
// while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';
import { goUnsupported } from '../src/emit/go.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const spec = `module vault @0.1.0 {}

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
  bind store -> postgres(host: "db", port: 5432)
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

type FakePg = {
  port: number;
  rows: Map<string, { value: string; expires: number }>;
  // The typed table the record verbs write: id, title and the bool done.
  tasks: Map<string, { id: string; title: string; done: string }>;
  // The transactional outbox rows the sql client writes and relays.
  outbox: Array<{ id: string; topic: string; payload: string; created: number; published: number | null }>;
  queries: string[];
  close: () => Promise<void>;
};

// The fake speaks the subset the facade writes: startup, SCRAM-SHA-256
// (AuthenticationSASL, the two client messages, the server signature) and then
// simple Query, RowDescription/DataRow/CommandComplete/ReadyForQuery. It keeps
// the rows the INSERT carries and answers the SELECTs from them, so a Go body
// that wrote a key can read it back only if the SQL matches the Node dialect.
function fakePg(auth: 'trust' | 'scram' = 'trust'): Promise<FakePg> {
  const rows = new Map<string, { value: string; expires: number }>();
  const tasks = new Map<string, { id: string; title: string; done: string }>();
  const outbox: Array<{ id: string; topic: string; payload: string; created: number; published: number | null }> = [];
  const queries: string[] = [];
  const cstr = (value: string): Buffer => Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
  const message = (type: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(5);
    head.write(type, 0, 'utf8');
    head.writeInt32BE(payload.length + 4, 1);
    return Buffer.concat([head, payload]);
  };
  const ready = (): Buffer => message('Z', Buffer.from('I'));
  const rowDescription = (names: string[], oids: number[]): Buffer => {
    const parts: Buffer[] = [Buffer.alloc(2)];
    parts[0]!.writeInt16BE(names.length, 0);
    names.forEach((name, index) => {
      const head = cstr(name);
      const tailStart = head.length;
      const field = Buffer.alloc(tailStart + 4 + 2 + 4 + 2 + 4 + 2);
      head.copy(field, 0);
      field.writeInt32BE(0, tailStart);
      field.writeInt16BE(0, tailStart + 4);
      field.writeInt32BE(oids[index] ?? 25, tailStart + 6);
      field.writeInt16BE(-1, tailStart + 10);
      field.writeInt32BE(-1, tailStart + 12);
      field.writeInt16BE(0, tailStart + 16);
      parts.push(field);
    });
    return message('T', Buffer.concat(parts));
  };
  const dataRow = (values: Array<string | null>): Buffer => {
    const head = Buffer.alloc(2);
    head.writeInt16BE(values.length, 0);
    const parts: Buffer[] = [head];
    for (const value of values) {
      if (value === null) {
        const nulled = Buffer.alloc(4);
        nulled.writeInt32BE(-1, 0);
        parts.push(nulled);
        continue;
      }
      const text = Buffer.from(value, 'utf8');
      const length = Buffer.alloc(4);
      length.writeInt32BE(text.length, 0);
      parts.push(length, text);
    }
    return message('D', Buffer.concat(parts));
  };
  const complete = (tag: string): Buffer => message('C', cstr(tag));
  const unquote = (value: string): string => value.split("''").join("'");
  const password = 'arcod';
  const salt = Buffer.from('arcod test salt');
  const authCode = (code: number, text = ''): Buffer => {
    const payload = Buffer.alloc(4);
    payload.writeInt32BE(code, 0);
    return message('R', Buffer.concat([payload, Buffer.from(text, 'utf8')]));
  };
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    let sasl: { bare: string; serverFirst: string } | null = null;
    let stage: 'startup' | 'initial' | 'final' | 'ready' = 'startup';
    const authenticate = (): void => {
      socket.write(message('R', Buffer.alloc(4)));
      socket.write(message('S', Buffer.concat([cstr('server_version'), cstr('16.0')])));
      socket.write(message('K', Buffer.alloc(8)));
      socket.write(ready());
      stage = 'ready';
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (length < 8 || buffer.length < length) return;
          const frame = buffer.subarray(0, length);
          buffer = buffer.subarray(length);
          const protocol = frame.readInt32BE(4);
          if (protocol !== 196608) {
            socket.destroy();
            return;
          }
          started = true;
          if (auth === 'trust') {
            authenticate();
          } else {
            socket.write(authCode(10, 'SCRAM-SHA-256' + String.fromCharCode(0)));
            stage = 'initial';
          }
          continue;
        }
        if (buffer.length < 5) return;
        const length = buffer.readInt32BE(1);
        if (buffer.length < 1 + length) return;
        const type = String.fromCharCode(buffer[0]!);
        const payload = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (stage === 'initial') {
          if (type !== 'p') {
            socket.destroy();
            return;
          }
          const at = payload.indexOf(0) + 1;
          const size = payload.readInt32BE(at);
          const first = payload.subarray(at + 4, at + 4 + size).toString('utf8');
          const bare = first.startsWith('n,,') ? first.slice(3) : first;
          const nonce = /(?:^|,)r=([^,]+)/.exec(bare)?.[1] ?? '';
          sasl = { bare, serverFirst: 'r=' + nonce + 'srv,s=' + salt.toString('base64') + ',i=4096' };
          socket.write(authCode(11, sasl.serverFirst));
          stage = 'final';
          continue;
        }
        if (stage === 'final') {
          if (type !== 'p') {
            socket.destroy();
            return;
          }
          const final = payload.toString('utf8');
          const attrs = new Map(
            final.split(',').map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]),
          );
          const withoutProof = 'c=biws,r=' + (attrs.get('r') ?? '');
          const full = sasl!.bare + ',' + sasl!.serverFirst + ',' + withoutProof;
          const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
          const clientKey = createHmac('sha256', salted).update('Client Key').digest();
          const stored = createHash('sha256').update(clientKey).digest();
          const signature = createHmac('sha256', stored).update(full).digest();
          const proof = Buffer.alloc(clientKey.length);
          for (let index = 0; index < proof.length; index += 1) proof[index] = clientKey[index]! ^ signature[index]!;
          if (attrs.get('p') !== proof.toString('base64')) {
            socket.destroy();
            return;
          }
          const serverSignature = createHmac('sha256', createHmac('sha256', salted).update('Server Key').digest())
            .update(full)
            .digest('base64');
          socket.write(authCode(12, 'v=' + serverSignature));
          authenticate();
          continue;
        }
        if (type === 'X') {
          socket.end();
          return;
        }
        if (type !== 'Q') continue;
        const sql = payload.subarray(0, payload.indexOf(0) < 0 ? payload.length : payload.indexOf(0)).toString('utf8');
        queries.push(sql);
        const outboxInsert = /^INSERT INTO arcod_outbox \(id, topic, payload, created_at\) VALUES \('((?:[^']|'')*)', '((?:[^']|'')*)', '((?:[^']|'')*)', (\d+)\)$/.exec(sql);
        if (outboxInsert) {
          outbox.push({
            id: unquote(outboxInsert[1]!),
            topic: unquote(outboxInsert[2]!),
            payload: unquote(outboxInsert[3]!),
            created: Number(outboxInsert[4]),
            published: null,
          });
          socket.write(complete('INSERT 0 1'));
          socket.write(ready());
          continue;
        }
        const outboxPending = /^SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= (\d+) ORDER BY created_at LIMIT (\d+)$/.exec(sql);
        if (outboxPending) {
          const due = outbox
            .filter((row) => row.published === null && row.created <= Number(outboxPending[1]))
            .sort((a, b) => a.created - b.created)
            .slice(0, Number(outboxPending[2]));
          socket.write(rowDescription(['id', 'topic', 'payload'], [25, 25, 25]));
          for (const row of due) socket.write(dataRow([row.id, row.topic, row.payload]));
          socket.write(complete('SELECT ' + due.length));
          socket.write(ready());
          continue;
        }
        const outboxMark = /^UPDATE arcod_outbox SET published_at = (\d+) WHERE id = '((?:[^']|'')*)'$/.exec(sql);
        if (outboxMark) {
          const row = outbox.find((item) => item.id === unquote(outboxMark[2]!));
          if (row) row.published = Number(outboxMark[1]);
          socket.write(complete('UPDATE ' + (row ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        const insert = /^INSERT INTO arcod_kv \(k, v, expires_at\) VALUES \('((?:[^']|'')*)', decode\('([0-9a-f]*)', 'hex'\), (\d+)\)/.exec(sql);
        if (insert) {
          rows.set(unquote(insert[1]!), {
            value: Buffer.from(insert[2]!, 'hex').toString('utf8'),
            expires: Number(insert[3]),
          });
          socket.write(complete('INSERT 0 1'));
          socket.write(ready());
          continue;
        }
        const remove = /^DELETE FROM arcod_kv WHERE k = '((?:[^']|'')*)'$/.exec(sql);
        if (remove) {
          const removed = rows.delete(unquote(remove[1]!));
          socket.write(complete('DELETE ' + (removed ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        const readOne = /^SELECT (v|k) FROM arcod_kv WHERE k = '((?:[^']|'')*)' AND expires_at > (\d+) LIMIT 1$/.exec(sql);
        if (readOne) {
          const key = unquote(readOne[2]!);
          const row = rows.get(key);
          const alive = row !== undefined && row.expires > Number(readOne[3]!);
          socket.write(rowDescription([readOne[1]!], [25]));
          if (alive) socket.write(dataRow([readOne[1] === 'v' ? row.value : key]));
          socket.write(complete('SELECT ' + (alive ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        // The typed table: INSERT carries the three columns in the sorted
        // order the kit writes; a duplicate id is SQLSTATE 23505, the
        // conflict the body maps to its declared error.
        const recordInsert = /^INSERT INTO "tasks" \("done", "id", "title"\) VALUES \((TRUE|FALSE), '((?:[^']|'')*)', '((?:[^']|'')*)'\)$/.exec(sql);
        if (recordInsert) {
          const id = unquote(recordInsert[2]!);
          if (tasks.has(id)) {
            socket.write(message('E', Buffer.concat([
              Buffer.from('SERROR\x00'),
              Buffer.from('C23505\x00'),
              Buffer.from('Mduplicate key value violates unique constraint\x00'),
              Buffer.from('\x00'),
            ])));
            socket.write(ready());
            continue;
          }
          tasks.set(id, { id, title: unquote(recordInsert[3]!), done: recordInsert[1] === 'TRUE' ? 't' : 'f' });
          socket.write(complete('INSERT 0 1'));
          socket.write(ready());
          continue;
        }
        const recordFetch = /^SELECT \* FROM "tasks" WHERE "id" = '((?:[^']|'')*)' LIMIT 1$/.exec(sql);
        if (recordFetch) {
          const row = tasks.get(unquote(recordFetch[1]!));
          socket.write(rowDescription(['id', 'title', 'done'], [25, 25, 16]));
          if (row) socket.write(dataRow([row.id, row.title, row.done]));
          socket.write(complete('SELECT ' + (row ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        const recordUpdate = /^UPDATE "tasks" SET "done" = (TRUE|FALSE), "id" = '((?:[^']|'')*)', "title" = '((?:[^']|'')*)' WHERE "id" = '((?:[^']|'')*)'$/.exec(sql);
        if (recordUpdate) {
          const id = unquote(recordUpdate[4]!);
          const exists = tasks.has(id);
          if (exists) tasks.set(id, { id, title: unquote(recordUpdate[3]!), done: recordUpdate[1] === 'TRUE' ? 't' : 'f' });
          socket.write(complete('UPDATE ' + (exists ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        const recordDelete = /^DELETE FROM "tasks" WHERE "id" = '((?:[^']|'')*)'$/.exec(sql);
        if (recordDelete) {
          const removed = tasks.delete(unquote(recordDelete[1]!));
          socket.write(complete('DELETE ' + (removed ? 1 : 0)));
          socket.write(ready());
          continue;
        }
        const scan = /^SELECT k, v FROM arcod_kv WHERE expires_at > (\d+)$/.exec(sql);
        if (scan) {
          const now = Number(scan[1]!);
          const alive = [...rows.entries()].filter(([, row]) => row.expires > now);
          socket.write(rowDescription(['k', 'v'], [25, 25]));
          for (const [key, row] of alive) socket.write(dataRow([key, row.value]));
          socket.write(complete('SELECT ' + alive.length));
          socket.write(ready());
          continue;
        }
        // /healthz and a probe: one int4 cell "1".
        socket.write(rowDescription(['?column?'], [23]));
        socket.write(dataRow(['1']));
        socket.write(complete('SELECT 1'));
        socket.write(ready());
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        rows,
        tasks,
        outbox,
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

test('the go kit carries postgres text protocol, not a driver', () => {
  const source = arcodioPgSource();
  assert.match(source, /func \(pg \*PG\) Query\(/);
  assert.match(source, /SCRAM-SHA-256/);
  assert.match(source, /case 5:/);
  assert.match(source, /func pbkdf2SHA256/);
  assert.match(source, /func \(s \*IO\) StoreGet/);
  assert.match(source, /ON CONFLICT \(k\) DO UPDATE SET v = EXCLUDED\.v/);
  assert.match(source, /decode\('/);
  // No module import: the go.mod stays dependency-free and CI builds offline.
  assert.equal(/"golang\.org|"github\.com/.test(source), false);
});

test('both sql dialects let a go service use sql', () => {
  const loc = { line: 1, column: 1, offset: 0 };
  const base = { contract: [], sagas: [], roles: [], uses: [] };
  const svc = { ...base, uses: [{ alias: 'store', capability: 'arcod.std.sql', params: {}, loc }] };
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never), []);
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never, 'postgres'), []);
});

test(
  'the go service reads and writes arcod_kv rows over the postgres wire',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gopg-'));
    const pg = await fakePg('scram');
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'write.go'), writeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'drop.go'), dropBody, 'utf8');
      await writeFile(join(dir, 'impl', 'list.go'), listBody, 'utf8');
      const result = await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'pg.go'))), 'pg.go is emitted');

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      // A row the Node runtime wrote: same table, same bytea cell.
      pg.rows.set('greeting', { value: 'hello', expires: 9007199254740991 });

      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: { ...process.env, PORT: String(port), DATABASE_URL: 'postgres://arcod:arcod@127.0.0.1:' + pg.port + '/arcod' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      // B283: the generated main applies the changelog before it serves. The
      // fake answers the ledger SELECT with no row, so the kit must create the
      // table and record the plan under its own service name.
      assert.ok(pg.queries.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS arcod_migrations')), 'the kit creates the ledger at startup');
      assert.ok(pg.queries.some((sql) => sql.includes('INSERT INTO arcod_migrations') && sql.includes("'Vault'")), 'the plan is recorded under the service');
      assert.ok(pg.queries.some((sql) => sql.includes("pg_advisory_lock(hashtext('arcod:' || current_database()))")), 'the changelog is serialized on the database');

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
      assert.equal(pg.rows.get('new')?.value, 'stored by go');

      const listed = (await (await fetch(url + '/v1/kv')).json()) as { items: Array<{ key: string; value: string }> };
      const keys = listed.items.map((item) => item.key).sort();
      assert.deepEqual(keys, ['greeting', 'new']);

      const dropped = await fetch(url + '/v1/kv/new', { method: 'DELETE' });
      assert.deepEqual(await dropped.json(), { removed: true });
      assert.equal(pg.rows.has('new'), false);

      // The statements are the Node dialect: bytea cells and ON CONFLICT upsert.
      assert.ok(pg.queries.some((sql) => sql.includes("decode('73746f72656420627920676f', 'hex')")));
      assert.ok(pg.queries.some((sql) => sql.includes('ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v')));
    } finally {
      service?.kill('SIGKILL');
      await pg.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

// The same service against a real postgres (CI live-go): the fake proves the
// wire and SCRAM, a server proves the dialect — BYTEA text cells, ON CONFLICT
// and the expires_at stamp. Skipped unless ARCOD_PG_URL names the base, so a
// local run without docker stays green.
test(
  'the go service stores rows in a real postgres',
  { skip: !process.env.ARCOD_PG_URL ? 'ARCOD_PG_URL is not set' : hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gopg-live-'));
    let service: ReturnType<typeof spawn> | null = null;
    const key = 'go-live-' + Date.now();
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'read.go'), readBody, 'utf8');
      await writeFile(join(dir, 'impl', 'write.go'), writeBody, 'utf8');
      await writeFile(join(dir, 'impl', 'drop.go'), dropBody, 'utf8');
      await writeFile(join(dir, 'impl', 'list.go'), listBody, 'utf8');
      await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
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
        env: { ...process.env, PORT: String(port), DATABASE_URL: process.env.ARCOD_PG_URL! },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const write = await fetch(url + '/v1/kv/' + key, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, body: 'from go' }),
      });
      assert.equal(write.status, 201, 'write answered ' + write.status + ': ' + (await write.text()));

      const read = await fetch(url + '/v1/kv/' + key);
      assert.equal(read.status, 200, 'read answered ' + read.status);
      assert.deepEqual(await read.json(), { body: 'from go' });

      const dropped = await fetch(url + '/v1/kv/' + key, { method: 'DELETE' });
      assert.deepEqual(await dropped.json(), { removed: true });
      const gone = await fetch(url + '/v1/kv/' + key);
      assert.equal(gone.status, 404);
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);


// B275: the record verbs of the Go kit. The fake holds a typed table now, so
// the test proves what a Go body gets from store: sql — insert, fetch, update
// and remove answer like the Node store, a duplicate id is Conflict and a
// missing row is NotFound.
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
  bind store -> postgres(host: "db", port: 5432)
  deploy docker
}
`;

const createRecordBody = `func opCreate(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	title, _ := in["title"].(string)
	_, err := io.StoreInsert("tasks", arcodio.StoreRecord{"id": id, "title": title, "done": false})
	if err != nil {
		if pgErr, ok := err.(*arcodio.PGError); ok && pgErr.Conflict() {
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
		if pgErr, ok := err.(*arcodio.PGError); ok {
			if pgErr.NotFound() {
				return nil, ErrNotFound
			}
			if pgErr.Conflict() {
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

test(
  'the go record verbs write and read a typed table',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gosql-'));
    const pg = await fakePg('trust');
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'create.go'), createRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'read.go'), readRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'finish.go'), finishRecordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'remove.go'), removeRecordBody, 'utf8');
      const result = await buildExample(parse(recordSpec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'pg.go'))), 'pg.go is emitted');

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
        env: { ...process.env, PORT: String(port), DATABASE_URL: 'postgres://arcod:arcod@127.0.0.1:' + pg.port + '/arcod' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const created = await fetch(url + '/v1/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 't1', title: 'Write the test' }),
      });
      assert.equal(created.status, 201, 'create answered ' + created.status + ': ' + (await created.text()));
      assert.deepEqual(pg.tasks.get('t1'), { id: 't1', title: 'Write the test', done: 'f' });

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
      // PUT answers 201 by the contract default, as the Node runtime does.
      assert.equal(finished.status, 201, 'finish answered ' + finished.status);
      assert.deepEqual(await finished.json(), { id: 't1', title: 'Write the test', done: true });

      const remove = await fetch(url + '/v1/tasks/t1', { method: 'DELETE' });
      assert.deepEqual(await remove.json(), { removed: true });
      const after = await fetch(url + '/v1/tasks/t1', { method: 'DELETE' });
      assert.deepEqual(await after.json(), { removed: false });

      // The statements name the columns the table declares, quoted, with the
      // value as a literal postgres casts: the Node dialect, not a driver.
      assert.ok(pg.queries.some((sql) => sql.includes('INSERT INTO "tasks" ("done", "id", "title")')));
      assert.ok(pg.queries.some((sql) => sql.includes('SELECT * FROM "tasks" WHERE "id" = ')));
    } finally {
      service?.kill('SIGKILL');
      await pg.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);


const outboxSpec = `module pgoutbox @0.1.0 {}

use capability arcod.std.sql @1

service Outbox : http {
  language: go
  uses store: sql

  contract {
    public op append() -> { ok: bool } {
      route: "POST /v1/append"
      errors: none
    }

    public op drain() -> { ok: bool } {
      route: "POST /v1/drain"
      errors: none
    }
  }
}

environment dev {
  bind store -> postgres(host: "db", port: 5432)
  deploy docker
}
`;

const appendBody = `func opAppend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if err := io.OutboxAppend("m1", "orders", "{\\"payload\\":\\"hi\\"}", 0); err != nil {
		return nil, err
	}
	if err := io.OutboxAppend("m2", "orders", "{\\"payload\\":\\"later\\"}", 9999999999999); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

const drainBody = `func opDrain(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	rows, err := io.OutboxPending(5)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if err := io.OutboxMark(row.ID); err != nil {
			return nil, err
		}
	}
	return map[string]any{"ok": true}, nil
}
`;

test(
  'the go postgres client writes, reads and marks outbox rows',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gopgoutbox-'));
    const pg = await fakePg();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'append.go'), appendBody, 'utf8');
      await writeFile(join(dir, 'impl', 'drain.go'), drainBody, 'utf8');
      const result = await buildExample(parse(outboxSpec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'pg.go'))), 'pg.go is emitted');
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
        env: { ...process.env, PORT: String(port), DATABASE_URL: 'postgres://arcod:arcod@127.0.0.1:' + pg.port + '/arcod', ARCod_MIGRATE: '0' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const appended = await fetch(url + '/v1/append', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.ok(appended.ok, 'append answered ' + appended.status + ': ' + (await appended.text()));
      assert.equal(pg.outbox.length, 2);
      assert.equal(pg.outbox[0]!.id, 'm1');
      assert.equal(pg.outbox[0]!.topic, 'orders');
      assert.equal(pg.outbox[0]!.payload, '{"payload":"hi"}');
      assert.ok(pg.outbox[0]!.created > 1_600_000_000_000, 'created_at is a millisecond clock');
      assert.equal(pg.outbox[1]!.created, 9999999999999, 'a future dueAt parks the row');

      const drained = await fetch(url + '/v1/drain', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.ok(drained.ok, 'drain answered ' + drained.status + ': ' + (await drained.text()));
      assert.notEqual(pg.outbox[0]!.published, null, 'the due row is marked published');
      assert.equal(pg.outbox[1]!.published, null, 'the parked row keeps waiting');
      assert.ok(pg.queries.some((sql) => sql.startsWith('SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL')), 'pending query logged');
      assert.ok(pg.queries.some((sql) => sql.startsWith("UPDATE arcod_outbox SET published_at = ") && sql.includes("WHERE id = 'm1'")), 'mark names the row id');
    } finally {
      service?.kill('SIGKILL');
      await pg.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

