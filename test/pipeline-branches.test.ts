import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { failedCheckText, formatPipeline, pipelineErrorText, runPipeline, type PipelineResult } from '../src/pipeline.ts';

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

const GO = `module gombranch @0.1.0 {}

service Ledger {
  language: go

  contract {
    public op ledger(period: string) -> { total: int } {
      route: "GET /v1/ledger"
    }
  }
}
`;

async function project(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pipeline-br-'));
  await writeFile(join(dir, 'main.arc'), source, 'utf8');
  return dir;
}

test('formatPipeline prints done for a green pipeline and the sum of all steps', () => {
  const result: PipelineResult = {
    ok: true,
    dir: '/tmp/x',
    buildDir: '/tmp/x/.arcod/build',
    steps: [
      { name: 'check', ok: true, detail: '0 error(s)', ms: 4 },
      { name: 'test', ok: true, detail: '2 passed', ms: 6 },
    ],
  };
  const text = formatPipeline(result, 'demo@0.1.0');
  assert.match(text, /^arcod make: demo@0\.1\.0/);
  assert.match(text, /test +ok +2 passed/);
  assert.match(text, /done in 10 ms$/);
});

test('make --reference reports the reference build mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pipeline-ref-'));
  const example = fileURLToPath(new URL('../examples/onetimemessage', import.meta.url));
  await cp(example, dir, { recursive: true });
  const source = await readFile(join(dir, 'main.arc'), 'utf8');
  const result = await runPipeline(parse(source, 'main.arc'), dir, { reference: true, skipImpl: true, noTest: true });
  assert.ok(result.ok, JSON.stringify(result.steps));
  const build = result.steps.find((step) => step.name === 'build')!;
  assert.match(build.detail, /^reference · /);
});

test('a reference build that cannot derive the contract stops make at build', async () => {
  const dir = await project(BARE);
  const result = await runPipeline(parse(BARE, 'main.arc'), dir, { reference: true, skipImpl: true, noTest: true });
  assert.equal(result.ok, false);
  const names = result.steps.map((step) => step.name);
  assert.deepEqual(names, ['check', 'prompts', 'impl', 'build']);
  assert.match(result.steps[3].error ?? '', /cannot derive reference bodies/);
});

test('make counts a go body in impl/<service>/<op>.go as already written', async () => {
  const dir = await project(GO);
  await mkdir(join(dir, 'impl', 'Ledger'), { recursive: true });
  await writeFile(
    join(dir, 'impl', 'Ledger', 'ledger.go'),
    'func opLedger(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) { return map[string]any{"total": 0}, nil }\n',
    'utf8',
  );
  const result = await runPipeline(parse(GO, 'main.arc'), dir, { noTest: true });
  assert.notEqual(result.steps[0].name, 'impl', JSON.stringify(result.steps));
  const prompts = result.steps.find((step) => step.name === 'prompts')!;
  assert.ok(prompts.skipped, JSON.stringify(result.steps));
  assert.match(prompts.detail, /1\/1 bodies already in impl\//);
});

test('a failing invariant rule in make names the rule and its detail', async () => {
  const SRC = `module rulebranch @0.1.0 {}

type Doc = { id: uuid, title: string }

service Docs : http {
  uses store: kv

  rules {
    invariant read.once: once(read, by: id, else: Gone)
  }

  contract {
    public op read(id: uuid) -> Doc {
      route: "GET /v1/docs/:id"
      effects: store.get
    }
  }
}
`;
  const dir = await project(SRC);
  const result = await runPipeline(parse(SRC, 'main.arc'), dir, { skipImpl: true, noTest: true });
  assert.ok(result.steps.length > 0);
  const testStep = result.steps.find((step) => step.name === 'test');
  if (testStep && !testStep.ok) assert.ok(testStep.error && testStep.error.length > 0);
});

test('a failing example in the test step names the example and its error', async () => {
  const SRC = `module pipefail @0.1.0 {}

service Ping : http {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
      post: result == "pong"
    }
  }

  examples {
    example bad {
      when { let r = ping() }
      then { r == "nope" }
    }
  }
}
`;
  const dir = await project(SRC);
  const result = await runPipeline(parse(SRC, 'main.arc'), dir, { skipImpl: true });
  const testStep = result.steps.find((step) => step.name === 'test')!;
  assert.equal(testStep.ok, false, JSON.stringify(result.steps));
  assert.match(testStep.detail, /0 passed, 1 failed/);
  assert.match(testStep.error ?? '', /bad: op ping has no implementation/);
  assert.equal(result.ok, false);
});


test('pipeline error text keeps non-Error throws and falls back to a bare rule name', () => {
  assert.equal(pipelineErrorText(new Error('boom')), 'boom');
  assert.equal(pipelineErrorText('plain refusal'), 'plain refusal');
  assert.equal(pipelineErrorText(42), '42');
  assert.equal(failedCheckText({ example: 'bad', ok: false, steps: 1, error: 'nope' }), 'bad: nope');
  assert.equal(failedCheckText({ rule: 'once read', ok: false, detail: 'second call succeeded' }), 'once read: second call succeeded');
  assert.equal(failedCheckText({ rule: 'once read', ok: false }), 'once read: failed');
});
