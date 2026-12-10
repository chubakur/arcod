// B299 (issue #138): the README promised that "one parameter is the value of
// that field", which reads as def job(rows, io) — a positional argument. Both
// runtimes pass the whole input mapping instead (Node consumerInput + the
// body call in src/emit/queue.ts, Python job_input + the `(<job>, IO)` call in
// src/emit/python.ts), so a body that names the field as its first argument
// gets `{ rows: ... }` and fails on it. The wording and the example have to
// say the same thing the runtimes do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));

async function read(name: string): Promise<string> {
  return readFile(join(root, name), 'utf8');
}

test('the English job section says the body receives the input mapping', async () => {
  const readme = await read('README.md');
  assert.ok(!readme.includes('one parameter is the value of that field'),
    'README still promises the field value as the parameter');
  assert.match(readme, /body always receives the input mapping/);
  assert.ok(readme.includes('input.entry'), 'README never shows a field read as input.<name>');
  // The one-parameter example must exist in both languages, each reading its
  // field off the mapping: input.rows in Node, input["rows"] in Python.
  assert.ok(readme.includes('input.rows'), 'README has no Node example reading input.rows');
  assert.ok(readme.includes('input["rows"]'), 'README has no Python example reading input["rows"]');
  assert.match(readme, /export async function importRows\(input, io\)/);
  assert.match(readme, /def importRows\(input, io\)/);
});

test('the Russian job section says the same thing', async () => {
  const readme = await read('README_rus.md');
  assert.ok(!readme.includes('один параметр — значение поля'),
    'README_rus still promises the field value as the parameter');
  assert.match(readme, /тело всегда получает отображение `input`/);
  assert.ok(readme.includes('input.rows'), 'README_rus has no Node example reading input.rows');
  assert.ok(readme.includes('input["rows"]'), 'README_rus has no Python example reading input["rows"]');
});

test('the emitted runtimes do pass the mapping, so the docs match the code', async () => {
  const queue = await read('src/emit/queue.ts');
  assert.match(queue, /spec\.fn\(consumerInput\(/, 'the Node job body no longer receives consumerInput(...)');
  const python = await read('src/emit/python.ts');
  assert.match(python, /result = ' \+ job\.name \+ '\(values, IO\)'/, 'the Python job body no longer receives the values mapping');
});
