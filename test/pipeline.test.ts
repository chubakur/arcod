import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { formatPipeline, runPipeline, type PipelineResult } from '../src/pipeline.ts';

// `arcod make` is one loop with five exits, and every exit is a decision the
// user has to understand: did we talk to the model, did we rebuild, did we run
// the examples? These tests pin the branches the happy path never reaches.

const BARE = `module demo @0.1.0 {
  meta {
    owner: "@you"
    status: draft
    since: "2026-11-17"
  }
}

service Ping : http {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
      post: result == "pong"
    }
  }
}
`;

const WITH_EXAMPLE = `module demo @0.1.0 {
  meta {
    owner: "@you"
    status: draft
    since: "2026-11-17"
  }
}

service Ping : http {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
      post: result == "pong"
    }

    public op echo(text: string) -> string {
      route: "POST /v1/echo"
      post: result == text
    }
  }

  examples {
    example ping_ok {
      when { let r = ping() }
      then { r == "pong" }
    }
  }
}
`;

async function project(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pipeline-'));
  await writeFile(join(dir, 'main.arc'), source, 'utf8');
  return dir;
}

test('formatPipeline marks skipped, ok and failed steps apart', () => {
  const result: PipelineResult = {
    ok: false,
    dir: '/tmp/x',
    buildDir: '/tmp/x/.arcod/build',
    steps: [
      { name: 'check', ok: true, detail: '0 error(s)', ms: 2 },
      { name: 'prompts', ok: true, detail: 'nothing to ask', skipped: true, ms: 0 },
      { name: 'impl', ok: false, detail: '1 failed', error: 'ping: model timed out', ms: 30 },
    ],
  };
  const text = formatPipeline(result, 'demo@0.1.0');
  assert.match(text, /^arcod make: demo@0\.1\.0/);
  assert.match(text, /check +ok +0 error\(s\)/);
  assert.match(text, /prompts +skip +nothing to ask/);
  assert.match(text, /impl +fail +1 failed/);
  assert.match(text, /\n {11}ping: model timed out/);
  assert.match(text, /stopped in 32 ms$/);
  assert.doesNotMatch(text, /done in/, 'a failed pipeline never claims to be done');
});

test('a scaffold build with no tests still walks every step', async () => {
  const dir = await project(WITH_EXAMPLE);
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), dir, {
    skipImpl: true,
    noTest: true,
  });
  assert.ok(result.ok, JSON.stringify(result.steps));
  assert.deepEqual(result.steps.map((step) => step.name), ['check', 'prompts', 'impl', 'build', 'test']);
  assert.match(result.steps[2].detail, /skipped \(--skip-impl\)/);
  assert.match(result.steps[3].detail, /^scaffold · /);
  assert.match(result.steps[4].detail, /skipped \(--no-test\)/);
  assert.ok(result.buildDir && result.buildDir.endsWith(join('.arcod', 'build')));
  // The two manifest locations must hold the same task list: the build writes
  // the one inside prompts/, the prompts step must not leave an older copy.
  const loose = JSON.parse(await readFile(join(result.buildDir, 'prompts.json'), 'utf8'));
  const beside = JSON.parse(await readFile(join(result.buildDir, 'prompts', 'manifest.json'), 'utf8'));
  assert.deepEqual(beside, loose);
});

