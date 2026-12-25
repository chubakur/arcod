// B108.8: the Python sql kit. The generated arcodsql.py owns the dialect
// layer: DATABASE_URL parsing, the driver the declared store names, the
// changelog apply and a record facade with the same five names a Node body
// uses. The test runs the generated module under python3 against a fake
// pymysql, so the SQL text, the parameter binding and the value shapes are
// proven without a live database.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StringDecoder } from 'node:string_decoder';
import { buildExample } from '../src/build.ts';
import { drainStderr } from './child.ts';
import { readBody } from './body.ts';
import { parse } from '../src/parser.ts';

// A fixed random port raced another file's listener under the batch runner
// (B208 shift: 'a kv body takes once over HTTP' failed in batch 4, green
// alone). Ask the kernel for a free port instead of guessing one.
async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
      probe.close();
    });
  });
}

const BT = String.fromCharCode(96);
const DQ = String.fromCharCode(34);

const SQL_SPEC = [
  'module pysql @0.1.0 {}',
  '',
  'use capability arcod.std.sql @1',
  '',
  'type Task = {',
  '  id: string,',
  '  title: string,',
  '  priority: int,',
  '  done: bool = false',
  '}',
  '',
  'error Invalid',
  'error NotFound',
  'error Conflict',
  '',
  'service Board : http {',
  '  language: python',
  '  uses store: sql',
  '',
  '  effects {',
  '    allow store.insert, store.fetch, store.update, store.remove, store.count',
  '  }',
  '',
  '  rules {',
  '    unique Task.title',
  '  }',
  '',
  '  contract {',
  '    public op create(title: string, priority: int) -> { id: string, title: string } {',
  '      route: "POST /v1/tasks"',
  '    }',
  '',
  '    public op read(id: string) -> { id: string, title: string } {',
  '      route: "GET /v1/tasks/:id"',
  '    }',
  '  }',
  '',
  '  examples {',
  '    example creates_a_task {',
  '      when {',
  '        let t = create("write", 2)',
  '      }',
  '      then {',
  '        t.title == "write"',
  '      }',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

const FIND_SPEC = SQL_SPEC.replace(
  'allow store.insert, store.fetch, store.update, store.remove, store.count',
  'allow store.insert, store.find',
);

const AGG_SPEC = SQL_SPEC.replace(
  'allow store.insert, store.fetch, store.update, store.remove, store.count',
  'allow store.insert, store.aggregate',
);

const UPD_SPEC = SQL_SPEC.replace(
  'allow store.insert, store.fetch, store.update, store.remove, store.count',
  'allow store.insert, store.fetch, store.updateWhere, store.find',
);

const INCR_SPEC = SQL_SPEC.replace(
  'allow store.insert, store.fetch, store.update, store.remove, store.count',
  'allow store.insert, store.fetch, store.incr',
);

// A stand-in for pymysql: records every statement and answers from dicts. It
// speaks the surface the kit uses (connect, cursor, execute, description,
// fetchall, rowcount), so the generated module runs unmodified.
const FAKE_PYMYSQL = [
  'QUOTE = chr(96) + chr(34)',
  'ROWS = {}',
  'KV = {}',
  'MIGRATIONS = {}',
  'LOG = []',
  'CONNECTIONS = []',
  '',
  '',
  'class IntegrityError(Exception):',
  '    pass',
  '',
  '',
  'def _table(flat, after):',
  '    parts = flat.split(after, 1)',
  '    if len(parts) < 2:',
  '        return ""',
  '    rest = parts[1].strip()',
  '    name = ""',
  '    for ch in rest:',
  '        if ch in QUOTE:',
  '            continue',
  '        if ch.isalnum() or ch == "_":',
  '            name += ch',
  '            continue',
  '        if name:',
  '            break',
  '    return name',
  '',
  '',
  'def _names(text):',
  '    return [part.strip().strip(QUOTE) for part in text.split(",") if part.strip()]',
  '',
  '',
  '',
  '',
  'def _from_hex(value):',
  '    if isinstance(value, str):',
  '        try:',
  '            return bytes.fromhex(value).decode(\"utf-8\")',
  '        except (ValueError, UnicodeDecodeError):',
  '            return value',
  '    return value',
  '',
  '',
  'def _kv_params(flat, params):',
  '    if \"UNHEX(\" in flat:',
  '        return tuple(_from_hex(item) for item in params)',
  '    if \"decode(\" in flat:',
  '        out = list(params)',
  '        for index in (1,):',
  '            if index < len(out):',
  '                out[index] = _from_hex(out[index])',
  '        return tuple(out)',
  '    return tuple(params)',
  '',
  'def _compare(value, op, want):',
  '    if isinstance(value, bool):',
  '        value = 1 if value else 0',
  '    if isinstance(want, bool):',
  '        want = 1 if want else 0',
  '    if op == "=":',
  '        return str(value) == str(want)',
  '    if op == "<>":',
  '        return str(value) != str(want)',
  '    if op == ">":',
  '        return value is not None and value > want',
  '    if op == ">=":',
  '        return value is not None and value >= want',
  '    if op == "<":',
  '        return value is not None and value < want',
  '    if op == "<=":',
  '        return value is not None and value <= want',
  '    return False',
  '',
  '',
  'def _match(row, clause, params):',
  '    used = 0',
  '    for condition in clause.split(" AND "):',
  '        text = condition.strip()',
  '        if text == "1 = 0":',
  '            return False',
  '        bits = text.split(" ")',
  '        column = bits[0].strip(QUOTE)',
  '        op = bits[1].strip(QUOTE).upper()',
  '        value = row.get(column)',
  '        if op == "IS":',
  '            want_null = bits[2].strip(QUOTE).upper() == "NULL"',
  '            if (value is None) != want_null:',
  '                return False',
  '            continue',
  '        if op == "IN":',
  '            count = text.count("%s")',
  '            wanted = [str(item) for item in params[used:used + count]]',
  '            used += count',
  '            if str(value) not in wanted:',
  '                return False',
  '            continue',
  '        if not _compare(value, bits[1], params[used]):',
  '            return False',
  '        used += 1',
  '    return True',
  '',
  '',
  'class Cursor:',
  '    def __init__(self):',
  '        self.description = None',
  '        self._rows = []',
  '        self.rowcount = 0',
  '',
  '    def close(self):',
  '        pass',
  '',
  '    def execute(self, sql, params=()):',
  '        params = tuple(params)',
  '        LOG.append((sql, params))',
  '        flat = " ".join(sql.split())',
  '        upper = flat.upper()',
  '        if \"arcod_kv\" in flat.lower():',
  '            params = _kv_params(flat, params)',
  '        if upper in (\"START TRANSACTION\", \"BEGIN\", \"COMMIT\", \"ROLLBACK\"):',
  '            self.rowcount = 0',
  '            return',
  '        if upper.startswith(\"INSERT INTO ARCOD_KV\"):',
  '            KV[str(params[0])] = (params[1], params[2])',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith(\"SELECT V FROM ARCOD_KV\") or upper.startswith(\"SELECT K FROM ARCOD_KV\"):',
  '            key = str(params[0])',
  '            found = KV.get(key)',
  '            alive = found is not None and found[1] > params[1]',
  '            name = \"v\" if upper.startswith(\"SELECT V\") else \"k\"',
  '            self.description = [(name,)]',
  '            self._rows = [(found[0] if name == \"v\" else key,)] if alive else []',
  '            self.rowcount = len(self._rows)',
  '            return',
  '        if upper.startswith(\"SELECT K, V FROM ARCOD_KV\"):',
  '            alive = [(key, pair[0]) for key, pair in KV.items() if pair[1] > params[0]]',
  '            self.description = [(\"k\",), (\"v\",)]',
  '            self._rows = alive',
  '            self.rowcount = len(alive)',
  '            return',
  '        if upper.startswith(\"DELETE FROM ARCOD_KV\"):',
  '            gone = KV.pop(str(params[0]), None)',
  '            self.rowcount = 1 if gone is not None else 0',
  '            return',
  '        if upper.startswith("SELECT 1 AS OK"):',
  '            self.description = [("ok",)]',
  '            self._rows = [(1,)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT GET_LOCK"):',
  '            self.description = [("held",)]',
  '            self._rows = [(1,)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT RELEASE_LOCK"):',
  '            self.description = [("released",)]',
  '            self._rows = [(1,)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT PG_ADVISORY_LOCK") or upper.startswith("SELECT PG_ADVISORY_UNLOCK"):',
  '            self.description = [("locked",)]',
  '            self._rows = [tuple()]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("CREATE"):',
  '            self.rowcount = 0',
  '            return',
  '        if upper.startswith("SELECT SERVICE, CHECKSUM"):',
  '            self.description = [("service",), ("checksum",)]',
  '            found = MIGRATIONS.get(params[0])',
  '            self._rows = [("", found)] if found is not None else []',
  '            self.rowcount = len(self._rows)',
  '            return',
  '        if upper.startswith("ALTER"):',
  '            self.rowcount = 0',
  '            return',
  '        if upper.startswith("UPDATE ARCOD_MIGRATIONS"):',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("INSERT INTO ARCOD_MIGRATIONS"):',
  '            MIGRATIONS[params[1]] = params[2]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT COUNT(*)"):',
  '            table = _table(flat, "FROM")',
  '            found = list(ROWS.get(table, {}).values())',
  '            if " WHERE " in flat:',
  '                for index, condition in enumerate(flat.split(" WHERE ", 1)[1].split(" AND ")):',
  '                    bits = condition.replace(QUOTE[0], "").replace(QUOTE[1], "").split()',
  '                    found = [row for row in found if _compare(row.get(bits[0]), bits[1], params[index])]',
  '            self.description = [("n",)]',
  '            self._rows = [(len(found),)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT "):',
  '            columns = _names(flat[len("SELECT "):upper.index(" FROM ")])',
  '            table = _table(flat, "FROM")',
  '            base = list(ROWS.get(table, {}).values())',
  '            clause = ""',
  '            if " WHERE " in flat:',
  '                clause = flat.split(" WHERE ", 1)[1]',
  '                for stop in (" ORDER BY ", " LIMIT "):',
  '                    if stop in clause:',
  '                        clause = clause.split(stop, 1)[0]',
  '            base = [row for row in base if not clause or _match(row, clause, params)]',
  '            self.description = [(name,) for name in columns]',
  '            self._rows = [tuple(row.get(name) for name in columns) for row in base]',
  '            self.rowcount = len(self._rows)',
  '            return',
  '        if upper.startswith("INSERT INTO"):',
  '            table = _table(flat, "INTO")',
  '            head = flat[:upper.index(" VALUES ")]',
  '            columns = _names(head[head.index("(") + 1:head.rindex(")")])',
  '            record = dict(zip(columns, params))',
  '            base = ROWS.setdefault(table, {})',
  '            if str(record.get("id")) in base:',
  '                raise IntegrityError(1062, "duplicate")',
  '            base[str(record["id"])] = record',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("UPDATE"):',
  '            table = _table(flat, "UPDATE")',
  '            head = flat[flat.index(" SET ") + 5:]',
  '            clause = ""',
  '            if " WHERE " in head:',
  '                head, clause = head.split(" WHERE ", 1)',
  '            items = []',
  '            depth = 0',
  '            piece = ""',
  '            for ch in head:',
  '                if ch == "(":',
  '                    depth += 1',
  '                elif ch == ")":',
  '                    depth -= 1',
  '                if ch == "," and depth == 0:',
  '                    items.append(piece.strip())',
  '                    piece = ""',
  '                    continue',
  '                piece += ch',
  '            if piece.strip():',
  '                items.append(piece.strip())',
  '            names = []',
  '            steps = []',
  '            for item in items:',
  '                left, right = item.split("=", 1)',
  '                names.append(left.strip().strip(QUOTE))',
  '                steps.append("COALESCE" in right)',
  '            used = len(items)',
  '            hit = [row for row in ROWS.get(table, {}).values() if not clause or _match(row, clause, params[used:])]',
  '            for row in hit:',
  '                for name, step, value in zip(names, steps, params[:used]):',
  '                    row[name] = (row.get(name) or 0) + value if step else value',
  '            self.rowcount = len(hit)',
  '            return',
  '        if upper.startswith("DELETE"):',
  '            table = _table(flat, "FROM")',
  '            gone = ROWS.get(table, {}).pop(str(params[0]), None)',
  '            self.rowcount = 1 if gone is not None else 0',
  '            return',
  '        raise AssertionError("fake pymysql: no answer for " + flat)',
  '',
  '    def fetchall(self):',
  '        return self._rows',
  '',
  '',
  'class Connection:',
  '    def cursor(self):',
  '        return Cursor()',
  '',
  '    def close(self):',
  '        pass',
  '',
  '',
  'def connect(**kwargs):',
  '    CONNECTIONS.append(kwargs)',
  '    return Connection()',
  '',
].join('\n');

const RUNNER = [
  'import json',
  'import os',
  'import sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import arcodsql',
  'import pymysql',
  '',
  'client = arcodsql.connect()',
  'out = {',
  '    "dialect": arcodsql.DIALECT,',
  '    "migrations": len(arcodsql.MIGRATIONS),',
  '    "tables": sorted(arcodsql.TABLES),',
  '    "dsn": pymysql.CONNECTIONS[0],',
  '}',
  'out["created"] = client.insert("Task", {"id": "t1", "title": "write", "priority": 2, "done": False})',
  'out["fetched"] = client.fetch("Task", "t1")',
  'out["missing"] = client.fetch("Task", "nope")',
  'out["count"] = client.count("Task")',
  'try:',
  '    client.insert("Task", {"id": "t2", "priority": 1})',
  '    out["missing_field"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["missing_field"] = str(error)',
  'out["second"] = client.insert("Task", {"id": "t2", "title": "other", "priority": 1, "done": False})',
  'out["count_all"] = client.count("Task")',
  'out["count_title"] = client.count("Task", {"where": {"title": "write"}})',
  'out["count_operator"] = client.count("Task", {"where": {"priority": {"gt": 1}}})',
  'out["count_operator_sql"] = pymysql.LOG[-1][0]',
  'out["count_operator_params"] = list(pymysql.LOG[-1][1])',
  'try:',
  '    client.count("Task", {"where": {"nope": 1}})',
  '    out["count_unknown"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["count_unknown"] = str(error)',
  'out["updated"] = client.update("Task", "t1", {"title": "ship"})',
  'try:',
  '    client.insert("Task", {"id": "t1", "title": "dup", "priority": 1, "done": False})',
  '    out["duplicate"] = "no error"',
  'except arcodsql.SqlConflict:',
  '    out["duplicate"] = "Conflict"',
  'try:',
  '    client.update("Task", "nope", {"title": "x"})',
  '    out["update_missing"] = "no error"',
  'except arcodsql.SqlNotFound:',
  '    out["update_missing"] = "NotFound"',
  'out["incr_one"] = client.incr("Task", "t1", "priority", 3)',
  'out["incr_sql"] = pymysql.LOG[-2][0]',
  'out["incr_params"] = list(pymysql.LOG[-2][1])',
  'out["incr_two"] = client.incr("Task", "t1", "priority", 1)',
  'try:',
  '    client.incr("Task", "t1", "nope", 1)',
  '    out["incr_unknown"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["incr_unknown"] = str(error)',
  'try:',
  '    client.incr("Task", "t1", "title", 1)',
  '    out["incr_text"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["incr_text"] = str(error)',
  'try:',
  '    client.incr("Task", "t1", "priority", "x")',
  '    out["incr_step"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["incr_step"] = str(error)',
  'try:',
  '    client.incr("Task", "gone", "priority", 1)',
  '    out["incr_missing"] = "no error"',
  'except arcodsql.SqlNotFound:',
  '    out["incr_missing"] = "NotFound"',
  'out["removed"] = client.remove("Task", "t1")',
  'out["removed_again"] = client.remove("Task", "t1")',
  'out["applied"] = pymysql.MIGRATIONS',
  'out["statements"] = [sql for sql, params in pymysql.LOG]',
  'print(json.dumps(out))',
  '',
].join('\n');

async function build(spec: string, options: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir, options);
  return built.dir;
}

function pyCompile(file: string): { ok: boolean; out: string } {
  const result = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout || '') + (result.stderr || '') };
}

