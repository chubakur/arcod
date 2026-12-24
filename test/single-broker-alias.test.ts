// Every kit opens one queue driver and one stream pub/sub client per service
// (AMQP_URL/KAFKA_BROKERS/QUEUE_REDIS_URL, STREAM_REDIS_URL) and puts topics
// and channels on the wire by bare name. A second queue or stream alias used
// to pass check while its bind and provider env were ignored and both
// aliases shared the first broker. A157 and A158 name the second alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const twoQueue = [
  'module shop @0.1.0 {}',
  'use capability arcod.std.queue @1',
  'service Api : http {',
  '  uses jobs: queue',
  '  uses audit: queue',
  '  contract { public op hit(id: string) -> string { route: "POST /v1/hit" } }',
  '}',
  'environment dev {',
  '  bind jobs -> rabbitmq',
  '  bind audit -> kafka',
  '}',
].join(String.fromCharCode(10));

const twoStream = [
  'module shop @0.1.0 {}',
  'use capability arcod.std.stream @1',
  'service Api : http {',
  '  uses live: stream',
  '  uses admin: stream',
  '  contract { public op watch(id: string) -> string { route: "GET /v1/watch/:id" } }',
  '}',
  'environment dev {',
  '  bind live -> websocket',
  '  bind admin -> websocket',
  '}',
].join(String.fromCharCode(10));

test('A157: a second queue alias is refused and names both stores', () => {
  const diags = check(parse(twoQueue, 'queue.arc'), {}).filter((item) => item.code === 'A157');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.audit');
  assert.equal(diags[0]?.message, 'service Api declares 2 queue stores (jobs, audit): the runtime opens one queue client per service, so audit would share jobs');
  assert.match(diags[0]?.hint ?? '', /keep one queue alias/);
});

test('A158: a second stream alias is refused and names both stores', () => {
  const diags = check(parse(twoStream, 'stream.arc'), {}).filter((item) => item.code === 'A158');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.admin');
  assert.equal(diags[0]?.message, 'service Api declares 2 stream stores (live, admin): the runtime opens one stream broker per service, so admin would share live');
  assert.match(diags[0]?.hint ?? '', /keep one stream alias/);
});

test('a single queue and a single stream alias stay valid', () => {
  const source = twoQueue
    .replace('  uses audit: queue', '')
    .replace('  bind audit -> kafka', '');
  const queueDiags = check(parse(source, 'queue.arc'), {}).filter((item) => item.code === 'A157');
  assert.deepEqual(queueDiags, []);
  const streamSource = twoStream
    .replace('  uses admin: stream', '')
    .replace('  bind admin -> websocket', '');
  const streamDiags = check(parse(streamSource, 'stream.arc'), {}).filter((item) => item.code === 'A158');
  assert.deepEqual(streamDiags, []);
});

test('one queue alias and one stream alias beside each other stay valid', () => {
  const source = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.queue @1',
    'use capability arcod.std.stream @1',
    'service Api : http {',
    '  uses jobs: queue',
    '  uses live: stream',
    '  contract { public op hit(id: string) -> string { route: "POST /v1/hit" } }',
    '}',
    'environment dev {',
    '  bind jobs -> redis()',
    '  bind live -> websocket',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'both.arc'), {}).filter((item) => item.code === 'A157' || item.code === 'A158');
  assert.deepEqual(diags, []);
});

test('A159: a second blob or vector alias is refused and names both', () => {
  const blobSource = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.blob @1',
    'use capability arcod.std.vector @1',
    'service Api : http {',
    '  uses files: blob',
    '  uses archive: blob',
    '  uses vectors: vector',
    '  uses related: vector',
    '  contract { public op hit(id: string) -> string { route: "POST /v1/hit" } }',
    '}',
    'environment dev {',
    '  bind files -> s3()',
    '  bind archive -> s3()',
    '  bind vectors -> pgvector()',
    '  bind related -> pgvector()',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(blobSource, 'stores.arc'), {}).filter((item) => item.code === 'A159');
  assert.equal(diags.length, 2, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.archive');
  assert.match(diags[0]?.message ?? '', /declares 2 blob stores \(files, archive\): the runtime opens one blob client per service \(S3_ENDPOINT\/S3_BUCKET\), so archive would share files/);
  assert.equal(diags[1]?.path, 'services.Api.uses.related');
  assert.match(diags[1]?.message ?? '', /declares 2 vector stores \(vectors, related\): the runtime opens one vector client per service \(VECTOR_URL\), so related would share vectors/);
});

test('A159: single blob and vector aliases stay valid', () => {
  const source = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.blob @1',
    'use capability arcod.std.vector @1',
    'service Api : http {',
    '  uses files: blob',
    '  uses vectors: vector',
    '  contract { public op hit(id: string) -> string { route: "POST /v1/hit" } }',
    '}',
    'environment dev {',
    '  bind files -> s3()',
    '  bind vectors -> pgvector()',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'stores.arc'), {}).filter((item) => item.code === 'A159');
  assert.deepEqual(diags, []);
});

test('A159: a second llm alias is refused', () => {
  const source = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.llm @1',
    'service Api : http {',
    '  uses cheap: llm',
    '  uses smart: llm',
    '  contract { public op ask(id: string) -> string { route: "POST /v1/ask" } }',
    '}',
    'environment dev {',
    '  bind cheap -> ollama(model: "small")',
    '  bind smart -> openai(model: "large")',
    '}',
  ].join(String.fromCharCode(10));
  const diags = check(parse(source, 'llm.arc'), {}).filter((item) => item.code === 'A159');
  assert.equal(diags.length, 1, JSON.stringify(diags));
  assert.equal(diags[0]?.path, 'services.Api.uses.smart');
  assert.match(diags[0]?.message ?? '', /the runtime opens one llm client per service \(LLM_BASE_URL\/LLM_MODEL\), so smart would share cheap/);
});
