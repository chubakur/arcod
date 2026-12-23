// B100.2a: compose and the k8s chart name every sql base after its alias
// (DATABASE_URL_<ALIAS>); the Go sql clients read that key next to their own
// explicit URL before falling back to the plain DATABASE_URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arcodioMysqlSource } from '../src/emit/arcodio-mysql.ts';
import { arcodioPgSource } from '../src/emit/arcodio-pg.ts';

test('mysql connect reads DATABASE_URL_<ALIAS> before the plain name', () => {
  const source = arcodioMysqlSource([], 'Board', {}, true, 'main-db');
  const alias = source.indexOf('os.Getenv("DATABASE_URL_MAIN_DB")');
  assert.ok(alias > 0, 'alias env is read');
  const explicit = source.indexOf('os.Getenv("MYSQL_URL")');
  assert.ok(explicit > 0 && alias > explicit, 'the explicit URL still wins');
  assert.ok(alias < source.indexOf('os.Getenv("DATABASE_URL")'), 'alias comes before the plain fallback');
});

test('postgres connect reads DATABASE_URL_<ALIAS> before the plain name', () => {
  const source = arcodioPgSource([], 'Board', {}, true, 'main-db');
  const alias = source.indexOf('os.Getenv("DATABASE_URL_MAIN_DB")');
  assert.ok(alias > 0, 'alias env is read');
  const explicit = source.indexOf('os.Getenv("PG_URL")');
  assert.ok(explicit > 0 && alias > explicit, 'the explicit URL still wins');
  assert.ok(alias < source.indexOf('os.Getenv("DATABASE_URL")'), 'alias comes before the plain fallback');
});

test('a source without an alias keeps the old two-key lookup', () => {
  for (const source of [arcodioMysqlSource(), arcodioPgSource()]) {
    assert.ok(!source.includes('DATABASE_URL_ '));
    assert.ok(!/DATABASE_URL_[A-Z0-9]/i.test(source.replace('DATABASE_URL_<ALIAS>', '')));
  }
});
