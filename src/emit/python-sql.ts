// The Python sql port (B108.8): one facade, two dialects. The compiler owns
// the DDL (migrate.ts writes the changelog the container applies); this module
// owns only the runtime spelling of a query and the driver that carries it.
// mysql goes through pymysql, postgres through psycopg — both are the clients
// of a declared store, which the kit allows, and both take %s placeholders, so
// a statement is written once. Nothing from a request is ever concatenated
// into SQL: every value travels as a parameter.
import type { ModuleNode, ServiceNode, TypeDecl } from '../ast.ts';
import { migrationPlan, recordColumns } from '../migrate.ts';
import { dialectNamed } from '../dialects.ts';
import { storageKind } from '../capabilities.ts';

// The record effects the generated facade carries (B108.8): insert, fetch,
// update, updateWhere, incr, remove, count, find and aggregate. A body may call them; any
// other effect on the bound alias is a named refusal, not a 500 at runtime.
export const PYTHON_SQL_EFFECTS = new Set([
  'insert', 'fetch', 'update', 'updateWhere', 'incr', 'remove', 'find', 'count', 'aggregate',
  'get', 'set', 'del', 'has', 'seen', 'scan', 'takeIf',
]);

// The kv ttl a sql service gets when its `uses store` line names none: 0 —
// no expiry (B124). A stored message used to inherit a silent 999 s and was
// gone in ~16 minutes; now only an explicit `ttl` sets an expiry, and the
// runtime writes the no-expiry stamp for the rest.
function sqlTtlMs(svc: ServiceNode): number {
  const use = svc.uses.find((item) => item.capability === 'sql' || item.capability.endsWith('.sql'));
  const ttl = use?.params.ttl;
  if (!ttl) return 0;
  if (ttl.kind === 'duration') {
    const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
    return ttl.value * (units[ttl.unit] ?? 1000);
  }
  if (ttl.kind === 'literal' && typeof ttl.value === 'number') return ttl.value * 1000;
  return 0;
}

// The same column resolution the DDL uses (recordColumns), so a required
// column is required in Python too: the build's schema and the runtime can
// not disagree about nullability or a declared default.
function tableColumns(mod: ModuleNode, decl: TypeDecl, unique: string[][], indexes: Array<string | string[]> = []) {
  if (decl.type.kind !== 'record') return [];
  return recordColumns(mod, decl, unique, undefined, indexes).map((column) => ({
    name: column.name,
    base: column.base,
    nullable: column.nullable,
    // A column is required when it is not nullable and has no default: an
    // insert that omits it is Invalid, not a driver 500.
    required: !column.nullable && column.default === undefined,
  }));
}

// A Python dict literal for the emitted module. JSON is valid Python for the
// shapes here (dict/list/string/number/bool/null -> True/False/None spelled
// below), so one writer serves both.
export function pythonLiteral(value: unknown, indent = 0): string {
  const pad = ' '.repeat(indent);
  const inner = ' '.repeat(indent + 4);
  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => inner + pythonLiteral(item, indent + 4));
    return '[\n' + items.join(',\n') + ',\n' + pad + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return '{}';
  const lines = entries.map(([key, item]) => inner + JSON.stringify(key) + ': ' + pythonLiteral(item, indent + 4));
  return '{\n' + lines.join(',\n') + ',\n' + pad + '}';
}

export function pythonSqlTables(mod: ModuleNode, svc: ServiceNode) {
  const uniques: Record<string, string[][]> = {};
  const indexes: Record<string, string[][]> = Object.create(null);
  for (const rule of svc.rules) {
    if (rule.kind === 'index') {
      const parts = rule.path.split('.');
      const fields = rule.fields ?? (parts.length === 2 ? [parts[1]] : []);
      if (parts.length === 2 && fields.length > 0) (indexes[parts[0]] ??= []).push(fields);
      continue;
    }
    if (rule.kind !== 'unique') continue;
    const entity = rule.path.split('.')[0];
    (uniques[entity] ??= []).push(rule.fields);
  }
  const tables: Record<string, unknown> = {};
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    tables[decl.name] = {
      table: decl.name.toLowerCase(),
      columns: tableColumns(mod, decl, uniques[decl.name] ?? [], indexes[decl.name] ?? []),
      unique: uniques[decl.name] ?? [],
    };
  }
  return tables;
}