test('bodies already in impl/ skip both the model and the rewrite', async () => {
  const dir = await project(WITH_EXAMPLE);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ping.mjs'), 'export async function ping() { return "pong"; }\n', 'utf8');
  await writeFile(join(dir, 'impl', 'echo.mjs'), 'export async function echo(input) { return input.text; }\n', 'utf8');
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), dir, { noTest: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const prompts = result.steps.find((step) => step.name === 'prompts')!;
  assert.ok(prompts.skipped);
  assert.match(prompts.detail, /2\/2 bodies already in impl\//);
  const impl = result.steps.find((step) => step.name === 'impl')!;
  assert.ok(impl.skipped);
  assert.match(impl.detail, /use --force to regenerate/);
});

test('make counts impl/<op>.py as an existing body for a python service', async () => {
  const SPEC = `module pydemo @0.1.0 {}

service Py : http {
  language: python

  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}

environment dev {
  deploy docker
}
`;
  const dir = await project(SPEC);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ping.py'), 'def ping(input, io):\n    return "pong"\n', 'utf8');
  const result = await runPipeline(parse(SPEC, 'main.arc'), dir, { noTest: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const prompts = result.steps.find((step) => step.name === 'prompts')!;
  assert.ok(prompts.skipped);
  assert.match(prompts.detail, /1\/1 bodies already in impl\//);
  const impl = result.steps.find((step) => step.name === 'impl')!;
  assert.ok(impl.skipped);
  assert.match(impl.detail, /use --force to regenerate/);
});

test('a spec with no examples reports the test step as skipped, not passed', async () => {
  const dir = await project(BARE);
  const result = await runPipeline(parse(BARE, 'main.arc'), dir, { skipImpl: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const testStep = result.steps.find((step) => step.name === 'test')!;
  assert.ok(testStep.skipped);
  assert.match(testStep.detail, /nothing to check/);
});

// A model that reaches for the network produces a body runImpl refuses. The
// failure has to stop `make` at the impl step with the operation named, not
// fall through to a build that would embed a body nobody accepted.
test('a model body that fails the sandbox stops the pipeline at impl', async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ response: 'export async function ping() {\n  await fetch("http://example.com");\n  return "pong";\n}' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const dir = await project(BARE);
    const result = await runPipeline(parse(BARE, 'main.arc'), dir, { endpoint, noTest: true });
    assert.equal(result.ok, false);
    const impl = result.steps.find((step) => step.name === 'impl')!;
    assert.equal(impl.ok, false);
    assert.match(impl.detail, /1 failed/);
    assert.match(impl.error ?? '', /body must not use raw network/);
    assert.ok(!result.steps.some((step) => step.name === 'build'), 'nothing is built from a refused body');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a body that breaks its example fails the pipeline and names the example', async () => {
  const dir = await project(WITH_EXAMPLE);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ping.mjs'), 'export async function ping() { return "nope"; }\n', 'utf8');
  await writeFile(join(dir, 'impl', 'echo.mjs'), 'export async function echo(input) { return input.text; }\n', 'utf8');
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), dir, { skipImpl: true });
  assert.equal(result.ok, false);
  const testStep = result.steps.find((step) => step.name === 'test')!;
  assert.equal(testStep.ok, false);
  assert.match(testStep.detail, /failed/);
  assert.match(testStep.error ?? '', /ping_ok/);
});


const ATOMIC_CONSUME = `module demo @0.1.0 {
  meta {
    owner: "@you"
    status: draft
    since: "2026-11-22"
  }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type MessageId = uuid
type Body = bytes(min: 1, max: 64kb)

error NotFound
error Invalid

service Notes : http {
  uses store: kv(ttl: 900s)
  uses uuid: ids

  effects {
    allow store.get, store.set, store.del, store.has, uuid.new
    deny net, fs, exec
  }

  rules {
    atomic read { get; del }
  }

  contract {
    public op create(body: Body) -> MessageId {
      route: "POST /v1/notes"
      errors: Invalid
      post: result != null
    }

    public op read(id: MessageId) -> Body {
      route: "GET /v1/notes/:id"
      errors: NotFound
      post: !store.has(id)
    }
  }

  examples {
    example create_and_read {
      when { let id = create("hi") }
      then {
        read(id) == "hi"
        read(uuid("00000000-0000-0000-0000-000000000000")) is NotFound
      }
    }

    example rejects_empty {
      when { let e = create("") }
      then { e is Invalid }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind uuid -> local
}
`;

test('two bodies that declare the same name stop make at check, not build', async () => {
  // Check reads the bodies the build will splice, so it owns the duplicate-name
  // verdict (A093). Before this, make's check ran without impl/ and the same
  // project failed later, at build; the earlier, specific message is the one
  // `arcod check` already printed.
  const dir = await project(WITH_EXAMPLE);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ping.mjs'), 'const LINES = [];\nexport async function ping() { return "pong"; }\n', 'utf8');
  await writeFile(join(dir, 'impl', 'echo.mjs'), 'const LINES = [];\nexport async function echo(input) { return input.text; }\n', 'utf8');
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), dir, { skipImpl: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map((step) => step.name), ['check']);
  assert.match(result.steps[0].error ?? '', /A093/);
  assert.match(result.steps[0].error ?? '', /duplicate top-level name "LINES"/);
  assert.match(formatPipeline(result, 'demo@0.1.0'), /check +fail /);
});

test('make check reports the body-language error arcod check reports', async () => {
  // A go service with a flat node body is A105. Make used to check the module
  // without impl/, call the project clean, and build a scaffold; the same
  // directory under `arcod check` was one error.
  const GO = `module gomake @0.1.0 {}

service Ledger {
  language: go

  contract {
    public op ledger(period: string) -> { total: int } {
      route: "GET /v1/ledger"
    }
  }
}
`;
  const dir = await project(GO);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ledger.mjs'), 'export function ledger() { return { total: 1 }; }\n', 'utf8');
  const result = await runPipeline(parse(GO, 'main.arc'), dir, { skipImpl: true, noTest: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map((step) => step.name), ['check']);
  assert.match(result.steps[0].error ?? '', /A105/);
  assert.match(result.steps[0].error ?? '', /language go/);
});

test('make counts impl/<service>/<op>.mjs as an existing body', async () => {
  // The documented multi-service layout is also valid for a one-service module
  // (implBodyKeyFor prefers the service folder). Counting only flat impl/*.mjs
  // made make ask the model for bodies that were already there.
  const dir = await project(BARE);
  await mkdir(join(dir, 'impl', 'Ping'), { recursive: true });
  await writeFile(join(dir, 'impl', 'Ping', 'ping.mjs'), 'export async function ping() { return "pong"; }\n', 'utf8');
  const result = await runPipeline(parse(BARE, 'main.arc'), dir, { noTest: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const prompts = result.steps.find((step) => step.name === 'prompts')!;
  assert.ok(prompts.skipped);
  assert.match(prompts.detail, /1\/1 bodies already in impl\//);
  const impl = result.steps.find((step) => step.name === 'impl')!;
  assert.ok(impl.skipped);
  const build = result.steps.find((step) => step.name === 'build')!;
  assert.match(build.detail, /^impl · /);
});

test('a cached body says so and never reaches the model again', async () => {
  // Removing impl/ping.mjs keeps the response cache in .arcod/cache: the next
  // run has a body to write again, and the impl detail has to say the words
  // came from the cache. A second request would mean the cache key drifted.
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ response: 'export async function ping() {\n  return "pong";\n}' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const dir = await project(BARE);
    const first = await runPipeline(parse(BARE, 'main.arc'), dir, { endpoint, noTest: true });
    assert.equal(first.ok, true);
    const firstImpl = first.steps.find((step) => step.name === 'impl')!;
    assert.doesNotMatch(firstImpl.detail, /cached/);

    await rm(join(dir, 'impl', 'ping.mjs'));
    const second = await runPipeline(parse(BARE, 'main.arc'), dir, { endpoint, noTest: true });
    assert.equal(second.ok, true);
    const impl = second.steps.find((step) => step.name === 'impl')!;
    assert.match(impl.detail, /1\/1 bodies · .* · 1 cached/);
    assert.equal(hits, 1, 'the second body comes from .arcod/cache, not the model');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test('an underivable body fails the prompts step and names the operation', async () => {
  // \`atomic read { get; del }\` consumes the key, so the operation must say what
  // happens when it is already gone. Here \`read\` declares only NotFound: the
  // model cannot invent Gone, and \`arcod make\` has to stop at the prompts step
  // with the plan's own words instead of writing prompts it cannot fill.
  const dir = await project(ATOMIC_CONSUME);
  const result = await runPipeline(parse(ATOMIC_CONSUME, 'main.arc'), dir, { skipImpl: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map((step) => step.name), ['check', 'prompts']);
  const prompts = result.steps[1];
  assert.equal(prompts.ok, false);
  assert.match(prompts.error ?? '', /^cannot derive a procedure for: T-\d+: consume is required/);
  assert.match(prompts.detail, /consume is required but the operation declares no error/);
  const text = formatPipeline(result, 'demo@0.1.0');
  assert.match(text, /check +ok /);
  assert.match(text, /prompts +fail /);
  assert.match(text, /stopped in/);
  assert.doesNotMatch(text, /done in/);
});

test('a step that throws becomes a failed step, not a stack trace', async () => {
  // The prompts step is the first one that writes under the project. Make the
  // project path a regular file: mkdir fails with ENOTDIR, and the pipeline
  // must report that as the step's error and stop, the way it reports a
  // model failure.
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pipeline-'));
  const notADir = join(dir, 'main.arc');
  await writeFile(notADir, 'this path is a file, not a project directory', 'utf8');
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), notADir, {});
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map((step) => step.name), ['check', 'prompts']);
  assert.equal(result.steps[1].ok, false);
  assert.match(result.steps[1].error ?? '', /ENOTDIR|not a directory/);
  const text = formatPipeline(result, 'demo@0.1.0');
  assert.match(text, /prompts +fail /);
  assert.doesNotMatch(text, /done in/);
});

test('a passing example reports the test step as ok with its count', async () => {
  const dir = await project(WITH_EXAMPLE);
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'ping.mjs'), 'export async function ping() { return "pong"; }\n', 'utf8');
  await writeFile(join(dir, 'impl', 'echo.mjs'), 'export async function echo(input) { return input.text; }\n', 'utf8');
  const result = await runPipeline(parse(WITH_EXAMPLE, 'main.arc'), dir, { skipImpl: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const testStep = result.steps.find((step) => step.name === 'test')!;
  assert.equal(testStep.ok, true);
  assert.equal(testStep.skipped, undefined);
  assert.equal(testStep.detail, '1 passed');
  assert.equal(testStep.error, undefined);
});

test('a remote model endpoint without allowRemote is a refused impl step, not a crash', async () => {
  const dir = await project(BARE);
  const result = await runPipeline(parse(BARE, 'main.arc'), dir, { endpoint: 'https://api.example.com', noTest: true });
  assert.equal(result.ok, false);
  const impl = result.steps.find((step) => step.name === 'impl')!;
  assert.equal(impl.ok, false);
  assert.equal(impl.detail, 'refused');
  assert.match(impl.error ?? '', /refusing to send prompts/);
  assert.ok(!result.steps.some((step) => step.name === 'build'), 'nothing is built after a refused impl');
});
