// B174: one kv wire for every language. A Node body writes io.set(id, value)
// as {'b': value, 'h': null} under 'msg:<id>'; a Go body must read that record
// with io.KV.Get(id), not with a raw GET and not with a second envelope of its
// own. The counter is the one exception: it is a bare integer at the raw key,
// the same one io.counter moves in Node and Python.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { arcodioSource } from '../src/emit/arcodio.ts';

const here = dirname(fileURLToPath(import.meta.url));

test('the go kit speaks the node record wire: msg: prefix and {b,h} envelope', () => {
  const source = arcodioSource();
  assert.match(source, /recordPrefix = "msg:"/);
  assert.match(source, /gonePrefix {3}= "gone:"/);
  // Every record method goes through the prefix; a raw key would read null.
  assert.match(source, /kv\.call\("GET", recordPrefix\+key\)/);
  assert.match(source, /args := \[\]string\{"SET", recordPrefix \+ key, string\(text\)\}/);
  assert.match(source, /kv\.call\("DEL", recordPrefix\+key\)/);
  assert.match(source, /kv\.call\("EXISTS", recordPrefix\+key\)/);
  // The envelope keeps the node field names, so takeIf compares one string.
  assert.match(source, /json:"b"/);
  assert.match(source, /json:"h"/);
  // A plain value written before the envelope still reads back.
  assert.match(source, /if decoded, envelope := decodeRecord\(value\); envelope \{/);
});

test('the go counter stays at the raw key, the io.counter namespace', () => {
  const source = arcodioSource();
  assert.match(source, /kv\.call\("INCRBY", key, strconv\.FormatInt\(by, 10\)\)/);
  assert.doesNotMatch(source, /INCRBY", recordPrefix/);
});

test('a go body passes an id, never the msg: prefix', async () => {
  for (const file of ['create.go', 'read.go']) {
    const body = await readFile(join(here, 'fixtures', 'go-project1', 'impl', file), 'utf8');
    assert.doesNotMatch(body, /"msg:"\+/);
    assert.doesNotMatch(body, /"seen:"\+/);
  }
});
