// check reads the bodies from disk, so the probe added in A137/A138 has to run
// through the CLI, not only through check() in-process: a loader that never
// passed implPython/implGoBodies would leave the diagnostic unreachable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('gofmt', ['-e'], { input: 'package main\n', encoding: 'utf8' }).status === 0;

function spec(language: string): string {
  return [
    'module clibroken @0.1.0 {}',
    '',
    'service Cli : http {',
    '  language: ' + language,
    '',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/ping"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

async function project(language: string, file: string, body: string, extra?: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-cli-syntax-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), spec(language), 'utf8');
  await writeFile(join(dir, 'impl', file), body, 'utf8');
  for (const [rel, text] of Object.entries(extra ?? {})) {
    const target = join(dir, 'impl', rel);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
  return dir;
}

test('arcod check names a broken Python body before a build', { skip: hasPython ? false : 'no python3 on PATH' }, async () => {
  const dir = await project('python', 'ping.py', 'def ping(input, io):\n  return (\n');
  try {
    const result = await run(['check', dir]);
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out + result.err, /A137/);
    assert.match(result.out + result.err, /impl[\\/]ping\.py/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('arcod check parses a body that imports a module', async () => {
  const body = [
    'import { tokenize } from "./lib/tokenize.mjs";',
    'export async function ping(input, io) {',
    '  return tokenize(String(input.x));',
    '}',
    'return "late";',
    '',
  ].join('\n');
  const dir = await project('node', 'ping.mjs', body, {
    'lib/tokenize.mjs': 'export function tokenize(x) { return x; }\n',
  });
  try {
    const result = await run(['check', dir]);
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out + result.err, /A136/);
    assert.match(result.out + result.err, /Illegal return statement/);
    assert.match(result.out + result.err, /impl[\\/]ping\.mjs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('arcod check names a broken Go body before a build', { skip: hasGo ? false : 'no gofmt on PATH' }, async () => {
  const dir = await project('go', 'ping.go', 'func opPing(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn nil, nil\n');
  try {
    const result = await run(['check', dir]);
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out + result.err, /A138/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