export function pythonSqlModule(mod: ModuleNode, svc: ServiceNode, dialectName: 'mysql' | 'postgres', entities: string[] | null = null): string {
  const dialect = dialectName;
  // B100.2a: compose and the k8s chart name every sql base after the alias
  // that opens it (DATABASE_URL_<ALIAS>), and the generated service reads its
  // own alias first. The service name is not the alias: `service Board` with
  // `uses store: sql` reads DATABASE_URL_STORE, like the Node kit does.
  const sqlAlias = svc.uses.find((use) => use.capability === 'sql' || use.capability.endsWith('.sql'))?.alias ?? svc.name;
  // B217: the changelog is written from the service's own bodies, so the
  // embedded MIGRATIONS must be the same plan: a DTO stays a DTO here too,
  // or a second service on the same database dies on a checksum mismatch.
  const plan = migrationPlan(mod, svc, { dialect: dialectNamed(dialect), entities });
  const tables = pythonSqlTables(mod, svc);
  const migrations = plan.migrations.map((item) => ({
    version: item.version,
    name: item.name,
    checksum: item.checksum,
    up: item.up,
  }));
  const lines: string[] = [];
  lines.push('#!/usr/bin/env python3');
  lines.push('# Code generated from ' + mod.file + ' by arcod. DO NOT EDIT.');
  lines.push('# The sql dialect layer of a Python service (B108.8). One facade, two');
  lines.push('# dialects: the compiler writes DIALECT and the changelog it also writes');
  lines.push('# into .arcod/build/migrations; this module only parses DATABASE_URL,');
  lines.push('# opens the declared driver, applies the changelog once and speaks');
  lines.push('# parameterized SQL with %s placeholders.');
  lines.push('import base64');
  lines.push('import datetime');
  lines.push('import decimal');
  lines.push('import json');
  lines.push('import os');
  lines.push('import sys');
  lines.push('import threading');
  lines.push('import time');
  lines.push('import uuid');
  lines.push('from urllib.parse import unquote, urlparse');
  lines.push('');
  lines.push('DIALECT = ' + pythonLiteral(dialect));
  lines.push('TTL_MS = ' + String(sqlTtlMs(svc)));
  lines.push('PLACEHOLDER = "%s"');
  // B390: migrations: manual leaves DDL to the operator (arcod migrate or a
  // pre-deploy Job); ARCod_MIGRATE=0 does the same per replica at runtime.
  lines.push('MIGRATE_ON_BOOT = ' + (svc.migrations === 'manual' ? 'False' : 'True'));
  lines.push('');
  lines.push('# The rows a body may name. The compiler emitted the same tables as DDL:');
  lines.push('# the table is the declared record lowercased, its columns keep their');
  lines.push('# declared names.');
  lines.push('TABLES = ' + pythonLiteral(tables));
  lines.push('');
  lines.push('# The changelog the build also writes as .up.sql files: the container');
  lines.push('# applies it on start, so a fresh database ends in the state the');
  lines.push('# service expects and a re-run is a no-op.');
  lines.push('MIGRATIONS = ' + pythonLiteral(migrations));
  lines.push('');
  lines.push('');
  lines.push('class SqlError(RuntimeError):');
  lines.push('    pass');
  lines.push('');
  lines.push('');
  lines.push('# A typed failure a body can turn into a declared error: a duplicate key');
  lines.push('# is Conflict, a missing row is NotFound, a malformed record is Invalid.');
  lines.push('class SqlConflict(RuntimeError):');
  lines.push('    pass');
  lines.push('');
  lines.push('');
  lines.push('class SqlInvalid(RuntimeError):');
  lines.push('    pass');
  lines.push('');
  lines.push('');
  lines.push('class SqlNotFound(RuntimeError):');
  lines.push('    pass');
  lines.push('');
  lines.push('');
  lines.push('def _is_conflict(error):');
  lines.push('    """A duplicate key, whichever driver raised it."""');
  lines.push('    code = getattr(error, "args", (None,))[0]');
  lines.push('    return code == 1062 or error.__class__.__name__ in ("IntegrityError", "UniqueViolation")');
  lines.push('');
  lines.push('');
  lines.push('def _json(value):');
  lines.push('    """A column value as JSON can carry it: a Decimal is a number, a');
  lines.push('    datetime is its ISO instant, bytes are text (utf-8, base64 as a');
  lines.push('    fallback) — one shape per row for both dialects."""');
  lines.push('    if isinstance(value, bool) or value is None:');
  lines.push('        return value');
  lines.push('    if isinstance(value, uuid.UUID):');
  lines.push('        return str(value)');
  lines.push('    if isinstance(value, decimal.Decimal):');
  lines.push('        return float(value)');
  lines.push('    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):');
  lines.push('        text = value.isoformat()');
  lines.push('        return text[:-7] + "Z" if text.endswith("+00:00") else text');
  lines.push('    if isinstance(value, (bytes, bytearray, memoryview)):');
  lines.push('        raw = bytes(value)');
  lines.push('        try:');
  lines.push('            return raw.decode("utf-8")');
  lines.push('        except UnicodeDecodeError:');
  lines.push('            import base64');
  lines.push('            return base64.b64encode(raw).decode("ascii")');
  lines.push('    return value');
  lines.push('');
  lines.push('');
  lines.push('def _param(value):');
  lines.push('    """A value on its way into a statement. mysql has no boolean column');
  lines.push('    type, so True is 1 there; a dict or list is the JSON text the DDL');
  lines.push('    column holds."""');
  lines.push('    if isinstance(value, bool):');
  lines.push('        return 1 if value else 0');
  lines.push('    if isinstance(value, (dict, list)):');
  lines.push('        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)');
  lines.push('    return value');
  lines.push('');
  lines.push('');
  // A datetime reaches the kit as the ISO text now() and the wire speak; both
  // dialects take 'YYYY-MM-DD HH:MM:SS.mmm' for a DATETIME/TIMESTAMP column and
  // mysql rejects the T and the Z outright, so the conversion happens here, at
  // the column boundary, and never for a text column that stores ISO on purpose.
  lines.push('def _column_value(base, value):');
  lines.push('    if base != "datetime" or not isinstance(value, str):');
  lines.push('        return value');
  lines.push('    text = value.strip()');
  lines.push('    if len(text) < 19 or text[10] != "T":');
  lines.push('        return value');
  lines.push('    rest = text[19:]');
  lines.push('    frac = ""');
  lines.push('    if rest[:1] == ".":');
  lines.push('        digits = ""');
  lines.push('        for char in rest[1:]:');
  lines.push('            if not char.isdigit():');
  lines.push('                break');
  lines.push('            digits += char');
  lines.push('        rest = rest[1 + len(digits):]');
  lines.push('        frac = "." + digits[:3]');
  lines.push('    if rest not in ("", "Z"):');
  lines.push('        return value');
  lines.push('    return text[:10] + " " + text[11:19] + frac');
  lines.push('');
  lines.push('');
  // The kv table (B108.8k) is bytes in both dialects: mysql spells the key and
  // the value UNHEX, postgres keeps the key as text and the value as bytea
  // through decode. One hex spelling of a value keeps the two stores equal.
  lines.push('_K = ' + pythonLiteral(dialect === 'mysql' ? 'UNHEX(%s)' : '%s'));
  lines.push('_V = ' + pythonLiteral(dialect === 'mysql' ? 'UNHEX(%s)' : "decode(%s, 'hex')"));
  lines.push('_KV_CONFLICT = ' + pythonLiteral(
    dialect === 'mysql'
      ? ' ON DUPLICATE KEY UPDATE v = VALUES(v), expires_at = VALUES(expires_at)'
      : ' ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires_at = EXCLUDED.expires_at',
  ));
  lines.push('');
  lines.push('def _hex(value):');
  lines.push('    """A key or a value as the utf-8 bytes the Node kit writes, in hex so');
  lines.push('    no driver ever quotes it into the statement."""');
  lines.push('    return str(value).encode("utf-8").hex()');
  lines.push('');
  lines.push('');
  lines.push('# The tables the changelog itself keeps, spelled per dialect.');
  // B279: one ledger on the database, one changelog per service. Keyed by
  // version alone, two services of one module both numbered their plan from
  // 0001 and the second startup died on a checksum mismatch; the row carries
  // the service now. An older table is upgraded in place, and its rows (the
  // empty owner) are adopted by the first service whose checksum matches.
  lines.push('SERVICE = ' + pythonLiteral(svc.name));
  lines.push('MIGRATIONS_TABLE = ' + pythonLiteral(
    dialect === 'mysql'
      ? 'CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL, PRIMARY KEY (service, version)) ENGINE=InnoDB'
      : 'CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL, PRIMARY KEY (service, version))',
  ));
  lines.push('MIGRATIONS_UPGRADE = ' + pythonLiteral(
    dialect === 'mysql'
      ? [
          "ALTER TABLE arcod_migrations ADD COLUMN service VARCHAR(64) NOT NULL DEFAULT ''",
          'ALTER TABLE arcod_migrations DROP PRIMARY KEY, ADD PRIMARY KEY (service, version)',
        ]
      : [
          "ALTER TABLE arcod_migrations ADD COLUMN IF NOT EXISTS service VARCHAR(64) NOT NULL DEFAULT ''",
          'ALTER TABLE arcod_migrations DROP CONSTRAINT IF EXISTS arcod_migrations_pkey',
          'ALTER TABLE arcod_migrations ADD PRIMARY KEY (service, version)',
        ],
  ));
  lines.push('');
  lines.push('');
  lines.push('def _migration_mode():');
  lines.push('    """B390: only-forward warns on an edited applied migration instead of');
  lines.push('    refusing to boot; the default stays strict."""');
  lines.push('    flag = (os.environ.get("ARCod_MIGRATE") or os.environ.get("ARCOD_MIGRATE") or "").strip().lower()');
  lines.push('    return "only-forward" if flag == "only-forward" else "strict"');
  lines.push('');
  lines.push('');
  lines.push('def _statements(sql):');
  lines.push('    """One statement per entry. The changelog separates statements with a');
  lines.push('    newline after the semicolon; a value that holds one is not a case the');
  lines.push('    generated DDL produces."""');
  lines.push('    return [part.strip().rstrip(";") for part in sql.split(";\\n") if part.strip()]');
  lines.push('');
  lines.push('');
  // The filter vocabulary find and count share (B108.8h): one spelling of
  // the operators, one null-safe equality per dialect, one cursor codec.
  lines.push(`_OPS = ("eq", "ne", "in", "contains", "intersects", "gt", "gte", "lt", "lte")
_MARKS = ${pythonLiteral({ eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' })}
# mysql spells null-safe equality <=>, postgres IS NOT DISTINCT FROM.
NULL_SAFE = ${pythonLiteral(dialect === 'mysql' ? '<=>' : 'IS NOT DISTINCT FROM')}
_CURSOR_STORE = DIALECT


def _like_needle(value):
    """A contains needle with LIKE's own metacharacters escaped: !, % and _
    would otherwise be read as wildcards."""
    out = ""
    for ch in str(value):
        if ch in "!%_":
            out += "!"
        out += ch
    return out


def _geometry_column(column):
    """A geometry column holds text, so a spatial predicate converts both
    sides. MySQL 8 and Postgres (through PostGIS) know ST_Contains and
    ST_Intersects; the SRID= prefix is a label the in-memory predicate
    ignores as well, so it is stripped, not compared."""
    if DIALECT == "postgres":
        return "(CASE WHEN UPPER(LEFT(LTRIM(" + column + "), 4)) = 'SRID' AND strpos(" + column + ", ';') > 0 THEN ST_GeomFromText(split_part(" + column + ", ';', 2)) WHEN LEFT(LTRIM(" + column + "), 1) = '{' THEN ST_GeomFromGeoJSON(" + column + ") ELSE ST_GeomFromText(" + column + ") END)"
    return "(CASE WHEN UPPER(LEFT(LTRIM(" + column + "), 4)) = 'SRID' AND LOCATE(';', " + column + ") > 0 THEN ST_GeomFromText(SUBSTRING_INDEX(" + column + ", ';', -1)) WHEN LEFT(LTRIM(" + column + "), 1) = '{' THEN ST_GeomFromGeoJSON(" + column + ") ELSE ST_GeomFromText(" + column + ") END)"


def _geometry_operand(value):
    """The shape a predicate compares against: one SQL fragment and its
    parameter. A GeoJSON object goes through ST_GeomFromGeoJSON; anything
    else is WKT after the SRID label is dropped."""
    if not isinstance(value, str):
        raise SqlInvalid("where a shape compares as text, got " + ("null" if value is None else type(value).__name__))
    text = value.strip()
    if text[:4].upper() == "SRID":
        semicolon = text.find(";")
        if semicolon >= 0:
            text = text[semicolon + 1:].strip()
    if text.startswith("{"):
        return "ST_GeomFromGeoJSON(" + PLACEHOLDER + ")", (text,)
    return "ST_GeomFromText(" + PLACEHOLDER + ")", (text,)


def _sql_error(error):
    """PostGIS is an extension, not a given: a spatial predicate on a Postgres
    server without it is 42883 (no function st_contains), and an empty page
    would hide the deployment gap. Name the extension instead."""
    code = getattr(error, "sqlstate", None) or getattr(error, "pgcode", None) or ""
    if str(code) == "42883" and "st_" in str(error).lower():
        return SqlInvalid("a spatial predicate needs PostGIS on the Postgres server (" + str(error) + "); install the extension or use a MySQL store")
    return error


def _order(order):
    """order as the Node kit reads it: a comma list or a list of entries,
    "field" or "field desc", defaulting to the id so a page is stable."""
    if order is None:
        entries = ["id"]
    elif isinstance(order, list):
        entries = [str(item) for item in order]
    else:
        entries = str(order).split(",")
    parsed = []
    for entry in entries:
        parts = entry.strip().split()
        if not parts:
            continue
        parsed.append((parts[0], -1 if len(parts) > 1 and parts[1].lower() == "desc" else 1))
    return parsed or [("id", 1)]


def _encode_cursor(values, id, store):
    """The same cursor the Node kit mints: base64url of {v, id, s}."""
    raw = json.dumps({"v": values, "id": id, "s": store}, separators=(",", ":"), ensure_ascii=False)
    return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii").rstrip("=")


def _decode_cursor(cursor):
    """A cursor this module can read, or None: a corrupt page is refused by
    name, never mistaken for the first page."""
    try:
        text = str(cursor)
        text += "=" * (-len(text) % 4)
        return json.loads(base64.urlsafe_b64decode(text.encode("ascii")).decode("utf-8"))
    except Exception:
        return None


`);
  lines.push('class Sql:');
  lines.push('    def __init__(self, url, service=SERVICE):');
  lines.push('        self.service = service');
  lines.push('        parsed = urlparse(url)');
  lines.push('        scheme = parsed.scheme.lower()');
  lines.push('        expected = ("postgres", "postgresql") if DIALECT == "postgres" else ("mysql",)');
  lines.push('        if scheme not in expected:');
  lines.push('            raise SqlError("this build speaks " + DIALECT + " but DATABASE_URL uses " + scheme + "://")');
  lines.push('        self.host = parsed.hostname or "127.0.0.1"');
  lines.push('        self.port = parsed.port or (5432 if DIALECT == "postgres" else 3306)');
  lines.push('        self.user = unquote(parsed.username or "arcod")');
  lines.push('        self.password = unquote(parsed.password or "arcod")');
  lines.push('        self.database = (parsed.path or "/arcod").lstrip("/") or "arcod"');
  lines.push('        self._local = threading.local()');
  lines.push('');
  lines.push('    def connect(self):');
  lines.push('        conn = getattr(self._local, "conn", None)');
  lines.push('        if conn is not None:');
  lines.push('            return conn');
  lines.push('        if DIALECT == "postgres":');
  lines.push('            try:');
  lines.push('                import psycopg');
  lines.push('            except ImportError:');
  lines.push('                raise SqlError("psycopg is missing: pip install psycopg[binary]")');
  lines.push('            conn = psycopg.connect(host=self.host, port=self.port, user=self.user,');
  lines.push('                                   password=self.password, dbname=self.database,');
  lines.push('                                   autocommit=True, connect_timeout=5)');
  lines.push('        else:');
  lines.push('            try:');
  lines.push('                import pymysql');
  lines.push('            except ImportError:');
  lines.push('                raise SqlError("pymysql is missing: pip install pymysql")');
  lines.push('            conn = pymysql.connect(host=self.host, port=self.port, user=self.user,');
  lines.push('                                   password=self.password, database=self.database,');
  lines.push('                                   charset="utf8mb4", autocommit=True, connect_timeout=5)');
  lines.push('        self._local.conn = conn');
  lines.push('        return conn');
  lines.push('');
  lines.push('    def close(self):');
  lines.push('        conn = getattr(self._local, "conn", None)');
  lines.push('        if conn is not None:');
  lines.push('            self._local.conn = None');
  lines.push('            conn.close()');
  lines.push('');
  lines.push('    def quote(self, name):');
  lines.push('        """An identifier, spelled by the dialect."""');
  lines.push('        if DIALECT == "mysql":');
  lines.push('            return "`" + str(name) + "`"');
  lines.push('        return "\\"" + str(name).replace("\\"", "\\"\\"") + "\\""');
  lines.push('');
  lines.push('    def query(self, sql, params=()):');
  lines.push('        """Rows as dicts, values JSON-safe. A parameter is never text."""');
  lines.push('        conn = self.connect()');
  lines.push('        cursor = conn.cursor()');
  lines.push('        try:');
  lines.push('            cursor.execute(sql, tuple(_param(item) for item in params))');
  lines.push('            names = [item[0] for item in (cursor.description or [])]');
  lines.push('            return [{name: _json(value) for name, value in zip(names, row)} for row in cursor.fetchall()]');
  lines.push('        except Exception as error:');
  lines.push('            raise _sql_error(error)');
  lines.push('        finally:');
  lines.push('            cursor.close()');
  lines.push('');
  lines.push('    def execute(self, sql, params=()):');
  lines.push('        """One statement; the affected-row count is the answer."""');
  lines.push('        conn = self.connect()');
  lines.push('        cursor = conn.cursor()');
  lines.push('        try:');
  lines.push('            cursor.execute(sql, tuple(_param(item) for item in params))');
  lines.push('            return cursor.rowcount');
  lines.push('        except Exception as error:');
  lines.push('            raise _sql_error(error)');
  lines.push('        finally:');
  lines.push('            cursor.close()');
  lines.push('');
  lines.push('    def ping(self):');
  lines.push('        rows = self.query("SELECT 1 AS ok")');
  lines.push('        return bool(rows) and rows[0].get("ok") == 1');
  lines.push('');
  // B392: transactional op support. The connection is thread-local, so a
  // handler thread opens its own transaction and leaves other requests alone.
  lines.push('    def begin(self):');
  lines.push('        """Start a transaction on this thread\'s connection."""');
  lines.push('        self.execute("START TRANSACTION" if DIALECT == "mysql" else "BEGIN")');
  lines.push('');
  lines.push('    def commit(self):');
  lines.push('        self.execute("COMMIT")');
  lines.push('');
  lines.push('    def rollback(self):');
  lines.push('        self.execute(\"ROLLBACK\")');
  lines.push('');
  // B361: the transactional outbox, the same table Node relays. A body's
  // publish writes a row inside the open transaction; a relay loop later
  // pushes it to the broker and marks it published.
  lines.push('    def outbox_append(self, message_id, topic, payload, due_at=None):');
  lines.push('        \"\"\"Write an event row in the current transaction.\"\"\"');
  lines.push('        now = int(time.time() * 1000)');
  lines.push('        created = int(due_at) if due_at else now');
  lines.push('        return self.execute(\"INSERT INTO arcod_outbox (id, topic, payload, created_at) VALUES (%s, %s, %s, %s)\", (str(message_id), str(topic), str(payload), created))');
  lines.push('');
  lines.push('    def outbox_pending(self, limit=100):');
  lines.push('        \"\"\"Rows whose due moment has come and that no relay has sent.\"\"\"');
  lines.push('        now = int(time.time() * 1000)');
  lines.push('        return self.query(\"SELECT id, topic, payload FROM arcod_outbox WHERE published_at IS NULL AND created_at <= %s ORDER BY created_at LIMIT %s\", (now, int(limit)))');
  lines.push('');
  lines.push('    def outbox_mark(self, message_id):');
  lines.push('        now = int(time.time() * 1000)');
  lines.push('        self.execute(\"UPDATE arcod_outbox SET published_at = %s WHERE id = %s\", (now, str(message_id)))');
  lines.push('        return True');
  lines.push('');
  lines.push('    def migrate(self):');
  lines.push('        \"\"\"Applies the changelog deterministically. A version already in');
  lines.push('        arcod_migrations is skipped; a checksum that changed refuses to');
  lines.push('        start the service, exactly like the Node and Go runtimes.');
  lines.push('');
  lines.push('        A database-held lock serializes the changelog (B200): two');
  lines.push('        services booting against one schema no longer race the first');
  lines.push('        CREATE TABLE.\"\"\"');
  lines.push('        if DIALECT == \"mysql\":');
  lines.push('            held = self.query(\"SELECT GET_LOCK(%s, 30) AS held\", (\"arcod_migrations\",))');
  lines.push('            if not held or str(held[0].get(\"held\")) != \"1\":');
  lines.push('                raise SqlError(\"arcod_migrations: another service holds the migration lock\")');
  lines.push('            unlock = \"SELECT RELEASE_LOCK(%s)\"');
  lines.push('            unlock_args = (\"arcod_migrations\",)');
  lines.push('        else:');
  lines.push('            self.query(\"SELECT pg_advisory_lock(hashtext(%s || current_database()))\", (\"arcod:\",))');
  lines.push('            unlock = \"SELECT pg_advisory_unlock(hashtext(%s || current_database()))\"');
  lines.push('            unlock_args = (\"arcod:\",)');
  lines.push('        try:');
  lines.push('            self.execute(MIGRATIONS_TABLE)');
  lines.push('            for statement in MIGRATIONS_UPGRADE:');
  lines.push('                try:');
  lines.push('                    self.execute(statement)');
  lines.push('                except Exception as error:');
  lines.push('                    message = str(error)');
  lines.push('                    if \"Duplicate column\" in message or \"already exists\" in message or \"multiple primary key\" in message.lower() or \"1060\" in message:');
  lines.push('                        continue');
  lines.push('                    raise');
  lines.push('            for migration in MIGRATIONS:');
  lines.push('                rows = self.query(');
  lines.push('                    \"SELECT service, checksum FROM arcod_migrations WHERE version = %s\",');
  lines.push('                    (migration[\"version\"],),');
  lines.push('                )');
  lines.push('                mine = next((row for row in rows if str(row[\"service\"]) == self.service), None)');
  lines.push('                if mine:');
  lines.push('                    if mine[\"checksum\"] != migration[\"checksum\"]:');
  lines.push('                        report = \"migration \" + migration[\"version\"] + \" (\" + migration[\"name\"] + \") was edited after it was applied on service \" + (self.service or \"unknown\") + \": checksum mismatch (applied \" + str(mine[\"checksum\"]) + \", current \" + migration[\"checksum\"] + \")\"');
  lines.push('                        if _migration_mode() == \"only-forward\":');
  lines.push('                            print(\"arcod migrate (only-forward): \" + report + \"; keeping the applied schema and moving forward\", file=sys.stderr)');
  lines.push('                        else:');
  lines.push('                            raise SqlError(report + \"; add an expand/contract migration instead of editing an applied file\")');
  lines.push('                    continue');
  lines.push('                # A row from before the ledger carried its service: the same');
  lines.push('                # checksum is the same SQL, so adopting it is exact. A different');
  lines.push('                # one is a real collision of version numbers on this database.');
  lines.push('                legacy = next((row for row in rows if str(row[\"service\"]) == \"\"), None)');
  lines.push('                if legacy:');
  lines.push('                    if legacy[\"checksum\"] != migration[\"checksum\"]:');
  lines.push('                        raise SqlError(\"migration \" + migration[\"version\"] + \" (\" + migration[\"name\"] + \") collides with another service on this database: that version was applied with a different checksum\")');
  lines.push('                    self.execute(');
  lines.push('                        \"UPDATE arcod_migrations SET service = %s WHERE service = %s AND version = %s\",');
  lines.push('                        (self.service, \"\", migration[\"version\"]),');
  lines.push('                    )');
  lines.push('                    continue');
  lines.push('                try:');
  lines.push('                    for statement in _statements(migration[\"up\"]):');
  lines.push('                        self.execute(statement)');
  lines.push('                except Exception as error:');
  lines.push('                    raise SqlError(\"migration \" + migration[\"version\"] + \" (\" + migration[\"name\"] + \") failed on service \" + (self.service or \"unknown\") + \": \" + str(error))');
  lines.push('                self.execute(');
  lines.push('                    \"INSERT INTO arcod_migrations (service, version, checksum, applied_at) VALUES (%s, %s, %s, %s)\",');
  lines.push('                    (self.service, migration[\"version\"], migration[\"checksum\"], int(datetime.datetime.now().timestamp() * 1000)),');
  lines.push('                )');
  lines.push('        finally:');
  lines.push('            try:');
  lines.push('                self.query(unlock, unlock_args)');
  lines.push('            except Exception:');
  lines.push('                pass');
  lines.push("");
  lines.push("");
  lines.push("# ---------- record surface (B108.8a): the five names a Node body already knows");
  lines.push("# fetch/insert/update/remove/count are rows, not keys: the same call a body");
  lines.push("# makes against the Node kit, spelled with %s parameters. find pages,");
  lines.push("# updateWhere guards a row and counts the write; takeIf is the next slice");
  lines.push("# and is refused by name at build time, so a body never reaches a method");
  lines.push("# that is not there.");
  lines.push("    def _meta(self, entity):");
  lines.push("        meta = TABLES.get(entity)");
  lines.push("        if meta is None:");
  lines.push("            raise SqlInvalid(\"unknown entity \" + str(entity) + \"; declared: \" + \", \".join(sorted(TABLES)))");
  lines.push("        return meta");
  lines.push("");
  lines.push("    def _checked(self, meta, record):");
  lines.push("        known = [column[\"name\"] for column in meta[\"columns\"]]");
  lines.push("        for name in record:");
  lines.push("            if name not in known:");
  lines.push("                raise SqlInvalid(str(meta[\"table\"]) + \" has no column \" + str(name) + \"; columns: \" + \", \".join(known))");
  lines.push("        return [name for name in record]");
  lines.push("");
  lines.push("    def _coerce(self, meta, rows):");
  lines.push("        # The declared base decides the shape, not the driver: mysql has no");
  lines.push("        # boolean column (a TINYINT comes back as 0/1) and a DECIMAL is a");
  lines.push("        # Decimal, so one row type is read as the contract declares it.");
  lines.push("        bases = {column[\"name\"]: column[\"base\"] for column in meta[\"columns\"]}");
  lines.push("        fixed = []");
  lines.push("        for row in rows:");
  lines.push("            item = dict(row)");
  lines.push("            for name, base in bases.items():");
  lines.push("                value = item.get(name)");
  lines.push("                if value is None:");
  lines.push("                    continue");
  lines.push("                if base == \"bool\" and not isinstance(value, bool):");
  lines.push("                    item[name] = bool(value)");
  lines.push("                elif base == \"int\" and not isinstance(value, bool):");
  lines.push("                    item[name] = int(value)");
  lines.push("                elif base in (\"float\", \"number\", \"decimal\"):");
  lines.push("                    item[name] = float(value)");
  lines.push("            fixed.append(item)");
  lines.push("        return fixed");
  lines.push("");
  lines.push("    def _select(self, meta, where, params, limit=None):");
  lines.push("        names = \", \".join(self.quote(column[\"name\"]) for column in meta[\"columns\"])");
  lines.push("        sql = \"SELECT \" + names + \" FROM \" + self.quote(meta[\"table\"])");
  lines.push("        if where:");
  lines.push("            sql += \" WHERE \" + where");
  lines.push("        if limit is not None:");
  lines.push("            sql += \" LIMIT \" + str(int(limit))");
  lines.push("        return self._coerce(meta, self.query(sql, params))");
  lines.push("");
  lines.push("    def fetch(self, entity, id):");
  lines.push("        meta = self._meta(entity)");
  lines.push("        rows = self._select(meta, self.quote(\"id\") + \" = \" + PLACEHOLDER, (id,), limit=1)");
  lines.push("        return rows[0] if rows else None");
  lines.push("");
  lines.push("    def insert(self, entity, record):");
  lines.push("        meta = self._meta(entity)");
  lines.push("        if not isinstance(record, dict):");
  lines.push("            raise SqlInvalid(\"insert \" + str(entity) + \": the record must be an object\")");
  lines.push("        columns = self._checked(meta, record)");
  lines.push("        if record.get(\"id\") in (None, \"\"):");
  lines.push("            raise SqlInvalid(\"insert \" + str(entity) + \": missing id\")");
  lines.push("        for column in meta[\"columns\"]:");
  lines.push("            if column.get(\"required\") and column[\"name\"] not in record:");
  lines.push("                raise SqlInvalid(\"insert \" + str(entity) + \": missing \" + column[\"name\"])");
  lines.push("        bases = {column[\"name\"]: column[\"base\"] for column in meta[\"columns\"]}");
  lines.push("        names = \", \".join(self.quote(name) for name in columns)");
  lines.push("        marks = \", \".join(PLACEHOLDER for _ in columns)");
  lines.push("        sql = \"INSERT INTO \" + self.quote(meta[\"table\"]) + \" (\" + names + \") VALUES (\" + marks + \")\"");
  lines.push("        try:");
  lines.push("            values = tuple(_param(_column_value(bases[name], record[name])) for name in columns)");
  lines.push("            self.execute(sql, values)");
  lines.push("        except Exception as error:");
  lines.push("            if _is_conflict(error):");
  lines.push("                raise SqlConflict(\"insert \" + str(entity) + \": \" + str(record.get(\"id\")) + \" already exists\")");
  lines.push("            raise");
  lines.push("        return self.fetch(entity, record[\"id\"])");
  lines.push("");
  lines.push("    def update(self, entity, id, patch):");
  lines.push("        meta = self._meta(entity)");
  lines.push("        bases = {column[\"name\"]: column[\"base\"] for column in meta[\"columns\"]}");
  lines.push("        if not isinstance(patch, dict) or not patch:");
  lines.push("            raise SqlInvalid(\"update \" + str(entity) + \": the patch must be a non-empty object\")");
  lines.push("        columns = [name for name in self._checked(meta, patch) if name != \"id\"]");
  lines.push("        if not columns:");
  lines.push("            raise SqlInvalid(\"update \" + str(entity) + \": the patch names no column\")");
  lines.push("        if self.fetch(entity, id) is None:");
  lines.push("            raise SqlNotFound(\"update \" + str(entity) + \": no row \" + str(id))");
  lines.push("        sets = \", \".join(self.quote(name) + \" = \" + PLACEHOLDER for name in columns)");
  lines.push("        sql = \"UPDATE \" + self.quote(meta[\"table\"]) + \" SET \" + sets + \" WHERE \" + self.quote(\"id\") + \" = \" + PLACEHOLDER");
  lines.push("        try:");
  lines.push("            values = tuple(_param(_column_value(bases[name], patch[name])) for name in columns) + (id,)");
  lines.push("            self.execute(sql, values)");
  lines.push("        except Exception as error:");
  lines.push("            if _is_conflict(error):");
  lines.push("                raise SqlConflict(\"update \" + str(entity) + \": unique value already taken\")");
  lines.push("            raise");
  lines.push("        return self.fetch(entity, id)");
  lines.push("");
  lines.push("    def remove(self, entity, id):");
  lines.push("        meta = self._meta(entity)");
  lines.push("        sql = \"DELETE FROM \" + self.quote(meta[\"table\"]) + \" WHERE \" + self.quote(\"id\") + \" = \" + PLACEHOLDER");
  lines.push("        return self.execute(sql, (id,)) > 0");
  lines.push("");
  // find is the page a Node body already knows (B108.8h): the same
  // operators, the same NULL rank in ORDER BY and the same keyset cursor, so
  // a client pages this service exactly like the Node one.
  lines.push(`
    def _where(self, meta, where, label):
        """The predicates find and count share: one WHERE fragment and its
        parameters. A NULL equals is IS NULL, never = NULL, which SQL would
        never match."""
        if not where:
            return "", ()
        known = [column["name"] for column in meta["columns"]]
        bases = {column["name"]: column["base"] for column in meta["columns"]}
        clauses = []
        params = []
        for field, cond in where.items():
            if field not in known:
                raise SqlInvalid(label + ": unknown field " + str(field) + "; declared: " + ", ".join(known))
            column = self.quote(field)
            base = bases[field]
            ops = cond if isinstance(cond, dict) else {"eq": cond}
            for op, value in ops.items():
                if op not in _OPS:
                    raise SqlInvalid("unknown where operator \\"" + str(op) + "\\"")
                if op == "contains" and base == "datetime":
                    raise SqlInvalid("where \\"contains\\" on \\"" + field + "\\" searches text, and a datetime is spelled differently by each store; use gt/gte/lt/lte")
                if op == "contains" and base in ("bytes", "decimal", "float", "number"):
                    raise SqlInvalid("where \\"contains\\" on \\"" + field + "\\" needs a stable text form; compare numbers with eq/ne/in or a range")
                if op == "intersects" and base != "geometry":
                    raise SqlInvalid("where intersects on " + field + " compares shapes; the field is not a geometry")
                if base == "geometry":
                    if op in ("contains", "intersects"):
                        fragment, extra = _geometry_operand(value)
                        clauses.append(("ST_Contains(" if op == "contains" else "ST_Intersects(") + _geometry_column(column) + ", " + fragment + ")")
                        params.extend(extra)
                        continue
                    if op in ("gt", "gte", "lt", "lte"):
                        raise SqlInvalid("where " + op + " on " + field + " has no order: a geometry is a shape; use eq/ne/in or contains/intersects")
                if op == "in":
                    if not isinstance(value, list):
                        raise SqlInvalid("where \\"in\\" on \\"" + field + "\\" needs a list, got " + ("null" if value is None else type(value).__name__))
                    if len(value) == 0:
                        clauses.append("1 = 0")
                        continue
                    clauses.append(column + " IN (" + ", ".join(PLACEHOLDER for _ in value) + ")")
                    params.extend(value)
                    continue
                if value is None:
                    if op == "eq":
                        clauses.append(column + " IS NULL")
                        continue
                    if op == "ne":
                        clauses.append(column + " IS NOT NULL")
                        continue
                    raise SqlInvalid("where \\"" + op + "\\" on \\"" + field + "\\" compares with null; a null never matches, use a concrete value")
                if op == "contains":
                    clauses.append("CAST(" + column + " AS CHAR) LIKE " + PLACEHOLDER + " ESCAPE '!'")
                    params.append("%" + _like_needle(value) + "%")
                    continue
                clauses.append(column + " " + _MARKS[op] + " " + PLACEHOLDER)
                params.append(value)
        return " AND ".join(clauses), tuple(params)

    def _keyset(self, meta, order, values, id):
        """The page boundary as a predicate. A NULL boundary has a rank, not
        a value: col > NULL is never true, and comparing it would drop the
        null tail the cursor carried. Each equality chain travels as a
        parameter in the order its text names it."""
        terms = []
        params = []
        eqs = []
        for index, (field, direction) in enumerate(order):
            column = self.quote(field)
            value = values[index]
            prefix = [text for text, _ in eqs]
            prefix_params = [item for _, item in eqs]
            extra = []
            extra_params = []
            if value is not None:
                if direction < 0:
                    extra.append(column + " < " + PLACEHOLDER)
                else:
                    extra.append("((" + column + " IS NULL) OR " + column + " > " + PLACEHOLDER + ")")
                extra_params.append(value)
            elif direction < 0:
                extra.append(column + " IS NOT NULL")
            # A null boundary on ASC is the last rank, so nothing follows it
            # but the id tiebreak; an empty term would leave a bare OR.
            if extra:
                terms.append(" AND ".join(prefix + extra))
                params.extend(prefix_params + extra_params)
            eqs.append((column + " " + NULL_SAFE + " " + PLACEHOLDER, value))
        terms.append(" AND ".join([text for text, _ in eqs] + [self.quote("id") + " > " + PLACEHOLDER]))
        params.extend([item for _, item in eqs])
        params.append(id)
        return "(" + " OR ".join(terms) + ")", tuple(params)

    def find(self, entity, query=None):
        """One page, not the table: where/order/limit and the keyset cursor.
        The query reads one row more than the limit; that row mints the
        cursor and is never returned."""
        meta = self._meta(entity)
        opts = query or {}
        requested = opts.get("limit")
        limit = 50
        if isinstance(requested, (int, float)) and not isinstance(requested, bool) and requested > 0:
            limit = min(500, int(requested))
        order = _order(opts.get("order"))
        known = [column["name"] for column in meta["columns"]]
        for field, direction in order:
            if field not in known:
                raise SqlInvalid("order: unknown field \\"" + str(field) + "\\"; declared: " + ", ".join(known))
        where, params = self._where(meta, opts.get("where"), "find")
        terms = [where] if where else []
        if opts.get("cursor"):
            at = _decode_cursor(opts.get("cursor"))
            if not isinstance(at, dict) or not isinstance(at.get("v"), list) or len(at["v"]) != len(order):
                raise SqlInvalid("cursor: not a page of this order (expected " + str(len(order)) + " sort value" + ("" if len(order) == 1 else "s") + "); ask for the first page with this order")
            if at.get("s") and at.get("s") != DIALECT:
                raise SqlInvalid("cursor: issued by the " + str(at.get("s")) + " store; ask for the first page here")
            clause, clause_params = self._keyset(meta, order, at["v"], at.get("id"))
            terms.append(clause)
            params = tuple(params) + tuple(clause_params)
        tail = (" WHERE " + " AND ".join(terms)) if terms else ""
        names = ", ".join(self.quote(column["name"]) for column in meta["columns"])
        rank = ", ".join(
            "(" + self.quote(field) + " IS NULL) " + ("DESC" if direction < 0 else "ASC") + ", " + self.quote(field) + " " + ("DESC" if direction < 0 else "ASC")
            for field, direction in order
        )
        sql = "SELECT " + names + " FROM " + self.quote(meta["table"]) + tail + " ORDER BY " + rank + ", " + self.quote("id") + " ASC LIMIT " + str(limit + 1)
        rows = self._coerce(meta, self.query(sql, params))
        has_more = len(rows) > limit
        page = rows[:limit] if has_more else rows
        next_cursor = None
        if has_more and page:
            last = page[-1]
            next_cursor = _encode_cursor([last.get(field) for field, direction in order], last.get("id"), DIALECT)
        return {"items": page, "next": next_cursor}

    def count(self, entity, query=None):
        meta = self._meta(entity)
        where, params = self._where(meta, (query or {}).get("where"), "count")
        sql = "SELECT COUNT(*) AS n FROM " + self.quote(meta["table"])
        if where:
            sql += " WHERE " + where
        rows = self.query(sql, params)
        return int(rows[0]["n"]) if rows else 0

    def aggregate(self, entity, query=None):
        """sum/avg/min/max over one column with the same predicates find and
        count build: one statement and no rows, so a report never walks the
        table. An unknown op, an unknown field and a non-numeric column are
        Invalid by name, never a quiet None."""
        meta = self._meta(entity)
        opts = query or {}
        field = str(opts.get("field") or "")
        op = str(opts.get("op") or "")
        fn = {"sum": "SUM", "avg": "AVG", "min": "MIN", "max": "MAX"}.get(op)
        if fn is None:
            raise SqlInvalid('aggregate: unknown op "' + op + '"; use sum, avg, min or max')
        bases = {column["name"]: column["base"] for column in meta["columns"]}
        if field not in bases:
            raise SqlInvalid('aggregate: unknown field "' + field + '"')
        if bases[field] not in ("int", "float", "number", "decimal"):
            raise SqlInvalid("aggregate: field " + json.dumps(field) + " is not numeric")
        where, params = self._where(meta, opts.get("where"), "aggregate")
        sql = "SELECT " + fn + "(" + self.quote(field) + ") AS v FROM " + self.quote(meta["table"])
        if where:
            sql += " WHERE " + where
        rows = self.query(sql, params)
        value = rows[0].get("v") if rows else None
        # An empty sum is zero, an empty avg/min/max is null: the same answer
        # the Node kit gives, so a report does not invent a number.
        if value is None:
            return 0 if op == "sum" else None
        if isinstance(value, bool):
            raise SqlInvalid('aggregate: field "' + field + '" is not numeric')
        try:
            return float(value)
        except (TypeError, ValueError):
            raise SqlInvalid('aggregate: field "' + field + '" is not numeric')

    def _changes(self, meta, entity, patch):
        \"\"\"updateWhere's patch is a record patch with arithmetic steps: a field
        is a literal or one step {inc: 1}/{dec: 1}. One place decides which, so
        {incr: 1} is Invalid by name, not a silent literal object.\"\"\"
        bases = {column['name']: column['base'] for column in meta['columns']}
        out = []
        for field in patch:
            if field not in bases:
                raise SqlInvalid('updateWhere ' + str(entity) + ': unknown field ' + json.dumps(field) + '; declared: ' + ', '.join(bases))
            item = patch[field]
            keys = list(item) if isinstance(item, dict) else []
            step = keys[0] if len(keys) == 1 and keys[0] in ('inc', 'dec') else None
            if step is None:
                out.append({'field': field, 'value': item})
                continue
            if bases[field] not in ('int', 'float', 'number', 'decimal'):
                raise SqlInvalid('updateWhere ' + str(entity) + ': ' + field + ' is not numeric')
            amount = item[step]
            if isinstance(amount, bool) or not isinstance(amount, (int, float)):
                raise SqlInvalid('updateWhere ' + str(entity) + ': ' + step + ' of ' + field + ' must be a number')
            out.append({'field': field, 'add': amount if step == 'inc' else -amount})
        return out

    def updateWhere(self, entity, where, patch):
        \"\"\"The guard a body could not spell as read-modify-write: one UPDATE
        carries the condition and the arithmetic, so two racing patches cannot
        lose a step. A caller that no longer matches answers updated: 0, never
        an error; the count is the statement's affected rows. The matching id
        is read first because the patch can stop a row from matching (version
        1 -> 2) and the answer still names the row it wrote.\"\"\"
        meta = self._meta(entity)
        if not isinstance(where, dict):
            raise SqlInvalid('updateWhere ' + str(entity) + ': where must be an object')
        if not isinstance(patch, dict) or not patch:
            raise SqlInvalid('updateWhere ' + str(entity) + ': the patch must be a non-empty object')
        if patch.get('id') is not None:
            raise SqlInvalid('updateWhere ' + str(entity) + ': id cannot be changed')
        changes = self._changes(meta, entity, patch)
        where_sql, where_params = self._where(meta, where, 'updateWhere ' + str(entity))
        bases = {column['name']: column['base'] for column in meta['columns']}
        sets = []
        params = []
        for change in changes:
            column = self.quote(change['field'])
            if 'add' in change:
                sets.append(column + ' = COALESCE(' + column + ', 0) + ' + PLACEHOLDER)
                params.append(change['add'])
            else:
                sets.append(column + ' = ' + PLACEHOLDER)
                params.append(_column_value(bases[change['field']], change['value']))
        matched = self._select(meta, where_sql, where_params, limit=1)
        sql = 'UPDATE ' + self.quote(meta['table']) + ' SET ' + ', '.join(sets)
        if where_sql:
            sql += ' WHERE ' + where_sql
        try:
            updated = self.execute(sql, tuple(params) + tuple(where_params))
        except Exception as error:
            if _is_conflict(error):
                raise SqlConflict('updateWhere ' + str(entity) + ': unique value already taken')
            raise
        if not updated:
            return {'updated': 0, 'record': None}
        return {'updated': updated, 'record': self.fetch(entity, matched[0]['id']) if matched else None}

    # B126.2: incr is one UPDATE with COALESCE, so two racing writers never
    # lose a step on sql either. The read-back is the new value, not a guess;
    # a missing row is NotFound, a non-numeric column or step is Invalid.
    def incr(self, entity, id, field, by):
        meta = self._meta(entity)
        bases = {column['name']: column['base'] for column in meta['columns']}
        if field not in bases:
            raise SqlInvalid('incr ' + str(entity) + ': unknown field ' + json.dumps(field) + '; declared: ' + ', '.join(bases))
        if bases[field] not in ('int', 'float', 'number', 'decimal'):
            raise SqlInvalid('incr ' + str(entity) + ': ' + field + ' is not numeric')
        if isinstance(by, bool) or not isinstance(by, (int, float)):
            raise SqlInvalid('incr ' + str(entity) + ': step must be a number')
        column = self.quote(field)
        sql = 'UPDATE ' + self.quote(meta['table']) + ' SET ' + column + ' = COALESCE(' + column + ', 0) + ' + PLACEHOLDER + ' WHERE ' + self.quote('id') + ' = ' + PLACEHOLDER
        try:
            updated = self.execute(sql, (by, id))
        except Exception as error:
            if _is_conflict(error):
                raise SqlConflict('incr ' + str(entity) + ': unique value already taken')
            raise
        if not updated:
            raise SqlNotFound('incr ' + str(entity) + ': no row ' + str(id))
        row = self.fetch(entity, id)
        value = row.get(field) if row else None
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise SqlInvalid('incr ' + str(entity) + ': ' + field + ' is not a number')
        return value

    # ---------- kv surface (B108.8k): the get/set/delete/has/seen/scan a body
    # already knows, over the same arcod_kv table the kv runtime writes. The
    # value is the body's payload, not the Node {b,h} envelope: set wraps it
    # and get unwraps it, so a Python body reads what it wrote. A set without a
    # ttl uses the store ttl the compiler wrote (TTL_MS); 0 means no expiry,
    # and the row gets the same no-expiry stamp a claim writes.
    def _now(self):
        return int(datetime.datetime.now().timestamp() * 1000)

    def _kv_key(self, key):
        return _hex(key) if DIALECT == "mysql" else str(key)

    def _expiry(self, ttl):
        # B124: a ttl of 0 is no expiry, not the write time — the no-expiry stamp is
        # the one a unique claim writes, so expires_at > now still sees it.
        return self._now() + ttl if ttl > 0 else 9007199254740991

    def _kv_write(self, key, text, expires):
        sql = "INSERT INTO arcod_kv (k, v, expires_at) VALUES (" + _K + ", " + _V + ", %s)" + _KV_CONFLICT
        self.execute(sql, (self._kv_key(key), _hex(text), expires))

    def set(self, key, value, ttlMs=None):
        text = json.dumps({"b": value, "h": None}, separators=(",", ":"), ensure_ascii=False)
        self._kv_write("msg:" + str(key), text, self._expiry(TTL_MS if ttlMs is None else int(ttlMs)))
        return "OK"

    def get(self, key):
        rows = self.query(
            "SELECT v FROM arcod_kv WHERE k = " + _K + " AND expires_at > %s LIMIT 1",
            (self._kv_key("msg:" + str(key)), self._now()),
        )
        if not rows:
            return None
        raw = rows[0]["v"]
        try:
            record = json.loads(raw)
        except (TypeError, ValueError):
            return raw
        if isinstance(record, dict) and "b" in record:
            return record["b"]
        return raw

    def delete(self, key):
        removed = self.execute("DELETE FROM arcod_kv WHERE k = " + _K, (self._kv_key("msg:" + str(key)),))
        return removed > 0

    def has(self, key):
        rows = self.query(
            "SELECT k FROM arcod_kv WHERE k = " + _K + " AND expires_at > %s LIMIT 1",
            (self._kv_key("msg:" + str(key)), self._now()),
        )
        return bool(rows)

    def seen(self, key):
        # The gone marker, not the message: the same 'gone:' key the Node and
        # Python runtimes leave behind after a take, so both answer alike.
        rows = self.query(
            "SELECT k FROM arcod_kv WHERE k = " + _K + " AND expires_at > %s LIMIT 1",
            (self._kv_key("gone:" + str(key)), self._now()),
        )
        return bool(rows)

    def scan(self):
        rows = self.query("SELECT k, v FROM arcod_kv WHERE expires_at > %s", (self._now(),))
        out = []
        for row in rows:
            key = row["k"]
            if isinstance(key, (bytes, bytearray, memoryview)):
                key = bytes(key).decode("utf-8", "replace")
            if not str(key).startswith("msg:"):
                continue
            body = row["v"]
            try:
                record = json.loads(body)
            except (TypeError, ValueError):
                record = None
            if isinstance(record, dict) and "b" in record:
                body = record["b"]
            out.append({"id": str(key)[len("msg:"):], "b": body})
        return out

    def takeIf(self, key, value, ttlMs=None):
        """The atomic read-and-take: SELECT ... FOR UPDATE, compare, DELETE and
        leave the gone marker in one transaction. A row another request already
        took answers False, never a stale success; a missing or expired row is
        False too. The value is the payload get returned, and the envelope the
        comparison sees is the one set wrote."""
        expected = json.dumps({"b": value, "h": None}, separators=(",", ":"), ensure_ascii=False)
        message = self._kv_key("msg:" + str(key))
        gone = "gone:" + str(key)
        ttl = TTL_MS if ttlMs is None else int(ttlMs)
        self.execute("START TRANSACTION" if DIALECT == "mysql" else "BEGIN")
        try:
            rows = self.query(
                "SELECT v FROM arcod_kv WHERE k = " + _K + " AND expires_at > %s FOR UPDATE",
                (message, self._now()),
            )
            if not rows or rows[0]["v"] != expected:
                self.execute("ROLLBACK")
                return False
            self.execute("DELETE FROM arcod_kv WHERE k = " + _K, (message,))
            self._kv_write(gone, "1", self._expiry(ttl))
            self.execute("COMMIT")
            return True
        except Exception:
            try:
                self.execute("ROLLBACK")
            except Exception:
                pass
            raise


`);
  lines.push("");
  lines.push('');
  lines.push('');
  lines.push('def connect(force_migrate=False):');
  lines.push('    """The one client of this process: the alias URL first, the plain');
  lines.push('    DATABASE_URL as the fallback the dev environment binds."""');
  lines.push('    url = os.environ.get(' + pythonLiteral('DATABASE_URL_' + sqlAlias.toUpperCase().replace(/[^A-Z0-9]/g, '_')) + ') or os.environ.get("DATABASE_URL")');
  lines.push('    if not url:');
  lines.push('        raise SqlError("DATABASE_URL is not set: a sql service names its base")');
  lines.push('    client = Sql(url, SERVICE)');
  lines.push('    flag = (os.environ.get("ARCod_MIGRATE") or os.environ.get("ARCOD_MIGRATE") or "").strip().lower()');
  lines.push('    if force_migrate or (MIGRATE_ON_BOOT and flag not in ("0", "false", "off", "manual")):');
  lines.push('        client.migrate()');
  lines.push('    return client');
  lines.push('');
  return lines.join('\n');
}

export function pythonSqlDockerLine(dialectName: 'mysql' | 'postgres'): string {
  return dialectName === 'postgres'
    ? 'RUN pip install --no-cache-dir "psycopg[binary]==3.2.3"'
    : 'RUN pip install --no-cache-dir pymysql==1.1.1';
}

export function hasSqlStore(svc: ServiceNode): boolean {
  return storageKind(svc) === 'sql';
}
