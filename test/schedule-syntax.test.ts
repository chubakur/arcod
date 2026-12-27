// B271 slice 1: a job owns a schedule (`every: 30s` or `cron: "..."`) in
// the model; the check refuses a bad interval before any runtime timer exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { formatSource } from '../src/fmt.ts';

function moduleWith(jobBody: string): string {
  return [
    'module sched @0.1.0 {}',
    '',
    'service Tick : http {',
    '  contract {',
    '    public op ping() -> { ok: bool } {',
    '      route: "GET /v1/ping"',
    '    }',
    '',
    '    job tick() {',
    jobBody,
    '    }',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
}

const codes = (body: string) => check(parse(moduleWith(body), 'sched.arc')).map((item) => item.code);

test('job every parses as a duration clause and formats back', () => {
  const mod = parse(moduleWith('      every: 30s'), 'sched.arc');
  const job = mod.services[0]!.contract.find((item) => item.name === 'tick')!;
  const every = job.clauses.find((clause) => clause.kind === 'every');
  assert.deepEqual(every && every.kind === 'every' ? [every.value, every.unit] : null, [30, 's']);
  const text = formatSource(moduleWith('      every: 30s'), 'sched.arc');
  assert.match(text, /every: 30s/);
  assert.equal(codes('      every: 30s').includes('A146'), false);
  assert.equal(codes('      every: 30s').includes('W017'), false, 'a scheduled job runs, not warned as dead');
});

test('job cron parses as five fields and formats back quoted', () => {
  const mod = parse(moduleWith('      cron: "0 3 * * 1-5"'), 'sched.arc');
  const job = mod.services[0]!.contract.find((item) => item.name === 'tick')!;
  const cron = job.clauses.find((clause) => clause.kind === 'cron');
  assert.equal(cron && cron.kind === 'cron' ? cron.value : null, '0 3 * * 1-5');
  assert.match(formatSource(moduleWith('      cron: "0 3 * * 1-5"'), 'sched.arc'), /cron: "0 3 \* \* 1-5"/);
  assert.equal(codes('      cron: "0 3 * * 1-5"').includes('A146'), false);
});

test('A146 refuses a zero or unknown-unit interval and a malformed cron', () => {
  assert.ok(codes('      every: 0s').includes('A146'));
  assert.ok(codes('      every: 5w').includes('A146'));
  for (const expr of ['60 * * * *', '* * *', '* 24 * * *', '* * * 13 *', '*/0 * * * *', '5-1 * * * *']) {
    assert.ok(codes('      cron: ' + JSON.stringify(expr)).includes('A146'), expr);
  }
});

test('A146 names the offending cron field: empty item, bad step, bad range', () => {
  const messages = (body: string) => check(parse(moduleWith(body), 'sched.arc'))
    .filter((item) => item.code === 'A146')
    .map((item) => item.message);
  assert.deepEqual(messages('      cron: "1,,2 * * * *"'), ['cron: minute has an empty item']);
  assert.deepEqual(messages('      cron: ",1 * * * *"'), ['cron: minute has an empty item']);
  assert.deepEqual(messages('      cron: "*/x * * * *"'), ['cron: minute step must be a positive integer']);
  assert.deepEqual(messages('      cron: "a * * * *"'), ['cron: minute has a bad field "a"']);
  assert.deepEqual(messages('      cron: "1-2-3 * * * *"'), ['cron: minute has a bad field "1-2-3"']);
  assert.deepEqual(messages('      cron: "* 0-24 * * *"'), ['cron: hour is out of range 0-23']);
});

test('A146 accepts a stepped star, a list with star and weekday 7', () => {
  for (const expr of ['*/5 * * * *', '1,2 * * * *', '*,5 * * * *', '7 * * * *']) {
    assert.equal(codes('      cron: ' + JSON.stringify(expr)).includes('A146'), false, expr);
  }
});

test('node, python and go allow a schedule', () => {
  for (const language of ['python', 'go']) {
    const base = moduleWith('      every: 30s').replace('service Tick : http {', 'service Tick : http {\n  language: ' + language);
    assert.equal(check(parse(base, 'sched.arc')).some((item) => item.code === 'A146'), false, language);
  }
});

test('A146 refuses two schedules on one job and a schedule on an operation', () => {
  assert.ok(codes('      every: 30s\n      cron: "0 3 * * *"').includes('A146'));
  const spec = [
    'module sched @0.1.0 {}',
    '',
    'service Tick : http {',
    '  contract {',
    '    public op ping() -> { ok: bool } {',
    '      route: "GET /v1/ping"',
    '      every: 30s',
    '    }',
    '  }',
    '}',
    '',
  ].join(String.fromCharCode(10));
  assert.throws(() => parse(spec, 'sched.arc'), /every.*belongs on a job/);
});
