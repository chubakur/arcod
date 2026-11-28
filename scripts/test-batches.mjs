#!/usr/bin/env node
// Batched test runner.
//
// The full suite does not fit one run on this VM (gateway holds most of the
// RAM), so the playbook splits test/*.test.ts into batches. Those batches used
// to be run by hand with `| tail`, and on 2026-11-28 that tail hid two red
// tests in test/docs-codes: the shift reported green and pushed a red main.
// This runner decides from the summary every batch prints, not from the last
// lines of one command, and names every failing test before it exits.
//
// Usage: npm run test:batches [-- --batches 5]
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;

// Deal the sorted files round-robin? No: consecutive files are unrelated, and
// even slices keep each batch close to the same cost.
export function split(files, batches) {
  const size = Math.ceil(files.length / batches);
  const out = [];
  for (let index = 0; index < batches; index += 1) {
    const slice = files.slice(index * size, (index + 1) * size);
    if (slice.length > 0) out.push(slice);
  }
  return out;
}

function run(files) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=2', ...files], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

function failedNames(output) {
  const names = new Set();
  for (const line of output.split('\n')) {
    const match = /^✖ (.+?) \([0-9.]+ms\)$/.exec(line.trim());
    if (match) names.add(match[1]);
    const notOk = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (notOk) names.add(notOk[1]);
  }
  return [...names].filter((name) => name !== 'failing tests:');
}

const args = process.argv.slice(2);
const countAt = args.indexOf('--batches');
const batches = Number(countAt >= 0 ? args[countAt + 1] : process.env.ARCOD_TEST_BATCHES || 5);
if (!Number.isInteger(batches) || batches < 1) {
  console.error('test:batches: --batches takes a positive integer');
  process.exit(2);
}

const files = (await readdir(join(root, 'test')))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join('test', name));

const groups = split(files, batches);
let failed = 0;
let seen = 0;
for (const [index, group] of groups.entries()) {
  const { code, output } = await run(group);
  const fail = Number(/ℹ fail (\d+)/.exec(output)?.[1] ?? (code === 0 ? 0 : 1));
  const pass = Number(/ℹ pass (\d+)/.exec(output)?.[1] ?? 0);
  seen += pass + fail;
  const names = failedNames(output);
  if (fail > 0 || code !== 0) {
    failed += Math.max(fail, 1);
    console.error('batch ' + (index + 1) + '/' + groups.length + ': ' + pass + ' pass, ' + fail + ' fail');
    for (const name of names) console.error('  ✖ ' + name);
    if (names.length === 0) console.error('  the run did not report a test: read it again, do not call it green');
  } else {
    console.log('batch ' + (index + 1) + '/' + groups.length + ': ' + pass + ' pass');
  }
}

if (failed > 0) {
  console.error('tests: ' + seen + ' run, ' + failed + ' failed');
  process.exit(1);
}
console.log('tests: ' + seen + ' passed in ' + groups.length + ' batches');
