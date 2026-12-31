// SQL dialects. The compiler owns the shape of the data model; the dialect
// owns how that shape is spelled in a particular database. Keeping the two
// apart is what lets the same spec produce MySQL DDL today and Postgres DDL
// without forking migration.ts.
//
// v0.1 ships MySQL as the runtime dialect (the bundled wire client speaks its
// protocol) and Postgres as a DDL target: the plan is generated and testable,
// the runtime adapter is the next step (B5.2).

import { utcDateTime } from './instant.ts';

export type DialectName = 'mysql' | 'postgres';

export interface SqlDialect {
  name: DialectName;
  quote(identifier: string): string;
  // Column type for a resolved base type. Unique strings are bounded because
  // an index needs a fixed-width key; a plain indexed string is bounded the
  // same way on MySQL (through the indexed flag, ignored where TEXT indexes
  // are free). A length bound written in the spec
  // (string(max: 40), through aliases) becomes the column's width, so the
  // database refuses the 41st character the contract already refuses.
  type(base: string, unique: boolean, max?: number | null, indexed?: boolean): string;
  // `base` is the column's resolved type: a datetime default needs a
  // dialect-specific spelling, every other scalar is a plain literal.
  defaultLiteral(value: string | number | boolean | null, base: string): string;
  tableSuffix: string;
  migrationsTable: string;
  primaryKey(field: string): string;
  // One or more columns: a tuple key enforces the pair, a single key names
  // uq_<table>_<field> exactly as before.
  uniqueKey(table: string, fields: string[]): string;
  // Returns a statement to append after CREATE TABLE, or null when the
  // dialect spells an index inside the table body. `prefixes` are the key
  // lengths to use when a column itself is too wide to key whole (MySQL only);
  // one entry per field of the (possibly composite) index.
  indexStatement(table: string, fields: string[], prefixes?: Array<number | null>): string | null;
}

const MYSQL_TYPES: Record<string, string> = {
  int: 'BIGINT',
  float: 'DOUBLE',
  number: 'DOUBLE',
  decimal: 'DECIMAL(30,6)',
  bool: 'TINYINT(1)',
  boolean: 'TINYINT(1)',
  uuid: 'CHAR(36)',
  datetime: 'DATETIME(3)',
  bytes: 'LONGBLOB',
  // WKT or GeoJSON text: a geometry does not need the spatial extension to be
  // stored, only a spatial predicate needs it (B277).
  geometry: 'TEXT',
  enum: 'VARCHAR(64)',
};

const POSTGRES_TYPES: Record<string, string> = {
  int: 'BIGINT',
  float: 'DOUBLE PRECISION',
  number: 'DOUBLE PRECISION',
  decimal: 'NUMERIC(30,6)',
  bool: 'BOOLEAN',
  boolean: 'BOOLEAN',
  uuid: 'UUID',
  datetime: 'TIMESTAMPTZ',
  bytes: 'BYTEA',
  geometry: 'TEXT',
  enum: 'VARCHAR(64)',
};

// The width of a bounded string column, or null when the column stays TEXT.
// An indexed string is a key, so the dialect's index width caps it — but a
// tighter bound written in the spec still wins, because narrower is always
// safe. A bound too wide for VARCHAR also falls back to TEXT: the runtime
// keeps enforcing the number the contract promises.
function stringWidth(unique: boolean, max: number | null | undefined, cap: number): number | null {
  if (typeof max !== 'number' || !(max > 0)) return unique ? 191 : null;
  const width = unique ? Math.min(max, 191) : max;
  if (width <= cap) return width;
  // unique was already capped at 191, below both dialects' caps: only a wide
  // non-unique bound lands here and keeps TEXT.
  return null;
}

// The key width MySQL can index for a utf8mb4 string. A non-unique index on a
// wider column keeps the column's real width and indexes a 191-character
// prefix instead of silently truncating valid values.
const INDEX_KEY_WIDTH = 191;

function indexBounded(max: number | null | undefined): boolean {
  return typeof max !== 'number' || !(max > 0) || max <= INDEX_KEY_WIDTH;
}

function quoteWith(open: string, close: string): (name: string) => string {
  return (name: string) => open + String(name).split(close).join(close + close) + close;
}

