// B108.4: the guard against a Go/Python fork. One fixture, two emitters: the
// same spec is built with `language: go` and `language: python`, and both
// generated services must declare exactly the routes, success statuses and
// input kinds the contract IR holds. A change to the fixture (or to the IR)
// moves both sets at once, and an emitter that hard-codes its own answer fails
// here even though its own kit's test still passes.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';
import { contractOps } from '../src/emit/contract.ts';
import { successStatus } from '../src/emit/contract.ts';
import type { OpNode } from '../src/ast.ts';

const SPEC = [
  'module parity @0.1.0 {}',
  '',
  'service Items : http {',
  '  language: LANGUAGE',
  '',
  '  contract {',
  '    public op list(limit: int, q: string) -> { items: list<string> } {',
  '      route: "GET /v1/items"',
  '    }',
  '',
  '    public op get(id: string) -> { id: string } {',
  '      route: "GET /v1/items/:id"',
  '    }',
  '',
  '    public op create(name: string, count: int, active: boolean) -> { id: string } {',
  '      route: "POST /v1/items"',
  '    }',
  '',
  '    public op drop(id: string) -> { ok: boolean } {',
  '      route: "DELETE /v1/items/:id"',
  '    }',
  '',
  '    public op upload(file: bytes(min: 1, max: 2mb)) -> { ok: boolean } {',
  '      route: "POST /v1/upload"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

async function buildFor(language: 'go' | 'python'): Promise<string> {
  const spec = SPEC.replace('LANGUAGE', language);
  const dir = await mkdtemp(join(tmpdir(), 'arcod-parity-' + language + '-'));
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  return built.dir;
}

// The Go side spells a capture {id}; the Python side spells it (?P<id>...).
// Both are reduced to the IR's ':id' so the comparison is about the mapping,
// not about each language's regex dialect.
function normalizePath(path: string): string {
  return path
    .replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, ':$1')
    .replace(/\(\?P<([A-Za-z_][A-Za-z0-9_]*)>\[\^\/\]\+\)/g, ':$1');
}

