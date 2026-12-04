// B217: one entity set per service. The changelog shipped in migrations/ and
// the MIGRATIONS list embedded in arcodsql.py used to disagree for a Python
// service: the changelog was written from the bodies, the Python plan named
// every record type, so a DTO (`Ack`) became a table and a second service on
// the same database died on a checksum mismatch. Both now read the service's
// own Python bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module desk @0.1.0 {}',
  'use capability arcod.std.sql @1',
  'type Row = { id: string, title: string }',
  'type Ack = { ok: bool }',
  'error Invalid',
  'service Desk : http {',
  '  language: python',
  '  uses store: sql',
  '  effects {',
  '    allow store.insert',
  '  }',
  '  contract {',
  '    public op create(title: string) -> Ack {',
  '      route: "POST /v1/rows"',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> postgres',
  '  deploy docker',
  '}',
].join(String.fromCharCode(10));

const BODY = [
  'def create(input, io):',
  '    io.insert("Row", {"id": "r1", "title": input["title"]})',
  '    return {"ok": True}',
].join(String.fromCharCode(10));

// arcodsql.py spells MIGRATIONS as a list of dicts; the pairs are what the two
// files have to agree on.
function migrationsOf(source: string): Array<{ version: string; name: string; checksum: string }> {
  const list = source.slice(source.indexOf('MIGRATIONS = '));
  const out: Array<{ version: string; name: string; checksum: string }> = [];
  for (const match of list.matchAll(/\{\s*"version": "([0-9]+)",\s*"name": "([^"]*)",\s*"checksum": "([^"]*)"/g)) {
    out.push({ version: match[1], name: match[2], checksum: match[3] });
  }
  return out;
}

test('the changelog and the embedded MIGRATIONS are the same plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-py-parity-'));
  try {
    await mkdir(join(dir, 'impl', 'Desk'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Desk', 'create.py'), BODY + String.fromCharCode(10));
    const built = await buildExample(parse(SPEC, 'main.arc'), dir, {});
    const changelog = JSON.parse(await readFile(join(built.dir, 'migrations', 'changelog.json'), 'utf8')) as Array<{ version: string; name: string; checksum: string }>;
    const sql = await readFile(join(built.dir, 'service', 'arcodsql.py'), 'utf8');
    const embedded = migrationsOf(sql);
    assert.ok(changelog.length >= 2, 'the plan carries the kv baseline and the row table');
    assert.deepEqual(
      embedded.map((item) => item.version + ' ' + item.name + ' ' + item.checksum),
      changelog.map((item) => item.version + ' ' + item.name + ' ' + item.checksum),
      'MIGRATIONS and changelog.json are the same versions, names and checksums',
    );
    assert.deepEqual(embedded.map((item) => item.name), ['arcod_kv', 'row'], 'a DTO creates no table');
    assert.ok(!changelog.some((item) => item.name === 'ack'), 'Ack stays a DTO: no ack migration in the changelog');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});