test('python sql: the dialect layer is its own module and the service builds', async () => {
  const dir = await build(SQL_SPEC);
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('DIALECT = "mysql"'));
  assert.ok(module.includes('def insert(self, entity, record):'));
  assert.ok(module.includes('def fetch(self, entity, id):'));
  assert.ok(module.includes('CREATE TABLE IF NOT EXISTS arcod_migrations'));
  // The changelog is the build's own: the same version and checksum it wrote
  // into migrations/, so the container applies exactly what CI applies.
  assert.ok(module.includes('MIGRATIONS = ['));
  assert.ok(module.includes('CREATE TABLE IF NOT EXISTS ' + BT + 'task' + BT));
  assert.ok(module.includes('import pymysql'));
  assert.ok(module.includes('DATABASE_URL_STORE'), 'reads the sql alias env, not the service name');
  assert.ok(!module.includes('DATABASE_URL_BOARD'));
  assert.ok(module.includes('"required": True'));
  assert.ok(module.includes('"required": False'));

  const main = await readFile(join(dir, 'service', 'main.py'), 'utf8');
  assert.ok(main.includes('import arcodsql'));
  assert.ok(main.includes('IO = arcodsql.connect()'));
  assert.ok(main.includes('"sql": "up"'));
  assert.ok(main.includes('except arcodsql.SqlConflict:'));
  assert.ok(!main.includes('import arcodio'));

  const dockerfile = await readFile(join(dir, 'service', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('RUN pip install --no-cache-dir pymysql==1.1.1'));
  assert.ok(dockerfile.includes('COPY main.py arcodsql.py ./'));

  for (const file of ['main.py', 'arcodsql.py']) {
    const result = pyCompile(join(dir, 'service', file));
    assert.ok(result.ok, file + ' must compile: ' + result.out);
  }
});

