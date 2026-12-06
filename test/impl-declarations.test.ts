// impl bodies are concatenated, so a top-level name twice is a SyntaxError at
// container start. The scanner that finds those names is not a parser: it skips
// comments and string/template literals and counts brackets. A line comment
// was never fed to it by a test, though most real bodies carry one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { topLevelDeclarationSites } from '../src/impl.ts';

const BT = String.fromCharCode(96);

test('the declaration scanner skips comments and literals', () => {
  const source = [
    '// const fake = 1',
    '/* let also = 2 */',
    'const text = "const not = 3"',
    'const tpl = ' + BT + 'let nope = 4' + BT,
    'const real = 5',
    'function helper() { const inner = 6 }',
    'class Box { method() {} }',
  ].join('\n');
  assert.deepEqual(topLevelDeclarationSites(source), [
    { name: 'text', line: 3 },
    { name: 'tpl', line: 4 },
    { name: 'real', line: 5 },
    { name: 'helper', line: 6 },
    { name: 'Box', line: 7 },
  ]);
});

test('a brace in a string does not close the block around it', () => {
  const source = [
    'const open = "{"',
    'const close = "}"',
    'const after = 1',
  ].join('\n');
  assert.deepEqual(topLevelDeclarationSites(source), [
    { name: 'open', line: 1 },
    { name: 'close', line: 2 },
    { name: 'after', line: 3 },
  ]);
});