function goHandlers(source: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const lines = source.split('\n');
  let current: string | null = null;
  let body: string[] = [];
  for (const line of lines) {
    const head = /^func (handle[A-Za-z0-9_]+)\(/.exec(line);
    if (head) {
      if (current) blocks.set(current, body.join('\n'));
      current = head[1]!;
      body = [];
      continue;
    }
    if (current && line.startsWith('}')) {
      blocks.set(current, body.join('\n'));
      current = null;
      body = [];
      continue;
    }
    if (current) body.push(line);
  }
  return blocks;
}

function goRoutes(source: string): Map<string, string> {
  const routes = new Map<string, string>();
  for (const match of source.matchAll(/mux\.HandleFunc\("([A-Z]+) (\S+)", (handle[A-Za-z0-9_]+)\)/g)) {
    routes.set(match[3]!, match[1]! + ' ' + normalizePath(match[2]!));
  }
  return routes;
}

function pythonRoutes(source: string): Map<string, string> {
  const routes = new Map<string, string>();
  for (const match of source.matchAll(/\("([A-Z]+)", re\.compile\("([^"]+)"\), "([A-Za-z0-9_]+)"\)/g)) {
    const raw = match[2]!;
    const trimmed = raw.startsWith('^') && raw.endsWith('$') ? raw.slice(1, -1) : raw;
    const pattern = trimmed.split('\\/').join('/');
    routes.set(match[3]!, match[1]! + ' ' + normalizePath(pattern));
  }
  return routes;
}

function pythonTable(source: string, name: string): Map<string, number> {
  const table = new Map<string, number>();
  const start = source.indexOf(name + ' = {');
  if (start < 0) return table;
  const end = source.indexOf('\n}', start);
  for (const match of source.slice(start, end).matchAll(/"([A-Za-z0-9_]+)": (\d+),/g)) {
    table.set(match[1]!, Number(match[2]));
  }
  return table;
}

function pythonKinds(source: string, op: string): Map<string, string> {
  const kinds = new Map<string, string>();
  const start = source.indexOf('    "' + op + '": {');
  if (start < 0) return kinds;
  const end = source.indexOf('    },', start);
  for (const match of source.slice(start, end).matchAll(/"([A-Za-z0-9_]+)": "([a-z]+)",/g)) {
    kinds.set(match[1]!, match[2]!);
  }
  return kinds;
}

function goKinds(block: string): Map<string, string> {
  const kinds = new Map<string, string>();
  const start = block.indexOf('input(w, r, map[string]string{');
  if (start < 0) return kinds;
  const end = block.indexOf('}', start);
  for (const match of block.slice(start, end).matchAll(/"([A-Za-z0-9_]+)": "([a-z]+)"/g)) {
    kinds.set(match[1]!, match[2]!);
  }
  return kinds;
}

// B309: the body ceiling is per operation in both emitters. A fixture whose
// bytes(max: 2mb) became 64 KiB on one side would pass every route assertion
// above and still be a fork; the tables are compared as tables.
function bodyLimitRows(source: string, pattern: RegExp): Map<string, string> {
  const rows = new Map<string, string>();
  for (const match of source.matchAll(pattern)) rows.set(match[1]!, [match[2], match[3], match[4]].join(':'));
  return rows;
}

test('Go and Python declare the same contract from one fixture', async () => {
  const goDir = await buildFor('go');
  const pyDir = await buildFor('python');
  const go = await readFile(join(goDir, 'service', 'main.go'), 'utf8');
  const py = await readFile(join(pyDir, 'service', 'main.py'), 'utf8');

  const mod = parse(SPEC.replace('LANGUAGE', 'go'), 'main.arc');
  const svc = mod.services[0]!;
  const ops = contractOps(mod, svc.contract).filter((op) => op.route !== null);
  assert.ok(ops.length >= 4, 'the fixture declares the four routes under test');

  const goRoute = goRoutes(go);
  const pyRoute = pythonRoutes(py);
  const pyStatus = pythonTable(py, 'SUCCESS');
  const handlers = goHandlers(go);

  for (const op of ops) {
    assert.ok(op.route, 'every op has a route');
    const irRoute = op.route.method + ' ' + normalizePath(op.route.path);
    const handler = 'handle' + op.name[0]!.toUpperCase() + op.name.slice(1);
    assert.ok(handlers.has(handler), 'Go emits a handler for ' + op.name);
    assert.equal(goRoute.get(handler), irRoute, 'Go route for ' + op.name);
    assert.equal(pyRoute.get(op.name), irRoute, 'Python route for ' + op.name);

    const declared = svc.contract.find((item): item is OpNode => item.kind === 'op' && item.name === op.name)!;
    const status = successStatus(declared);
    assert.equal(pyStatus.get(op.name), status, 'Python success status for ' + op.name);
    assert.match(
      handlers.get(handler)!,
      new RegExp('writeJSON\\(w, ' + status + ', out\\)'),
      'Go success status for ' + op.name,
    );

    // The coercion table is what turns a URL string into an int/bool: a body
    // cannot tell which language runs it, so the tables must agree.
    const goKind = goKinds(handlers.get(handler)!);
    const pyKind = pythonKinds(py, op.name);
    const irKinds = Object.entries(op.inputKinds).sort();
    assert.deepEqual([...goKind.entries()].sort(), irKinds, 'Go input kinds for ' + op.name);
    assert.deepEqual([...pyKind.entries()].sort(), irKinds, 'Python input kinds for ' + op.name);
  }

  const goLimits = bodyLimitRows(go, /"([A-Za-z0-9_]+)": \{Min: (\d+), Max: (\d+), Name: "([A-Za-z0-9_]*)"\}/g);
  const pyLimits = bodyLimitRows(py, /"([A-Za-z0-9_]+)": \((\d+), (\d+), "([A-Za-z0-9_]*)"\)/g);
  assert.deepEqual([...goLimits.entries()].sort(), [...pyLimits.entries()].sort(), 'the body limit tables agree');
  assert.equal(goLimits.get('upload'), '1:2097152:file', 'the fixture bytes(max: 2mb) is the upload ceiling on both sides');
});
