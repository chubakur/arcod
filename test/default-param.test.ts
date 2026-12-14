// B171: a parameter that declares a default is not required, and the boundary
// fills the declared literal for an omitted parameter in every runtime. Before
// this, 'currency: string = "EUR"' was published as optional by OpenAPI while
// Node, Python and Go all answered 400 'missing parameter currency' — the
// document and the service disagreed, and a caller who read the document saw
// a failure. A computed default, or a null on a non-'?' parameter, is A118.
//
// The live half drives a generated service of each language, like the
// required-param suite: the rule is proven where it runs, not only in text.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

function spec(language: string): string {
  return [
    'module defaultparam @0.1.0 {}',
    '',
    'error Invalid',
    '',
    'service Api : http {',
    '  language: ' + language,
    '',
    '  contract {',
    '    public op pick(currency: string = "EUR") -> string {',
    '      route: "POST /v1/pick"',
    '    }',
    '',
    '    public op page(limit: int = 20) -> int {',
    '      route: "GET /v1/page"',
    '    }',
    '',
    '    public op keep(note: string?) -> string {',
    '      route: "GET /v1/keep"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

const bodies = {
  node: {
    'pick.mjs': 'export async function pick(input, io) {\n  return { result: input.currency };\n}\n',
    'page.mjs': 'export async function page(input, io) {\n  return { result: input.limit };\n}\n',
    'keep.mjs': 'export async function keep(input, io) {\n  return { result: input.note === null ? "null" : String(input.note) };\n}\n',
  },
  python: {
    'pick.py': 'def pick(input, io):\n    return input.get("currency")\n',
    'page.py': 'def page(input, io):\n    return input.get("limit")\n',
    'keep.py': 'def keep(input, io):\n    return "null" if input.get("note") is None else str(input.get("note"))\n',
  },
  go: {
    'pick.go': 'func opPick(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tv, _ := in["currency"].(string)\n\treturn v, nil\n}\n',
    'page.go': 'func opPage(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn in["limit"], nil\n}\n',
    'keep.go': 'func opKeep(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\tif in["note"] == nil {\n\t\treturn "null", nil\n\t}\n\treturn in["note"], nil\n}\n',
  },
};

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // the socket is not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + base);
}

async function start(language: keyof typeof bodies): Promise<{ base: string; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-def-' + language + '-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  for (const [name, body] of Object.entries(bodies[language])) {
    await writeFile(join(implDir, name), body);
  }
  const mod = parse(spec(language), 'main.arc');
  await buildExample(mod, dir, { implDir });
  const serviceDir = join(dir, '.arcod', 'build', 'service');
  let command: string;
  let args: string[];
  if (language === 'go') {
    command = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', command, '.'], { cwd: serviceDir, encoding: 'utf8', env: { ...process.env, GOFLAGS: '-mod=mod' } });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
    args = [];
  } else if (language === 'python') {
    command = 'python3';
    args = [join(serviceDir, 'main.py')];
  } else {
    command = process.execPath;
    args = [join(serviceDir, 'index.mjs')];
  }
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(command, args, { env: { ...process.env, PORT: String(port), KV_DRIVER: 'memory', SQL_DRIVER: 'memory' }, stdio: 'ignore' });
  await waitForHealth(base);
  return {
    base,
    stop: async () => {
      child.kill('SIGTERM');
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function answer(base: string, path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const response = await fetch(base + path, init);
  return { status: response.status, body: await response.text() };
}

// A string result is raw text in the Node runtime and a JSON string in the
// Python and Go kits; a number is JSON in all three. Decode only a quoted form,
// so the literal 'null' the optional body returns stays a string.
function value(text: string): unknown {
  // The Go kit writes JSON with a trailing newline; the other two do not.
  const trimmed = text.trimEnd();
  return trimmed.startsWith('"') || /^-?\d+$/.test(trimmed) ? JSON.parse(trimmed) : trimmed;
}

test('a parameter default is a literal: a computed one is A118', () => {
  const bad = [
    'module bad @0.1.0 {}',
    '',
    'error Invalid',
    '',
    'service Api : http {',
    '  contract {',
    '    public op page(limit: int = other) -> int {',
    '      route: "GET /v1/page"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const diags = check(parse(bad, 'main.arc'));
  const named = diags.filter((diag) => diag.code === 'A118');
  assert.equal(named.length, 1, 'the parameter default is named once');
  assert.match(named[0].message, /default of parameter limit is invalid/);
  assert.equal(diags.filter((diag) => diag.code !== 'A118' && diag.severity === 'error').length, 0,
    'no other error: the rule names the default, not the body');

  const clean = check(parse(spec('node'), 'main.arc'));
  assert.equal(clean.filter((diag) => diag.severity === 'error').length, 0, 'a literal default is clean');
});

// The parser has no negative-number token, so `-1` arrives as a unary minus
// over the literal 1. It is still one static number, and a parameter default
// may carry it; a negated non-number is not a literal and stays A118.
test('a negative number is a literal parameter default', () => {
  const spec = [
    'module neg @0.1.0 {}',
    '',
    'error Invalid',
    '',
    'service Api : http {',
    '  contract {',
    '    public op page(offset: int = -1) -> int {',
    '      route: "GET /v1/page"',
    '    }',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const mod = parse(spec, 'main.arc');
  const diags = check(mod);
  assert.equal(diags.filter((diag) => diag.severity === 'error').length, 0, 'a negated number is a literal default');

  const doc = emitOpenapi(mod);
  const paths = doc.paths as Record<string, { get: { parameters: Array<{ name: string; schema: { default?: unknown } }> } }>;
  const offset = paths['/v1/page'].get.parameters.find((param) => param.name === 'offset');
  assert.ok(offset, 'offset is a query parameter');
  assert.equal(offset!.schema.default, -1, 'OpenAPI publishes the sign');

  const bad = check(parse(spec.replace('offset: int = -1', 'offset: int = -"x"'), 'main.arc'));
  const named = bad.filter((diag) => diag.code === 'A118');
  assert.equal(named.length, 1, 'a negated string is not a literal of an int');
  assert.match(named[0].message, /default of parameter offset is invalid/);
});

for (const language of ['node', 'python', 'go'] as const) {
  const skip = language === 'go' ? (hasGo ? false : 'no go toolchain on PATH')
    : language === 'python' ? (hasPython ? false : 'no python3 on PATH')
      : false;
  test('an omitted parameter reads its declared default (' + language + ')', { skip }, async () => {
    const service = await start(language);
    try {
      const omitted = await answer(service.base, '/v1/pick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(omitted.status, 201, 'the parameter is not required once it has a default');
      assert.equal(value(omitted.body), 'EUR', 'the body reads the declared literal');

      const noBody = await answer(service.base, '/v1/pick', { method: 'POST' });
      assert.equal(noBody.status, 201, 'a POST without a body omits every parameter');
      assert.equal(value(noBody.body), 'EUR');

      const sent = await answer(service.base, '/v1/pick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currency: 'USD' }),
      });
      assert.equal(sent.status, 201);
      assert.equal(value(sent.body), 'USD', 'an explicit value wins over the default');

      const explicitNull = await answer(service.base, '/v1/pick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currency: null }),
      });
      assert.equal(explicitNull.status, 400, 'a null is not the declared string');
      assert.match(explicitNull.body, /parameter currency must not be null/);

      // A typed default fills a URL parameter too, and the URL form coerces the
      // same way, so '?limit=5' and an omitted limit are one int in the body.
      const pageDefault = await answer(service.base, '/v1/page');
      assert.equal(pageDefault.status, 200);
      assert.equal(value(pageDefault.body), 20);

      const pageSent = await answer(service.base, '/v1/page?limit=5');
      assert.equal(pageSent.status, 200);
      assert.equal(value(pageSent.body), 5);

      const optional = await answer(service.base, '/v1/keep');
      assert.equal(optional.status, 200, 'a ? parameter without a default stays null');
      assert.equal(value(optional.body), 'null');
    } finally {
      await service.stop();
    }
  });
}
