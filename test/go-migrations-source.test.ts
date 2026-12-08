// The Go kit now carries the changelog the build writes (B283). The runner is
// compiled by test/go-pg-live.ts, which builds the emitted package with the Go
// toolchain; this file checks the source the emitter produces, so the ledger
// key and the lock cannot quietly disappear from the template.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';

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
