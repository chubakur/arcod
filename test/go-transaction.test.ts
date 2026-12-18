// B392 slice 6: a Go transactional op pins one postgres connection per
// request: BEGIN, every store call of the body, then COMMIT on success or
// ROLLBACK when the body fails. A fake postgres server records the SQL and
// its socket, so a statement outside the transaction would show up here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module gtx @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Order = { id: uuid, state: string }',
  'error Conflict',
  'service Shop : http {',
  '  language: go',
  '  uses store: sql',
  '  effects { allow store.insert }',
  '  contract {',
  '    transactional op place(id: uuid) -> Order {',
  '      route: "POST /v1/orders"',
  '      effects: store.insert',
  '      errors: Conflict',
  '    }',
  '  }',
  '}',
  'environment dev { bind store -> postgres }',
].join(String.fromCharCode(10));

const BODY = [
  'func opPlace(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tid, _ := in["id"].(string)',
  '\tif _, err := io.StoreInsert("Order", arcodio.StoreRecord{"id": id, "state": "new"}); err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\tif fail, _ := in["fail"].(bool); fail {',
  '\t\treturn nil, ErrConflict',
  '\t}',
  '\treturn map[string]any{"id": id, "state": "new"}, nil',
  '}',
  '',
].join(String.fromCharCode(10));

test('B392: Go transactional op runs BEGIN..COMMIT and rolls back on error', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A127'), [], 'go carries transactional op');
  const queries: Array<{ conn: number; sql: string }> = [];
  let nextConn = 0;
  const cstr = (value: string): Buffer => Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
  const message = (type: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(5);
    head.write(type, 0, 'utf8');
    head.writeInt32BE(payload.length + 4, 1);
    return Buffer.concat([head, payload]);
  };
  const server = createServer((socket: Socket) => {
    const conn = nextConn++;
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const total = buffer.readInt32BE(0);
          if (buffer.length < total) return;
          buffer = buffer.subarray(total);
          started = true;
          const ok = Buffer.alloc(4);
          socket.write(message('R', ok));
          socket.write(message('Z', Buffer.from('I')));
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]!);
        const length = buffer.readInt32BE(1);
        if (buffer.length < 1 + length) return;
        const payload = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type !== 'Q') continue;
        const sql = payload.toString('utf8').replace(/\0+$/, '');
        queries.push({ conn, sql });
        const tag = sql.startsWith('INSERT') ? 'INSERT 0 1' : sql.trim().split(/\s+/)[0]!;
        socket.write(message('C', cstr(tag)));
        socket.write(message('Z', Buffer.from('I')));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dbPort = (server.address() as { port: number }).port;
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gotx-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    await writeFile(join(implDir, 'ops.go'), BODY, 'utf8');
    const built = await buildExample(mod, dir, { implDir });
    const serviceDir = join(dir, '.arcod', 'build', 'service');
    const binary = join(dir, 'service');
    const build = spawnSync('go', ['build', '-o', binary, '.'], { cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
    assert.equal(build.status, 0, 'go build failed: ' + build.stderr);
    const port = await freePort();
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port), ARCod_MIGRATE: '0', PG_URL: 'postgres://arcod@127.0.0.1:' + dbPort + '/arcod' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try { if ((await fetch(base + '/healthz')).ok) { up = true; break; } } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + stderr);
    const post = async (body: object) => {
      const response = await fetch(base + '/v1/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, text: await response.text() };
    };
    const ok = await post({ id: 'o1' });
    assert.equal(ok.status, 201, ok.text);
    const first = queries.slice();
    queries.length = 0;
    const fail = await post({ id: 'o2', fail: true });
    assert.equal(fail.status, 409, fail.text);
    const second = queries.slice();
    const shape = (list: Array<{ conn: number; sql: string }>) => list.map((item) => item.sql.trim().split(/\s+/)[0]);
    assert.deepEqual(shape(first), ['BEGIN', 'INSERT', 'COMMIT'], JSON.stringify(first));
    assert.deepEqual(shape(second), ['BEGIN', 'INSERT', 'ROLLBACK'], JSON.stringify(second));
    assert.equal(new Set(first.map((q) => q.conn)).size, 1, 'exactly one connection for the transaction');
    assert.equal(new Set(second.map((q) => q.conn)).size, 1, 'exactly one connection for the failed transaction');
  } finally {
    if (child) child.kill('SIGTERM');
    server.close();
  }
});
