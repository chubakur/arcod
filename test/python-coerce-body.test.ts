// B233 live half: the Python runtime coerced every parameter as if it came
// from a URL: {"n": "3"} became 3, {"n": 3.7} became 3 and {"flag":
// "yes"} became True, while the Node runtime answers 400 for all three. The
// URL is text and is still parsed; the JSON body is typed and is only checked.
//
// Skipped while no python3 is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const spec = [
  'module pycoerce @0.1.0 {}',
  '',
  'service Typed : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op score(n: int) -> int {',
  '      route: "POST /v1/score"',
  '    }',
  '',
  '    public op rate(x: number) -> number {',
  '      route: "POST /v1/rate"',
  '    }',
  '',
  '    public op toggle(flag: bool) -> bool {',
  '      route: "POST /v1/toggle"',
  '    }',
  '',
  '    public op ask(n: int) -> int {',
  '      route: "GET /v1/ask"',
  '    }',
  '',
  '    public op pick(n: int) -> int {',
  '      route: "GET /v1/pick/:n"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const bodies: Record<string, string> = {
  score: 'def score(input, io):\n    return input["n"]\n',
  rate: 'def rate(input, io):\n    return input["x"]\n',
  toggle: 'def toggle(input, io):\n    return input["flag"]\n',
  ask: 'def ask(input, io):\n    return input["n"]\n',
  pick: 'def pick(input, io):\n    return input["n"]\n',
};

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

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
  throw new Error('the python service never answered /healthz at ' + url);
}

test(
  'a Python body keeps the JSON types it was sent, like the Node runtime',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pycoerce-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      for (const [name, text] of Object.entries(bodies)) {
        await writeFile(join(implDir, name + '.py'), text, 'utf8');
      }
      await buildExample(parse(spec, 'main.arc'), dir, { implDir });
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn('python3', [join(dir, '.arcod', 'build', 'service', 'main.py')], {
        env: { ...process.env, PORT: String(port) },
        stdio: 'ignore',
      });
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

      // A URL wins over a body for the same name, as in the Node and Go
      // runtimes: the query 5 is the value and the fraction in the body is
      // never read (B234).
      const both = await fetch(url + '/v1/score?n=5', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n: 3.7 }),
      });
      const bothText = await both.text();
      assert.equal(both.status, 201, 'a URL value wins over the body: ' + bothText);
      assert.equal(JSON.parse(bothText), 5);

      // A path capture is text too: "7" is the int 7, and a capture that is
      // not a number is the same 400 the Node runtime answers instead of the
      // ValueError a bare int() raised (B233).
      const pick = await fetch(url + '/v1/pick/7');
      assert.equal(pick.status, 200, 'a path int is coerced');
      assert.equal(JSON.parse(await pick.text()), 7);

      const badPick = await fetch(url + '/v1/pick/x');
      const badPickText = await badPick.text();
      assert.equal(badPick.status, 400, 'a non-numeric path capture is Invalid: ' + badPickText);
      assert.match(badPickText, /must be an integer/);

      // A URL still carries text: the query "4" is the int 4.
      const query = await fetch(url + '/v1/ask?n=4');
      assert.equal(query.status, 200, 'a query int is still coerced');
      assert.equal(JSON.parse(await query.text()), 4);
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
