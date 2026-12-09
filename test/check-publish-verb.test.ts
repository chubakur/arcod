// B281: in Node `io.publish` is the live websocket stream and
// `io.queuePublish` is the queue. Publishing a queue topic with the live verb
// loses the message silently: the job never starts and nothing reaches the
// dead letter. The spec names the consumer (`on: events.topic`) and the live
// effect (`live.publish`), so check can compare the verb with the side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const spec = (effects: string) => [
  'module pubs @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  'use capability arcod.std.stream @1',
  '',
  'type Claim = { id: string }',
  '',
  'service Api : http {',
  '  uses store: kv',
  '  uses events: queue',
  '  uses live: stream',
  '',
  '  effects {',
  '    allow store.get, events.publish, live.publish',
  '  }',
  '',
  '  contract {',
  '    public op submit(id: string) -> Claim {',
  '      route: "POST /v1/claim"',
  '      effects: ' + effects,
  '    }',
  '',
  '    job deliver(id: string) {',
  '      on: events.claim_requested',
  '      retry: 1',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis()',
  '  bind events -> redis()',
  '  bind live -> websocket',
  '}',
].join(String.fromCharCode(10));

function warnings(body: string, effects = 'events.publish'): Array<{ code: string; message: string; hint?: string }> {
  const diags = check(parse(spec(effects), 'main.arc'), { impl: { submit: body } });
  return diags.filter((d) => d.code === 'W056');
}

test('a queue topic published with io.publish is W056, with the queue verb in the hint', () => {
  const found = warnings('export async function submit(input, io) {\n  await io.publish("claim_requested", { id: input.id });\n  return { result: { id: input.id } };\n}');
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!.message, /io\.publish\("claim_requested"\) reaches the live stream/);
  assert.match(found[0]!.message, /on: events\.claim_requested/);
  assert.match(found[0]!.hint ?? '', /io\.queuePublish/);
});

test('io.queuePublish on the consumed topic is the correct verb, no warning', () => {
  const found = warnings('export async function submit(input, io) {\n  await io.queuePublish("claim_requested", { id: input.id });\n  return { result: { id: input.id } };\n}');
  assert.deepEqual(found, []);
});

test('a live topic sent with io.queuePublish is W056 when the effects declare live.publish', () => {
  const found = warnings('export async function submit(input, io) {\n  await io.queuePublish("room:1", { id: input.id });\n  return { result: { id: input.id } };\n}', 'live.publish');
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!.message, /io\.queuePublish\("room:1"\) sends to the queue/);
  assert.match(found[0]!.hint ?? '', /io\.publish\(topic, message\)/);
});

test('a computed topic is not guessed', () => {
  const found = warnings('export async function submit(input, io) {\n  await io.publish("claim:" + input.id, { id: input.id });\n  return { result: { id: input.id } };\n}');
  assert.deepEqual(found, []);
});