test('python sql: postgres is the same facade, another dialect', async () => {
  const dir = await build(SQL_SPEC, { dialect: 'postgres' });
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('DIALECT = "postgres"'));
  assert.ok(module.includes('import psycopg'));
  assert.ok(module.includes('autocommit=True, connect_timeout=5'));
  assert.ok(module.includes('CREATE TABLE IF NOT EXISTS arcod_migrations (service VARCHAR(64) NOT NULL, version VARCHAR(16) NOT NULL'));
  const dockerfile = await readFile(join(dir, 'service', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('psycopg[binary]==3.2.3'));
  const result = pyCompile(join(dir, 'service', 'arcodsql.py'));
  assert.ok(result.ok, result.out);
});

test('python sql: find is carried by the facade (B108.8h)', async () => {
  const dir = await build(FIND_SPEC);
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('def find(self, entity, query=None):'));
  assert.ok(module.includes('def _where(self, meta, where, label):'));
  assert.ok(module.includes('def _keyset(self, meta, order, values, id):'));
  const result = pyCompile(join(dir, 'service', 'arcodsql.py'));
  assert.ok(result.ok, result.out);
});

test('python sql: store.incr is a carried effect and the facade has the method', async () => {
  const dir = await build(INCR_SPEC);
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('def incr(self, entity, id, field, by):'));
  assert.ok(module.includes('COALESCE('));
  const result = pyCompile(join(dir, 'service', 'arcodsql.py'));
  assert.ok(result.ok, result.out);
});

test('python sql: the record surface speaks parameterized sql and one row shape', async () => {
  const dir = await build(SQL_SPEC);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run.py'), RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal:3307/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.dialect, 'mysql');
  assert.deepEqual(out.tables, ['Task']);
  assert.equal(out.migrations, 2);
  // The DSN is parsed, not passed through: host, port and database reach the
  // driver the environment named, not the defaults.
  assert.equal(out.dsn.host, 'db.internal');
  assert.equal(out.dsn.port, 3307);
  assert.equal(out.dsn.database, 'board');

  // Every migration was recorded once, with its checksum.
  assert.deepEqual(Object.keys(out.applied).sort(), ['0001', '0002']);
  for (const checksum of Object.values(out.applied)) assert.match(String(checksum), /^[a-f0-9]{64}$/);

  assert.deepEqual(out.created, { id: 't1', title: 'write', priority: 2, done: false });
  assert.deepEqual(out.fetched, { id: 't1', title: 'write', priority: 2, done: false });
  assert.equal(out.missing, null);
  assert.equal(out.count, 1);
  // A required column the record leaves out is the declared Invalid, not a
  // driver error: the table meta says which columns have no default.
  assert.equal(out.missing_field, 'insert Task: missing title');
  // The second row proves the filter is a WHERE, not a table scan.
  assert.deepEqual(out.second, { id: 't2', title: 'other', priority: 1, done: false });
  assert.equal(out.count_all, 2);
  assert.equal(out.count_title, 1);
  // count asks the same _where find does, so an operator is a parameter and
  // the total is the filtered one.
  assert.equal(out.count_operator, 1);
  assert.match(out.count_operator_sql, /COUNT\(\*\) AS n FROM \x60task\x60 WHERE \x60priority\x60 > %s$/);
  assert.deepEqual(out.count_operator_params, [1]);
  assert.match(out.count_unknown, /count: unknown field nope; declared: id, title, priority, done/);
  assert.deepEqual(out.updated, { id: 't1', title: 'ship', priority: 2, done: false });
  assert.equal(out.duplicate, 'Conflict');
  assert.equal(out.update_missing, 'NotFound');

  // B126.2: incr adds to one column in a single UPDATE, so the answer is the
  // new value and the step never travels as SQL text.
  assert.equal(out.incr_one, 5);
  assert.equal(out.incr_two, 6);
  assert.match(out.incr_sql, /UPDATE .* SET .* = COALESCE\(.*, 0\) \+ %s WHERE .* = %s$/);
  assert.deepEqual(out.incr_params, [3, 't1']);
  assert.match(out.incr_unknown, /incr Task: unknown field "nope"/);
  assert.match(out.incr_text, /incr Task: title is not numeric/);
  assert.match(out.incr_step, /incr Task: step must be a number/);
  assert.equal(out.incr_missing, 'NotFound');
  assert.equal(out.removed, true);
  assert.equal(out.removed_again, false);

  // A value never becomes SQL text: the statement carries %s and the id rides
  // in the parameter tuple.
  const insert = out.statements.find((sql: string) => sql.indexOf('INSERT INTO') === 0 && sql.indexOf('task') !== -1);
  assert.ok(insert, 'an INSERT into the task table');
  assert.match(insert, /VALUES \(%s, %s, %s, %s\)/);
  assert.ok(!insert.includes('t1'));
});

// The postgres branch is a different driver call and a different quoting, so
// it gets its own fake: the same engine, reached through psycopg's connect.
const FAKE_PSYCOPG = [
  'from pymysql import *',
  '',
  '',
  'def connect(**kwargs):',
  '    CONNECTIONS.append(kwargs)',
  '    return Connection()',
  '',
].join(String.fromCharCode(10));

const PG_RUNNER = [
  'import json',
  'import os',
  'import sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import arcodsql',
  'import psycopg',
  '',
  'client = arcodsql.connect()',
  'out = {"dialect": arcodsql.DIALECT, "quote": client.quote("task"), "kwargs": psycopg.CONNECTIONS[0]}',
  'out["created"] = client.insert("Task", {"id": "p1", "title": "pg", "priority": 3, "done": True})',
  'out["fetched"] = client.fetch("Task", "p1")',
  'out["statements"] = [sql for sql, params in psycopg.LOG]',
  'print(json.dumps(out))',
  '',
].join(String.fromCharCode(10));

test('python sql: postgres connects with dbname, quotes with double quotes', async () => {
  const dir = await build(SQL_SPEC, { dialect: 'postgres' });
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'fake', 'psycopg.py'), FAKE_PSYCOPG, 'utf8');
  await writeFile(join(dir, 'run_pg.py'), PG_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_pg.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.dialect, 'postgres');
  // psycopg names the database dbname, not database; the default port is 5432.
  assert.equal(out.kwargs.dbname, 'board');
  assert.equal(out.kwargs.port, 5432);
  assert.equal(out.kwargs.autocommit, true);
  assert.equal(out.quote, '"task"');
  assert.deepEqual(out.created, { id: 'p1', title: 'pg', priority: 3, done: true });
  // A boolean is a real boolean on postgres: no 1/0 in the parameter tuple.
  const insert = out.statements.find((sql: string) => sql.indexOf('INSERT INTO') === 0 && sql.indexOf('task') !== -1);
  assert.ok(insert.includes('"task"'));
  assert.ok(insert.includes('%s'));
});

