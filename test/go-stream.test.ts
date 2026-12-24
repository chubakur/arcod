// B392: a Go service carries the stream capability — /ws handshake, topic
// subscription, ready frame and io.Publish over the same JSON wire as Node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const CRLF = String.fromCharCode(13, 10);

const SPEC = [
  'module gstream @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'service Hub : http {',
  '  language: go',
  '  uses stream: stream',
  '  effects { allow stream.publish }',
  '  contract {',
  '    public op send(x: string) -> int { route: "POST /v1/send" effects: stream.publish }',
  '  }',
  '}',
  'environment dev { bind stream -> websocket }',
].join(String.fromCharCode(10));

const OPS = [
  'func opSend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '\tname, _ := in["x"].(string)',
  '\tn, err := io.Publish("room:"+name, map[string]any{"type": "changed", "n": 1})',
  '\tif err != nil {',
  '\t\treturn nil, err',
  '\t}',
  '\treturn n, nil',
  '}',
  '',
].join(String.fromCharCode(10));

function wsOpen(port: number, query: string): Promise<{ frames: string[]; close: () => void; status: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /ws' + query + ' HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join(CRLF));
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let status = '';
    const frames: string[] = [];
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf(CRLF + CRLF);
        if (end < 0) return;
        status = buf.subarray(0, end).toString('utf8').split(CRLF)[0] ?? '';
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({ frames, close: () => socket.destroy(), status });
      }
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        let length = buf[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buf.length < 4) return;
          length = buf.readUInt16BE(2);
          offset = 4;
        }
        if (buf.length < offset + length) return;
        const payload = buf.subarray(offset, offset + length).toString('utf8');
        buf = buf.subarray(offset + length);
        if (opcode === 0x1) frames.push(payload);
      }
    });
    socket.on('error', reject);
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('socket timed out')); });
  });
}

function handshake(port: number, query: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /ws' + query + ' HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join(CRLF));
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
    socket.setTimeout(3000, () => socket.destroy());
  });
}

test('B392: Go stream serves /ws, ready frame and io.Publish', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A134'), [], 'go carries stream');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gostream-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'ops.go'), OPS, 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const serviceDir = join(built.dir, 'service');
  const binary = join(dir, 'gstream');
  const compile = spawnSync('go', ['build', '-o', binary, '.'], {
    cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
  });
  assert.equal(compile.status, 0, compile.stderr + compile.stdout);
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let child: ReturnType<typeof spawn> | null = null;
  const clients: Array<{ close: () => void }> = [];
  let log = '';
  try {
    child = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'go service started: ' + log);
    const a = await wsOpen(port, '?topic=room:a');
    clients.push(a);
    assert.match(a.status, /101 Switching Protocols/, 'the handshake upgrades');
    // A second listener on the same topic: the memory hub must fan out to
    // every attached client, not only to the first one in the set.
    const a2 = await wsOpen(port, '?topic=room:a');
    clients.push(a2);
    const b = await wsOpen(port, '?topic=room:b');
    clients.push(b);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(a.frames.map((frame) => JSON.parse(frame)), [{ type: 'ready', topic: 'room:a' }]);
    assert.deepEqual(a2.frames.map((frame) => JSON.parse(frame)), [{ type: 'ready', topic: 'room:a' }]);
    const answer = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'a' }),
    });
    assert.equal(answer.status, 201);
    assert.equal((await answer.text()).trim(), '2', 'publish answers the number of attached clients');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(a.frames.slice(1).map((frame) => JSON.parse(frame)), [{ type: 'changed', n: 1 }]);
    assert.deepEqual(a2.frames.slice(1).map((frame) => JSON.parse(frame)), [{ type: 'changed', n: 1 }], 'both listeners on the topic get the event');
    assert.deepEqual(b.frames.slice(1), [], 'another topic stays quiet');

    // A closed listener leaves the hub: the next publish counts only the one
    // still attached and reaches just that one.
    a2.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const again = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'a' }),
    });
    assert.equal(again.status, 201);
    assert.equal((await again.text()).trim(), '1', 'a closed listener no longer counts');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(a.frames.length, 3, 'the remaining listener got the second event');
    assert.equal(a2.frames.length, 2, 'the closed listener got nothing more');

    const nobody = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'nobody' }),
    });
    assert.equal(nobody.status, 201);
    assert.equal((await nobody.text()).trim(), '0', 'a topic with no listeners answers 0');
    const missing = await handshake(port, '');
    assert.match(missing, /^HTTP\/1\.1 400 Bad Request/, 'a missing topic is refused before 101');
    const plain = await fetch(base + '/ws');
    assert.equal(plain.status, 404, 'a plain GET /ws is an ordinary unknown route');
  } finally {
    for (const client of clients) client.close();
    if (child) child.kill('SIGTERM');
  }
});

const AUTH_SPEC = [
  'module gauth @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'use capability arcod.std.identity @1',
  'service Feed : http {',
  '  language: go',
  '  uses stream: stream',
  '  uses auth: identity',
  '  contract {',
  '    auth op me() -> string { route: "GET /v1/me" }',
  '    op send(x: string) -> int { route: "POST /v1/send" }',
  '  }',
  '}',
  'environment dev { bind stream -> websocket }',
].join(String.fromCharCode(10));

test('B392: a Go stream with identity checks the bearer token in the handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gostream-auth-'));
  try {
    const built = await buildExample(parse(AUTH_SPEC, 'main.arc'), dir, { reference: true, implDir: null });
    const stream = await readFile(join(built.dir, 'service', 'arcodio', 'stream.go'), 'utf8');
    assert.match(stream, /ActorFromRequest\(r\)/);
    assert.match(stream, /StatusUnauthorized/);
    assert.match(stream, /r\.URL\.Query\(\)\.Get\("token"\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
