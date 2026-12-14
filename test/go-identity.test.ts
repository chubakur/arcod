// B305 slice 2: the Go kit verifies bearer tokens against the provider JWKS
// (RS256, exp), answers 401 without an actor and 403 without a declared role,
// passes the verified actor to the body, and caches the JWKS.
//
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const spec = `module goidentity @0.1.0 {}

use capability arcod.std.kv @1
use capability arcod.std.identity @1

service Scanner : http {
  uses store: kv
  uses auth: identity
  roles: scanner
  language: go

  contract {
    public op open() -> string {
      route: "GET /v1/open"
      status: 200
    }

    auth op me() -> string {
      route: "GET /v1/me"
      status: 200
    }

    auth op scan() -> string {
      route: "POST /v1/scan"
      status: 200
      roles: scanner
    }

    auth op seed(id: string) -> string {
      route: "POST /v1/seed"
    }

    auth op owned(id: string) -> string {
      route: "GET /v1/owned/:id"
      owner: id
      status: 200
    }
  }
}

environment dev {
  bind store -> redis(host: "redis", port: 6379)
  bind auth -> keycloak(host: "idp", port: 8080)
}
`;

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const bodies: Record<string, string> = {
  open: 'func opOpen(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tif actor == nil {\n\t\treturn "anon", nil\n\t}\n\treturn actor.ID, nil\n}\n',
  me: 'func opMe(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn actor.Name + "|" + actor.Email + "|" + actor.ID, nil\n}\n',
  scan: 'func opScan(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tif !actor.HasRole("scanner") {\n\t\treturn "missing", nil\n\t}\n\treturn "scan:" + actor.ID, nil\n}\n',
  seed: 'func opSeed(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tid, _ := in["id"].(string)\n\tif err := io.KV.SetValue(id, map[string]any{"owner": "u-ann"}, 0); err != nil {\n\t\treturn nil, err\n\t}\n\treturn id, nil\n}\n',
  owned: 'func opOwned(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn actor.ID, nil\n}\n',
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

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

function token(privateKey: KeyObject, payload: Record<string, unknown>, kid = 'k1'): string {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(head + '.' + body), privateKey).toString('base64url');
  return head + '.' + body + '.' + signature;
}

test(
  'a go auth op verifies the bearer token by JWKS and guards roles',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const mod = parse(spec, 'main.arc');
    const diags = check(mod);
    assert.deepEqual(diags.filter((item) => item.severity === 'error'), [], JSON.stringify(diags));

    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = keys.publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
    let fetches = 0;
    const jwks = createHttpServer((request, response) => {
      if (request.url === '/realms/arcod/protocol/openid-connect/certs') {
        fetches += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1', n: jwk.n, e: jwk.e }] }));
        return;
      }
      response.writeHead(404).end();
    });
    const jwksPort = await freePort();
    await new Promise<void>((resolve) => jwks.listen(jwksPort, '127.0.0.1', () => resolve()));

    const dir = await mkdtemp(join(tmpdir(), 'arcod-goidentity-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      for (const [name, text] of Object.entries(bodies)) {
        await writeFile(join(implDir, name + '.go'), text, 'utf8');
      }
      await buildExample(mod, dir, { implDir });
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
        env: {
          ...process.env,
          PORT: String(port),
          KV_DRIVER: 'memory',
          KEYCLOAK_URL: 'http://127.0.0.1:' + jwksPort,
          KEYCLOAK_REALM: 'arcod',
          AUTH_DRIVER: '',
        },
        stdio: 'ignore',
      });
      await waitForHealth(url);

      const call = async (method: string, path: string, auth?: string): Promise<{ status: number; text: string }> => {
        const headers: Record<string, string> = {};
        if (auth) headers.authorization = auth;
        const response = await fetch(url + path, { method, headers });
        return { status: response.status, text: await response.text() };
      };

      const open = await call('GET', '/v1/open');
      assert.equal(open.status, 200, open.text);
      assert.equal(JSON.parse(open.text), 'anon');

      const anon = await call('GET', '/v1/me');
      assert.equal(anon.status, 401, 'anonymous auth op is Unauthorized: ' + anon.text);
      assert.deepEqual(JSON.parse(anon.text), { error: 'Unauthorized', message: 'unauthorized' });

      const garbage = await call('GET', '/v1/me', 'Bearer not.a.token');
      assert.equal(garbage.status, 401, garbage.text);

      const now = Math.floor(Date.now() / 1000);
      const expired = token(keys.privateKey, {
        sub: 'u-old',
        preferred_username: 'old',
        exp: now - 60,
        realm_access: { roles: ['scanner'] },
      });
      assert.equal((await call('GET', '/v1/me', 'Bearer ' + expired)).status, 401, 'an expired token is refused');

      const foreignToken = token(foreign.privateKey, {
        sub: 'u-eve',
        preferred_username: 'eve',
        exp: now + 600,
        realm_access: { roles: ['scanner'] },
      });
      assert.equal((await call('GET', '/v1/me', 'Bearer ' + foreignToken)).status, 401, 'a foreign signature is refused');

      const scanner = token(keys.privateKey, {
        sub: 'u-ann',
        preferred_username: 'ann',
        email: 'ann@example.com',
        exp: now + 600,
        realm_access: { roles: ['scanner'] },
      });
      const me = await call('GET', '/v1/me', 'Bearer ' + scanner);
      assert.equal(me.status, 200, me.text);
      assert.equal(JSON.parse(me.text), 'ann|ann@example.com|u-ann');

      const scan = await call('POST', '/v1/scan', 'Bearer ' + scanner);
      assert.equal(scan.status, 200, scan.text);
      assert.equal(JSON.parse(scan.text), 'scan:u-ann');

      const openWithToken = await call('GET', '/v1/open', 'Bearer ' + scanner);
      assert.equal(JSON.parse(openWithToken.text), 'u-ann', 'a public op still sees the verified actor');

      const plain = token(keys.privateKey, {
        sub: 'u-bob',
        preferred_username: 'bob',
        exp: now + 600,
        realm_access: { roles: ['viewer'] },
      });
      const denied = await call('POST', '/v1/scan', 'Bearer ' + plain);
      assert.equal(denied.status, 403, 'a token without the role is Forbidden: ' + denied.text);
      assert.deepEqual(JSON.parse(denied.text), { error: 'Forbidden', message: 'forbidden' });

      const seeded = await fetch(url + '/v1/seed', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + scanner },
        body: JSON.stringify({ id: 'r1' }),
      });
      assert.equal(seeded.status, 201, 'seed answered ' + seeded.status);
      const mine = await call('GET', '/v1/owned/r1', 'Bearer ' + scanner);
      assert.equal(mine.status, 200, mine.text);
      assert.equal(JSON.parse(mine.text), 'u-ann');
      const notMine = await call('GET', '/v1/owned/r1', 'Bearer ' + plain);
      assert.equal(notMine.status, 403, 'another owner is Forbidden: ' + notMine.text);
      assert.deepEqual(JSON.parse(notMine.text), { error: 'Forbidden', message: 'forbidden' });
      const missing = await call('GET', '/v1/owned/r2', 'Bearer ' + scanner);
      assert.equal(missing.status, 404, 'a missing record is NotFound: ' + missing.text);
      assert.deepEqual(JSON.parse(missing.text), { error: 'NotFound', message: 'not found' });

      assert.equal(fetches, 1, 'the JWKS was fetched once and cached');
    } finally {
      service?.kill('SIGKILL');
      await new Promise<void>((resolve) => jwks.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
