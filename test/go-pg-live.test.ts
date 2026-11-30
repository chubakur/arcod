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

const readBody = `func opRead(io *arcodio.IO, in map[string]any) (any, error) {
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

const writeBody = `func opWrite(io *arcodio.IO, in map[string]any) (any, error) {
	key, _ := in["key"].(string)
	body, _ := in["body"].(string)
	if err := io.StoreSet(key, body, 0); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

const dropBody = `func opDrop(io *arcodio.IO, in map[string]any) (any, error) {
	key, _ := in["key"].(string)
	removed, err := io.StoreDel(key)
	if err != nil {
		return nil, err
	}
	return map[string]any{"removed": removed}, nil
}
`;

const listBody = `func opList(io *arcodio.IO, in map[string]any) (any, error) {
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
  queries: string[];
  close: () => Promise<void>;
};

// The fake speaks the subset the facade writes: startup + AuthenticationOk,
// simple Query, RowDescription/DataRow/CommandComplete/ReadyForQuery. It keeps
// the rows the INSERT carries and answers the SELECTs from them, so a Go body
// that wrote a key can read it back only if the SQL matches the Node dialect.
function fakePg(): Promise<FakePg> {
  const rows = new Map<string, { value: string; expires: number }>();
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
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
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
          socket.write(message('R', Buffer.from([0, 0, 0, 0])));
          socket.write(message('S', Buffer.concat([cstr('server_version'), cstr('16.0')])));
          socket.write(message('K', Buffer.alloc(8)));
          socket.write(ready());
          continue;
        }
        if (buffer.length < 5) return;
        const length = buffer.readInt32BE(1);
        if (buffer.length < 1 + length) return;
        const type = String.fromCharCode(buffer[0]!);
        const payload = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === 'X') {
          socket.end();
          return;
        }
        if (type !== 'Q') continue;
        const sql = payload.subarray(0, payload.indexOf(0) < 0 ? payload.length : payload.indexOf(0)).toString('utf8');
        queries.push(sql);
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
    const response = await fetch(url + '/healthz');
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

test('only a postgres bind lets a go service use sql', () => {
  const loc = { line: 1, column: 1, offset: 0 };
  const base = { contract: [], sagas: [], roles: [], uses: [] };
  const svc = { ...base, uses: [{ alias: 'store', capability: 'arcod.std.sql', params: {}, loc }] };
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never), ['store: sql']);
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never, 'postgres'), []);
});

test(
  'the go service reads and writes arcod_kv rows over the postgres wire',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gopg-'));
    const pg = await fakePg();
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
