// The Go sql clients carry the transactional outbox the Node and Python
// runtimes relay (B361 follow-up). OutboxAppend writes a row in the open
// transaction (a positive dueAt parks a delayed publish in created_at),
// OutboxPending selects only due unpublished rows, and OutboxMark stamps
// published_at. The MySQL half is driven through a fake server in this
// process; the Postgres half shares the same methods and SQL shape and is
// checked at the source level here.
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
import { arcodioQueueSource, arcodioSource } from '../src/emit/arcodio.ts';
import { arcodioMysqlSource } from '../src/emit/arcodio-mysql.ts';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const PROBE_GO = [
  'package main',
  '',
  'import (',
  '\t"encoding/json"',
  '\t"fmt"',
  '\t"os"',
  '',
  '\t"outboxprobe/arcodio"',
  ')',
  '',
  'func main() {',
  '\tio := arcodio.Connect()',
  '\tif err := io.OutboxAppend("m1", "orders", "{\\"payload\\":\\"hi\\"}", 0); err != nil {',
  '\t\tfmt.Fprintln(os.Stderr, "append m1:", err)',
  '\t\tos.Exit(1)',
  '\t}',
  '\tif err := io.OutboxAppend("m2", "orders", "{\\"payload\\":\\"later\\"}", 9999999999999); err != nil {',
  '\t\tfmt.Fprintln(os.Stderr, "append m2:", err)',
  '\t\tos.Exit(1)',
  '\t}',
  '\trows, err := io.OutboxPending(5)',
  '\tif err != nil {',
  '\t\tfmt.Fprintln(os.Stderr, "pending:", err)',
  '\t\tos.Exit(1)',
  '\t}',
  '\tif err := io.OutboxMark("m1"); err != nil {',
  '\t\tfmt.Fprintln(os.Stderr, "mark:", err)',
  '\t\tos.Exit(1)',
  '\t}',
  '\tanswer, _ := json.Marshal(map[string]any{"rows": rows})',
  '\tfmt.Println(string(answer))',
  '}',
  '',
].join(String.fromCharCode(10));

function lenenc(value: number): Buffer {
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x10000) return Buffer.from([0xfc, value & 255, (value >> 8) & 255]);
  return Buffer.from([0xfd, value & 255, (value >> 8) & 255, (value >> 16) & 255]);
}

function lenencStr(value: string): Buffer {
  const body = Buffer.from(value, 'utf8');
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

const okPacket = (affected: number): Buffer => Buffer.from([0x00, affected & 255, 0x00, 0x02, 0x00, 0x00, 0x00]);
const eofPacket = (): Buffer => Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);

function columnPayload(name: string): Buffer {
  const head = Buffer.concat([
    lenencStr('def'), lenencStr(''), lenencStr('t'), lenencStr('t'), lenencStr(name), lenencStr(name),
  ]);
  const tail = Buffer.alloc(1 + 2 + 4 + 1 + 2 + 1 + 2);
  tail[0] = 0x0c;
  tail.writeUInt16LE(45, 1);
  tail.writeUInt32LE(1024, 3);
  tail[7] = 0xfd;
  return Buffer.concat([head, tail]);
}

function rowPayload(cells: string[]): Buffer {
  return Buffer.concat(cells.map((cell) => lenencStr(cell)));
}

function sendResult(socket: Socket, fields: string[], rows: string[][]): void {
  let seq = 1;
  socket.write(packet(seq++, lenenc(fields.length)));
  for (const field of fields) socket.write(packet(seq++, columnPayload(field)));
  socket.write(packet(seq++, eofPacket()));
  for (const row of rows) socket.write(packet(seq++, rowPayload(row)));
  socket.write(packet(seq++, eofPacket()));
}

type OutboxRow = { id: string; topic: string; payload: string; created: number; published: number | null };

