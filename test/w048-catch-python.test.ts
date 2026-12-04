// B224 (from B219): a python service writes its handler as try/except, and
// W048 must read that too — the clause alone still called a guarded body bare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const spec = [
  'module m @0.1.0 {}',
  'type Answer = { status: int, body: string }',
  '',
  'external service Foreign : http {',
  '  contract {',
  '    op look(id: string) -> Answer {',
  '      route: "POST /v1/look"',
  '    }',
  '  }',
  '}',
  '',
  'service Api : http {',
  '  language: python',
  '  contract {',
  '    public op guarded(id: string) -> Answer {',
  '      route: "POST /v1/guarded"',
  '      effects: Foreign.look',
  '    }',
  '    public op bare(id: string) -> Answer {',
  '      route: "POST /v1/bare"',
  '      effects: Foreign.look',
  '    }',
  '    public op onlyFinally(id: string) -> Answer {',
  '      route: "POST /v1/finally"',
  '      effects: Foreign.look',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

function warnsFor(body: string, op: string) {
  const mod = parse(spec, 'w048py.arc');
  return check(mod, { implPython: { [op]: body } })
    .filter((diag) => diag.code === 'W048' && diag.path === 'services.Api.contract.' + op + '.effects');
}

const guarded = [
  'def guarded(input, io):',
  '    try:',
  "        answer = io.remote('Foreign', 'look', {'id': input['id']})",
  "        return {'result': {'status': answer['status'], 'body': answer['body']}}",
  '    except Exception:',
  "        return {'result': {'status': 503, 'body': 'unavailable'}}",
].join(String.fromCharCode(10));

const bare = [
  'def bare(input, io):',
  "    answer = io.remote('Foreign', 'look', {'id': input['id']})",
  "    return {'result': {'status': answer['status'], 'body': answer['body']}}",
].join(String.fromCharCode(10));

const onlyFinally = [
  'def onlyFinally(input, io):',
  '    try:',
  "        answer = io.remote('Foreign', 'look', {'id': input['id']})",
  "        return {'result': {'status': answer['status'], 'body': answer['body']}}",
  '    finally:',
  "        io.save(input['id'], {'b': '{}', 'h': None})",
].join(String.fromCharCode(10));

test('a python try/except around the remote call silences W048', () => {
  assert.deepEqual(warnsFor(guarded, 'guarded'), []);
});

test('a bare python call still warns', () => {
  const diags = warnsFor(bare, 'bare');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /Foreign\.look/);
});

test('a python try with only finally is not a handler', () => {
  assert.equal(warnsFor(onlyFinally, 'onlyFinally').length, 1);
});
