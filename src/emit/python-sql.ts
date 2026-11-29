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

// The record effects the first sql slice carries. A body may call them; any
// other effect on the bound alias is a named refusal, not a 500 at runtime.
export const PYTHON_SQL_EFFECTS = new Set(['insert', 'fetch', 'update', 'remove', 'count']);

// The same column resolution the DDL uses (recordColumns), so a required
// column is required in Python too: the build's schema and the runtime can
// not disagree about nullability or a declared default.
function tableColumns(mod: ModuleNode, decl: TypeDecl, unique: string[][]) {
  if (decl.type.kind !== 'record') return [];
  return recordColumns(mod, decl, unique).map((column) => ({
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
function pythonLiteral(value: unknown, indent = 0): string {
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
  for (const rule of svc.rules) {
    if (rule.kind !== 'unique') continue;
    const entity = rule.path.split('.')[0];
    (uniques[entity] ??= []).push(rule.fields);
  }
  const tables: Record<string, unknown> = {};
  for (const decl of mod.types) {
    if (decl.type.kind !== 'record') continue;
    tables[decl.name] = {
      table: decl.name.toLowerCase(),
      columns: tableColumns(mod, decl, uniques[decl.name] ?? []),
      unique: uniques[decl.name] ?? [],
    };
  }
  return tables;
}

export function pythonSqlModule(mod: ModuleNode, svc: ServiceNode, dialectName: 'mysql' | 'postgres'): string {
  const dialect = dialectName;
  const plan = migrationPlan(mod, svc, { dialect: dialectNamed(dialect) });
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
  lines.push('import datetime');
  lines.push('import decimal');
  lines.push('import json');
  lines.push('import os');
  lines.push('import threading');
  lines.push('from urllib.parse import unquote, urlparse');
  lines.push('');
  lines.push('DIALECT = ' + pythonLiteral(dialect));
  lines.push('PLACEHOLDER = "%s"');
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
  lines.push('# The tables the changelog itself keeps, spelled per dialect.');
  lines.push('MIGRATIONS_TABLE = ' + pythonLiteral(
    dialect === 'mysql'
      ? 'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) NOT NULL PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL) ENGINE=InnoDB'
      : 'CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at BIGINT NOT NULL)',
  ));
  lines.push('');
  lines.push('');
  lines.push('def _statements(sql):');
  lines.push('    """One statement per entry. The changelog separates statements with a');
  lines.push('    newline after the semicolon; a value that holds one is not a case the');
  lines.push('    generated DDL produces."""');
  lines.push('    return [part.strip().rstrip(";") for part in sql.split(";\\n") if part.strip()]');
  lines.push('');
  lines.push('');
  lines.push('class Sql:');
  lines.push('    def __init__(self, url):');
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
  lines.push('        finally:');
  lines.push('            cursor.close()');
  lines.push('');
  lines.push('    def ping(self):');
  lines.push('        rows = self.query("SELECT 1 AS ok")');
  lines.push('        return bool(rows) and rows[0].get("ok") == 1');
  lines.push('');
  lines.push('    def migrate(self):');
  lines.push('        """Applies the changelog deterministically. A version already in');
  lines.push('        arcod_migrations is skipped; a checksum that changed refuses to');
  lines.push('        start the service, exactly like the Node and Go runtimes."""');
  lines.push('        self.execute(MIGRATIONS_TABLE)');
  lines.push('        for migration in MIGRATIONS:');
  lines.push('            rows = self.query(');
  lines.push('                "SELECT checksum FROM arcod_migrations WHERE version = %s LIMIT 1",');
  lines.push('                (migration["version"],),');
  lines.push('            )');
  lines.push('            if rows:');
  lines.push('                if rows[0]["checksum"] != migration["checksum"]:');
  lines.push('                    raise SqlError("migration " + migration["version"] + " (" + migration["name"] +") was edited after it was applied: checksum mismatch")');
  lines.push('                continue');
  lines.push('            for statement in _statements(migration["up"]):');
  lines.push('                self.execute(statement)');
  lines.push('            self.execute(');
  lines.push('                "INSERT INTO arcod_migrations (version, checksum, applied_at) VALUES (%s, %s, %s)",');
  lines.push('                (migration["version"], migration["checksum"], int(datetime.datetime.now().timestamp() * 1000)),');
  lines.push('            )');
  lines.push("");
  lines.push("");
  lines.push("# ---------- record surface (B108.8a): the five names a Node body already knows");
  lines.push("# fetch/insert/update/remove/count are rows, not keys: the same call a body");
  lines.push("# makes against the Node kit, spelled with %s parameters. find/aggregate/");
  lines.push("# updateWhere/takeIf are the next slice and are refused by name at build time,");
  lines.push("# so a body never reaches a method that is not there.");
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
  lines.push("        names = \", \".join(self.quote(name) for name in columns)");
  lines.push("        marks = \", \".join(PLACEHOLDER for _ in columns)");
  lines.push("        sql = \"INSERT INTO \" + self.quote(meta[\"table\"]) + \" (\" + names + \") VALUES (\" + marks + \")\"");
  lines.push("        try:");
  lines.push("            self.execute(sql, tuple(record[name] for name in columns))");
  lines.push("        except Exception as error:");
  lines.push("            if _is_conflict(error):");
  lines.push("                raise SqlConflict(\"insert \" + str(entity) + \": \" + str(record.get(\"id\")) + \" already exists\")");
  lines.push("            raise");
  lines.push("        return self.fetch(entity, record[\"id\"])");
  lines.push("");
  lines.push("    def update(self, entity, id, patch):");
  lines.push("        meta = self._meta(entity)");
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
  lines.push("            self.execute(sql, tuple(patch[name] for name in columns) + (id,))");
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
  lines.push("    def _equals(self, meta, where, label):");
  lines.push("        \"\"\"Scalar equality, the one filter count carries today (B108.8f):");
  lines.push("        an operator object is the next slice and is refused by name.");
  lines.push("        A NULL is IS NULL, never = NULL, which SQL would never match.\"\"\"");
  lines.push("        if not where:");
  lines.push("            return \"\", ()");
  lines.push("        known = [column[\"name\"] for column in meta[\"columns\"]]");
  lines.push("        clauses = []");
  lines.push("        params = []");
  lines.push("        for field, value in where.items():");
  lines.push("            if field not in known:");
  lines.push("                raise SqlInvalid(label + \": unknown field \" + str(field) + \"; declared: \" + \", \".join(known))");
  lines.push("            if isinstance(value, dict):");
  lines.push("                raise SqlInvalid(label + \": operator filters are not carried yet; pass a scalar for \" + str(field))");
  lines.push("            if value is None:");
  lines.push("                clauses.append(self.quote(field) + \" IS NULL\")");
  lines.push("                continue");
  lines.push("            clauses.append(self.quote(field) + \" = \" + PLACEHOLDER)");
  lines.push("            params.append(value)");
  lines.push("        return \" AND \".join(clauses), tuple(params)");
  lines.push("");
  lines.push("    def count(self, entity, query=None):");
  lines.push("        meta = self._meta(entity)");
  lines.push("        where, params = self._equals(meta, (query or {}).get(\"where\"), \"count\")");
  lines.push("        sql = \"SELECT COUNT(*) AS n FROM \" + self.quote(meta[\"table\"])");
  lines.push("        if where:");
  lines.push("            sql += \" WHERE \" + where");
  lines.push("        rows = self.query(sql, params)");
  lines.push("        return int(rows[0][\"n\"]) if rows else 0");
  lines.push("");
  lines.push('');
  lines.push('');
  lines.push('def connect():');
  lines.push('    """The one client of this process: the alias URL first, the plain');
  lines.push('    DATABASE_URL as the fallback the dev environment binds."""');
  lines.push('    url = os.environ.get(' + pythonLiteral('DATABASE_URL_' + svc.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')) + ') or os.environ.get("DATABASE_URL")');
  lines.push('    if not url:');
  lines.push('        raise SqlError("DATABASE_URL is not set: a sql service names its base")');
  lines.push('    client = Sql(url)');
  lines.push('    client.migrate()');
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