function stringDefault(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

export const MYSQL: SqlDialect = {
  name: 'mysql',
  quote: quoteWith('`', '`'),
  type(base, unique, max, indexed = false) {
    if (base === 'string' || base === 'email' || base === 'url' || base === 'uri') {
      // 16383 is the largest VARCHAR utf8mb4 allows.
      // An indexed (non-unique) string is a key too: MySQL answers 1170 on a
      // TEXT key, so it gets the same bounded width as a unique one. A bound
      // wider than the key width stays a VARCHAR and the index takes a prefix.
      const keyed = unique || (indexed && indexBounded(max));
      const width = stringWidth(keyed, max, 16383);
      return width === null ? 'TEXT' : 'VARCHAR(' + width + ')';
    }
    // hasOwn first: a field whose type is an undeclared name like `toString`
    // would otherwise answer a function, and that source text would become the
    // column type in the DDL.
    return Object.hasOwn(MYSQL_TYPES, base) ? MYSQL_TYPES[base] : 'JSON';
  },
  defaultLiteral(value, base) {
    if (value === null) return 'NULL';
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'number') return String(value);
    // MySQL's DATETIME literal has no zone: `DEFAULT '2026-01-01T00:00:00Z'`
    // is error 1067 at migration time. Write the same instant in UTC.
    if (base === 'datetime') {
      const utc = utcDateTime(value);
      if (utc) return stringDefault(utc);
    }
    return stringDefault(value);
  },
  tableSuffix: ' ENGINE=InnoDB',
  migrationsTable:
    'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL) ENGINE=InnoDB',
  primaryKey: (field) => 'PRIMARY KEY (' + MYSQL.quote(field) + ')',
  uniqueKey: (table, fields) => 'UNIQUE KEY ' + MYSQL.quote('uq_' + table + '_' + fields.join('_')) + ' (' + fields.map((field) => MYSQL.quote(field)).join(', ') + ')',
  indexStatement: (table, fields, prefixes) =>
    'KEY ' + MYSQL.quote('idx_' + table + '_' + fields.join('_')) + ' (' + fields.map((field, index) => {
      const prefix = prefixes?.[index];
      return MYSQL.quote(field) + (typeof prefix === 'number' && prefix > 0 ? '(' + prefix + ')' : '');
    }).join(', ') + ')',
};

export const POSTGRES: SqlDialect = {
  name: 'postgres',
  quote: quoteWith('"', '"'),
  type(base, unique, max, _indexed = false) {
    if (base === 'string' || base === 'email' || base === 'url' || base === 'uri') {
      // Postgres caps a VARCHAR at 10 MB of characters. A plain index does not
      // bound a string here: TEXT indexes directly.
      const width = stringWidth(unique, max, 10485760);
      return width === null ? 'TEXT' : 'VARCHAR(' + width + ')';
    }
    return Object.hasOwn(POSTGRES_TYPES, base) ? POSTGRES_TYPES[base] : 'JSONB';
  },
  defaultLiteral(value, base) {
    if (value === null) return 'NULL';
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (typeof value === 'number') return String(value);
    // TIMESTAMPTZ accepts the ISO instant as written, zone included.
    if (base === 'datetime') return stringDefault(value) + '::timestamptz';
    return stringDefault(value);
  },
  tableSuffix: '',
  migrationsTable:
    'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL)',
  primaryKey: (field) => 'PRIMARY KEY (' + POSTGRES.quote(field) + ')',
  uniqueKey: (table, fields) => 'CONSTRAINT ' + POSTGRES.quote('uq_' + table + '_' + fields.join('_')) + ' UNIQUE (' + fields.map((field) => POSTGRES.quote(field)).join(', ') + ')',
  // Postgres indexes are their own statements; CREATE TABLE has no KEY clause.
  indexStatement: (table, fields) =>
    'CREATE INDEX IF NOT EXISTS ' + POSTGRES.quote('idx_' + table + '_' + fields.join('_')) + ' ON ' + POSTGRES.quote(table) + ' (' + fields.map((field) => POSTGRES.quote(field)).join(', ') + ')',
};

export const DIALECTS: Record<DialectName, SqlDialect> = { mysql: MYSQL, postgres: POSTGRES };

export function dialectNamed(name: string | undefined): SqlDialect {
  if (!name || name === 'mysql') return MYSQL;
  if (name === 'postgres' || name === 'postgresql') return POSTGRES;
  throw new Error('unknown sql dialect ' + name + ' (mysql, postgres)');
}
