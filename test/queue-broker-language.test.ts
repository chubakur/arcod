// The RabbitMQ and Kafka queue drivers exist only in the Node kit. A Go or
// Python queue client speaks the Redis list protocol, so a queue alias bound to
// rabbitmq or kafka used to pass check and then lose every message at runtime.
// A160 names the bind before a build writes a service that cannot reach it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const service = (language: string, provider: string, extra = '') => [
  'module shop @0.1.0 {}',
  'use capability arcod.std.queue @1',
  'service Api : http {',
  '  language: ' + language,
  '  uses jobs: queue',
  '  contract { public op hit(id: string) -> string { route: "POST /v1/hit" } }',
  '}',
  'environment dev {',
  '  bind jobs -> ' + provider,
  '}',
  extra,
].join(String.fromCharCode(10));

const a160 = (source: string) => check(parse(source, 'queue.arc')).filter((item) => item.code === 'A160');

test('A160: a python queue alias bound to rabbitmq is refused', () => {
  const diags = a160(service('python', 'rabbitmq'));
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.jobs');
  assert.equal(diags[0]?.message,
    'service Api is language: python, but the python queue client speaks Redis; rabbitmq in dev cannot deliver its jobs or publishes');
  assert.match(diags[0]?.hint ?? '', /bind jobs -> redis\(\)/);
  assert.match(diags[0]?.hint ?? '', /docs\/parity-matrix\.md/);
});

test('A160: a go queue alias bound to kafka is refused', () => {
  const diags = a160(service('go', 'kafka'));
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]?.message ?? '', /service Api is language: go, but the go queue client speaks Redis; kafka in dev/);
});

test('A160: redis stays the queue driver for go and python', () => {
  for (const language of ['go', 'python']) {
    const diags = a160(service(language, 'redis()'));
    assert.deepEqual(diags, [], language + ' carries a redis queue');
  }
});

test('A160: the node kit keeps its rabbitmq and kafka queue drivers', () => {
  for (const provider of ['rabbitmq', 'kafka']) {
    const diags = a160(service('node', provider));
    assert.deepEqual(diags, [], 'node carries ' + provider);
  }
});

test('A160: a bad binding in a second environment is named with that environment', () => {
  const source = service('python', 'redis()', 'environment prod { bind jobs -> kafka }');
  const diags = a160(source);
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.match(diags[0]?.message ?? '', /kafka in prod/);
});
