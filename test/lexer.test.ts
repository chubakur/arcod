import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LexError, lex, locOf } from '../src/lexer.ts';
import { ParseError, parse } from '../src/parser.ts';

// The lexer is the first gate a spec passes. Its token stream and its two
// refusals (unterminated string, unknown character) decide whether the user
// sees a located error or a stack trace, and nothing pinned either.

function kinds(source: string): string[] {
  return lex(source).map((token) => token.kind);
}

test('comments disappear before the parser sees them', () => {
  const source = [
    '// line comment with "quotes" and { braces }',
    'module demo @0.1.0 /* block comment',
    '   spanning lines */ {',
    '  meta { owner: "@you" }',
    '}',
    '// trailing comment without a newline',
  ].join('\n');
  const tokens = lex(source);
  assert.deepEqual(tokens.map((token) => token.value).filter((value) => value === 'module'), ['module']);
  assert.ok(tokens.every((token) => !token.value.includes('comment')), 'comments never reach the stream');
});

test('an unterminated block comment stops at end of file without throwing', () => {
  const tokens = lex('module demo @0.1.0 /* never closed');
  assert.equal(tokens.at(-1)?.kind, 'eof');
  assert.ok(tokens.some((token) => token.value === 'module'));
});

test('string escapes decode and unknown escapes keep their character', () => {
  // Built from code points so the test itself does not have to escape twice.
  const bs = String.fromCharCode(92);
  const source = '"a' + bs + 'nb' + bs + 'tc' + bs + 'rd' + bs + bs + 'e' + bs + 'qf"';
  const value = lex(source).find((token) => token.kind === 'string')!.value;
  assert.ok(value.startsWith('a'));
  assert.ok(value.includes('\n'), 'backslash-n becomes a newline');
  assert.ok(value.includes('\t'), 'backslash-t becomes a tab');
  assert.ok(value.includes('\r'), 'backslash-r becomes a carriage return');
  assert.ok(value.includes(bs), 'a doubled backslash survives as one');
  assert.ok(value.endsWith('qf'), 'an unknown escape keeps its character');
});

test('a string broken by a newline is a located lex error', () => {
  assert.throws(
    () => lex('module demo @0.1.0 {\n  meta { owner: "unclosed\n  }\n}'),
    (error: unknown) => {
      assert.ok(error instanceof LexError);
      assert.equal(error.message, 'unterminated string');
      assert.equal(error.line, 2, 'points at the opening quote, not the newline');
      assert.equal(error.col, 17, 'the opening quote');
      assert.equal(typeof error.offset, 'number');
      return true;
    },
  );
});

test('a string that hits end of file is reported too', () => {
  assert.throws(() => lex('"no closing quote'), /unterminated string/);
});

test('an unexpected character names itself and its position', () => {
  assert.throws(
    () => lex('module demo @0.1.0 {\n  meta { owner: $ }\n}'),
    (error: unknown) => {
      assert.ok(error instanceof LexError);
      assert.equal(error.message, 'unexpected character "$"');
      assert.equal(error.line, 2);
      assert.equal(error.col, 17);
      return true;
    },
  );
});

test('parse turns a lex error into a ParseError with the same location', () => {
  assert.throws(
    () => parse('module demo @0.1.0 {\n  meta { owner: $ }\n}', 'main.arc'),
    (error: unknown) => {
      assert.ok(error instanceof ParseError, 'callers only ever see ParseError');
      assert.equal(error.loc.line, 2);
      assert.equal(error.loc.col, 17);
      assert.equal(error.loc.endCol, 18);
      assert.ok(error.loc.offset > 0);
      return true;
    },
  );
});

test('token coordinates stay stable across lines', () => {
  const tokens = lex('module a @0.1.0 {\n\n  error NotFound\n}');
  const errorToken = tokens.find((token) => token.value === 'error')!;
  assert.equal(errorToken.line, 3);
  assert.equal(errorToken.col, 3);
  const eof = tokens.at(-1)!;
  assert.equal(eof.kind, 'eof');
  assert.equal(kinds('').length, 1, 'an empty source is just eof');
});

