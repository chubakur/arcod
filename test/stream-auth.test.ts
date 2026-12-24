// B210: a websocket is the same private data as the http route next to it,
// and a topic name is not a secret. A service with an identity cap now checks
// the handshake and answers 401 before 101; a service without one is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { startService } from './harness.ts';
import { parse } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';
import { check } from '../src/check.ts';



// A socket that stays open past the handshake, so the test can prove what a
// member's stream carries (B210: events still flow on an allowed topic).
function wsListen(base: string, query: string, headers: string[] = []): Promise<{ frames: string[]; close: () => void; status: string }> {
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
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let status = '';
    const frames: string[] = [];
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        status = buf.subarray(0, end).toString('utf8').split('\r\n')[0] ?? '';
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
    '  await io.publish(input.topic, { hello: 1 });',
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


// B210 slice: the grammar half of the owner's decision (a). The guard is an
// auth op with the stream modifier, carries no http route, and survives the
// formatter; the runtime call itself lands in the next slice.
test('an auth stream op parses as an actor check and keeps its modifier', () => {
  const guarded = spec.replace(
    '    auth op me() -> string {',
    '    auth stream op canJoin(topic: string) -> bool {' + String.fromCharCode(10) + '    }' + String.fromCharCode(10) + '    auth op me() -> string {',
  );
  const mod = parse(guarded, 'main.arc');
  const guard = mod.services[0]!.contract.find((op) => op.name === 'canJoin');
  assert.equal(guard?.streamGuard, true, 'the parser records the stream modifier');
  assert.equal(guard?.auth, true, 'a stream guard is an auth op');
  const printed = formatSource(guarded, 'main.arc');
  assert.match(printed, /auth stream op canJoin\(topic: string\) -> bool \{/);

  assert.throws(
    () => parse(guarded.replace('auth stream op', 'stream op'), 'main.arc'),
    /needs an actor/,
    'a stream guard without auth is refused',
  );
});


// B210: the guard body decides membership. ann may join room:1; bob is a
// valid token but not a member, and learns 403 before the upgrade — a refusal,
// not a silent drop.
test('a stream guard answers 403 to a valid actor the body refuses', async () => {
  const guarded = spec.replace(
    '    auth op me() -> string {',
    '    auth stream op canJoin(topic: string) -> bool {' + String.fromCharCode(10) + '    }' + String.fromCharCode(10) + '    auth op me() -> string {',
  );
  const canJoin = [
    'export async function canJoin(input, io) {',
    '  const actor = await io.actor();',
    "  return { result: Boolean(actor && actor.id === 'ann' && input.topic === 'room:1') };",
    '}',
  ].join(String.fromCharCode(10));
  const svc = await startService(guarded, { impl: { ...bodies, canJoin } });
  try {
    const allowed = await handshake(svc.base, '?topic=room:1', ['x-actor: ann']);
    assert.match(allowed, /^HTTP\/1\.1 101 Switching Protocols/, 'the member is upgraded: ' + allowed.split('\r\n')[0]);
    const refused = await handshake(svc.base, '?topic=room:1', ['x-actor: bob']);
    assert.match(refused, /^HTTP\/1\.1 403 Forbidden/, 'a non-member is refused: ' + refused.split('\r\n')[0]);
    assert.doesNotMatch(refused, /101 Switching Protocols/, 'no upgrade for the refused actor');
  } finally {
    await svc.stop();
  }
});


// A131 keeps the guard honest: the handshake can only ask a body that takes
// one topic and answers bool, and only a service with an actor and a stream.
test('A131 refuses a malformed stream guard and the shape check passes the real one', () => {
  const good = spec.replace(
    '    auth op me() -> string {',
    '    auth stream op canJoin(topic: string) -> bool {' + String.fromCharCode(10) + '    }' + String.fromCharCode(10) + '    auth op me() -> string {',
  );
  assert.deepEqual(
    check(parse(good, 'main.arc')).filter((item) => item.code === 'A131'),
    [],
    'the declared guard satisfies A131',
  );

  const bad = [
    'module bad @0.1.0 {}',
    'service Bad : http {',
    '  contract {',
    '    auth stream op canJoin(id: int) -> string {',
    '      route: "GET /v1/join"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const found = check(parse(bad, 'main.arc')).filter((item) => item.code === 'A131');
  const messages = found.map((item) => item.message).join(' | ');
  assert.match(messages, /does not use stream/, messages);
  assert.match(messages, /cannot name an actor/, messages);
  assert.match(messages, /must take exactly one topic: string/, messages);
  assert.match(messages, /must answer bool/, messages);
  assert.match(messages, /cannot declare an http route/, messages);
});


test('an allowed member receives the events a topic carries', async () => {
  const guarded = spec.replace(
    '    auth op me() -> string {',
    '    auth stream op canJoin(topic: string) -> bool {' + String.fromCharCode(10) + '    }' + String.fromCharCode(10) + '    auth op me() -> string {',
  );
  const canJoin = [
    'export async function canJoin(input, io) {',
    '  const actor = await io.actor();',
    "  return { result: Boolean(actor && actor.id === 'ann' && input.topic === 'room:1') };",
    '}',
  ].join(String.fromCharCode(10));
  const svc = await startService(guarded, { impl: { ...bodies, canJoin } });
  let live: { frames: string[]; close: () => void; status: string } | null = null;
  let second: { frames: string[]; close: () => void; status: string } | null = null;
  try {
    live = await wsListen(svc.base, '?topic=room:1', ['x-actor: ann']);
    assert.match(live.status, /^HTTP\/1\.1 101 Switching Protocols/, live.status);
    // A second member on the same topic: the in-memory hub fans out to every
    // attached client, not only to the first one in the set.
    second = await wsListen(svc.base, '?topic=room:1', ['x-actor: ann']);
    assert.match(second.status, /^HTTP\/1\.1 101 Switching Protocols/, second.status);
    const ping = await fetch(svc.base + '/v1/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'room:1' }),
    });
    assert.ok(ping.status === 200 || ping.status === 201, 'the publish route answered ' + ping.status + ': ' + (await ping.text()));
    for (let attempt = 0; attempt < 40 && (!live.frames.some((frame) => frame.includes('"hello":1')) || !second.frames.some((frame) => frame.includes('"hello":1'))); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(live.frames.some((frame) => frame.includes('"hello":1')), 'the member got the event: ' + live.frames.join(' | '));
    assert.ok(second.frames.some((frame) => frame.includes('"hello":1')), 'the second member on the topic got the event: ' + second.frames.join(' | '));
  } finally {
    live?.close();
    second?.close();
    await svc.stop();
  }
});


// B265: a browser cannot send an Authorization header, so the handshake token
// rides ?token=. The 401 check copied it into the header, but the guard body
// used to be called with the original request: io.actor() inside canJoin was
// null, and the owner of a topic was answered 403. The guard must see the same
// actor the handshake resolved. A real RS256 token proves it: the memory
// driver has no tokens, so the 401 path itself needs verification too.
test('a query token is the actor the stream guard sees', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'stream-auth-1';
  const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid, alg: 'RS256', use: 'sig' });
  const jwks = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
  const address = jwks.address();
  if (!address || typeof address === 'string') throw new Error('the fake JWKS did not bind a port');
  const mint = (sub: string): string => {
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ sub, preferred_username: sub, exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const signature = sign('RSA-SHA256', Buffer.from(head + '.' + claims), privateKey).toString('base64url');
    return head + '.' + claims + '.' + signature;
  };
  const guarded = spec.replace(
    '    auth op me() -> string {',
    '    auth stream op canJoin(topic: string) -> bool {' + String.fromCharCode(10) + '    }' + String.fromCharCode(10) + '    auth op me() -> string {',
  );
  const canJoin = [
    'export async function canJoin(input, io) {',
    '  const actor = await io.actor();',
    "  return { result: Boolean(actor && actor.id === 'ann' && input.topic === 'room:1') };",
    '}',
  ].join(String.fromCharCode(10));
  const svc = await startService(guarded, {
    impl: { ...bodies, canJoin },
    env: {
      AUTH_DRIVER: 'jwt',
      KEYCLOAK_URL: 'http://127.0.0.1:' + address.port,
      KEYCLOAK_REALM: 'arcod',
    },
  });
  try {
    const owner = await handshake(svc.base, '?topic=room:1&token=' + mint('ann'));
    assert.match(owner, /^HTTP\/1\.1 101 Switching Protocols/, 'the guard saw the owner from ?token=: ' + owner.split('\r\n')[0]);
    const other = await handshake(svc.base, '?topic=room:1&token=' + mint('bob'));
    assert.match(other, /^HTTP\/1\.1 403 Forbidden/, 'a valid token for a non-member is refused: ' + other.split('\r\n')[0]);
    const anon = await handshake(svc.base, '?topic=room:1');
    assert.match(anon, /^HTTP\/1\.1 401 Unauthorized/, 'no token is still 401: ' + anon.split('\r\n')[0]);
  } finally {
    await svc.stop();
    await new Promise<void>((resolve) => jwks.close(() => resolve()));
  }
});
