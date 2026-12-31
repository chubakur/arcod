// The host's own parsers decide whether a hand-written body is the language
// it claims to be: check reads the bodies in memory, so the probes take the
// text, not a path on disk. Both tools are optional — a host without python3
// or gofmt skips the probe, exactly as build does (B255, B256); such a service
// could not run there anyway.
import { spawnSync } from 'node:child_process';

export interface SyntaxProblem {
  message: string;
  line: number;
}

function toolMissing(error: unknown): boolean {
  return Boolean(error && (error as NodeJS.ErrnoException).code === 'ENOENT');
}

function firstProblem(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// py_compile would write __pycache__ beside the body, so the probe parses the
// source in memory with ast.parse and names the file itself.
export function pythonSourceProblem(source: string, name: string): SyntaxProblem | null {
  const probe = 'import ast, sys; ast.parse(sys.stdin.read(), sys.argv[1])';
  // -I keeps PYTHONPATH/sitecustomize out of a syntax probe: a broken user
  // site hook must not turn into a diagnostic about the body.
  const check = spawnSync('python3', ['-I', '-c', probe, name], { input: source, encoding: 'utf8' });
  if (check.status === 0) return null;
  if (toolMissing(check.error)) return null;
  const stderr = check.stderr || (check.error && check.error.message) || 'syntax error';
  const lines = firstProblem(stderr);
  const message = lines.find((line) => line.startsWith('SyntaxError:')) ?? lines[0] ?? 'syntax error';
  // The traceback names `<string>` first and the body second; the body's line
  // is the last one.
  const at = [...stderr.matchAll(/line (\d+)/g)];
  return { message, line: at.length > 0 ? Number(at[at.length - 1][1]) : 1 };
}

// A Go body is spliced after the emitted file's package and import clauses, so
// the probe wraps it the same way; Go only needs the package clause to parse a
// list of declarations.
export function goSourceProblem(source: string, name: string): SyntaxProblem | null {
  const check = spawnSync('gofmt', ['-e'], { input: 'package main\n' + source, encoding: 'utf8' });
  if (check.status === 0) return null;
  if (toolMissing(check.error)) return null;
  const stderr = check.stderr || (check.error && check.error.message) || 'syntax error';
  const lines = firstProblem(stderr);
  const first = lines[0] ?? 'syntax error';
  // gofmt names its input <standard input>; the wrapper adds one line.
  const at = /^<standard input>:(\d+):(?:\d+:)? (.*)$/.exec(first);
  if (at) return { message: at[2], line: Math.max(1, Number(at[1]) - 1) };
  const named = first.startsWith(name + ':') ? first.slice(name.length + 1) : first;
  return { message: named, line: 1 };
}

// B336: a Go body written before B305 slice 1 still has the two-argument
// signature; it is valid Go by itself, so gofmt is happy and only the
// generated main.go fails at container build time with "too many arguments".
// The kit has always called the body with (io, in, actor), so check and build
// name the stale signature before the build reaches Docker.
export interface GoSignatureProblem {
  name: string;
  line: number;
  params: number;
}

const GO_BODY_SIGNATURE = /^func\s+op([A-Z][A-Za-z0-9_]*)\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\s+\*arcodio\.IO\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s+map\[string\]any\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s+\*arcodio\.Actor\s*\)\s*\(\s*any\s*,\s*error\s*\)/m;

export function goSignatureProblem(source: string): GoSignatureProblem | null {
  for (const match of source.matchAll(/^func\s+op([A-Z][A-Za-z0-9_]*)\s*\(([\s\S]*?)\)/gm)) {
    // matchAll always fills index and every group of this pattern.
    const at = match.index;
    const rest = source.slice(at);
    if (GO_BODY_SIGNATURE.test(rest)) continue;
    const raw = match[2];
    const params = raw.trim() === '' ? 0 : raw.split(',').filter((part) => part.trim() !== '').length;
    return { name: match[1]!, line: source.slice(0, at).split('\n').length, params };
  }
  return null;
}