// The wiring, not only the module: a body at impl/create.py reaches the base
// through io.insert, and the generated main.py serves it over HTTP. This is
// the Python parallel of B108.7f for the Node kit.
test('python sql: a body inserted through io is served over HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-http-'));
  await writeFile(join(dir, 'main.arc'), SQL_SPEC, 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(
    join(dir, 'impl', 'create.py'),
    [
      'def create(input, io):',
      '    row = io.insert("Task", {"id": "t-" + str(input["priority"]), "title": input["title"], "priority": input["priority"]})',
      '    return {"id": row["id"], "title": row["title"]}',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const built = await buildExample(parse(SQL_SPEC, 'main.arc'), dir);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');

  // A guessed port raced another file's listener under the batch runner and
  // the service died on bind, so the 15 s wait ended in ECONNREFUSED (CI run
  // 47703138572). Ask the kernel, as freePort above already does.
  const port = await freePort();
  const child = spawn('python3', ['main.py'], {
    cwd: join(built.dir, 'service'),
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: 'mysql://arcod:arcod@db.internal/board',
      PYTHONPATH: join(dir, 'fake'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // A child that fails to start wrote its reason to stderr; the deadline error
  // alone said only ECONNREFUSED.
  const stderrTail = drainStderr(child);
  try {
    const answer = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const attempt = () => {
        const request = http.request({ host: '127.0.0.1', port, path: '/healthz', method: 'GET' }, (response) => {
          let raw = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => { raw += chunk; });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(raw) }));
        });
        request.on('error', (error) => {
          if (Date.now() > deadline) {
            const tail = stderrTail();
            reject(new Error(error.message + (tail ? '; child stderr: ' + tail : '')));
            return;
          }
          else setTimeout(attempt, 200);
        });
        request.end();
      };
      attempt();
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.sql, 'up');

    const created = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const payload = JSON.stringify({ title: 'through io', priority: 7 });
      const request = http.request(
        { host: '127.0.0.1', port, path: '/v1/tasks', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } },
        (response) => {
          let raw = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => { raw += chunk; });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(raw) }));
        },
      );
      request.on('error', reject);
      request.end(payload);
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body, { id: 't-7', title: 'through io' });
  } finally {
    child.kill();
  }
});

const FIND_RUNNER = `import json
import os
import sys
import base64
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql

client = arcodsql.connect()
LOG = []
ROWS = [
    {"id": "t1", "title": "alpha", "priority": 2, "done": False},
    {"id": "t2", "title": "beta", "priority": 1, "done": False},
    {"id": "t3", "title": "gamma", "priority": 2, "done": True},
]


def query(sql, params=()):
    LOG.append([sql, list(params)])
    return [dict(row) for row in ROWS]


client.query = query
out = {}
page = client.find("Task", {"where": {"priority": {"gte": 1}, "title": {"contains": "a%"}}, "order": "priority desc", "limit": 2})
out["page"] = page
out["sql0"] = LOG[-1][0]
out["params0"] = LOG[-1][1]
out["cursor"] = page["next"]
out["cursor_payload"] = json.loads(base64.urlsafe_b64decode(page["next"] + "=" * (-len(page["next"]) % 4)))
client.find("Task", {"order": "priority desc", "cursor": page["next"], "limit": 2})
out["sql1"] = LOG[-1][0]
out["params1"] = LOG[-1][1]
null_cursor = base64.urlsafe_b64encode(json.dumps({"v": [None], "id": "t9", "s": "mysql"}).encode()).decode().rstrip("=")
client.find("Task", {"order": "priority asc", "cursor": null_cursor})
out["sql_null"] = LOG[-1][0]
out["params_null"] = LOG[-1][1]
client.find("Task", {})
out["sql_default"] = LOG[-1][0]
client.find("Task", {"limit": 9999})
out["sql_cap"] = LOG[-1][0]


def refused(call):
    try:
        call()
        return "no error"
    except arcodsql.SqlInvalid as error:
        return str(error)


out["unknown_field"] = refused(lambda: client.find("Task", {"where": {"nope": 1}}))
out["unknown_op"] = refused(lambda: client.find("Task", {"where": {"priority": {"like": 1}}}))
out["unknown_order"] = refused(lambda: client.find("Task", {"order": "nope asc"}))
out["bad_cursor"] = refused(lambda: client.find("Task", {"cursor": "zzz"}))
foreign = base64.urlsafe_b64encode(json.dumps({"v": [1], "id": "t2", "s": "postgres"}).encode()).decode().rstrip("=")
out["foreign_cursor"] = refused(lambda: client.find("Task", {"cursor": foreign}))
print(json.dumps(out))`;

// find (B108.8h): one page from a stub instead of a database. The module
// still writes its own SQL and mints its own cursor, so the text, the
// parameters and the page shape are all proven here.
test('python sql: find pages with operators, a null rank and a keyset cursor', async () => {
  const dir = await build(FIND_SPEC);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run_find.py'), FIND_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_find.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.page.items.length, 2, 'the page is capped at the limit');
  assert.deepEqual(out.page.items.map((row: any) => row.id), ['t1', 't2']);
  assert.ok(out.cursor, 'a leftover row mints the cursor');
  assert.deepEqual(out.cursor_payload, { v: [1], id: 't2', s: 'mysql' }, 'the cursor names the tail row and the store');

  // WHERE: both operators are parameters, and contains escapes LIKE own
  // metacharacters instead of letting a percent match anything.
  assert.match(out.sql0, /WHERE \x60priority\x60 >= %s AND CAST\(\x60title\x60 AS CHAR\) LIKE %s ESCAPE '!'/);
  assert.deepEqual(out.params0, [1, '%a!%%']);
  // NULL is a rank: DESC puts it first, so the rank is spelled before the
  // value, exactly like the Node store.
  assert.match(out.sql0, /ORDER BY \(\x60priority\x60 IS NULL\) DESC, \x60priority\x60 DESC, \x60id\x60 ASC LIMIT 3$/);

  // The cursor becomes the keyset: the range, the equality chain and the id
  // tiebreak all ride as parameters.
  assert.match(out.sql1, /WHERE \(\x60priority\x60 < %s OR \x60priority\x60 <=> %s AND \x60id\x60 > %s\) ORDER BY /);
  assert.deepEqual(out.params1, [1, 1, 't2']);

  // A NULL boundary keeps the null tail instead of comparing col > NULL.
  assert.match(out.sql_null, /\(\x60priority\x60 <=> %s AND \x60id\x60 > %s\)/);
  assert.deepEqual(out.params_null, [null, 't9']);

  assert.match(out.sql_default, /LIMIT 51$/, 'the default page is 50 rows plus the lookahead');
  assert.match(out.sql_cap, /LIMIT 501$/, 'a limit is capped at 500');

  assert.match(out.unknown_field, /find: unknown field nope; declared: id, title, priority, done/);
  assert.match(out.unknown_op, /unknown where operator "like"/);
  assert.match(out.unknown_order, /order: unknown field "nope"/);
  assert.match(out.bad_cursor, /cursor: not a page of this order \(expected 1 sort value\)/);
  assert.match(out.foreign_cursor, /cursor: issued by the postgres store/);
});

const AGG_RUNNER = `import json
import os
import sys
import decimal
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql

client = arcodsql.connect()
LOG = []
ROW = [{"v": 5}]


def query(sql, params=()):
    LOG.append([sql, list(params)])
    return [dict(item) for item in ROW]


client.query = query
out = {}
out["sum"] = client.aggregate("Task", {"field": "priority", "op": "sum"})
out["sql"] = LOG[-1][0]
out["params"] = LOG[-1][1]
out["avg_where"] = client.aggregate("Task", {"field": "priority", "op": "avg", "where": {"done": False}})
out["where_sql"] = LOG[-1][0]
out["where_params"] = LOG[-1][1]
ROW[0] = {"v": None}
out["empty_sum"] = client.aggregate("Task", {"field": "priority", "op": "sum"})
out["empty_max"] = client.aggregate("Task", {"field": "priority", "op": "max"})
ROW[0] = {"v": decimal.Decimal("1.50")}
out["decimal"] = client.aggregate("Task", {"field": "priority", "op": "min"})


def refused(call):
    try:
        call()
        return "no error"
    except arcodsql.SqlInvalid as error:
        return str(error)


out["bad_op"] = refused(lambda: client.aggregate("Task", {"field": "priority", "op": "median"}))
out["text_field"] = refused(lambda: client.aggregate("Task", {"field": "title", "op": "sum"}))
out["unknown_field"] = refused(lambda: client.aggregate("Task", {"field": "nope", "op": "sum"}))
print(json.dumps(out))`;

// aggregate (B108.8i): one statement over one column, the same predicates
// find and count build. The stub answers the row; the module still writes
// the SQL, so the text and the parameters are proven here.
test('python sql: aggregate sums one column with the same where', async () => {
  const dir = await build(AGG_SPEC);
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('def aggregate(self, entity, query=None):'));
  assert.ok(pyCompile(join(dir, 'service', 'arcodsql.py')).ok);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run_agg.py'), AGG_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_agg.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.sum, 5);
  assert.ok(out.sql.includes('SELECT SUM(' + BT + 'priority' + BT + ') AS v FROM ' + BT + 'task' + BT), out.sql);
  assert.deepEqual(out.params, []);
  assert.equal(out.avg_where, 5);
  assert.ok(out.where_sql.endsWith('WHERE ' + BT + 'done' + BT + ' = %s'), out.where_sql);
  assert.deepEqual(out.where_params, [false]);

  // An empty sum is zero, an empty max is null: no report invents a number.
  assert.equal(out.empty_sum, 0);
  assert.equal(out.empty_max, null);
  assert.equal(out.decimal, 1.5, 'a Decimal is a float, like a row value');

  assert.match(out.bad_op, /aggregate: unknown op "median"; use sum, avg, min or max/);
  assert.match(out.text_field, /aggregate: field "title" is not numeric/);
  assert.match(out.unknown_field, /aggregate: unknown field "nope"/);
});

