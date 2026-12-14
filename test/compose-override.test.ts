// B304: a module may not bring a container of its own, so a mock of an
// external service had to live on the host behind host.docker.internal — the
// route the python consumer failed on (#143). The fix has two halves that must
// hold together: a rebuild keeps the user's docker-compose.override.yml, and
// every compose call names it after the base file. Compose merges left to
// right, so a swapped pair would silently ignore the patch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { composeArgv, composeTreeProblem, COMPOSE_BASE, COMPOSE_OVERRIDE, readComposeFiles } from '../src/compose-files.ts';
import { main } from '../src/cli.ts';

const spec = `
module shop @0.1.0 {}

type Item = { id: string, title: string }

service Shop : http {
  contract {
    public op create(title: string) -> Item {
      route: "POST /v1/items"
    }

    public op read(id: string) -> Item {
      route: "GET /v1/items/:id"
    }
  }
}
`;

const override = 'services:\n  mock:\n    image: mock:1\n';

async function tree(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'arcod-override-'));
}

async function built(dir: string): Promise<void> {
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await buildExample(parse(spec, 'main.arc'), dir);
}

test('a rebuild keeps the override the user wrote beside the compose file', async () => {
  const dir = await tree();
  try {
    await built(dir);
    const file = join(dir, '.arcod', 'build', COMPOSE_OVERRIDE);
    await writeFile(file, override, 'utf8');
    await buildExample(parse(spec, 'main.arc'), dir);
    assert.equal(await readFile(file, 'utf8'), override, 'the override survived the swap');
    assert.ok(existsSync(join(dir, '.arcod', 'build', COMPOSE_BASE)), 'the base file is regenerated');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a build without an override does not invent one', async () => {
  const dir = await tree();
  try {
    await built(dir);
    assert.equal(existsSync(join(dir, '.arcod', 'build', COMPOSE_OVERRIDE)), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a root compose.override.yml is copied into the build tree', async () => {
  const dir = await tree();
  try {
    await writeFile(join(dir, 'compose.override.yml'), override, 'utf8');
    await built(dir);
    const file = join(dir, '.arcod', 'build', COMPOSE_OVERRIDE);
    assert.equal(await readFile(file, 'utf8'), override);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the root override wins over one left in the build tree', async () => {
  const dir = await tree();
  try {
    await built(dir);
    await writeFile(join(dir, '.arcod', 'build', COMPOSE_OVERRIDE), 'services:\n  old: {}\n', 'utf8');
    await writeFile(join(dir, 'compose.override.yml'), override, 'utf8');
    await buildExample(parse(spec, 'main.arc'), dir);
    const file = join(dir, '.arcod', 'build', COMPOSE_OVERRIDE);
    assert.equal(await readFile(file, 'utf8'), override, 'the module input wins on the next rebuild');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the override is the second -f, after the base file', async () => {
  const dir = await tree();
  try {
    await mkdir(join(dir, '.arcod', 'build'), { recursive: true });
    await writeFile(join(dir, '.arcod', 'build', COMPOSE_OVERRIDE), override, 'utf8');
    const files = await readComposeFiles(join(dir, '.arcod', 'build'));
    assert.equal(files.override, join(dir, '.arcod', 'build', COMPOSE_OVERRIDE));
    assert.deepEqual(composeArgv(files, ['up', '--build']), [
      'compose', '-f', files.base, '-f', files.override, 'up', '--build',
    ]);
    // No override: the argv is exactly the historical one.
    await rm(files.override);
    const plain = await readComposeFiles(join(dir, '.arcod', 'build'));
    assert.equal(plain.override, null);
    assert.deepEqual(composeArgv(plain, ['down']), ['compose', '-f', plain.base, 'down']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an override beside the base file is a merged project, not a problem', async () => {
  const dir = await tree();
  try {
    const build = join(dir, '.arcod', 'build');
    await mkdir(build, { recursive: true });
    await writeFile(join(build, COMPOSE_BASE), 'name: demo\nservices: {}\n', 'utf8');
    await writeFile(join(build, COMPOSE_OVERRIDE), override, 'utf8');
    assert.equal(await composeTreeProblem(build), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('arcod run --down stops the project with both files', async () => {
  const dir = await tree();
  const bin = await tree();
  const realPath = process.env.PATH;
  const realLog = process.env.ARC_DOCKER_LOG;
  try {
    const build = join(dir, '.arcod', 'build');
    await mkdir(build, { recursive: true });
    await writeFile(join(build, COMPOSE_BASE), 'name: demo\nservices: {}\n', 'utf8');
    await writeFile(join(build, COMPOSE_OVERRIDE), override, 'utf8');
    const script = '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$ARC_DOCKER_LOG"\nexit 0\n';
    await writeFile(join(bin, 'docker'), script, 'utf8');
    await chmod(join(bin, 'docker'), 0o755);
    const log = join(bin, 'calls.log');
    process.env.ARC_DOCKER_LOG = log;
    process.env.PATH = bin + ':' + (realPath ?? '');
    const before = process.exitCode;
    process.exitCode = 0;
    const realError = console.error;
    console.error = () => {};
    try {
      await main(['run', dir, '--down']);
    } finally {
      console.error = realError;
      process.exitCode = before;
    }
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    const down = calls.filter((line) => line.includes(' down ')).pop();
    assert.equal(down, 'compose -f ' + join(build, COMPOSE_BASE) + ' -f ' + join(build, COMPOSE_OVERRIDE) + ' down --remove-orphans');
  } finally {
    process.env.PATH = realPath;
    if (realLog === undefined) delete process.env.ARC_DOCKER_LOG;
    else process.env.ARC_DOCKER_LOG = realLog;
    await rm(dir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});

test('an override without the base file is refused by name', async () => {
  const dir = await tree();
  try {
    await mkdir(join(dir, '.arcod', 'build'), { recursive: true });
    await writeFile(join(dir, '.arcod', 'build', COMPOSE_OVERRIDE), override, 'utf8');
    const out: string[] = [];
    const err: string[] = [];
    const realLog = console.log;
    const realError = console.error;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
    console.error = (...args: unknown[]) => { err.push(args.join(' ')); };
    try {
      await main(['run', dir, '--down']);
    } finally {
      console.log = realLog;
      console.error = realError;
    }
    const code = Number(process.exitCode ?? 0);
    process.exitCode = before;
    assert.equal(code, 1, 'a tree with only an override cannot be stopped');
    assert.match(err.join('\n'), /docker-compose\.override\.yml is an override, but there is no .*docker-compose\.yml/);
    assert.match(err.join('\n'), /arcod build/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('arcod run passes the override to docker compose and says so', async () => {
  const dir = await tree();
  const bin = await tree();
  const realPath = process.env.PATH;
  const realLog = process.env.ARC_DOCKER_LOG;
  try {
    await writeFile(join(dir, 'main.arc'), spec, 'utf8');
    const script = '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$ARC_DOCKER_LOG"\nexit 0\n';
    await writeFile(join(bin, 'docker'), script, 'utf8');
    await chmod(join(bin, 'docker'), 0o755);
    const log = join(bin, 'calls.log');
    process.env.ARC_DOCKER_LOG = log;
    process.env.PATH = bin + ':' + (realPath ?? '');

    // A foreground run reaches compose; a detached one also asks ps, which the
    // fake answers with empty output, so the health check reports nothing.
    const out: string[] = [];
    const realLogFn = console.log;
    const realError = console.error;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
    console.error = () => {};
    try {
      await main(['run', dir]);
    } finally {
      console.log = realLogFn;
      console.error = realError;
      process.exitCode = before;
    }
    const overridePath = join(dir, '.arcod', 'build', COMPOSE_OVERRIDE);
    // The user drops the override after the first build, as they would in a
    // working tree: the second run must pick it up without a flag.
    await writeFile(overridePath, override, 'utf8');
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
    console.error = () => {};
    try {
      await main(['run', dir, '--detach', '--json']);
    } finally {
      console.log = realLogFn;
      console.error = realError;
      process.exitCode = before;
    }
    const recipe = JSON.parse(out[out.length - 1]) as { composeOverride?: string };
    assert.equal(recipe.composeOverride, overridePath, '--json names the merged override');
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    const up = calls.filter((line) => line.includes(' up ')).pop();
    assert.ok(up, 'compose up was called');
    const base = join(dir, '.arcod', 'build', COMPOSE_BASE);
    assert.equal(up, 'compose -f ' + base + ' -f ' + overridePath + ' up --build -d', 'base first, override second');
  } finally {
    process.env.PATH = realPath;
    if (realLog === undefined) delete process.env.ARC_DOCKER_LOG;
    else process.env.ARC_DOCKER_LOG = realLog;
    await rm(dir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});
