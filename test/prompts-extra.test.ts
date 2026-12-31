// Prompt branches for Python services and non-compact clauses: the python sql
// storage notes, the arcodio/kv record shapes, guarded vs open kv prompts, a
// void return, contract clauses and a map wire type.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.ts';
import { buildPrompts } from '../src/prompts.ts';

const load = async (name: string) => readFile(new URL('../examples/' + name + '/main.arc', import.meta.url), 'utf8');

function promptOf(source: string, op: string, format: 'compact' | 'full'): string {
  const set = buildPrompts(parse(source, 'extra.arc'), { format });
  const task = set.tasks.find((item) => item.op === op);
  assert.ok(task, 'prompt for ' + op + ' exists');
  return task.prompt;
}

test('a python sql service gets the arcodsql io label and storage notes', async () => {
  const source = await load('tasks-sql-py');
  const mod = parse(source, 'tasks.arc');
  const first = mod.services[0]!.contract.find((op) => op.kind === 'op')!;
  const compact = promptOf(source, first.name, 'compact');
  assert.match(compact, /io \(arcodsql client, sync methods\):/);
  const full = promptOf(source, first.name, 'full');
  assert.match(full, /## Storage/);
  assert.match(full, /io owns table names, column names and the dialect/);
  assert.match(full, /fetch\(entity, id\) -> dict \| null/);
});

test('a python kv service gets the arcodio facade label and payload record', async () => {
  const source = await load('shelf');
  const mod = parse(source, 'shelf.arc');
  const first = mod.services[0]!.contract.find((op) => op.kind === 'op')!;
  const compact = promptOf(source, first.name, 'compact');
  assert.match(compact, /io \(arcodio facade, sync methods\):/);
  assert.match(compact, /record: /);
  assert.doesNotMatch(compact, /h: string\|null/);
});

test('a guarded kv service spells the {b, h} record and password hash', async () => {
  const source = await load('onetimemessage-pwd');
  const mod = parse(source, 'pwd.arc');
  const create = mod.services[0]!.contract.find((op) => op.kind === 'op')!;
  const compact = promptOf(source, create.name, 'compact');
  assert.match(compact, /record: \{b: .*h: string\|null\}/);
});

test('a void operation and a map parameter appear in the prompt', () => {
  const source = `module extra @0.1.0 {}
service S : http {
  contract {
    public op ping() {
      route: "POST /v1/ping"
    }
    public op lookup(m: map<string, string>) -> string {
      route: "POST /v1/lookup"
      pre: m != null
      post: result != "none"
      on error Invalid: result != null
      errors: Invalid
    }
  }
}
`;
  const pingCompact = promptOf(source, 'ping', 'compact');
  assert.match(pingCompact, /out: \{ result: void \}/);
  const pingFull = promptOf(source, 'ping', 'full');
  assert.match(pingFull, /returns: \{ result: void \}/);
  const lookupFull = promptOf(source, 'lookup', 'full');
  assert.match(lookupFull, /input: \{ m: map<string, string> \}/);
  assert.match(lookupFull, /pre: m != null/);
  assert.match(lookupFull, /post: result != "none"/);
  assert.match(lookupFull, /on error Invalid: result != null/);
  const lookupCompact = promptOf(source, 'lookup', 'compact');
  assert.match(lookupCompact, /pre: m != null/);
  assert.match(lookupCompact, /post: result != "none"/);
  assert.match(lookupCompact, /on Invalid: result != null/);
});
