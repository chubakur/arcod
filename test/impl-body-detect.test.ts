// `arcod test`/`arcod run` auto-detect bodies to pick impl over the demo
// handlers. The old probe listed impl/*.mjs only, so a multi-service module
// with impl/<service>/<op>.mjs and every Go/Python module looked body-less.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasImplBodies } from '../src/build.ts';

async function dirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-detect-'));
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, text, 'utf8');
  }
  return dir;
}

test('hasImplBodies: no impl directory is false', async () => {
  const dir = await dirWith({ 'main.arc': 'module x @0.1.0 {}\n' });
  try {
    assert.equal(await hasImplBodies(dir, ['Api']), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hasImplBodies: a flat node body counts', async () => {
  const dir = await dirWith({ 'impl/ping.mjs': 'export async function ping() { return 1; }\n' });
  try {
    assert.equal(await hasImplBodies(dir, ['Api']), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hasImplBodies: a body under its service folder counts', async () => {
  const dir = await dirWith({ 'impl/Api/ping.mjs': 'export async function ping() { return 1; }\n' });
  try {
    assert.equal(await hasImplBodies(dir, ['Api']), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hasImplBodies: a go body counts', async () => {
  const dir = await dirWith({ 'impl/Api/ping.go': 'func ping(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) { return 1, nil }\n' });
  try {
    assert.equal(await hasImplBodies(dir, ['Api']), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hasImplBodies: a python body in its service folder counts', async () => {
  const dir = await dirWith({ 'impl/Api/ping.py': 'def ping(input, io):\n    return 1\n' });
  try {
    assert.equal(await hasImplBodies(dir, ['Api']), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
