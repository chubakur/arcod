import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dialectNamed, DIALECTS, MYSQL, POSTGRES } from '../src/dialects.ts';

// The dialect is a small pure surface, so these pin the edge branches the
// migration plans only reach for unusual specs: an unbounded or wide index,
// a null/boolean/number default, quoted identifiers and unknown type names.

test('mysql bounds a keyed string and leaves a plain one TEXT', () => {
  assert.equal(MYSQL.type('string', true), 'VARCHAR(191)');
  assert.equal(MYSQL.type('string', false), 'TEXT');
  assert.equal(MYSQL.type('string', true, 40), 'VARCHAR(40)');
  assert.equal(MYSQL.type('string', true, 400), 'VARCHAR(191)');
  assert.equal(MYSQL.type('string', false, 40, true), 'VARCHAR(40)');
  assert.equal(MYSQL.type('string', false, 300, true), 'VARCHAR(300)');
  assert.equal(MYSQL.type('string', false, 20000, true), 'TEXT');
  assert.equal(MYSQL.type('string', false, 20000, false), 'TEXT');
  assert.equal(MYSQL.type('email', false, null), 'TEXT');
  assert.equal(MYSQL.type('url', true, 0), 'VARCHAR(191)');
  assert.equal(MYSQL.type('string', false, -5), 'TEXT');
});

test('postgres bounds only unique strings and lets an index stay TEXT', () => {
  assert.equal(POSTGRES.type('string', true), 'VARCHAR(191)');
  assert.equal(POSTGRES.type('string', false), 'TEXT');
  assert.equal(POSTGRES.type('string', true, 500), 'VARCHAR(191)');
  assert.equal(POSTGRES.type('string', false, 500, true), 'VARCHAR(500)');
  assert.equal(POSTGRES.type('string', true, 20000000), 'VARCHAR(191)');
  assert.equal(POSTGRES.type('string', false, 20000000), 'TEXT');
  assert.equal(POSTGRES.type('uuid', false), 'UUID');
});

test('unknown type names fall back instead of leaking Object.prototype', () => {
  assert.equal(MYSQL.type('toString', false), 'JSON');
  assert.equal(MYSQL.type('__proto__', false), 'JSON');
  assert.equal(POSTGRES.type('constructor', false), 'JSONB');
  assert.equal(POSTGRES.type('__proto__', false), 'JSONB');
  assert.equal(MYSQL.type('enum', false), 'VARCHAR(64)');
  assert.equal(MYSQL.type('bool', false), 'TINYINT(1)');
});

test('quote escapes an embedded quote character', () => {
  assert.equal(MYSQL.quote('a`b'), '`a``b`');
  assert.equal(POSTGRES.quote('a"b'), '"a""b"');
});

test('mysql defaults: null, bool, number, string and a datetime', () => {
  assert.equal(MYSQL.defaultLiteral(null, 'string'), 'NULL');
  assert.equal(MYSQL.defaultLiteral(true, 'bool'), '1');
  assert.equal(MYSQL.defaultLiteral(false, 'bool'), '0');
  assert.equal(MYSQL.defaultLiteral(42, 'int'), '42');
  assert.equal(MYSQL.defaultLiteral(1.5, 'float'), '1.5');
  assert.equal(MYSQL.defaultLiteral("it's", 'string'), "'it''s'");
  assert.equal(MYSQL.defaultLiteral('2026-01-01T00:00:00Z', 'datetime'), "'2026-01-01 00:00:00'");
  assert.equal(MYSQL.defaultLiteral('2026-01-01T03:00:00+03:00', 'datetime'), "'2026-01-01 00:00:00'");
  // A datetime default that does not parse still reaches the DDL as text.
  assert.equal(MYSQL.defaultLiteral('not-a-date', 'datetime'), "'not-a-date'");
});

test('postgres defaults: null, bool, number, string and a datetime', () => {
  assert.equal(POSTGRES.defaultLiteral(null, 'string'), 'NULL');
  assert.equal(POSTGRES.defaultLiteral(true, 'bool'), 'TRUE');
  assert.equal(POSTGRES.defaultLiteral(false, 'bool'), 'FALSE');
  assert.equal(POSTGRES.defaultLiteral(42, 'int'), '42');
  assert.equal(POSTGRES.defaultLiteral(1.5, 'float'), '1.5');
  assert.equal(POSTGRES.defaultLiteral("it's", 'string'), "'it''s'");
  assert.equal(POSTGRES.defaultLiteral('2026-01-01T00:00:00Z', 'datetime'), "'2026-01-01T00:00:00Z'::timestamptz");
});

test('mysql index prefixes only positive widths and ignores the rest', () => {
  assert.equal(MYSQL.indexStatement('t', ['a', 'b'], [191, null]), 'KEY `idx_t_a_b` (`a`(191), `b`)');
  assert.equal(MYSQL.indexStatement('t', ['a'], [0]), 'KEY `idx_t_a` (`a`)');
  assert.equal(MYSQL.indexStatement('t', ['a'], [70]), 'KEY `idx_t_a` (`a`(70))');
  assert.equal(MYSQL.indexStatement('t', ['a'], [null]), 'KEY `idx_t_a` (`a`)');
});

test('postgres spells keys as constraints and indexes as statements', () => {
  assert.equal(MYSQL.uniqueKey('t', ['a', 'b']), 'UNIQUE KEY `uq_t_a_b` (`a`, `b`)');
  assert.equal(POSTGRES.uniqueKey('t', ['a', 'b']), 'CONSTRAINT "uq_t_a_b" UNIQUE ("a", "b")');
  assert.equal(MYSQL.primaryKey('id'), 'PRIMARY KEY (`id`)');
  assert.equal(POSTGRES.primaryKey('id'), 'PRIMARY KEY ("id")');
  assert.equal(POSTGRES.indexStatement('t', ['a', 'b']), 'CREATE INDEX IF NOT EXISTS "idx_t_a_b" ON "t" ("a", "b")');
  assert.equal(POSTGRES.indexStatement('t', ['a'], [191]), 'CREATE INDEX IF NOT EXISTS "idx_t_a" ON "t" ("a")');
});

test('dialectNamed maps aliases and rejects unknown names', () => {
  assert.equal(dialectNamed(undefined), MYSQL);
  assert.equal(dialectNamed('mysql'), MYSQL);
  assert.equal(dialectNamed('postgres'), POSTGRES);
  assert.equal(dialectNamed('postgresql'), POSTGRES);
  assert.equal(DIALECTS.mysql, MYSQL);
  assert.equal(DIALECTS.postgres, POSTGRES);
  assert.throws(() => dialectNamed('oracle'), /unknown sql dialect oracle \(mysql, postgres\)/);
});
