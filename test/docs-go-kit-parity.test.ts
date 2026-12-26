// B392 made the Go kit carry stream and saga; the READMEs kept listing a
// saga among the features A134 refuses, and README_rus kept the older wording
// that only Node and Python carry a transactional op and that a queue envelope
// has no id. Pin both languages to the code so the next kit slice cannot leave
// the docs promising a refusal that no longer happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));

async function read(name: string): Promise<string> {
  return readFile(join(root, name), 'utf8');
}

test('neither README lists a saga among the Go features A134 refuses', async () => {
  const en = await read('README.md');
  const ru = await read('README_rus.md');
  assert.ok(!/a saga, a job that drives a saga/.test(en), 'README still lists saga as refused for Go');
  assert.ok(!/сага, job с сагой/.test(ru), 'README_rus still lists saga as refused for Go');
  assert.match(en, /so are a saga and a job that drives one/);
  assert.match(ru, /сага и job с сагой — с B392/);
});

test('both READMEs say the Go queue envelope stamps an id', async () => {
  const en = await read('README.md');
  const ru = await read('README_rus.md');
  assert.ok(en.includes('{"payload":…,"attempts":0,"id":"<uuid>"}'), 'README Go envelope has no id');
  assert.ok(en.includes('`{ payload, attempts, id }`'), 'README Node envelope bullet has no id');
  assert.ok(ru.includes('{"payload":…,"attempts":0,"id":"<uuid>"}'), 'README_rus Go envelope has no id');
  assert.ok(ru.includes('`{ payload, attempts, id }`'), 'README_rus Node envelope bullet has no id');
});

test('both READMEs describe W017 and W022 with their current limits', async () => {
  const en = await read('README.md');
  const ru = await read('README_rus.md');
  assert.ok(en.includes('`W017` `job` is not executed in v0.1 (unless it declares an `on:` queue consumer)'),
    'README W017 does not name the queue-backed exception');
  assert.match(en, /`W022` a workflow trigger or step is not driven by the emitted Node runner yet/);
  assert.ok(ru.includes('`W017` `job` не исполняется в v0.1 (если только он не объявляет консьюмер `on:`)'),
    'README_rus W017 does not name the queue-backed exception');
  assert.ok(ru.includes('`W022` триггер или шаг workflow пока не исполняется сгенерированным Node-раннером'),
    'README_rus W022 still says workflows are not executed at all');
});

test('both READMEs say all three kits carry a transactional op', async () => {
  const en = await read('README.md');
  const ru = await read('README_rus.md');
  assert.ok(!en.includes('the Go kit still refuses it by name'), 'README still refuses Go transactional op');
  assert.match(en, /All three kits carry the clause/);
  assert.match(ru, /Клаузу несут все три кита/);
});
