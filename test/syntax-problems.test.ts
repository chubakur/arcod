// syntax.ts turns the host parser's stderr into a line the author can open.
// Real python3/gofmt only produce a few of those shapes, so the fallbacks are
// pinned with fake tools on PATH: a missing tool skips the probe, a host error
// that is not a syntax diagnostic still names a message and line 1.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goSignatureProblem, goSourceProblem, pythonSourceProblem } from '../src/syntax.ts';

const dir = mkdtempSync(join(tmpdir(), 'arcod-syntax-'));
const empty = join(dir, 'empty');
mkdirSync(empty);
const withStubs = dir + ':/usr/bin:/bin';
const originalPath = process.env.PATH ?? '';
after(() => {
  process.env.PATH = originalPath;
  rmSync(dir, { recursive: true, force: true });
});

// A stub reads stdin (the probe writes the body there) and answers with the
// status and stderr the real tool would print for that shape.
function stub(name: string, status: number, stderr: string, mode = 0o755): void {
  const path = join(dir, name);
  const lines = [
    '#!/bin/sh',
    'cat >/dev/null',
    ...stderr === '' ? [] : ["printf '%s\\n' " + stderr.trimEnd().split('\n').map((line) => "'" + line.replace(/'/g, "'\\''") + "'").join(' ') + ' >&2'],
    'exit ' + status,
  ];
  writeFileSync(path, lines.join('\n') + '\n', 'utf8');
  chmodSync(path, mode);
}

function onPath(pathEnv: string, run: () => void): void {
  process.env.PATH = pathEnv;
  try { run(); } finally { process.env.PATH = originalPath; }
}

test('pythonSourceProblem skips the probe when python3 is not on PATH', () => {
  onPath(empty, () => {
    assert.equal(pythonSourceProblem('def x(:\n', 'impl/x.py'), null);
  });
});

test('pythonSourceProblem accepts a body python3 parses', () => {
  stub('python3', 0, '');
  onPath(withStubs, () => {
    assert.equal(pythonSourceProblem('x = 1\n', 'impl/x.py'), null);
  });
});

test('pythonSourceProblem names the body line and the SyntaxError message', () => {
  stub('python3', 1, [
    'Traceback (most recent call last):',
    '  File "/usr/lib/python3.12/ast.py", line 50, in parse',
    '    return compile(source, filename, mode, flags,',
    '  File "impl/ping.py", line 7, in <module>',
    'SyntaxError: expected an indented block after function definition',
  ].join('\n'));
  onPath(withStubs, () => {
    assert.deepEqual(pythonSourceProblem('def ping(:\n', 'impl/ping.py'), {
      message: 'SyntaxError: expected an indented block after function definition',
      line: 7,
    });
  });
});

test('pythonSourceProblem falls back to the first stderr line without a SyntaxError', () => {
  stub('python3', 1, 'IndentationError: unexpected indent\n  more detail');
  onPath(withStubs, () => {
    assert.deepEqual(pythonSourceProblem('x\n', 'impl/x.py'), {
      message: 'IndentationError: unexpected indent',
      line: 1,
    });
  });
});

test('pythonSourceProblem reports a bare failure as syntax error on line 1', () => {
  stub('python3', 1, '');
  onPath(withStubs, () => {
    assert.deepEqual(pythonSourceProblem('x\n', 'impl/x.py'), { message: 'syntax error', line: 1 });
  });
});

test('pythonSourceProblem treats a whitespace-only stderr as no diagnostic text', () => {
  stub('python3', 1, '   \n  \n');
  onPath(withStubs, () => {
    assert.deepEqual(pythonSourceProblem('x\n', 'impl/x.py'), { message: 'syntax error', line: 1 });
  });
});

test('pythonSourceProblem surfaces a spawn error that is not ENOENT', () => {
  stub('python3', 0, '', 0o644);
  // PATH holds only the non-executable file: execvp stops at EACCES instead of
  // falling through to a working python3 later on PATH.
  onPath(dir, () => {
    const problem = pythonSourceProblem('x\n', 'impl/x.py');
    assert.ok(problem, 'a host that cannot spawn the probe still reports');
    assert.equal(problem.line, 1);
    assert.match(problem.message, /EACCES/);
  });
});

test('goSourceProblem skips the probe when gofmt is not on PATH', () => {
  onPath(empty, () => {
    assert.equal(goSourceProblem('func x(', 'impl/x.go'), null);
  });
});

test('goSourceProblem surfaces a spawn error that is not ENOENT', () => {
  stub('gofmt', 0, '', 0o644);
  // PATH holds only the non-executable file, so execvp stops at EACCES.
  onPath(dir, () => {
    const problem = goSourceProblem('x\n', 'impl/ping.go');
    assert.ok(problem, 'a host that cannot spawn the probe still reports');
    assert.equal(problem.line, 1);
    assert.match(problem.message, /EACCES/);
  });
});

test('goSourceProblem accepts a body gofmt parses', () => {
  stub('gofmt', 0, '');
  onPath(withStubs, () => {
    assert.equal(goSourceProblem('func x() {}\n', 'impl/x.go'), null);
  });
});

test('goSourceProblem reads the position and message gofmt prints for standard input', () => {
  stub('gofmt', 2, '<standard input>:5:2: expected declaration, found x');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), {
      message: 'expected declaration, found x',
      line: 4,
    });
  });
});

test('goSourceProblem clamps the wrapper line at 1', () => {
  stub('gofmt', 2, '<standard input>:1:1: boom');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), { message: 'boom', line: 1 });
  });
});

test('goSourceProblem strips a diagnostic prefixed with the body name', () => {
  stub('gofmt', 2, 'impl/ping.go:3: syntax error: unexpected }');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), {
      message: '3: syntax error: unexpected }',
      line: 1,
    });
  });
});

test('goSourceProblem falls back to the first stderr line when gofmt gives no position', () => {
  stub('gofmt', 2, 'gofmt: internal error');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), { message: 'gofmt: internal error', line: 1 });
  });
});

test('goSourceProblem treats a whitespace-only stderr as no diagnostic text', () => {
  stub('gofmt', 2, '   \n  \n');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), { message: 'syntax error', line: 1 });
  });
});

test('goSourceProblem reports a bare gofmt failure as syntax error', () => {
  stub('gofmt', 2, '');
  onPath(withStubs, () => {
    assert.deepEqual(goSourceProblem('x\n', 'impl/ping.go'), { message: 'syntax error', line: 1 });
  });
});

test('goSignatureProblem skips a current op and reports the next stale one with its line', () => {
  const source = [
    'func opGood(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
    '\treturn nil, nil',
    '}',
    '',
    'func opBad() (any, error) {',
    '\treturn nil, nil',
    '}',
  ].join('\n');
  assert.deepEqual(goSignatureProblem(source), { name: 'Bad', params: 0, line: 5 });
});

test('goSignatureProblem ignores functions that are not ops', () => {
  assert.equal(goSignatureProblem('func helper(a string, b string) string { return a }\n'), null);
});

test('goSignatureProblem counts the parameters of a stale two-argument signature', () => {
  const source = [
    'func opPing(io *codio.IO, in map[string]any) (any, error) {',
    '\treturn nil, nil',
    '}',
  ].join('\n');
  assert.deepEqual(goSignatureProblem(source), { name: 'Ping', params: 2, line: 1 });
});
