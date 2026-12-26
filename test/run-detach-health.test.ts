import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { parseComposePs, brokenServices, pendingServices, watchRun } from '../src/run-health.ts';

// `docker compose up -d` answers 0 once the containers exist, so `arcod run
// --detach` used to call a project started even when a service died on its
// first second (a migration that did not match the ledger, a missing env).
// These tests pin the follow-up question and the reason it now prints.

interface Result {
  out: string;
  err: string;
  code: number;
}

async function run(argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => {
    out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

const SPEC = ['module m @0.1.0 {}', '', 'service S : http {', '  contract {',
  '    public op create() -> bool { route: "POST /v1/create" }', '  }', '}'].join('\n');

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-runhealth-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  return dir;
}

/**
 * A fake docker that answers the probe, the compose calls and `ps` with the
 * rows given. `states` is a list: the first `ps` answers with states[0], the
 * second with states[1] (the last one repeats), which is how a container that
 * is still starting turns into a verdict.
 */
async function fakeDocker(dir: string, states: string[], logs = 'boom'): Promise<{ path: string; log: string }> {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  const log = join(dir, 'docker.log');
  const counter = join(dir, 'ps.count');
  const files: string[] = [];
  states.forEach((state, index) => {
    const file = join(dir, 'ps-' + index + '.json');
    files.push(file);
    return file;
  });
  for (let i = 0; i < states.length; i += 1) {
    await writeFile(files[i], states[i], 'utf8');
  }
  const script = [
    '#!/bin/sh',
    'if [ "$1" = info ]; then exit 0; fi',
    'echo "$@" >> ' + log,
    'case "$*" in',
    '  *" ps --format json"*)',
    '    n=$(cat ' + counter + ' 2>/dev/null || echo 0)',
    '    n=$((n+1))',
    '    echo $n > ' + counter,
    '    if [ "$n" -gt ' + states.length + ' ]; then n=' + states.length + '; fi',
    '    cat ' + dir + '/ps-$((n-1)).json',
    '    exit 0',
    '    ;;',
    '  *" logs "*)',
    '    printf "%s\n" ' + JSON.stringify(logs).replace(/"/g, "'") + '\n',
    '    exit 0',
    '    ;;',
    'esac',
    'echo "build output"',
    'exit 0',
  ].join('\n') + '\n';
  await writeFile(join(bin, 'docker'), script, { mode: 0o755 });
  return { path: bin, log };
}

async function detach(dir: string, bin: string, extra: string[] = []): Promise<Result> {
  const before = process.env.PATH;
  process.env.PATH = bin + ':' + (before ?? '');
  try {
    return await run(['run', dir, '--detach', '--scaffold', ...extra]);
  } finally {
    process.env.PATH = before;
  }
}

test('parseComposePs reads one object per line and a JSON array', () => {
  const lines = [
    JSON.stringify({ Service: 'web', State: 'running' }),
    JSON.stringify({ Service: 'coverage', State: 'exited', ExitCode: 1 }),
  ].join('\n');
  const parsed = parseComposePs(lines);
  assert.deepEqual(parsed.map((s) => s.service + ':' + s.state), ['web:running', 'coverage:exited']);
  assert.equal(brokenServices(parsed).length, 1);
  assert.equal(pendingServices(parsed).length, 0);

  const array = parseComposePs(JSON.stringify([{ Service: 'web', State: 'Created' }, { service: 'api', state: 'Starting' }]));
  assert.deepEqual(array.map((s) => s.state), ['created', 'starting']);
  assert.equal(pendingServices(array).length, 2, 'a container still being created is not a failure');
});

test('parseComposePs skips what is not a container', () => {
  assert.deepEqual(parseComposePs(''), []);
  assert.deepEqual(parseComposePs('NAME  IMAGE  STATUS\n'), [], 'a table from an old compose is not a row');
  assert.deepEqual(parseComposePs('{oops'), []);
  assert.deepEqual(parseComposePs('[broken array'), [], 'a malformed array is skipped, not thrown');
});

test('watchRun names an empty docker log instead of leaving the dead service silent', async () => {
  const lines: string[] = [];
  const fakeSpawn = ((_command: string, args: string[]) => {
    if (args.includes('ps')) return { status: 0, stdout: '{"Service":"api","State":"exited","ExitCode":3}\n' };
    return { status: 0, stdout: '' };
  }) as any;
  const result = await watchRun({
    files: { dir: '.', base: 'compose.yml', override: null },
    waitMs: 0,
    pollMs: 1,
    sleep: async () => {},
    spawn: fakeSpawn,
    write: (line) => lines.push(line),
  });
  assert.equal(result.known, true);
  assert.deepEqual(result.broken.map((item) => item.service), ['api']);
  assert.match(result.report.join('\n'), /service api is exited \(code 3\)/);
  assert.match(result.report.join('\n'), /docker kept no log for it/);
  assert.deepEqual(lines, result.report, 'every report line goes through write');
});

test('run --detach reports a service that died right after compose returned', async () => {
  const dir = await project();
  const rows = [
    JSON.stringify({ Service: 'web', State: 'running' }),
    JSON.stringify({ Service: 'coverage', State: 'exited', ExitCode: 1 }),
  ].join('\n');
  const fake = await fakeDocker(dir, [rows], 'migration 0002 (assignment) failed on service Assignment');
  const r = await detach(dir, fake.path);

  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /service coverage is exited \(code 1\)/);
  assert.match(r.err, /migration 0002 \(assignment\) failed/, 'the container\'s own last line is printed');
  assert.match(r.err, /arcod run --down/, 'the way out is named');
  assert.equal(r.out.includes('stop:'), false, 'no stop hint for a project that is not up');
  const calls = await readFile(fake.log, 'utf8');
  assert.match(calls, /ps --format json/, 'the state was asked for');
  assert.match(calls, /logs --tail \d+ coverage/, 'only the dead service is asked for its log');
});

test('run --detach --json keeps stdout one object when a service died', async () => {
  const dir = await project();
  const rows = JSON.stringify({ Service: 'web', State: 'exited', ExitCode: 137 });
  const fake = await fakeDocker(dir, [rows], 'killed');
  const r = await detach(dir, fake.path, ['--json']);

  assert.equal(r.code, 1, r.err);
  const report = JSON.parse(r.out);
  assert.equal(report.url, 'http://localhost:' + report.port, 'the started object is still the payload');
  assert.match(r.err, /service web is exited \(code 137\)/);
});

test('run --detach waits for a container that is still starting', async () => {
  const dir = await project();
  const first = JSON.stringify({ Service: 'web', State: 'created' });
  const second = [
    JSON.stringify({ Service: 'web', State: 'running' }),
    JSON.stringify({ Service: 'coverage', State: 'running' }),
  ].join('\n');
  const fake = await fakeDocker(dir, [first, second]);
  const r = await detach(dir, fake.path);

  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stop: arcod run .*--down/);
  const calls = await readFile(fake.log, 'utf8');
  assert.equal((calls.match(/ps --format json/g) ?? []).length, 2, 'the created state is looked at again');
});