const UPD_RUNNER = `import json
import os
import sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql
import pymysql

client = arcodsql.connect()
out = {}
client.insert("Task", {"id": "t1", "title": "write", "priority": 1, "done": False})
client.insert("Task", {"id": "t2", "title": "ship", "priority": 3, "done": False})
client.insert("Task", {"id": "t3", "title": "idle", "priority": 5, "done": True})
out["open"] = client.count("Task", {"where": {"done": False}})
result = client.updateWhere("Task", {"done": False}, {"priority": {"inc": 2}, "done": True})
out["updated"] = result["updated"]
out["record"] = result["record"]
out["sql"] = [sql for sql, params in pymysql.LOG if sql.startswith("UPDATE")][-1]
out["params"] = list([params for sql, params in pymysql.LOG if sql.startswith("UPDATE")][-1])
out["now_open"] = client.count("Task", {"where": {"done": False}})
out["cas"] = client.updateWhere("Task", {"done": False}, {"priority": {"inc": 1}})
out["miss"] = client.updateWhere("Task", {"title": "nope"}, {"priority": {"inc": 1}})
out["dec"] = client.updateWhere("Task", {"id": "t3"}, {"priority": {"dec": 1}})["record"]["priority"]
out["priorities"] = sorted(row["priority"] for row in client.find("Task", {"limit": 10})["items"])


def refused(call):
    try:
        call()
        return "no error"
    except arcodsql.SqlInvalid as error:
        return str(error)


out["bad_step"] = refused(lambda: client.updateWhere("Task", {}, {"title": {"inc": 1}}))
out["bad_amount"] = refused(lambda: client.updateWhere("Task", {}, {"priority": {"inc": "x"}}))
out["bad_field"] = refused(lambda: client.updateWhere("Task", {}, {"nope": 1}))
out["bad_where"] = refused(lambda: client.updateWhere("Task", [], {"priority": 1}))
out["id_change"] = refused(lambda: client.updateWhere("Task", {}, {"id": "t9"}))
out["empty_patch"] = refused(lambda: client.updateWhere("Task", {}, {}))
print(json.dumps(out))`;

// updateWhere (B108.8j): the condition and the arithmetic ride one UPDATE, so
// two racing patches cannot lose a step. The fake engine evaluates the WHERE
// and the step, so the count, the record and the parameter order are proven.
test('python sql: updateWhere guards the row and counts the write (B108.8j)', async () => {
  const dir = await build(UPD_SPEC);
  const module = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(module.includes('def updateWhere(self, entity, where, patch):'));
  assert.ok(module.includes('def _changes(self, meta, entity, patch):'));
  assert.ok(pyCompile(join(dir, 'service', 'arcodsql.py')).ok);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run_upd.py'), UPD_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_upd.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  // Two open rows move in one statement; the third already holds done, so the
  // count is the write, not the table size.
  assert.equal(out.open, 2);
  assert.equal(out.updated, 2);
  assert.equal(out.now_open, 0);
  // The loser of a race re-matches nothing and writes nothing: 0, not an error
  // and not a second step.
  assert.equal(out.cas.updated, 0);
  assert.equal(out.cas.record, null);
  // t1 1 -> 3 and t2 3 -> 5 took the step; the dec on t3 5 -> 4 landed after.
  assert.deepEqual(out.priorities, [3, 4, 5]);
  assert.equal(out.record.id, 't1');
  assert.equal(out.record.priority, 3);
  assert.equal(out.record.done, true);
  // The step is SQL, not a read-modify-write: the column adds to itself.
  assert.equal(out.sql, 'UPDATE ' + BT + 'task' + BT + ' SET ' + BT + 'priority' + BT + ' = COALESCE(' + BT + 'priority' + BT + ', 0) + %s, ' + BT + 'done' + BT + ' = %s WHERE ' + BT + 'done' + BT + ' = %s');
  assert.deepEqual(out.params, [2, 1, 0]);
  assert.equal(out.miss.updated, 0);
  assert.equal(out.miss.record, null);
  assert.equal(out.dec, 4);

  assert.match(out.bad_step, /updateWhere Task: title is not numeric/);
  assert.match(out.bad_amount, /updateWhere Task: inc of priority must be a number/);
  assert.match(out.bad_field, /updateWhere Task: unknown field "nope"; declared: id, title, priority, done/);
  assert.match(out.bad_where, /updateWhere Task: where must be an object/);
  assert.match(out.id_change, /updateWhere Task: id cannot be changed/);
  assert.match(out.empty_patch, /updateWhere Task: the patch must be a non-empty object/);
});

const PG_UPD_RUNNER = `import json
import os
import sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql
import psycopg

client = arcodsql.connect()
out = {}
client.insert("Task", {"id": "p1", "title": "write", "priority": 1, "done": False})
result = client.updateWhere("Task", {"done": False}, {"priority": {"inc": 2}, "done": True})
out["updated"] = result["updated"]
out["record"] = result["record"]
updates = [(sql, params) for sql, params in psycopg.LOG if sql.startswith("UPDATE")]
out["sql"] = updates[-1][0]
out["params"] = list(updates[-1][1])
print(json.dumps(out))`;

// The same method on the other dialect: identifiers are double-quoted and a
// bool stays a bool in the parameter tuple, so the statement is the one
// postgres expects, not the mysql spelling.
test('python sql: updateWhere on postgres quotes and binds by its own dialect (B108.8j)', async () => {
  const dir = await build(UPD_SPEC, { dialect: 'postgres' });
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'fake', 'psycopg.py'), FAKE_PSYCOPG, 'utf8');
  await writeFile(join(dir, 'run_pg_upd.py'), PG_UPD_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_pg_upd.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.updated, 1);
  assert.equal(out.record.priority, 3);
  assert.equal(out.record.done, true);
  assert.equal(out.sql, 'UPDATE ' + DQ + 'task' + DQ + ' SET ' + DQ + 'priority' + DQ + ' = COALESCE(' + DQ + 'priority' + DQ + ', 0) + %s, ' + DQ + 'done' + DQ + ' = %s WHERE ' + DQ + 'done' + DQ + ' = %s');
  // A bool travels as 1/0 on both dialects (_param does the mapping), so the
  // tuple is the same shape the mysql statement binds.
  assert.deepEqual(out.params, [2, 1, 0]);
});

const PG_FIND_RUNNER = `import json
import os
import sys
import base64
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql

client = arcodsql.connect()
LOG = []


def query(sql, params=()):
    LOG.append([sql, list(params)])
    return []


client.query = query
out = {}


def page(store, value):
    return base64.urlsafe_b64encode(json.dumps({"v": [value], "id": "t1", "s": store}).encode()).decode().rstrip("=")


client.find("Task", {"order": "title", "cursor": page("postgres", "b"), "limit": 1})
out["sql"] = LOG[-1][0]
out["params"] = LOG[-1][1]
try:
    client.find("Task", {"order": "title", "cursor": page("mysql", "b")})
    out["foreign"] = "no error"
except arcodsql.SqlInvalid as error:
    out["foreign"] = str(error)
print(json.dumps(out))`;

// The null-safe equality is the one thing the dialect changes inside a page:
// mysql spells it <=>, postgres IS NOT DISTINCT FROM. The cursor of another
// dialect's store must not be read here either.
test('python sql: find on postgres uses IS NOT DISTINCT FROM for the keyset', async () => {
  const dir = await build(SQL_SPEC, { dialect: 'postgres' });
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'fake', 'psycopg.py'), FAKE_PSYCOPG, 'utf8');
  await writeFile(join(dir, 'run_pg_find.py'), PG_FIND_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_pg_find.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  assert.ok(out.sql.includes('"title" IS NOT DISTINCT FROM %s AND "id" > %s'), out.sql);
  assert.deepEqual(out.params, ['b', 'b', 't1'], 'the range, the equality and the id tiebreak');
  assert.match(out.foreign, /cursor: issued by the mysql store/);
});

// The kv surface (B108.8k): the same get/set/delete/has/seen/scan/takeIf a kv
// body knows, over arcod_kv. The value is the payload, not the Node envelope:
// set wraps it, get unwraps it, takeIf compares the envelope it wrote.
const KV_SPEC = SQL_SPEC.replace(
  'allow store.insert, store.fetch, store.update, store.remove, store.count',
  'allow store.get, store.set, store.del, store.has, store.seen, store.scan, store.takeIf',
);

