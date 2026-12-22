// B210: the Go websocket handshake asks the auth stream op canJoin before it
// answers 101, the same guard the Node kit calls. A false answer is 403, a
// missing token is 401, and the guard body sees the verified actor and topic.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, connect } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const CRLF = String.fromCharCode(13, 10);

const SPEC = [
  'module gguard @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'use capability arcod.std.identity @1',
  'service Feed : http {',
  '  language: go',
  '  uses stream: stream',
  '  uses auth: identity',
  '  effects { allow stream.publish }',
  '  contract {',
  '    auth stream op canJoin(topic: string) -> bool {',
  '    }',
  '    auth op me() -> string { route: "GET /v1/me" }',
  '    public op send(x: string) -> int { route: "POST /v1/send" effects: stream.publish }',
  '  }',
  '}',
  'environment dev {',
  '  bind stream -> websocket',
  '  bind auth -> keycloak(host: "idp", port: 8080)',
  '}',
].join(String.fromCharCode(10));

const BODIES: Record<string, string> = {
  canJoin: [
    'func opCanJoin(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\ttopic, _ := in["topic"].(string)',
    '\tif actor == nil {',
    '\t\treturn false, nil',
    '\t}',
    '\treq := io.Request()',
    '\tif req == nil || req.Headers["x-probe"] != "1" {',
    '\t\treturn false, nil',
    '\t}',
    '\treturn actor.ID == "u-ann" && topic == "room:1", nil',
    '}',
    '',
  ].join(String.fromCharCode(10)),
  me: 'func opMe(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn actor.ID, nil\n}\n',
  send: 'func opSend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn 0, nil\n}\n',
};

function freePort(): Promise<number> {
  const probe = createNetServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function handshake(port: number, query: string, headers: string[] = []): Promise<string> {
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

function token(privateKey: KeyObject, payload: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(head + '.' + body), privateKey).toString('base64url');
  return head + '.' + body + '.' + signature;
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

test('B210: a Go stream guard answers 403 to an actor the body refuses', { skip: hasGo ? false : 'no go toolchain' }, async () => {
  const mod = parse(SPEC, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), [], JSON.stringify(check(mod)));

  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = keys.publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
  const jwks = createHttpServer((request, response) => {
    if (request.url === '/realms/arcod/protocol/openid-connect/certs') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1', n: jwk.n, e: jwk.e }] }));
      return;
    }
    response.writeHead(404).end();
  });
  const jwksPort = await freePort();
  await new Promise<void>((resolve) => jwks.listen(jwksPort, '127.0.0.1', () => resolve()));

  const dir = await mkdtemp(join(tmpdir(), 'arcod-goguard-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    for (const [name, text] of Object.entries(BODIES)) {
      await writeFile(join(implDir, name + '.go'), text, 'utf8');
    }
    const built = await buildExample(mod, dir, { implDir });
    const serviceDir = join(built.dir, 'service');
    const main = await (await import('node:fs/promises')).readFile(join(serviceDir, 'main.go'), 'utf8');
    assert.match(main, /arcodio\.WSCanJoin = func/, 'main wires the guard callback');
    const ops = await (await import('node:fs/promises')).readFile(join(serviceDir, 'ops.go'), 'utf8');
    assert.match(ops, /func opCanJoin\(/, 'the guard body is part of ops.go');
    const binary = join(dir, 'gguard');
    const compile = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(compile.status, 0, compile.stderr + compile.stdout);
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    child = spawn(binary, [], {
      env: {
        ...process.env,
        PORT: String(port),
        KEYCLOAK_URL: 'http://127.0.0.1:' + jwksPort,
        KEYCLOAK_REALM: 'arcod',
        AUTH_DRIVER: '',
      },
      stdio: 'ignore',
    });
    await waitForHealth(url);

    const plain = await fetch(url + '/ws');
    assert.equal(plain.status, 404, 'a plain GET /ws is an ordinary unknown route, not a 401');
    const now = Math.floor(Date.now() / 1000);
    const ann = token(keys.privateKey, {
      sub: 'u-ann', preferred_username: 'ann', exp: now + 600,
      realm_access: { roles: ['viewer'] },
    });
    const bob = token(keys.privateKey, {
      sub: 'u-bob', preferred_username: 'bob', exp: now + 600,
      realm_access: { roles: ['viewer'] },
    });

    const allowed = await handshake(port, '?topic=room:1&token=' + ann, ['x-probe: 1']);
    assert.match(allowed, /^HTTP\/1\.1 101 Switching Protocols/, 'the member enters: ' + allowed.split(CRLF)[0]);
    const wrongTopic = await handshake(port, '?topic=room:9&token=' + ann, ['x-probe: 1']);
    assert.match(wrongTopic, /^HTTP\/1\.1 403 Forbidden/, 'another topic is refused: ' + wrongTopic.split(CRLF)[0]);
    const notMember = await handshake(port, '?topic=room:1&token=' + bob, ['x-probe: 1']);
    assert.match(notMember, /^HTTP\/1\.1 403 Forbidden/, 'a non-member is refused: ' + notMember.split(CRLF)[0]);
    assert.doesNotMatch(notMember, /101 Switching Protocols/, 'no upgrade for the refused actor');
    const noHeader = await handshake(port, '?topic=room:1&token=' + ann);
    assert.match(noHeader, /^HTTP\/1\.1 403 Forbidden/, 'the guard sees the handshake request: ' + noHeader.split(CRLF)[0]);
    const anonymous = await handshake(port, '?topic=room:1', ['x-probe: 1']);
    assert.match(anonymous, /^HTTP\/1\.1 401 Unauthorized/, 'no token is refused before the guard: ' + anonymous.split(CRLF)[0]);
  } finally {
    if (child) child.kill('SIGTERM');
    await new Promise<void>((resolve) => jwks.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('B210: a Go impl build without the guard body names canJoin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-goguard-miss-'));
  try {
    const implDir = join(dir, 'impl');
    await mkdir(implDir, { recursive: true });
    for (const name of ['me', 'send']) {
      await writeFile(join(implDir, name + '.go'), BODIES[name]!, 'utf8');
    }
    await assert.rejects(
      buildExample(parse(SPEC, 'main.arc'), dir, { implDir }),
      /no Go body for canJoin/,
      'impl mode requires the stream guard body, like every other Go op',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
