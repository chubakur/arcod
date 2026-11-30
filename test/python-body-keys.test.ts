// B147 keyed node and Go bodies by <service>/<op>; the Python scan was left
// op-keyed, so two Python services with an operation of the same name could
// not be checked or built at all: pythonBodiesFor read every service into one
// map and readPythonBodies refused the second body as a duplicate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample, pythonBodiesFor } from '../src/build.ts';

const SPEC = `module pysame @0.1.0 {}

service Report {
  language: python

  contract {
    public op total(period: string) -> { total: int } {
      route: "GET /v1/total"
    }
  }
}

service Summary {
  language: python

  contract {
    public op total(period: string) -> { total: int } {
      route: "GET /v1/summary/total"
    }
  }
}

environment dev {
  deploy docker
}
`;

const REPORT = 'def total(input, io):\n    return {"total": 1}\n';
const SUMMARY = 'def total(input, io):\n    return {"total": 2}\n';

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pykeys-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await mkdir(join(dir, 'impl', 'Report'), { recursive: true });
  await mkdir(join(dir, 'impl', 'Summary'), { recursive: true });
  await writeFile(join(dir, 'impl', 'Report', 'total.py'), REPORT, 'utf8');
  await writeFile(join(dir, 'impl', 'Summary', 'total.py'), SUMMARY, 'utf8');
  return dir;
}

test('pythonBodiesFor keys a nested body by its service', async () => {
  const dir = await fixture();
  try {
    const bodies = await pythonBodiesFor(dir, ['Report', 'Summary']);
    assert.deepEqual(Object.keys(bodies ?? {}).sort(), ['Report/total', 'Summary/total']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check: two python services may own the same operation name', async () => {
  const dir = await fixture();
  try {
    const mod = parse(SPEC, 'main.arc');
    const diags = check(mod, { impl: undefined, implPython: await pythonBodiesFor(dir, ['Report', 'Summary']), implScanned: true });
    assert.deepEqual(diags.filter((item) => item.severity === 'error'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build: each python service gets its own body for the same operation', async () => {
  const dir = await fixture();
  try {
    const mod = parse(SPEC, 'main.arc');
    await buildExample(mod, dir, { reference: false });
    const report = await readFile(join(dir, '.arcod', 'build', 'service', 'main.py'), 'utf8');
    const summary = await readFile(join(dir, '.arcod', 'build', 'service-summary', 'main.py'), 'utf8');
    assert.match(report, /return \{"total": 1\}/);
    assert.match(summary, /return \{"total": 2\}/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