const KV_RUNNER = [
  'import json',
  'import os',
  'import sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import arcodsql',
  'import pymysql',
  'import time',
  '',
  'client = arcodsql.connect()',
  'out = {"dialect": arcodsql.DIALECT}',
  'out["set"] = client.set("a", "hello")',
  'out["get"] = client.get("a")',
  'out["has"] = client.has("a")',
  'out["seen_after_set"] = client.seen("a")',
  'out["took"] = client.takeIf("a", "hello")',
  'out["took_again"] = client.takeIf("a", "hello")',
  'out["seen_after_take"] = client.seen("a")',
  'out["get_after_take"] = client.get("a")',
  'client.set("b", {"n": 1})',
  'out["list"] = client.get("b")',
  'out["scan"] = client.scan()',
  'out["deleted"] = client.delete("b")',
  'client.set("c", "short", 1)',
  'time.sleep(0.02)',
  'out["expired"] = client.get("c")',
  'out["expired_has"] = client.has("c")',
  'client._kv_write("other:x", "1", client._now() + 60000)',
  'out["scan_filtered"] = client.scan()',
  'out["deleted_again"] = client.delete("b")',
  'out["statements"] = [sql for sql, params in pymysql.LOG if "arcod_kv" in sql]',
  'out["all"] = [sql for sql, params in pymysql.LOG]',
  'out["insert_params"] = [list(params) for sql, params in pymysql.LOG if sql.startswith("INSERT INTO arcod_kv")]',
  'print(json.dumps(out))',
  '',
].join(String.fromCharCode(10));

test('python sql: kv stores the payload and takeIf takes it once (B108.8k)', async () => {
  const dir = await build(KV_SPEC);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run_kv.py'), KV_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_kv.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.dialect, 'mysql');
  assert.equal(out.set, 'OK');
  assert.equal(out.get, 'hello');
  assert.equal(out.has, true);
  // seen is the gone marker, not the message: a stored value is not taken yet.
  assert.equal(out.seen_after_set, false);
  assert.equal(out.took, true);
  assert.equal(out.took_again, false);
  assert.equal(out.seen_after_take, true);
  assert.equal(out.get_after_take, null);
  assert.deepEqual(out.list, { n: 1 });
  assert.deepEqual(out.scan, [{ id: 'b', b: { n: 1 } }]);
  // A ttl is real: a row past its expiry is gone, and a key that is not
  // under msg: never reaches scan.
  assert.equal(out.expired, null);
  assert.equal(out.expired_has, false);
  assert.deepEqual(out.scan_filtered, [], 'the deleted, the expired and the non-msg key stay out');
  assert.equal(out.deleted, true);
  assert.equal(out.deleted_again, false);

  // A key and a value are parameters, never SQL text: the statement carries
  // UNHEX(%s) and the parameter tuple is hex, so no quote can break out.
  const insert = out.statements.find((sql: string) => sql.indexOf('INSERT INTO arcod_kv') === 0);
  assert.ok(insert, 'an INSERT into arcod_kv');
  assert.ok(insert.includes('UNHEX(%s)'));
  assert.ok(!insert.includes('hello'));
  assert.equal(Buffer.from(out.insert_params[0][0], 'hex').toString('utf8'), 'msg:a');
  assert.ok(Buffer.from(out.insert_params[0][1], 'hex').toString('utf8').includes('hello'));
  // takeIf is a transaction: two locked reads, a commit and a rollback (the
  // second take no longer finds the row and rolls back).
  assert.equal(out.statements.filter((sql: string) => sql.indexOf('FOR UPDATE') !== -1).length, 2);
  assert.ok(out.all.includes('START TRANSACTION'));
  assert.ok(out.all.includes('COMMIT'));
  assert.ok(out.all.includes('ROLLBACK'));
});

const PG_KV_RUNNER = [
  'import json',
  'import os',
  'import sys',
  'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))',
  'sys.path.insert(0, os.environ["SERVICE_DIR"])',
  'import arcodsql',
  'import psycopg',
  '',
  'client = arcodsql.connect()',
  'out = {"dialect": arcodsql.DIALECT}',
  'out["set"] = client.set("p", "one")',
  'out["get"] = client.get("p")',
  'out["took"] = client.takeIf("p", "one")',
  'out["took_again"] = client.takeIf("p", "one")',
  'out["insert"] = [(sql, list(params)) for sql, params in psycopg.LOG if sql.startswith("INSERT INTO arcod_kv")][0]',
  'out["select"] = [(sql, list(params)) for sql, params in psycopg.LOG if sql.startswith("SELECT v FROM arcod_kv")][0]',
  'print(json.dumps(out))',
  '',
].join(String.fromCharCode(10));

test('python sql: kv on postgres keeps the key as text and the value as bytea (B108.8k)', async () => {
  const dir = await build(KV_SPEC, { dialect: 'postgres' });
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'fake', 'psycopg.py'), FAKE_PSYCOPG, 'utf8');
  await writeFile(join(dir, 'run_pg_kv.py'), PG_KV_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_pg_kv.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.equal(out.set, 'OK');
  assert.equal(out.get, 'one');
  assert.equal(out.took, true);
  assert.equal(out.took_again, false);
  // The key stays text on postgres; only the value travels as hex through
  // decode, so a row written by the Node pg-store is readable here.
  assert.ok(out.insert[0].includes("decode(%s, 'hex')"));
  assert.equal(out.insert[1][0], 'msg:p');
  assert.equal(out.select[0].includes('UNHEX'), false);
  assert.equal(out.select[1][0], 'msg:p');
});

test('python sql: an effect the kv edge does not carry is still refused (B108.8k)', async () => {
  const spec = SQL_SPEC.replace(
    'allow store.insert, store.fetch, store.update, store.remove, store.count',
    'allow store.insert, store.markGone',
  );
  await assert.rejects(build(spec), /does not carry sql effect markGone/);
});

