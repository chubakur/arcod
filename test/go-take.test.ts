// B116: the Go kit's read is one step, not Get then Del. The live test
// (go-live.test.ts) proves the behaviour against a slow fake store; this one
// pins the generated text and the fixture that uses it, so a kit change that
// drops Take fails here in a second instead of as a flaky 200 count.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { GO_LUA_READ, arcodioSource } from '../src/emit/arcodio.ts';

const here = dirname(fileURLToPath(import.meta.url));

test('the go kv facade carries an atomic Take (EVAL), not a Get+Del pair', () => {
  const source = arcodioSource();
  assert.match(source, /func \(kv \*KV\) Take\(id string, ttl time\.Duration\) \(string, string, error\)/);
  // B174: the body passes ids; the 'msg:' and 'gone:' prefixes stay inside.
  assert.match(source, /kv\.call\("EVAL", luaRead, "2", recordPrefix\+id, gonePrefix\+id, ttlMs\)/);
  assert.match(source, /const luaRead = "local v = redis\.call\('GET', KEYS\[1\]\)"/);
  // The script deletes and marks gone before returning the value, all inside
  // the one EVAL: a store cannot interleave a second reader between the steps.
  assert.match(GO_LUA_READ, /redis\.call\('DEL', KEYS\[1\]\)/);
  assert.match(GO_LUA_READ, /redis\.call\('SET', KEYS\[2\], '1'/);
  assert.match(GO_LUA_READ, /return \{'ok', v\}/);
  assert.match(GO_LUA_READ, /return \{'missing'\}/);
});

test('the go fixture read takes the record in one call', async () => {
  const body = await readFile(join(here, 'fixtures', 'go-project1', 'impl', 'read.go'), 'utf8');
  assert.match(body, /io\.KV\.Take\(id, 999\*time\.Second\)/);
  assert.doesNotMatch(body, /io\.KV\.Get\(/);
  assert.doesNotMatch(body, /io\.KV\.Del\(/);
});
