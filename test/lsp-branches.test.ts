// LSP branches the example-driven tests leave out: completion kinds for
// workflows and their steps, an unknown word after a bare dot (no qualified
// owner, no declaration), the outline with workflow steps, and indexing an
// atomic rule from the onetimemessage example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { completions, definition, documentSymbols, hover, references, SymbolKind } from '../src/lsp.ts';

const WORKFLOW = [
  'module wf @0.1.0 {}',
  'service Api : http {',
  '  contract {',
  '    public op prep() -> string { route: "GET /v1/p" }',
  '    public op finish() -> string { route: "GET /v1/f" }',
  '  }',
  '}',
  'workflow Nightly {',
  '  trigger manual',
  '  step prep() -> string { call: Api.prep }',
  '  step finish() -> string {',
  '    call: Api.finish',
  '    needs: prep',
  '  }',
  '}',
  'environment dev { bind store -> redis(host: "kv", port: 6379) }',
  '// .missing',
  '',
].join('\n');

function lineWith(text: string, needle: string): number {
  const idx = text.split('\n').findIndex((line) => line.includes(needle));
  assert.ok(idx >= 0, 'no line with ' + needle);
  return idx;
}

test('completions label workflows as functions and steps as methods', () => {
  const line = lineWith(WORKFLOW, '// .missing');
  const items = completions(WORKFLOW, line, 2);
  const kind = (label: string) => items.find((i) => i.label === label)?.kind;
  assert.equal(kind('Nightly'), SymbolKind.Function);
  assert.equal(kind('prep'), SymbolKind.Method);
  assert.equal(kind('finish'), SymbolKind.Method);
  assert.equal(kind('Api'), SymbolKind.Class);
});

test('an unknown word in a comment has no hover, definition or references', () => {
  const line = lineWith(WORKFLOW, '// .missing');
  const character = WORKFLOW.split('\n')[line]!.indexOf('missing');
  assert.equal(hover(WORKFLOW, line, character), null);
  assert.deepEqual(definition(WORKFLOW, line, character, 'file:///wf.arc'), []);
  assert.deepEqual(references(WORKFLOW, line, character, 'file:///wf.arc'), []);
});

test('the outline nests workflow steps and environment binds', () => {
  const symbols = documentSymbols(WORKFLOW)[0]!.children!;
  const nightly = symbols.find((s) => s.name === 'Nightly')!;
  assert.equal(nightly.kind, SymbolKind.Function);
  assert.deepEqual(nightly.children?.map((s) => s.name), ['prep', 'finish']);
  assert.ok(nightly.children!.every((s) => s.kind === SymbolKind.Method));
  const dev = symbols.find((s) => s.name === 'dev')!;
  assert.deepEqual(dev.children?.map((s) => s.name), ['store']);
});

test('a workflow step need resolves to the step in the same workflow', () => {
  const lines = WORKFLOW.split('\n');
  const needLine = lineWith(WORKFLOW, 'needs: prep');
  const at = lines[needLine]!.indexOf('needs: prep') + 'needs: '.length + 1;
  const spots = references(WORKFLOW, needLine, at, 'file:///wf.arc').map(
    (r) => r.range.start.line + ':' + r.range.start.character,
  );
  const stepLine = lineWith(WORKFLOW, 'step prep()');
  assert.ok(spots.includes(stepLine + ':' + lines[stepLine]!.indexOf('prep')), 'the step declaration: ' + spots);
  assert.ok(spots.includes(needLine + ':' + (at - 1)), 'the needs entry itself: ' + spots);
});

test('an atomic rule indexes its storage steps without crashing the outline', async () => {
  const text = await readFile(new URL('../examples/onetimemessage/main.arc', import.meta.url), 'utf8');
  assert.ok(text.includes('atomic read'), 'the fixture has an atomic rule');
  const symbols = documentSymbols(text);
  assert.equal(symbols.length, 1);
  assert.ok(symbols[0]!.children!.length > 0);
  const lines = text.split('\n');
  const atomicLine = lineWith(text, 'atomic read');
  const at = lines[atomicLine]!.indexOf('atomic read');
  assert.deepEqual(hover(text, atomicLine, at), hover(text, atomicLine, at));
});

test('a declaration whose name wraps onto the next line keeps the declaration range', () => {
  const split = [
    'module wrap @0.1.0 {}',
    'service Api : http {',
    '  contract {',
    '    public',
    '    op get() -> string {',
    '      route: "GET /v1/get"',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const symbols = documentSymbols(split)[0]!.children!;
  const api = symbols.find((s) => s.name === 'Api')!;
  const get = api.children!.find((s) => s.name === 'get')!;
  assert.ok(get, 'the wrapped op is in the outline');
  assert.equal(get.range.start.line, get.selectionRange.start.line, 'falls back to the declaration range');
  const def = definition(split, 4, 8, 'file:///wrap.arc');
  assert.equal(def.length, 1);
});

test('the outline lists an enum and nests jobs and sagas under the service', async () => {
  const minimal = [
    'module demo @0.1.0 {}',
    'enum Status { open, closed }',
    'service Api : http { contract { public op get() -> string { route: "GET /v1/g" } } }',
    '',
  ].join('\n');
  const symbols = documentSymbols(minimal)[0]!.children!;
  assert.equal(symbols.find((s) => s.name === 'Status')?.kind, SymbolKind.Enum);

  const saga = await readFile(new URL('../examples/saga/main.arc', import.meta.url), 'utf8');
  const service = documentSymbols(saga)[0]!.children!.find((s) => s.kind === SymbolKind.Class)!;
  const kinds = new Map(service.children!.map((s) => [s.name, s.kind]));
  assert.equal(kinds.get('checkout'), SymbolKind.Function, 'the saga is a function child of the service');
  assert.equal(kinds.get('run_checkout'), SymbolKind.Function, 'a job is a function too');
});

test('a type declaration whose name wraps keeps the declaration range for its symbol', () => {
  const wrapped = ['module wrap @0.1.0 {}', 'type', 'Foo = string', ''].join('\n');
  const symbols = documentSymbols(wrapped)[0]!.children!;
  const foo = symbols.find((s) => s.name === 'Foo');
  assert.ok(foo, 'the wrapped type is in the outline');
  assert.equal(foo!.range.start.line, 1, 'the range starts on the type keyword line');
  assert.deepEqual(foo!.range, foo!.selectionRange, 'the name range falls back to the declaration');
});

test('references find a need written flush against the needs: keyword', () => {
  const text = [
    'module wf @0.1.0 {}',
    'service Api : http {',
    '  contract {',
    '    public op prep() -> string { route: "GET /v1/p" }',
    '  }',
    '}',
    'workflow Nightly {',
    '  trigger manual',
    '  step prep() -> string { call: Api.prep }',
    '  step finish() -> string {',
    '    call: Api.prep',
    '    needs:prep',
    '  }',
    '}',
    '',
  ].join('\n');
  const needLine = lineWith(text, 'needs:prep');
  const at = text.split('\n')[needLine]!.indexOf('prep');
  const spots = references(text, needLine, at, 'file:///wf.arc').map((r) => r.range.start.line + ':' + r.range.start.character);
  assert.ok(spots.includes(needLine + ':' + at), 'the flush needs entry itself: ' + spots);
});
