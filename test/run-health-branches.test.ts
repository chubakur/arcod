import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  brokenServices,
  parseComposePs,
  pendingServices,
  readServiceStates,
  serviceLogTail,
  watchRun,
} from '../src/run-health.ts';

// Direct unit coverage for the shapes docker (and an older compose plugin)
// can print: a malicious or sloppy row must not become a container, a failed
// spawn must not become a verdict, and the watch loop has to stop at waitMs.

const files = { dir: '.', base: 'compose.yml', override: null };

function stubSpawn(result: { status?: number | null; stdout?: string; error?: Error }) {
  return ((_command: string, _args: string[]) => result) as any;
}

test('rows with missing or non-string fields are dropped or normalised', () => {
  assert.deepEqual(parseComposePs('null'), []);
  assert.deepEqual(parseComposePs('42'), []);
  assert.deepEqual(parseComposePs('"web"'), []);
  assert.deepEqual(parseComposePs('{"Service":"","State":"running"}'), [], 'an unnamed container is not a service');
  assert.deepEqual(parseComposePs('{"Service":7,"State":"running"}'), []);
  assert.deepEqual(parseComposePs('{"service":"api"}'), [{ service: 'api', state: 'unknown' }]);
  assert.deepEqual(parseComposePs('{"Service":"web","State":5,"ExitCode":"1"}'), [
    { service: 'web', state: 'unknown' },
  ], 'a non-numeric exit code is not reported');
  assert.deepEqual(parseComposePs('{"Service":"web","State":"exited","ExitCode":0}'), [
    { service: 'web', state: 'exited', exitCode: 0 },
  ], 'exit code zero is a real fact');
  assert.deepEqual(parseComposePs('[{"Service":"web","State":"running"},null,3,{"Service":""}]'), [
    { service: 'web', state: 'running' },
  ], 'non-objects in the array are skipped');
});

test('blank lines and CRLF between rows are ignored', () => {
  const text = '\n{"Service":"web","State":"running"}\r\n   \r\n{"Service":"api","State":"exited"}\n';
  assert.deepEqual(parseComposePs(text).map((s) => s.service + ':' + s.state), ['web:running', 'api:exited']);
});

test('broken and pending sets name every non-serving and settling state', () => {
  const states = (list: string[]) => list.map((state) => ({ service: 's-' + state, state }));
  const broken = brokenServices(states(['exited', 'dead', 'restarting', 'removing', 'paused', 'running', 'created']));
  assert.deepEqual(broken.map((s) => s.state), ['exited', 'dead', 'restarting', 'removing', 'paused']);
  const pending = pendingServices(states(['created', 'starting', 'running', 'exited']));
  assert.deepEqual(pending.map((s) => s.state), ['created', 'starting']);
});

test('readServiceStates answers null when docker cannot start or exits non-zero', () => {
  assert.equal(readServiceStates(files, stubSpawn({ error: new Error('ENOENT') })), null);
  assert.equal(readServiceStates(files, stubSpawn({ status: 1, stdout: '' })), null);
  assert.deepEqual(readServiceStates(files, stubSpawn({ status: 0 })), [], 'missing stdout is an empty list');
  assert.deepEqual(
    readServiceStates(files, stubSpawn({ status: 0, stdout: '{"Service":"web","State":"running"}\n' })),
    [{ service: 'web', state: 'running' }],
  );
});

test('serviceLogTail strips trailing whitespace, honours lines, and survives a spawn error', () => {
  assert.equal(serviceLogTail(files, 'web', stubSpawn({ error: new Error('ENOENT') })), '');
  assert.equal(serviceLogTail(files, 'web', stubSpawn({ status: 0, stdout: 'boom\n\n  \n' })), 'boom');
  assert.equal(serviceLogTail(files, 'web', stubSpawn({ status: 0 })), '');
  const seen: string[][] = [];
  const spy = ((_command: string, args: string[]) => {
    seen.push(args);
    return { status: 0, stdout: 'one\r\ntwo ' };
  }) as any;
  assert.equal(serviceLogTail(files, 'web', spy, 5), 'one\r\ntwo');
  assert.ok(seen[0].includes('logs') && seen[0].includes('--tail') && seen[0].includes('5') && seen[0].at(-1) === 'web');
});

test('watchRun stops waiting when docker goes away mid-poll', async () => {
  let calls = 0;
  const spawn = ((_command: string, args: string[]) => {
    if (!args.includes('ps')) return { status: 0, stdout: '' };
    calls += 1;
    return calls === 1
      ? { status: 0, stdout: '{"Service":"web","State":"starting"}\n' }
      : { status: 1, stdout: '' };
  }) as any;
  const result = await watchRun({
    files,
    waitMs: 1000,
    pollMs: 1,
    sleep: async () => {},
    spawn,
    write: () => {},
  });
  assert.equal(result.known, true);
  assert.deepEqual(result.broken, [], 'a lost ps answer is not a failure');
  assert.deepEqual(result.report, []);
  assert.equal(calls, 2, 'it stopped polling after docker stopped answering');
});

test('watchRun returns an empty healthy verdict after waitMs even if a container never settles', async () => {
  let sleeps = 0;
  const result = await watchRun({
    files,
    waitMs: 6,
    pollMs: 1,
    sleep: () => {
      sleeps += 1;
      return new Promise<void>((resolve) => setTimeout(resolve, 2));
    },
    spawn: stubSpawn({ status: 0, stdout: '{"Service":"web","State":"created"}\n' }),
    write: () => {},
  });
  assert.ok(sleeps >= 1, 'it polled at least once');
  assert.equal(result.known, true);
  assert.deepEqual(result.broken, []);
});

test('watchRun reports a dead service without an exit code and keeps every log line', async () => {
  const lines: string[] = [];
  const spawn = ((_command: string, args: string[]) => {
    if (args.includes('ps')) return { status: 0, stdout: '{"Service":"api","State":"dead"}\n' };
    return { status: 0, stdout: 'first\r\nsecond\n' };
  }) as any;
  const result = await watchRun({
    files,
    waitMs: 0,
    pollMs: 1,
    sleep: async () => {},
    spawn,
    logLines: 5,
    write: (line) => lines.push(line),
  });
  assert.deepEqual(result.broken, [{ service: 'api', state: 'dead' }]);
  assert.equal(result.report[0], 'arcod run: service api is dead — it is not serving');
  assert.deepEqual(result.report.slice(1, 3), ['  | first', '  | second']);
  assert.match(result.report[3], /not up/);
  assert.deepEqual(lines, result.report);
});