test('a UTF-8 BOM is encoding, not a character of the spec', () => {
  const plain = lex('module m @0.1.0 {\n}\n');
  const bom = lex('\uFEFFmodule m @0.1.0 {\n}\n');
  const shape = (tokens: typeof plain) => tokens.map((t) => [t.kind, t.value, t.line, t.col]);
  assert.deepEqual(shape(bom), shape(plain), 'the first token starts at 1:1 either way');
  assert.equal(bom[0].offset, plain[0].offset + 1, 'offsets stay real positions in the file');
});

test('an ISO-8601 instant is one datetime token, not subtraction of numbers', () => {
  const tokens = lex('at(2026-11-18T12:00:05Z)');
  assert.deepEqual(tokens.map((t) => [t.kind, t.value]), [
    ['ident', 'at'],
    ['punct', '('],
    ['datetime', '2026-11-18T12:00:05Z'],
    ['punct', ')'],
    ['eof', ''],
  ]);
  for (const stamp of ['2026-11-18T12:00Z', '2026-11-18T12:00:05.250+03:00', '2026-11-18T12:00:05-05:30']) {
    const [token] = lex(stamp);
    assert.deepEqual([token.kind, token.value, token.raw, token.end], ['datetime', stamp, stamp, stamp.length], stamp);
  }
});

test('a bare date without a time is not squeezed into one datetime token', () => {
  assert.deepEqual(lex('2026-11-18').map((t) => [t.kind, t.value]), [
    ['number', '2026'],
    ['punct', '-'],
    ['number', '11'],
    ['punct', '-'],
    ['number', '18'],
    ['eof', ''],
  ]);
});

test('numbers keep decimals and duration units in one token; a trailing dot stays punctuation', () => {
  assert.deepEqual(lex('0 42 3.25 500ms 2KB 1.').map((t) => [t.kind, t.value]), [
    ['number', '0'],
    ['number', '42'],
    ['number', '3.25'],
    ['number', '500ms'],
    ['number', '2KB'],
    ['number', '1'],
    ['punct', '.'],
    ['eof', ''],
  ]);
});

test('two-character operators are single punctuation tokens; the rest stay one character', () => {
  const pairs = lex('-> == != <= >= && || ..').filter((t) => t.kind !== 'eof');
  assert.deepEqual(pairs.map((t) => t.value), ['->', '==', '!=', '<=', '>=', '&&', '||', '..']);
  assert.ok(pairs.every((t) => t.kind === 'punct' && t.raw.length === 2 && t.end === t.offset + 2));
  assert.deepEqual(lex('! | @ =').map((t) => [t.kind, t.value]), [
    ['punct', '!'],
    ['punct', '|'],
    ['punct', '@'],
    ['punct', '='],
    ['eof', ''],
  ]);
});

test('a version token takes letters, digits, dots, plus and minus after @', () => {
  assert.deepEqual(lex('@1.2.3 @v1-beta+build @latest').map((t) => [t.kind, t.value, t.raw]), [
    ['version', '1.2.3', '@1.2.3'],
    ['version', 'v1-beta+build', '@v1-beta+build'],
    ['version', 'latest', '@latest'],
    ['eof', '', ''],
  ]);
  assert.deepEqual(lex('@-').map((t) => [t.kind, t.value]), [['punct', '@'], ['punct', '-'], ['eof', '']]);
});

test('locOf spans the raw token and gives eof a single-column span', () => {
  const tokens = lex('  hello 500ms');
  assert.deepEqual(locOf(tokens[0]), { line: 1, col: 3, endLine: 1, endCol: 8, offset: 2, end: 7 });
  assert.deepEqual(locOf(tokens[1]), { line: 1, col: 9, endLine: 1, endCol: 14, offset: 8, end: 13 });
  const eof = locOf(tokens[2]);
  assert.equal(eof.endCol, eof.col + 1, 'an empty token still has one column');
});
