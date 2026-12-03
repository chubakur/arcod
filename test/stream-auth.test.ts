// B210: a websocket is the same private data as the http route next to it,
// and a topic name is not a secret. A service with an identity cap now checks
// the handshake and answers 401 before 101; a service without one is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { startService } from './harness.ts';

const spec = [
  'module m @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.identity @1',
  'use capability arcod.std.stream @1',
  'error Unauthorized',
  'service Room : http {',
  '  uses store: kv',
  '  uses stream: stream',
  '  uses auth: identity',
  '  effects { allow store.get, store.set, stream.publish, auth.actor }',
  '  contract {',
  '    auth op me() -> string {',
  '      route: "GET /v1/me"',
  '      effects: auth.actor',
  '      errors: Unauthorized',
  '    }',
  '    public op ping(topic: string) -> bool {',
  '      route: "POST /v1/ping"',
  '      effects: stream.publish',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const bodies = {
  me: [
    'export async function me(input, io) {',
    '  const actor = await io.actor();',
    "  if (!actor) return { error: 'Unauthorized' };",
    '  return { result: actor.id };',
    '}',
  ].join(String.fromCharCode(10)),
  ping: [
    'export async function ping(input, io) {',
    '  await io.streamPublish(input.topic, JSON.stringify({ hello: 1 }));',
    '  return { result: true };',
    '}',
  ].join(String.fromCharCode(10)),
};

// A raw socket is enough: the test reads the http answer the server writes
// before the upgrade, which is exactly what a browser client sees as a failed
// connection.
function handshake(base: string, query: string, headers: string[] = []): Promise<string> {
  const port = Number(new URL(base).port);
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /ws' + query + ' HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...headers,
        '',
        '',
      ].join('\r\n'));
    });
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      // A refusal is one short http answer and the server closes; an upgrade
      // keeps the socket open and sends the ready frame right after. A short
      // grace period collects both without waiting for the socket to end.
      if (timer) clearTimeout(timer);
      timer = setTimeout(done, 150);
    });
    socket.on('close', done);
    socket.on('error', reject);
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('handshake timed out')); });
  });
}

test('an anonymous handshake is refused with 401 before the upgrade', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const answer = await handshake(svc.base, '?topic=room:1');
    assert.match(answer, /^HTTP\/1\.1 401 Unauthorized/, 'the client learns it is unauthorized: ' + answer.split('\r\n')[0]);
    assert.doesNotMatch(answer, /101 Switching Protocols/, 'no upgrade happened');
  } finally {
    await svc.stop();
  }
});

test('a handshake with an actor upgrades and is ready', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const answer = await handshake(svc.base, '?topic=room:1', ['x-actor: ann']);
    assert.match(answer, /^HTTP\/1\.1 101 Switching Protocols/, 'the identity driver accepted the actor');
    assert.match(answer, /"type":"ready"/, 'the ready frame follows the upgrade');
  } finally {
    await svc.stop();
  }
});

test('a service without identity keeps its stream open', async () => {
  const open = spec.replace('use capability arcod.std.identity @1', '').replace('  uses auth: identity', '');
  const svc = await startService(open, { impl: { ping: bodies.ping } });
  try {
    const answer = await handshake(svc.base, '?topic=room:1');
    assert.match(answer, /^HTTP\/1\.1 101 Switching Protocols/, 'nothing to check against, so the stream is unchanged');
  } finally {
    await svc.stop();
  }
});
