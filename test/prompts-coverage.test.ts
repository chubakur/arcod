// Branches the prompt suite still left open: a missing prompt folder, a record
// field without a default, a declared effect the capability table does not
// know, a non-op contract item, and a route written without a path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TypeExpr } from '../src/ast.ts';
import { parse } from '../src/parser.ts';
import { buildPrompts, prunePromptFiles, typeText } from '../src/prompts.ts';

const loc = { line: 1, col: 1, endLine: 1, endCol: 2, offset: 0, end: 1 };

test('prunePromptFiles stays quiet when the prompt folder does not exist yet', async () => {
  await prunePromptFiles(join(tmpdir(), 'arcod-prompts-missing-' + process.pid), []);
});

test('typeText spells a record field that has no default', () => {
  const type: TypeExpr = {
    kind: 'record',
    fields: [{ name: 'id', type: { kind: 'named', name: 'string', args: [], loc }, loc }],
    loc,
  };
  assert.equal(typeText(type), '{ id: string }');
});

test('a compact prompt drops an effect whose alias has no capability signature', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'service Items : http {',
    '  contract {',
    '    public op run() -> string {',
    '      route: "POST /v1/run"',
    '      effects: kv.bogus',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const set = buildPrompts(parse(source, 'main.arc'));
  const task = set.tasks.find((item) => item.op === 'run');
  assert.ok(task);
  assert.ok(!task.prompt.includes('io ('), 'no unknown signature leaks into the prompt');
});

test('a full prompt visits a job item and a route written without a path', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'service Files : http {',
    '  contract {',
    '    job work(id: string) { on: events.jobs retry: 0 }',
    '    public op bare() -> string {',
    '      route: "GET"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const set = buildPrompts(parse(source, 'main.arc'), { format: 'full' });
  const task = set.tasks.find((item) => item.op === 'bare');
  assert.ok(task);
  assert.ok(!task.prompt.includes('request()'), 'a pathless route is not a wildcard');
});
