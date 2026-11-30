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

// The flat impl/<op>.py layout of a one-service module stays valid, and W018
// reads the same key as the node bodies: a body filed under its service
// suppresses the "body is not specified" warning for a templated operation.
const FLAT_SPEC = `module flatpy @0.1.0 {}

service Items {
  language: python

  contract {
    public op read(id: string) -> { value: string } {
      route: "GET /v1/items/:id"
      errors: none
    }
  }
}

environment dev {
  deploy docker
}
`;

test('pythonBodiesFor keeps the flat <op> key for a one-service module', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyflat-'));
  try {
    await writeFile(join(dir, 'main.arc'), FLAT_SPEC, 'utf8');
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'impl', 'read.py'), 'def read(input, io):\n    return {"value": "x"}\n', 'utf8');
    const bodies = await pythonBodiesFor(dir, ['Items']);
    assert.deepEqual(Object.keys(bodies ?? {}), ['read']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('W018: a python body under its service suppresses the warning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyflat-'));
  try {
    await writeFile(join(dir, 'main.arc'), FLAT_SPEC, 'utf8');
    const mod = parse(FLAT_SPEC, 'main.arc');
    const without = check(mod, { implPython: await pythonBodiesFor(dir, ['Items']), implScanned: true });
    assert.ok(without.some((item) => item.code === 'W018'), 'no body yet: W018 names the operation');
    await mkdir(join(dir, 'impl', 'Items'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Items', 'read.py'), 'def read(input, io):\n    return {"value": "x"}\n', 'utf8');
    const withBody = check(mod, { implPython: await pythonBodiesFor(dir, ['Items']), implScanned: true });
    assert.ok(!withBody.some((item) => item.code === 'W018'), JSON.stringify(withBody));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build: a scaffold build does not splice an impl body, and --impl reports it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pyflat-'));
  try {
    await writeFile(join(dir, 'main.arc'), FLAT_SPEC, 'utf8');
    await mkdir(join(dir, 'impl', 'Items'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Items', 'read.py'), 'def read(input, io):\n    return {"value": "x"}\n', 'utf8');
    const mod = parse(FLAT_SPEC, 'main.arc');
    const scaffold = await buildExample(mod, dir, { implDir: null });
    assert.deepEqual(scaffold.impl, []);
    const stub = await readFile(join(dir, '.arcod', 'build', 'service', 'main.py'), 'utf8');
    assert.match(stub, /def read\(input, io\):\n    raise ArcError\("NotImplemented"\)/);
    const built = await buildExample(mod, dir, {});
    assert.deepEqual(built.impl, ['read']);
    const real = await readFile(join(dir, '.arcod', 'build', 'service', 'main.py'), 'utf8');
    assert.match(real, /return \{"value": "x"\}/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// B160: python services were excluded from the missing-body warnings because
// the hint used to name a .mjs file; now the hint knows .py, so a python
// service with no body must warn like node and go do.
test('W052: a python service with no body names the .py layout', () => {
  const found = check(parse(SPEC, 'main.arc'), { implScanned: true })
    .filter((item) => item.code === 'W050' || item.code === 'W052');
  assert.deepEqual(found.map((item) => item.code), ['W052', 'W052']);
  assert.match(String(found[0].hint), /impl\/Report\/<operation>\.py/);
  assert.match(String(found[1].hint), /impl\/Summary\/<operation>\.py/);
});

test('W052: python bodies in the service folders count as present', () => {
  const found = check(parse(SPEC, 'main.arc'), {
    implScanned: true,
    implPython: { 'Report/total': REPORT, 'Summary/total': SUMMARY },
  }).filter((item) => item.code === 'W050' || item.code === 'W052');
  assert.deepEqual(found, []);
});

test('W050: a missing python body next to a present one names .py', () => {
  const TWO = [
    'module pytest @0.1.0 {}',
    '',
    'service Tasks {',
    '  language: python',
    '',
    '  contract {',
    '    public op ping() -> string { route: "GET /v1/ping" }',
    '    public op echo(text: string) -> string { route: "POST /v1/echo" }',
    '  }',
    '}',
    '',
  ].join('\n');
  const found = check(parse(TWO, 'main.arc'), {
    implScanned: true,
    implPython: { 'Tasks/ping': 'def ping(input, io):\n    return "pong"\n' },
  }).filter((item) => item.code === 'W050' || item.code === 'W052');
  assert.equal(found.length, 1);
  assert.equal(found[0].code, 'W050');
  assert.equal(found[0].path, 'services.Tasks.ops.echo');
  assert.match(String(found[0].hint), /impl\/Tasks\/echo\.py/);
});

