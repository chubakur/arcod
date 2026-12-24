// B392: a Python service carries the stream capability — the /ws handshake,
// topic subscription, ready frame and io.publish over the same JSON wire as
// the Node kit. Memory hub: no broker needed for one replica.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { freePort } from './harness.ts';

const SPEC = [
  'module pstream @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'service Hub : http {',
  '  language: python',
  '  uses stream: stream',
  '  effects { allow stream.publish }',
  '  contract {',
  '    public op send(x: string) -> int { route: "POST /v1/send" effects: stream.publish }',
  '  }',
  '}',
  'environment dev { bind stream -> websocket }',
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
      ].join(String.fromCharCode(13, 10)));
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let status = '';
    const frames: string[] = [];
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf(String.fromCharCode(13, 10) + String.fromCharCode(13, 10));
        if (end < 0) return;
        status = buf.subarray(0, end).toString('utf8').split(String.fromCharCode(10))[0] ?? '';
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
      ].join(String.fromCharCode(13, 10)));
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
    socket.setTimeout(3000, () => socket.destroy());
  });
}

test('B392: Python stream serves /ws, ready frame and io.publish', async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.code === 'A115'), [], 'python carries stream');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'send.py'), [
    'def send(input, io):',
    '    return io.publish("room:" + input["x"], {"type": "changed", "n": 1})',
    '',
  ].join('\n'), 'utf8');
  const built = await buildExample(mod, dir, { implDir });
  const port = await freePort();
  let child: ChildProcess | null = null;
  const clients: Array<{ close: () => void }> = [];
  try {
    child = spawn('python3', [join(built.dir, 'service', 'main.py')], {
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    const base = 'http://127.0.0.1:' + port;
    let up = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const probe = await fetch(base + '/healthz');
        if (probe.ok) { up = true; break; }
      } catch (ignored) {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'python service started: ' + stderr);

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
    assert.equal(await answer.text(), '2', 'publish answers the number of attached clients');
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
    assert.equal(await again.text(), '1', 'a closed listener no longer counts');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(a.frames.length, 3, 'the remaining listener got the second event');
    assert.equal(a2.frames.length, 2, 'the closed listener got nothing more');

    const nobody = await fetch(base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'nobody' }),
    });
    assert.equal(nobody.status, 201);
    assert.equal(await nobody.text(), '0', 'a topic with no listeners answers 0');

    const missing = await handshake(port, '');
    assert.match(missing, /^HTTP\/1\.1 400 Bad Request/, 'a missing topic is refused before 101');
    const plain = await fetch(base + '/ws');
    assert.equal(plain.status, 404, 'a plain GET /ws is an ordinary unknown route');
  } finally {
    for (const client of clients) client.close();
    if (child) child.kill('SIGTERM');
  }
});

const KV_SPEC = [
  'module pstreamkv @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'use capability arcod.std.kv @1',
  'service Hub : http {',
  '  language: python',
  '  uses store: kv',
  '  uses stream: stream',
  '  effects { allow store.get, stream.publish }',
  '  contract {',
  '    public op send(x: string) -> int { route: "POST /v1/send" effects: stream.publish }',
  '    public op get(k: string) -> string { route: "GET /v1/k/:k" effects: store.get }',
  '  }',
  '}',
  'environment dev { bind store -> redis bind stream -> websocket }',
].join(String.fromCharCode(10));

test('B392: Python stream wraps the store facade instead of replacing it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystream-kv-'));
  try {
    const built = await buildExample(parse(KV_SPEC, 'main.arc'), dir, { reference: true, implDir: null });
    const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
    assert.match(main, /IO = StreamIo\(arcodio\.connect\(\)\)/);
    assert.match(main, /def publish\(self, topic, message\):\n        return ws_publish\(topic, message\)/);
    const py = spawnSync('python3', ['-m', 'py_compile', join(built.dir, 'service', 'main.py'), join(built.dir, 'service', 'arcodio.py')], { encoding: 'utf8' });
    assert.equal(py.status, 0, py.stderr || py.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