test('run --detach keeps its old answer when compose cannot list containers', async () => {
  const dir = await project();
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  // compose v1/old plugin: `ps --format json` is a usage error, and a run
  // must not turn that into "the project failed".
  await writeFile(join(bin, 'docker'), '#!/bin/sh\nif [ "$1" = info ]; then exit 0; fi\ncase "$*" in *" ps --format json"*) exit 1;; esac\nexit 0\n', { mode: 0o755 });
  const r = await detach(dir, bin);

  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stop: arcod run .*--down/);
  assert.doesNotMatch(r.err, /not serving/);
});

test('run --detach watches the override it started beside the base file', async () => {
  const dir = await project();
  const onlyBase = JSON.stringify({ Service: 'web', State: 'running' });
  const merged = [
    JSON.stringify({ Service: 'web', State: 'running' }),
    JSON.stringify({ Service: 'mock', State: 'exited', ExitCode: 2 }),
  ].join('\n');
  const fake = await fakeDocker(dir, [onlyBase, merged], 'mock: upstream refused the connection');
  // The first run publishes the tree; the user then drops the override the
  // build is supposed to carry across the next one.
  const first = await detach(dir, fake.path);
  assert.equal(first.code, 0, first.err);
  await writeFile(
    join(dir, '.arcod', 'build', 'docker-compose.override.yml'),
    'services:\n  mock:\n    image: mockserver\n',
    'utf8',
  );
  const second = await detach(dir, fake.path);

  assert.equal(second.code, 1, second.out + second.err);
  assert.match(second.err, /service mock is exited \(code 2\)/, 'the override-only mock is judged too');
  assert.match(second.err, /upstream refused the connection/, 'its own log is the reason');
  const calls = await readFile(fake.log, 'utf8');
  const ps = calls.split('\n').filter((line) => line.includes(' ps --format json')).pop() ?? '';
  assert.match(ps, /-f \S+docker-compose\.yml -f \S+docker-compose\.override\.yml ps --format json/, 'both -f flags, base first');
  const logs = calls.split('\n').filter((line) => line.includes(' logs ')).pop() ?? '';
  assert.match(logs, /-f \S+docker-compose\.yml -f \S+docker-compose\.override\.yml logs .* mock$/, 'the log tail reads the same merged list');
});

test('a healthy mock in the override does not make --detach fail', async () => {
  const dir = await project();
  const first = JSON.stringify({ Service: 'web', State: 'running' });
  const healthy = [
    JSON.stringify({ Service: 'web', State: 'running' }),
    JSON.stringify({ Service: 'mock', State: 'running' }),
  ].join('\n');
  const fake = await fakeDocker(dir, [first, healthy]);
  assert.equal((await detach(dir, fake.path)).code, 0);
  await writeFile(
    join(dir, '.arcod', 'build', 'docker-compose.override.yml'),
    'services:\n  mock:\n    image: mockserver\n',
    'utf8',
  );
  const r = await detach(dir, fake.path);

  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /stop: arcod run .*--down/, 'the stop hint is still printed');
  assert.doesNotMatch(r.err, /not serving/);
});
