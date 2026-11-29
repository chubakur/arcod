// B108.8: the Python sql kit. The generated arcodsql.py owns the dialect
// layer: DATABASE_URL parsing, the driver the declared store names, the
// changelog apply and a record facade with the same five names a Node body
// uses. The test runs the generated module under python3 against a fake
// pymysql, so the SQL text, the parameter binding and the value shapes are
// proven without a live database.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const BT = String.fromCharCode(96);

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

// A stand-in for pymysql: records every statement and answers from dicts. It
// speaks the surface the kit uses (connect, cursor, execute, description,
// fetchall, rowcount), so the generated module runs unmodified.
const FAKE_PYMYSQL = [
  'QUOTE = chr(96) + chr(34)',
  'ROWS = {}',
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
  '        if upper.startswith("SELECT 1 AS OK"):',
  '            self.description = [("ok",)]',
  '            self._rows = [(1,)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("CREATE"):',
  '            self.rowcount = 0',
  '            return',
  '        if upper.startswith("SELECT CHECKSUM"):',
  '            self.description = [("checksum",)]',
  '            found = MIGRATIONS.get(params[0])',
  '            self._rows = [(found,)] if found is not None else []',
  '            self.rowcount = len(self._rows)',
  '            return',
  '        if upper.startswith("INSERT INTO ARCOD_MIGRATIONS"):',
  '            MIGRATIONS[params[0]] = params[1]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT COUNT(*)"):',
  '            table = _table(flat, "FROM")',
  '            found = list(ROWS.get(table, {}).values())',
  '            if " WHERE " in flat:',
  '                for index, condition in enumerate(flat.split(" WHERE ", 1)[1].split(" AND ")):',
  '                    name = condition.split(" = ")[0].strip().strip(QUOTE)',
  '                    found = [row for row in found if str(row.get(name)) == str(params[index])]',
  '            self.description = [("n",)]',
  '            self._rows = [(len(found),)]',
  '            self.rowcount = 1',
  '            return',
  '        if upper.startswith("SELECT "):',
  '            columns = _names(flat[len("SELECT "):upper.index(" FROM ")])',
  '            table = _table(flat, "FROM")',
  '            row = ROWS.get(table, {}).get(str(params[0])) if params else None',
  '            self.description = [(name,) for name in columns]',
  '            self._rows = [tuple(row.get(name) for name in columns)] if row else []',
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
  '            sets = flat[flat.index(" SET ") + 5:upper.index(" WHERE ")]',
  '            columns = [part.split("=")[0].strip().strip(QUOTE) for part in sets.split(",")]',
  '            row = ROWS.get(table, {}).get(str(params[-1]))',
  '            if row is None:',
  '                self.rowcount = 0',
  '                return',
  '            for name, value in zip(columns, params[:-1]):',
  '                row[name] = value',
  '            self.rowcount = 1',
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
  'try:',
  '    client.count("Task", {"where": {"priority": {"gt": 1}}})',
  '    out["count_operator"] = "no error"',
  'except arcodsql.SqlInvalid as error:',
  '    out["count_operator"] = str(error)',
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
  assert.ok(module.includes('DATABASE_URL_BOARD'));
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
  assert.ok(module.includes('CREATE TABLE IF NOT EXISTS arcod_migrations (version VARCHAR(16) PRIMARY KEY'));
  const dockerfile = await readFile(join(dir, 'service', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('psycopg[binary]==3.2.3'));
  const result = pyCompile(join(dir, 'service', 'arcodsql.py'));
  assert.ok(result.ok, result.out);
});

test('python sql: an effect the facade does not carry is refused by name', async () => {
  await assert.rejects(build(FIND_SPEC), /does not carry sql effect find/);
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
  assert.match(out.count_operator, /operator filters are not carried yet/);
  assert.match(out.count_unknown, /count: unknown field nope; declared: id, title, priority, done/);
  assert.deepEqual(out.updated, { id: 't1', title: 'ship', priority: 2, done: false });
  assert.equal(out.duplicate, 'Conflict');
  assert.equal(out.update_missing, 'NotFound');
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

  const port = 20000 + Math.floor(Math.random() * 20000);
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
          if (Date.now() > deadline) reject(error);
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

// The composition is refused where it would be guessed: one io object cannot
// be both the arcodsql client and the kv/queue facade yet.
test('python sql: a service mixing sql with a queue is refused by name', async () => {
  const spec = SQL_SPEC
    .replace('  uses store: sql', '  uses store: sql\n  uses bus: queue');
  await assert.rejects(build(spec), /does not carry sql with a queue in one service/);
});