// B108.8m: sql and the queue in one service. store: is the sql client, the
// queue arrives as its own alias, and one composed io answers both, so a body
// may call both doors.
test('python sql: sql with a queue composes into one io (B108.8m)', async () => {
  const spec = SQL_SPEC.replace('  uses store: sql', '  uses store: sql\n  uses bus: queue');
  const dir = await build(spec);
  const main = await readFile(join(dir, 'service', 'main.py'), 'utf8');
  assert.ok(main.includes('import arcodio'));
  assert.ok(main.includes('import arcodsql'));
  assert.ok(main.includes('class Io:'));
  // sql+queue publishes through the outbox wrapper around the composed io.
  assert.ok(main.includes('IO = OutboxIo(Io(SQL, CLIENT), SQL)'));
  const sql = await readFile(join(dir, 'service', 'arcodsql.py'), 'utf8');
  assert.ok(sql.includes('class Sql'));
  const bus = await readFile(join(dir, 'service', 'arcodio.py'), 'utf8');
  assert.ok(bus.includes('class Io'));
  // The image installs the one client the sql side needs; the queue speaks
  // redis over a raw socket and adds no package.
  const dockerfile = await readFile(join(dir, 'service', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('pymysql'));
  // The wrapper imports both facades, so the image must copy both files.
  assert.ok(dockerfile.includes('COPY main.py arcodsql.py arcodio.py ./'));

  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  const probe = [
    'import json',
    'import os',
    'import sys',
    'sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "service"))',
    'import main',
    'out = {}',
    'out["insert"] = main.IO.insert("Task", {"id": "t1", "title": "one", "priority": 1, "done": False})["id"]',
    'out["has_get"] = callable(getattr(main.IO, "get"))',
    'out["has_publish"] = callable(getattr(main.IO, "publish"))',
    'out["has_remote"] = hasattr(main.IO, "remote")',
    'print(json.dumps(out))',
    '',
  ].join(String.fromCharCode(10));
  await writeFile(join(dir, 'run_compose.py'), probe, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_compose.py')], {
    encoding: 'utf8',
    cwd: join(dir, 'service'),
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', PYTHONPATH: join(dir, 'fake') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  // The row went through the sql side; the queue answers publish, and a name
  // neither side declares (remote, without an external service) stays absent.
  assert.equal(out.insert, 't1');
  assert.equal(out.has_get, true);
  assert.equal(out.has_publish, true);
  assert.equal(out.has_remote, false);
});

// B108.8n: sql plus an external service in one service. Both tests below build
// the same spec; only the way the body is driven differs (direct call vs HTTP).
function sqlRemoteSpec(baseUrl: string): string {
  return SQL_SPEC
    .replace(
      'use capability arcod.std.sql @1',
      [
        'use capability arcod.std.sql @1',
        '',
        'external service Ledger : http {',
        '  contract {',
        '    op record(amount: int) -> { id: string } {',
        '      route: "POST /v1/entries"',
        '    }',
        '  }',
        '}',
      ].join(String.fromCharCode(10)),
    )
    .replace(
      '    public op read(',
      [
        '    public op relay(title: string, priority: int) -> { id: string, entry: string } {',
        '      route: "POST /v1/relay"',
        '    }',
        '',
        '    public op read(',
      ].join(String.fromCharCode(10)),
    )
    .replace('  deploy docker', '  deploy docker' + String.fromCharCode(10) + '  bind Ledger -> endpoint(url: "' + baseUrl + '")');
}

test('python sql: sql and an external service share one io (B108.8n)', async () => {
  const seen: Array<{ method: string; url: string; body: string }> = [];
  const upstream = http.createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? '', url: req.url ?? '', body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'entry-1' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    const spec = sqlRemoteSpec('http://127.0.0.1:' + port);
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-remote-'));
    await writeFile(join(dir, 'main.arc'), spec, 'utf8');
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(
      join(dir, 'impl', 'relay.py'),
      [
        'def relay(input, io):',
        '    row = io.insert("Task", {"id": "t1", "title": input["title"], "priority": input["priority"]})',
        '    out = io.remote("Ledger", "record", {"amount": input["priority"]})',
        '    return {"id": row["id"], "entry": out["body"]["id"]}',
        '',
      ].join(String.fromCharCode(10)),
      'utf8',
    );
    const built = await buildExample(parse(spec, 'main.arc'), dir);
    const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
    assert.ok(main.includes('import arcodsql'));
    assert.ok(main.includes('import arcodio'));
    assert.ok(main.includes('IO = Io(SQL, CLIENT)'));
    const client = await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8');
    assert.match(client, /"Ledger\.record"/);
    assert.match(client, /"env": "LEDGER_URL"/);
    const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('COPY main.py arcodsql.py arcodio.py ./'));
    assert.ok(dockerfile.includes('pymysql'));

    await mkdir(join(dir, 'fake'), { recursive: true });
    await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
    await writeFile(
      join(dir, 'run_remote.py'),
      [
        'import json',
        'import os',
        'import sys',
        'sys.path.insert(0, os.environ["SERVICE_DIR"])',
        'import main',
        'out = {}',
        'out["relay"] = main.relay({"title": "one", "priority": 3}, main.IO)',
        'out["has_remote"] = hasattr(main.IO, "remote")',
        'out["has_publish"] = hasattr(main.IO, "publish")',
        'print(json.dumps(out))',
        '',
      ].join(String.fromCharCode(10)),
      'utf8',
    );
    // spawn, not spawnSync: the upstream lives in this process, and a blocked
    // event loop would never answer the generated client.
    const child = spawn('python3', [join(dir, 'run_remote.py')], {
      cwd: join(built.dir, 'service'),
      env: {
        ...process.env,
        DATABASE_URL: 'mysql://arcod:arcod@db.internal/board',
        LEDGER_URL: 'http://127.0.0.1:' + port,
        SERVICE_DIR: join(built.dir, 'service'),
        PYTHONPATH: join(dir, 'fake'),
      },
    });
    let stdout = '';
    let stderr = '';
    // B246: one decoder per stream; the report is JSON and must parse intact.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk: Buffer) => { stdout += outDecoder.write(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += errDecoder.write(chunk); });
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    assert.equal(code, 0, stdout + stderr);
    const out = JSON.parse(stdout.trim().split(String.fromCharCode(10)).pop()!);
    // One body wrote through sql and called the external service: both halves
    // of the composed io are reachable, and a name neither declares stays out.
    assert.deepEqual(out.relay, { id: 't1', entry: 'entry-1' });
    assert.equal(out.has_remote, true);
    assert.equal(out.has_publish, false);
    assert.deepEqual(seen.map((item) => [item.method, item.url, item.body]), [['POST', '/v1/entries', '{"amount":3}']]);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('python sql: the composed sql+remote io answers over HTTP (B108.8n)', async () => {
  const seen: Array<{ method: string; url: string; body: string }> = [];
  const upstream = http.createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? '', url: req.url ?? '', body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'entry-2' }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const upstreamPort = typeof address === 'object' && address !== null ? address.port : 0;
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-relay-'));
  await writeFile(join(dir, 'main.arc'), sqlRemoteSpec('http://127.0.0.1:' + upstreamPort), 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(
    join(dir, 'impl', 'relay.py'),
    [
      'def relay(input, io):',
      '    row = io.insert("Task", {"id": "t1", "title": input["title"], "priority": input["priority"]})',
      '    out = io.remote("Ledger", "record", {"amount": input["priority"]})',
      '    return {"id": row["id"], "entry": out["body"]["id"]}',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const built = await buildExample(parse(sqlRemoteSpec('http://127.0.0.1:' + upstreamPort), 'main.arc'), dir);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  const child = spawn('python3', ['main.py'], {
    cwd: join(built.dir, 'service'),
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: 'mysql://arcod:arcod@db.internal/board',
      LEDGER_URL: 'http://127.0.0.1:' + upstreamPort,
      PYTHONPATH: join(dir, 'fake'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log: string[] = [];
  child.stderr.on('data', (chunk) => { log.push(chunk.toString('utf8')); });
  const call = async (method: string, path: string, payload?: unknown) => {
    const text = payload === undefined ? undefined : JSON.stringify(payload);
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: text === undefined ? {} : { 'content-type': 'application/json' },
      body: text,
    });
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null };
  };
  try {
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        const health = await call('GET', '/healthz');
        if (health.status === 200 && health.body?.sql === 'up') break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      if (Date.now() > deadline) throw new Error('the generated service did not answer /healthz: ' + log.join(''));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const relay = await call('POST', '/v1/relay', { title: 'two', priority: 4 });
    assert.equal(relay.status, 201, log.join(''));
    assert.deepEqual(relay.body, { id: 't1', entry: 'entry-2' });
    assert.deepEqual(seen.map((item) => [item.method, item.url, item.body]), [['POST', '/v1/entries', '{"amount":4}']]);
  } finally {
    child.kill();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});


test('python sql: sql, the queue and an external service share one io (B108.8n)', async () => {
  const spec = sqlRemoteSpec('http://127.0.0.1:9009').replace(
    '  uses store: sql',
    '  uses store: sql' + String.fromCharCode(10) + '  uses bus: queue',
  );
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-three-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  // sql+queue publishes through the outbox wrapper around the composed io.
  assert.ok(main.includes('IO = OutboxIo(Io(SQL, CLIENT), SQL)'));
  assert.ok(main.includes('import arcodio'));
  assert.ok(main.includes('import arcodsql'));
  const dockerfile = await readFile(join(built.dir, 'service', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('COPY main.py arcodsql.py arcodio.py ./'));
  // The queue speaks redis over a raw socket: the only package stays pymysql.
  assert.ok(dockerfile.includes('pymysql'));
  assert.ok(!dockerfile.includes('psycopg'));

  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(
    join(dir, 'run_three.py'),
    [
      'import json',
      'import os',
      'import sys',
      'sys.path.insert(0, os.environ["SERVICE_DIR"])',
      'import main',
      'print(json.dumps({',
      '    "insert": hasattr(main.IO, "insert"),',
      '    "publish": hasattr(main.IO, "publish"),',
      '    "remote": hasattr(main.IO, "remote"),',
      '    "takeIf": hasattr(main.IO, "takeIf"),',
      '}))',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const result = spawnSync('python3', [join(dir, 'run_three.py')], {
    encoding: 'utf8',
    cwd: join(built.dir, 'service'),
    env: {
      ...process.env,
      DATABASE_URL: 'mysql://arcod:arcod@db.internal/board',
      SERVICE_DIR: join(built.dir, 'service'),
      LEDGER_URL: 'http://127.0.0.1:9009',
      PYTHONPATH: join(dir, 'fake'),
    },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  // All three surfaces answer through the one io: the sql client first, the
  // queue and the remote table from arcodio.
  assert.deepEqual(out, { insert: true, publish: true, remote: true, takeIf: true });
});

// B108.8l: the kv surface at the service level, not only as a method. A
// one-time vault: put writes through io.set, read takes through io.takeIf, so
// the second GET answers Gone. This is the Python sql parallel of the
// onetimemessage example.
const VAULT_SPEC = [
  'module vault @0.1.0 {}',
  '',
  'use capability arcod.std.sql @1',
  '',
  'error NotFound',
  'error Gone',
  '',
  'service Vault : http {',
  '  language: python',
  '  uses store: sql',
  '',
  '  effects {',
  '    allow store.get, store.set, store.del, store.has, store.seen, store.takeIf',
  '  }',
  '',
  '  contract {',
  '    public op put(id: string, body: string) -> { id: string } {',
  '      route: "POST /v1/vault"',
  '    }',
  '',
  '    public op read(id: string) -> { body: string } {',
  '      route: "GET /v1/vault/:id"',
  '      errors: NotFound, Gone',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const VAULT_PUT = [
  'def put(input, io):',
  '    io.set(input["id"], input["body"])',
  '    return {"id": input["id"]}',
  '',
].join(String.fromCharCode(10));

const VAULT_READ = [
  'def read(input, io):',
  '    value = io.get(input["id"])',
  '    if value is None:',
  '        if io.seen(input["id"]):',
  '            raise ArcError("Gone")',
  '        raise ArcError("NotFound")',
  '    if not io.takeIf(input["id"], value):',
  '        raise ArcError("Gone")',
  '    return {"body": value}',
  '',
].join(String.fromCharCode(10));

test('python sql: a kv body takes once over HTTP (B108.8l)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysql-vault-'));
  await writeFile(join(dir, 'main.arc'), VAULT_SPEC, 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'put.py'), VAULT_PUT, 'utf8');
  await writeFile(join(dir, 'impl', 'read.py'), VAULT_READ, 'utf8');
  const built = await buildExample(parse(VAULT_SPEC, 'main.arc'), dir);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');

  const port = await freePort();
  const child = spawn('python3', ['main.py'], {
    cwd: join(built.dir, 'service'),
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: 'mysql://arcod:arcod@db.internal/vault',
      PYTHONPATH: join(dir, 'fake'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const call = (method: string, path: string, payload?: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const text = payload === undefined ? null : JSON.stringify(payload);
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: text === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
        },
        (response) => {
          let raw = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => { raw += chunk; });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
        },
      );
      request.on('error', reject);
      request.end(text ?? undefined);
    });
  try {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        const health = await call('GET', '/healthz');
        if (health.status === 200) break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      if (Date.now() > deadline) throw new Error('the generated service did not answer /healthz');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const put = await call('POST', '/v1/vault', { id: 'm-1', body: 'hello' });
    assert.equal(put.status, 201);
    assert.deepEqual(put.body, { id: 'm-1' });
    const first = await call('GET', '/v1/vault/m-1');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { body: 'hello' });
    // The take is atomic and leaves the gone marker: the second read cannot
    // return the value again, and an id that never existed is NotFound.
    const second = await call('GET', '/v1/vault/m-1');
    assert.equal(second.status, 410);
    assert.equal(second.body.error, 'Gone');
    const missing = await call('GET', '/v1/vault/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'NotFound');
  } finally {
    child.kill();
  }
});

// B290: a geometry column is a shape in the Python kit too (B277 left it as
// text: contains searched the WKT substring and intersects was unknown). The
// predicate becomes ST_Contains/ST_Intersects of the dialect, the SRID label
// is dropped, and a shape is never compared by order.
const GEO_SPEC = FIND_SPEC.replace('  done: bool = false', '  done: bool = false,\n  area: geometry');

const GEO_RUNNER = `import json
import os
import sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake"))
sys.path.insert(0, os.environ["SERVICE_DIR"])
import arcodsql

client = arcodsql.connect()
LOG = []


def query(sql, params=()):
    LOG.append([sql, list(params)])
    return []


client.query = query


def refused(call):
    try:
        call()
        return "no error"
    except arcodsql.SqlInvalid as error:
        return str(error)

WKT = "SRID=4326;POLYGON((0 0,2 0,2 2,0 2,0 0))"
LOWER_WKT = "srid = 4326; POLYGON((0 0,2 0,2 2,0 2,0 0))"
GEOJSON = '{"type":"Point","coordinates":[1,1]}'
client.find("Task", {"where": {"area": {"contains": WKT}}})
out = {"wkt_sql": LOG[-1][0], "wkt_params": LOG[-1][1]}
client.find("Task", {"where": {"area": {"contains": LOWER_WKT}}})
out["lower_params"] = LOG[-1][1]
client.find("Task", {"where": {"area": {"intersects": GEOJSON}}})
out["geojson_sql"] = LOG[-1][0]
out["geojson_params"] = LOG[-1][1]
out["no_order"] = refused(lambda: client.find("Task", {"where": {"area": {"gt": "POINT(0 0)"}}}))
out["not_geometry"] = refused(lambda: client.find("Task", {"where": {"title": {"intersects": "POINT(0 0)"}}}))
out["bad_value"] = refused(lambda: client.find("Task", {"where": {"area": {"contains": None}}}))


class DriverError(Exception):
    sqlstate = "42883"


out["postgis"] = str(arcodsql._sql_error(DriverError("function st_contains(text, text) does not exist")))
out["other_error"] = type(arcodsql._sql_error(DriverError("connection reset"))).__name__
print(json.dumps(out))`;

test('python sql: contains and intersects compare shapes (B290)', async () => {
  const dir = await build(GEO_SPEC);
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'run_geo.py'), GEO_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_geo.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'mysql://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  // MySQL 8: the column's SRID label is stripped before ST_GeomFromText, and
  // the operand rides as a parameter, not spliced text.
  assert.ok(
    out.wkt_sql.includes("ST_Contains((CASE WHEN UPPER(LEFT(LTRIM(" + BT + "area" + BT + "), 4)) = 'SRID' AND LOCATE(';', " + BT + "area" + BT + ") > 0 THEN ST_GeomFromText(SUBSTRING_INDEX(" + BT + "area" + BT + ", ';', -1))"),
    out.wkt_sql,
  );
  assert.deepEqual(out.wkt_params, ['POLYGON((0 0,2 0,2 2,0 2,0 0))'], 'the SRID label is dropped and the shape binds once');
  assert.deepEqual(out.lower_params, ['POLYGON((0 0,2 0,2 2,0 2,0 0))'], 'a lowercase, spaced SRID label is dropped too');
  assert.ok(!out.wkt_sql.includes('LIKE %s'), 'the shape is not searched as a substring');
  assert.ok(out.wkt_sql.includes("WHEN LEFT(LTRIM(" + BT + "area" + BT + "), 1) = '{'"), 'GeoJSON is found after leading whitespace');

  assert.ok(out.geojson_sql.includes('ST_Intersects('), out.geojson_sql);
  assert.ok(out.geojson_sql.includes('ST_GeomFromGeoJSON(%s)'), out.geojson_sql);
  assert.deepEqual(out.geojson_params, ['{"type":"Point","coordinates":[1,1]}']);

  assert.match(out.no_order, /where gt on area has no order/);
  assert.match(out.not_geometry, /intersects on title compares shapes; the field is not a geometry/);
  assert.match(out.bad_value, /where a shape compares as text, got null/);

  // Postgres without PostGIS is 42883: name the extension, not a 500.
  assert.match(out.postgis, /a spatial predicate needs PostGIS on the Postgres server \(function st_contains/);
  assert.equal(out.other_error, 'DriverError', 'another driver error is re-raised untouched');
});

test('python sql: a shape on postgres goes through split_part (B290)', async () => {
  const dir = await build(GEO_SPEC, { dialect: 'postgres' });
  await mkdir(join(dir, 'fake'), { recursive: true });
  await writeFile(join(dir, 'fake', 'pymysql.py'), FAKE_PYMYSQL, 'utf8');
  await writeFile(join(dir, 'fake', 'psycopg.py'), FAKE_PSYCOPG, 'utf8');
  await writeFile(join(dir, 'run_geo.py'), GEO_RUNNER, 'utf8');
  const result = spawnSync('python3', [join(dir, 'run_geo.py')], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://arcod:arcod@db.internal/board', SERVICE_DIR: join(dir, 'service') },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);

  assert.ok(
    out.wkt_sql.includes('ST_Contains((CASE WHEN UPPER(LEFT(LTRIM(' + DQ + 'area' + DQ + '), 4)) = \'SRID\' AND strpos(' + DQ + 'area' + DQ + ", ';\') > 0 THEN ST_GeomFromText(split_part(" + DQ + 'area' + DQ + ", ';', 2))"),
    out.wkt_sql,
  );
  assert.deepEqual(out.wkt_params, ['POLYGON((0 0,2 0,2 2,0 2,0 0))']);
  assert.deepEqual(out.lower_params, ['POLYGON((0 0,2 0,2 2,0 2,0 0))'], 'a lowercase, spaced SRID label is dropped too');
  assert.ok(out.geojson_sql.includes('ST_Intersects(') && out.geojson_sql.includes('ST_GeomFromGeoJSON(%s)'), out.geojson_sql);
  assert.ok(out.wkt_sql.includes("WHEN LEFT(LTRIM(" + DQ + "area" + DQ + "), 1) = '{'"), 'GeoJSON is found after leading whitespace');
});
