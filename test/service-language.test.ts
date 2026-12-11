// `language:` is a property of the service, not of a command: one module may
// build a Node front and a Go worker. This slice parses and checks the clause,
// prints it in the canonical form and names it in `build --json`; the Go and
// Python emitters are B107/B108, so a build refuses them instead of silently
// generating the wrong runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { formatSource } from '../src/fmt.ts';
import { buildExample } from '../src/build.ts';
import { main } from '../src/cli.ts';

const spec = (languages: string): string => `module lanes @0.1.0 {}

service Front : http {
${languages}
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}

service Worker : http {
  contract {
    public op tick() -> string {
      route: "GET /v1/tick"
    }
  }
}

external service Ledger : http {
  contract {
    public op record() -> string {
      route: "POST /v1/record"
    }
  }
}

environment dev {}
`;

function problems(source: string) {
  return check(parse(source, 'main.arc')).filter((item) => item.severity === 'error');
}

test('language: is parsed and kept on the service', () => {
  const mod = parse(spec('  language: go'), 'main.arc');
  assert.equal(mod.services[0].language, 'go');
  assert.equal(mod.services[1].language, undefined, 'the default stays implicit');
});

test('check accepts node, go and python', () => {
  for (const name of ['node', 'go', 'python']) {
    assert.deepEqual(problems(spec('  language: ' + name)), [], name);
  }
});

test('check refuses an unknown language and names the supported ones', () => {
  const errors = problems(spec('  language: rust'));
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].code, 'A103');
  assert.match(errors[0].message, /rust/);
  assert.match(errors[0].hint ?? '', /node, go, python/);
});

test('check refuses language: on an external service', () => {
  const source = spec('  language: node').replace('external service Ledger : http {', 'external service Ledger : http {\n  language: node');
  const errors = problems(source);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.equal(errors[0].code, 'A104');
  assert.match(errors[0].message, /Ledger is external/);
});

test('fmt keeps the clause in the canonical form', () => {
  const formatted = formatSource(spec('  language:  go'), 'main.arc');
  assert.match(formatted, /^  language: go$/m);
});

test('build --json names the language per service, and gives each one its emitter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-lang-'));
  try {
    const file = join(dir, 'main.arc');
    await writeFile(file, spec('  language: node'), 'utf8');
    const out: string[] = [];
    const realLog = console.log;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    try {
      await main(['build', file, '--json']);
      assert.equal(Number(process.exitCode ?? 0), 0);
    } finally {
      console.log = realLog;
      process.exitCode = before;
    }
    const report = JSON.parse(out.join('\n')) as { services?: Array<{ name: string; language: string }> };
    assert.deepEqual(report.services, [
      { name: 'Front', language: 'node' },
      { name: 'Worker', language: 'node' },
    ]);

    // B107: go has an emitter now; the same module builds a Go front and a
    // Node worker, each in its own context.
    const go = parse(spec('  language: go'), 'main.arc');
    const mixed = await buildExample(go, dir, { implDir: null });
    assert.equal(mixed.files.some((file) => file.endsWith(join('service', 'main.go'))), true);
    assert.equal(mixed.files.some((file) => file.endsWith(join('service', 'index.mjs'))), false);
    assert.equal(mixed.files.some((file) => file.endsWith(join('service-worker', 'index.mjs'))), true);

    // Python is B108: a stdlib service, never a second Node tree.
    const py = parse(spec('  language: python'), 'main.arc');
    const python = await buildExample(py, dir, { implDir: null });
    assert.equal(python.files.some((file) => file.endsWith(join('service', 'main.py'))), true);
    assert.equal(python.files.some((file) => file.endsWith(join('service', 'index.mjs'))), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('impl takes a python service: dry run plans impl/<op>.py, not a refusal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-lang-py-'));
  try {
    const file = join(dir, 'main.arc');
    await writeFile(file, spec('  language: python'), 'utf8');
    const out: string[] = [];
    const realLog = console.log;
    const realError = console.error;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    console.error = () => {};
    try {
      await main(['impl', file, '--dry-run']);
      // A dry run sends nothing, so every body is reported as not ok.
      assert.equal(Number(process.exitCode ?? 0), 1);
    } finally {
      console.log = realLog;
      console.error = realError;
      process.exitCode = before;
    }
    assert.match(out.join('\n'), /fail ping\s+dry run: prompt not sent/);
    assert.doesNotMatch(out.join('\n'), /language: python/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('impl names a go body as skipped and writes nothing for it', async () => {
  // B306: a go service no longer aborts the command; the run says which op it
  // left alone, and a module whose only service is go is not an error.
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-lang-'));
  try {
    const file = join(dir, 'main.arc');
    await writeFile(file, spec('  language: go'), 'utf8');
    const out: string[] = [];
    const realLog = console.log;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
    try {
      await main(['impl', file, '--dry-run']);
      // The node body is a dry run (a failure); the go op is only skipped.
      assert.equal(Number(process.exitCode ?? 0), 1);
    } finally {
      console.log = realLog;
      process.exitCode = before;
    }
    assert.match(out.join('\n'), /skip ping\s+go body is hand-written/);
    assert.match(out.join('\n'), /impl: 0\/2 bodies, 1 skipped/);
    assert.equal(existsSync(join(dir, 'impl', 'ping.mjs')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
