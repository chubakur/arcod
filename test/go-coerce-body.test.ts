// B232 live half: a go body reads typed values, and the JSON body keeps its
// JSON types. The Go runtime used to coerce every parameter as if it came from
// a URL: {"n": "3"} became 3 and {"n": 3.7} became 3, while the Node runtime
// answers 400 for both. One contract must not answer differently per kit.
//
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = `module gocoerce @0.1.0 {}

service Typed : http {
  language: go

  contract {
    public op score(n: int) -> int {
      route: "POST /v1/score"
    }

    public op rate(x: number) -> number {
      route: "POST /v1/rate"
    }

    public op toggle(flag: bool) -> bool {
      route: "POST /v1/toggle"
    }

    public op ask(n: int) -> int {
      route: "GET /v1/ask"
    }
  }
}

environment dev {}
`;

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const bodies: Record<string, string> = {
  score: 'func opScore(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tn, _ := in["n"].(int64)\n\treturn n, nil\n}\n',
  rate: 'func opRate(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tx, _ := in["x"].(float64)\n\treturn x, nil\n}\n',
  toggle: 'func opToggle(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tflag, _ := in["flag"].(bool)\n\treturn flag, nil\n}\n',
  ask: 'func opAsk(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tn, _ := in["n"].(int64)\n\treturn n, nil\n}\n',
};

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

test(
  'a go body keeps the JSON types it was sent, like the Node runtime',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gocoerce-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      for (const [name, text] of Object.entries(bodies)) {
        await writeFile(join(implDir, name + '.go'), text, 'utf8');
      }
      await buildExample(parse(spec, 'main.arc'), dir, { implDir });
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
      service = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
      await waitForHealth(url);

      const post = async (path: string, body: unknown): Promise<{ status: number; text: string }> => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, text: await response.text() };
      };

      const ok = await post('/v1/score', { n: 3 });
      assert.equal(ok.status, 201, 'an int in a JSON body is accepted: ' + ok.text);
      assert.equal(JSON.parse(ok.text), 3);

      const fraction = await post('/v1/score', { n: 3.7 });
      assert.equal(fraction.status, 400, 'a fraction is not truncated into an int: ' + fraction.text);
      assert.match(fraction.text, /must be an integer/);

      const quoted = await post('/v1/score', { n: '3' });
      assert.equal(quoted.status, 400, 'a JSON string is not an int, as in Node: ' + quoted.text);

      const rate = await post('/v1/rate', { x: 2.5 });
      assert.equal(rate.status, 201, rate.text);
      assert.equal(JSON.parse(rate.text), 2.5);

      const quotedRate = await post('/v1/rate', { x: '2.5' });
      assert.equal(quotedRate.status, 400, 'a JSON string is not a number: ' + quotedRate.text);

      const toggle = await post('/v1/toggle', { flag: true });
      assert.equal(toggle.status, 201, toggle.text);
      assert.equal(JSON.parse(toggle.text), true);

      const quotedBool = await post('/v1/toggle', { flag: 'true' });
      assert.equal(quotedBool.status, 400, 'a JSON string is not a bool: ' + quotedBool.text);

      // A URL still carries text: the query "4" is the int 4.
      const query = await fetch(url + '/v1/ask?n=4');
      assert.equal(query.status, 200, 'a query int is still coerced: ' + (await query.text()));
      assert.equal(JSON.parse(await (await fetch(url + '/v1/ask?n=4')).text()), 4);
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
