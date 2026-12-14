// B147: two services may each own an operation with the same name. A body
// filed under impl/<service>/ answers only that service; the flat impl/<op> is
// the fallback a one-service module still uses. Before this, scanImplFiles
// dropped the folder, so impl/Api/stats.mjs and impl/Progress/stats.go made one
// key and the Go service was blamed for a Node body it never owned.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample, goBodyKeysFor, implBodiesFor, implFlatFor } from '../src/build.ts';
import { check } from '../src/check.ts';

const spec = `module m @0.1.0 {
  meta { owner: "@t" status: "draft" since: "2026-11-30" }
}

type CourseStats = { n: int }
type ProgressStats = { n: int }

service Api : http {
  contract {
    public op stats(courseId: string) -> CourseStats {
      route: "GET /v1/api/stats/:courseId"
    }
  }
}

service Progress : http {
  language: go
  contract {
    public op stats(courseId: string, studentId: string) -> ProgressStats {
      route: "GET /v1/progress/stats/:courseId"
    }
  }
}
`;

const nodeBody = 'export async function stats(input, io) { return { n: 1 }; }\n';
const goBody = 'func opStats(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"n": 2}, nil\n}\n';

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-b147-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, 'impl', name, '..'), { recursive: true });
    await writeFile(join(dir, 'impl', name), text, 'utf8');
  }
  return dir;
}

test('B147: two services may own the same operation name, each its own body', async () => {
  const dir = await project({ 'Api/stats.mjs': nodeBody, 'Progress/stats.go': goBody });
  try {
    const mod = parse(spec, 'main.arc');
    const diags = check(mod, {
      impl: await implBodiesFor(dir, ['Api', 'Progress']),
      implGo: await goBodyKeysFor(dir, ['Api', 'Progress']),
      implFlat: await implFlatFor(dir, ['Api', 'Progress']),
      implScanned: true,
    });
    assert.deepEqual(diags.filter((item) => item.severity === 'error').map((item) => item.code), []);
    assert.deepEqual(diags.filter((item) => item.code === 'W050').map((item) => item.message), []);

    const built = await buildExample(mod, dir, { implDir: join(dir, 'impl') });
    const node = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    const go = await readFile(join(built.dir, 'service-progress', 'ops.go'), 'utf8');
    assert.match(node, /impl\/Api\/stats\.mjs/);
    assert.match(node, /n: 1/);
    assert.doesNotMatch(node, /n: 2/);
    assert.match(go, /func opStats/);
    assert.match(go, /"n": 2/);
    assert.doesNotMatch(go, /n: 1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('B147: a node body inside a Go service folder is still A105', async () => {
  // The folder names the owner, not the language: impl/Progress/stats.mjs is
  // still Node code for a Go service, and the diagnostic names the real file.
  const dir = await project({ 'Api/stats.mjs': nodeBody, 'Progress/stats.mjs': nodeBody });
  try {
    const mod = parse(spec, 'main.arc');
    const diags = check(mod, {
      impl: await implBodiesFor(dir, ['Api', 'Progress']),
      implGo: await goBodyKeysFor(dir, ['Api', 'Progress']),
      implFlat: await implFlatFor(dir, ['Api', 'Progress']),
      implScanned: true,
    });
    const a105 = diags.filter((item) => item.code === 'A105');
    assert.equal(a105.length, 1);
    assert.equal(a105[0]!.file, 'impl/Progress/stats.mjs');
    assert.match(a105[0]!.message, /service Progress is language go, but impl\/Progress\/stats\.mjs is a node body/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('B147: two Go services may own the same operation name', async () => {
  const goSpec = `module g @0.1.0 {
  meta { owner: "@t" status: "draft" since: "2026-11-30" }
}

type AStats = { n: int }
type BStats = { n: int }

service Alpha : http {
  language: go
  contract {
    public op stat(id: string) -> AStats {
      route: "GET /v1/alpha/stat/:id"
    }
  }
}

service Beta : http {
  language: go
  contract {
    public op stat(id: string) -> BStats {
      route: "GET /v1/beta/stat/:id"
    }
  }
}
`;
  const dir = await project({
    'Alpha/stat.go': 'func opStat(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"n": 1}, nil\n}\n',
    'Beta/stat.go': 'func opStat(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"n": 2}, nil\n}\n',
  });
  try {
    const mod = parse(goSpec, 'main.arc');
    const diags = check(mod, {
      impl: await implBodiesFor(dir, ['Alpha', 'Beta']),
      implGo: await goBodyKeysFor(dir, ['Alpha', 'Beta']),
      implFlat: await implFlatFor(dir, ['Alpha', 'Beta']),
      implScanned: true,
    });
    assert.deepEqual(diags.filter((item) => item.severity === 'error').map((item) => item.code), []);
    const built = await buildExample(mod, dir, { implDir: join(dir, 'impl') });
    const alpha = await readFile(join(built.dir, 'service', 'ops.go'), 'utf8');
    const beta = await readFile(join(built.dir, 'service-beta', 'ops.go'), 'utf8');
    assert.match(alpha, /"n": 1/);
    assert.doesNotMatch(alpha, /"n": 2/);
    assert.match(beta, /"n": 2/);
    assert.doesNotMatch(beta, /"n": 1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('B147: a flat body in a mixed module is still A106', async () => {
  const dir = await project({ 'stats.mjs': nodeBody, 'Progress/stats.go': goBody });
  try {
    const mod = parse(spec, 'main.arc');
    const diags = check(mod, {
      impl: await implBodiesFor(dir, ['Api', 'Progress']),
      implGo: await goBodyKeysFor(dir, ['Api', 'Progress']),
      implFlat: await implFlatFor(dir, ['Api', 'Progress']),
      implScanned: true,
    });
    assert.deepEqual(diags.filter((item) => item.code === 'A106').map((item) => item.message), [
      'flat impl/stats.mjs in a module with services in go and node',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
