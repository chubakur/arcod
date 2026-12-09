// The Go kit now carries the changelog the build writes (B283). The runner is
// compiled by test/go-pg-live.ts, which builds the emitted package with the Go
// toolchain; this file checks the source the emitter produces, so the ledger
// key and the lock cannot quietly disappear from the template.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const rows = [
  { version: '0001', name: 'arcod_kv', checksum: 'aaa', up: 'CREATE TABLE IF NOT EXISTS arcod_kv (k text)' },
  { version: '0002', name: 'audit', checksum: 'bbb', up: 'CREATE TABLE IF NOT EXISTS audit (id text)' },
];

test('the Go kit embeds the changelog and the service that owns it', () => {
  const source = arcodioPgSource(rows, 'Auditor');
  assert.match(source, /var kitService = "Auditor"/);
  assert.match(source, /\{Version: "0001", Name: "arcod_kv", Checksum: "aaa"/);
  assert.match(source, /\{Version: "0002", Name: "audit", Checksum: "bbb"/);
  assert.match(source, /func \(pg \*PG\) ApplyMigrations\(\) error/);
});

test('the ledger is keyed (service, version) exactly like the Node and Python kits', () => {
  const source = arcodioPgSource(rows, 'Auditor');
  assert.match(source, /PRIMARY KEY \(service, version\)/);
  assert.match(source, /ALTER TABLE arcod_migrations ADD COLUMN IF NOT EXISTS service/);
  assert.match(source, /pg_advisory_lock\(hashtext\('arcod:' \|\| current_database\(\)\)\)/);
});

test('a failed migration names its version, name and service', () => {
  const source = arcodioPgSource(rows, 'Auditor');
  assert.match(source, /"migration %s \(%s\) failed on service %s: %w"/);
  assert.match(source, /was edited after it was applied on service %s/);
});

test('a kit with no changelog does no migration work', () => {
  const source = arcodioPgSource([], 'Vault');
  assert.match(source, /if len\(migrations\) == 0 \{/);
  assert.match(source, /var migrations = \[\]Migration\{\s*\}/);
});

test('a store verb may name the record type; the kit resolves it to the table', () => {
  const source = arcodioPgSource(rows, 'Vault', { Document: 'document', Audit: 'audit' });
  assert.match(source, /var storeTables = map\[string\]string\{/);
  assert.match(source, /"Document": "document"/);
  assert.match(source, /func pgTable\(name string\) \(string, error\)/);
  assert.match(source, /unknown table %q; the model declares %s/);
  assert.match(source, /target, err := pgTable\(table\)/);
});

test('a model with no records keeps the raw table argument', () => {
  const source = arcodioPgSource([], 'Vault');
  assert.match(source, /var storeTables = map\[string\]string\{\s*\}/);
  assert.match(source, /if len\(storeTables\) == 0/);
});

test('the build hands the kit the record types of the model', async () => {
  const spec = [
    'module docs @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'type Document = { id: string, title: string }',
    '',
    'service Vault : http {',
    '  language: go',
    '  uses store: sql',
    '',
    '  contract {',
    '    public op read(id: string) -> Document {',
    '      route: "GET /v1/docs/:id"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> postgres()',
    '}',
  ].join(String.fromCharCode(10));
  const work = await mkdtemp(join(tmpdir(), 'arcod-b282-'));
  try {
    const built = await buildExample(parse(spec, 'main.arc'), work, {});
    const pg = await readFile(join(built.dir, 'service', 'arcodio', 'pg.go'), 'utf8');
    assert.match(pg, /"Document": "document"/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