function fakeMysql(password = 'arcod'): Promise<{ port: number; outbox: OutboxRow[]; queries: string[]; close: () => Promise<void> }> {
  const outbox: OutboxRow[] = [];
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
    const insert = /^INSERT INTO arcod_outbox \(id, topic, payload, created_at\) VALUES \(UNHEX\('([0-9a-f]*)'\), UNHEX\('([0-9a-f]*)'\), UNHEX\('([0-9a-f]*)'\), (\d+)\)$/.exec(sql);
    if (insert) {
      outbox.push({
        id: Buffer.from(insert[1]!, 'hex').toString('utf8'),
        topic: Buffer.from(insert[2]!, 'hex').toString('utf8'),
        payload: Buffer.from(insert[3]!, 'hex').toString('utf8'),
        created: Number(insert[4]),
        published: null,
      });
      socket.write(packet(1, okPacket(1)));
      return;
    }
    const pending = /^SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= (\d+) ORDER BY created_at LIMIT (\d+)$/.exec(sql);
    if (pending) {
      const now = Number(pending[1]);
      const due = outbox
        .filter((row) => row.published === null && row.created <= now)
        .sort((a, b) => a.created - b.created)
        .slice(0, Number(pending[2]));
      sendResult(socket, ['id', 'topic', 'payload'], due.map((row) => [row.id, row.topic, row.payload]));
      return;
    }
    const mark = /^UPDATE arcod_outbox SET published_at = (\d+) WHERE id = UNHEX\('([0-9a-f]*)'\)$/.exec(sql);
    if (mark) {
      const id = Buffer.from(mark[2]!, 'hex').toString('utf8');
      const row = outbox.find((item) => item.id === id);
      if (row) row.published = Number(mark[1]);
      socket.write(packet(1, okPacket(row ? 1 : 0)));
      return;
    }
    if (/^(INSERT|UPDATE|DELETE|CREATE|START|COMMIT|ROLLBACK)/.test(sql)) {
      socket.write(packet(1, okPacket(1)));
      return;
    }
    sendResult(socket, ['?column?'], [['1']]);
  };
  const server = createServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let authenticated = false;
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
            socket.write(packet(2, Buffer.from([0xff, 0x15, 0x04, 0x23, 0x48, 0x59, 0x30, 0x30, 0x30, 0x41, 0x63, 0x63, 0x65, 0x73, 0x73, 0x20, 0x64, 0x65, 0x6e, 0x69, 0x65, 0x64])));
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
        outbox,
        queries,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('both go sql clients declare the outbox store methods', () => {
  for (const [name, source] of [['mysql', arcodioMysqlSource()], ['pg', arcodioPgSource()]] as const) {
    assert.match(source, /func \(s \*IO\) OutboxAppend\(id, topic, payload string, dueAt int64\) error/, name + ' OutboxAppend');
    assert.match(source, /func \(s \*IO\) OutboxPending\(limit int\) \(\[\]OutboxRow, error\)/, name + ' OutboxPending');
    assert.match(source, /func \(s \*IO\) OutboxMark\(id string\) error/, name + ' OutboxMark');
    assert.match(source, /INSERT INTO arcod_outbox \(id, topic, payload, created_at\) VALUES \(/, name + ' insert');
    assert.match(source, /SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= /, name + ' pending');
    assert.match(source, /UPDATE arcod_outbox SET published_at = /, name + ' mark');
  }
  const queue = arcodioQueueSource(true);
  assert.match(queue, /func outboxLog\(kind string, err error\)/, 'the relay throttles its failure log');
  assert.match(queue, /now-seen < 30000/, 'one line per 30 seconds');
  assert.match(queue, /outboxLog\("poll", err\)/);
  assert.doesNotMatch(arcodioQueueSource(false), /outboxEnabled/, 'a queue-only service carries no outbox code');
  assert.match(arcodioMysqlSource(), /UNHEX\('/, 'mysql writes binary literals');
  assert.match(arcodioPgSource(), /pgQuote\(id\)/, 'pg quotes text literals');
});

test(
  'the go mysql client writes, reads and marks outbox rows',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gooutbox-'));
    const mysql = await fakeMysql();
    try {
      await mkdir(join(dir, 'arcodio'), { recursive: true });
      await writeFile(join(dir, 'go.mod'), 'module outboxprobe\n\ngo 1.22\n', 'utf8');
      await writeFile(join(dir, 'arcodio', 'arcodio.go'), arcodioSource(), 'utf8');
      await writeFile(join(dir, 'arcodio', 'mysql.go'), arcodioMysqlSource(), 'utf8');
      await writeFile(join(dir, 'main.go'), PROBE_GO, 'utf8');
      const binary = join(dir, 'probe');
      const built = spawnSync('go', ['build', '-o', binary, '.'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(binary, [], {
          env: { ...process.env, MYSQL_URL: 'mysql://arcod:arcod@127.0.0.1:' + mysql.port + '/arcod' },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
        child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      });
      assert.equal(run.status, 0, 'go probe: ' + run.stdout + run.stderr);
      const answer = JSON.parse(run.stdout.trim().split(String.fromCharCode(10)).pop()!) as { rows: Array<{ ID: string; Topic: string; Payload: string }> };
      const inserts = mysql.queries.filter((sql) => sql.startsWith('INSERT INTO arcod_outbox'));
      assert.equal(inserts.length, 2);
      assert.ok(mysql.outbox[0]!.created > 1_600_000_000_000, 'created_at is a millisecond clock');
      assert.equal(mysql.outbox[1]!.created, 9999999999999, 'a future dueAt parks the row');
      const pending = mysql.queries.find((sql) => sql.startsWith('SELECT id, topic, payload FROM arcod_outbox'));
      assert.ok(pending, 'pending query logged');
      assert.match(pending!, /LIMIT 5$/, 'the limit reaches the statement');
      assert.deepEqual(answer.rows, [{ ID: 'm1', Topic: 'orders', Payload: '{"payload":"hi"}' }], 'only the due, unpublished row is returned');
      assert.ok(mysql.queries.some((sql) => sql.startsWith('UPDATE arcod_outbox SET published_at = ') && sql.includes("UNHEX('6d31')")), 'mark writes published_at for the row id');
      assert.equal(mysql.outbox[0]!.published !== null, true, 'the row is stamped');
      assert.equal(mysql.outbox[1]!.published, null, 'the future row stays pending');
    } finally {
      await mysql.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
const OUTBOX_SPEC = [
  'module gooutp @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'use capability arcod.std.queue @1',
  'type Order = { id: uuid, state: string }',
  'service Shop : http {',
  '  language: go',
  '  uses store: sql',
  '  uses events: queue',
  '  effects { allow store.insert, events.publish }',
  '  contract {',
  '    public op send(message: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '      effects: store.insert, events.publish',
  '    }',
  '    public op ping(message: string) -> { ok: boolean } {',
  '      route: "POST /v1/ping"',
  '      effects: none',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> mysql',
  '  bind events -> redis(host: "q", port: 6379)',
  '}',
].join(String.fromCharCode(10));

const SEND_BODY = [
  'func opSend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tmsg, _ := in["message"].(string)',
  '\tif _, err := io.StoreInsert("order", arcodio.StoreRecord{"id": "o1", "state": "new"}); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tif _, err := io.QueuePublish("orders", map[string]any{"text": msg}); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn map[string]any{"ok": true}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

const PING_BODY = [
  'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\treturn map[string]any{"ok": true}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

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

async function waitFor(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

test(
  'a go sql+queue service publishes through the outbox and relays it',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gooutbox-e2e-'));
    const mysql = await fakeMysql();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'send.go'), SEND_BODY, 'utf8');
      await writeFile(join(dir, 'impl', 'ping.go'), PING_BODY, 'utf8');
      const result = await buildExample(parse(OUTBOX_SPEC, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'queue.go'))), 'queue.go is emitted');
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
        env: { ...process.env, PORT: String(port), MYSQL_URL: 'mysql://arcod:arcod@127.0.0.1:' + mysql.port + '/arcod', KV_DRIVER: 'memory', ARCod_MIGRATE: '0' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', async () => {
        try {
          return (await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
        } catch {
          return false;
        }
      });

      const ping = await fetch(url + '/v1/ping', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }) });
      assert.ok(ping.ok, 'ping answered ' + ping.status);
      assert.equal(mysql.queries.some((sql) => sql.startsWith('START TRANSACTION')), false, 'an effects-less op is not wrapped in a transaction');

      const sent = await fetch(url + '/v1/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }) });
      assert.ok(sent.ok, 'send answered ' + sent.status + ': ' + (await sent.text()));

      assert.ok(mysql.queries.some((sql) => sql === 'START TRANSACTION'), 'the effects op opens a transaction');
      assert.ok(mysql.queries.some((sql) => sql.startsWith('INSERT INTO ') && sql.includes('order')), 'the fact is written');
      assert.ok(mysql.queries.some((sql) => sql === 'COMMIT'), 'the fact and the event commit together');
      const row = mysql.outbox.find((item) => item.topic === 'orders');
      assert.ok(row, 'the publish wrote an outbox row, not the broker');
      const envelope = JSON.parse(row!.payload) as { payload: { text: string }; attempts: number; id: string };
      assert.deepEqual(envelope.payload, { text: 'hi' });
      assert.equal(envelope.attempts, 0);
      assert.match(envelope.id, /^[0-9a-f-]{36}$/, 'the envelope carries a message id');
      assert.notEqual(envelope.id, row!.id, 'the row handle and the envelope id are separate');

      await waitFor('the relay to mark the row published', () => row!.published !== null);
      assert.ok(mysql.queries.some((sql) => sql.startsWith('SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL')), 'the relay polls pending rows');
      assert.ok(mysql.queries.some((sql) => sql.startsWith('UPDATE arcod_outbox SET published_at = ')), 'the relay marks the row');
    } finally {
      service?.kill('SIGKILL');
      await mysql.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a failed go relay push leaves the outbox row pending for the next sweep',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gooutbox-fail-'));
    const mysql = await fakeMysql();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'send.go'), SEND_BODY, 'utf8');
      await writeFile(join(dir, 'impl', 'ping.go'), PING_BODY, 'utf8');
      await buildExample(parse(OUTBOX_SPEC, 'main.arc'), dir, { reference: true });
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
        env: { ...process.env, PORT: String(port), MYSQL_URL: 'mysql://arcod:arcod@127.0.0.1:' + mysql.port + '/arcod', KV_URL: 'redis://127.0.0.1:1/0', ARCod_MIGRATE: '0' },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', async () => {
        try {
          return (await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) })).ok;
        } catch {
          return false;
        }
      });
      const sent = await fetch(url + '/v1/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }) });
      assert.ok(sent.ok, 'send answered ' + sent.status + ': ' + (await sent.text()));
      await waitFor('the relay to try the pending row', () => mysql.queries.some((sql) => sql.startsWith('SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL')));
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(mysql.outbox.length, 1, 'the event row is written');
      assert.equal(mysql.outbox[0]!.published, null, 'an unreachable broker leaves the row pending');
      assert.equal(mysql.queries.some((sql) => sql.startsWith('UPDATE arcod_outbox SET published_at = ')), false, 'no row is marked when the push failed');
    } finally {
      service?.kill('SIGKILL');
      await mysql.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

