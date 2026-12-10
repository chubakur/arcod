// B296 (issue #140): a topic has no type. consumerInput hands the body only the
// names the job declares, so a key the publisher adds is dropped and the message
// is still acked — the job ran, the field is gone, nothing failed. A literal
// io.queuePublish('<topic>', { ... }) and the job's parameter list are both in
// the model's hand at check time, so the disagreement is checkable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { QUEUE_SOURCE, consumerSource } from '../src/emit/queue.ts';
import { goMain } from '../src/emit/go.ts';
import { pythonMain } from '../src/emit/python.ts';

const spec = [
  'module pubs @0.1.0 {}',
  '',
  'use capability arcod.std.queue @1',
  '',
  'service Api : http {',
  '  uses events: queue',
  '',
  '  effects {',
  '    allow events.publish',
  '  }',
  '',
  '  contract {',
  '    public op submit(seq: int) -> { ok: bool } {',
  '      route: "POST /v1/ping"',
  '      effects: events.publish',
  '    }',
  '',
  '    job ping(seq: int) -> { ok: bool } {',
  '      on: events.ping',
  '      retry: 1',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind events -> redis()',
  '}',
].join(String.fromCharCode(10));

function shape(body: string): Array<{ code: string; message: string; hint?: string }> {
  return check(parse(spec, 'main.arc'), { impl: { submit: body } }).filter((diag) => diag.code === 'W057');
}

function body(call: string): string {
  return [
    'export async function submit(input, io) {',
    '  await ' + call + ';',
    '  return { result: { ok: true } };',
    '}',
  ].join(String.fromCharCode(10));
}

// The runtime half of B296: a key the job never declared is dropped by
// consumerInput. The message is processed anyway, so one line names the keys --
// the job's owner needs to know the publisher and the job disagree -- and the
// values stay out of the log, as every other queue line keeps them out.
function loadConsumerInput() {
  const lines: string[] = [];
  const consoleStub = {
    warn: (message: string) => lines.push(message),
    error: (message: string) => lines.push(message),
    log: () => {},
  };
  // consumerInput is emitted with the consumer wiring, not with the driver, so
  // the evaluated source is the driver plus a one-job consumer table.
  const source = 'function h(payload, io) { return null; }\n'
    + QUEUE_SOURCE + consumerSource([{ topic: 'ping', handler: 'h', params: ['seq'], retry: 1 }]);
  const factory = new Function('process', 'net', 'Buffer', 'setTimeout', 'clearTimeout', 'console',
    source + '\nreturn { consumerInput };');
  const mod = factory({ env: {} }, {}, Buffer, setTimeout, clearTimeout, consoleStub) as {
    consumerInput: (spec: unknown, payload: unknown) => Record<string, unknown>;
  };
  return { consumerInput: mod.consumerInput, lines };
}

test('the runtime logs the extra keys of a one-parameter payload, never the values', () => {
  const { consumerInput, lines } = loadConsumerInput();
  const got = consumerInput({ topic: 'ping', params: ['seq'] }, { seq: 4, messageId: 'secret-id' });
  assert.deepEqual(got, { seq: 4 }, 'the declared parameter still reaches the body');
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0]!, /queue ping: payload carries messageId beyond the declared parameters/);
  assert.ok(!lines[0]!.includes('secret-id'), 'a value must never be printed');
});

test('the runtime logs extra keys for a several-parameter job too, and is quiet on a match', () => {
  const { consumerInput, lines } = loadConsumerInput();
  consumerInput({ topic: 'orders', params: ['seq', 'day'] }, { seq: 1, day: 'd', extra: true });
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0]!, /payload carries extra beyond the declared parameters/);
  consumerInput({ topic: 'orders', params: ['seq', 'day'] }, { seq: 1, day: 'd' });
  assert.equal(lines.length, 1, 'a matching payload says nothing');
});

test('a literal payload with a key the job does not declare is W057, naming both sides', () => {
  const found = shape(body('io.queuePublish("ping", { seq: input.seq, messageId: "m1" })'));
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!.message, /the payload carries "messageId" beyond the declared parameters/);
  assert.match(found[0]!.message, /job on events\.ping/);
  assert.match(found[0]!.message, /consumer reads only its parameters and acks the message/);
  assert.match(found[0]!.hint ?? '', /send exactly seq/);
});

test('a literal payload that omits a declared parameter is W057 too', () => {
  const found = shape(body('io.queuePublish("ping", { other: 1 })'));
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!.message, /job ping declares "seq" that the payload does not carry/);
});

test('a literal that names exactly the declared parameters is silent, shorthand included', () => {
  assert.deepEqual(shape(body('io.queuePublish("ping", { seq: input.seq })')), []);
  assert.deepEqual(shape(body('io.queuePublish("ping", { seq })')), []);
});

test('a payload variable or a spread says nothing: the shape is not in the literal', () => {
  assert.deepEqual(shape(body('io.queuePublish("ping", payload)')), []);
  assert.deepEqual(shape(body('io.queuePublish("ping", { ...input, seq: input.seq })')), []);
});

// B300: the check only sees a literal in this module. A publisher outside it,
// or a service built before W057, still loses the field, so the Go and Python
// consumers print the same one line the Node consumer does. The live broker
// case is in queue-message-id.test.ts; this pins the shape of the emitted code.
test('the emitted Go and Python consumers name the extra keys as Node does', () => {
  const mod = parse(spec, 'main.arc');
  const svc = mod.services[0]!;
  const go = goMain(mod, svc);
  assert.match(go, /func warnExtraKeys\(topic string, params \[\]string, payload any\)/);
  assert.match(go, /warnExtraKeys\(topic, \[\]string\{"seq"\}, envelope\.Payload\)/);
  assert.match(go, /sort\.Strings\(extra\)/, 'map order is not a log order');
  assert.match(go, /log\.Printf\("queue %s: payload carries %s[^"]*", topic, strings\.Join\(extra, ", "\)\)/, 'the line prints the names and nothing else');

  const py = pythonMain(mod, svc);
  assert.match(py, /def warn_extra_keys\(topic, params, payload\):/);
  assert.match(py, /warn_extra_keys\(topic, params, payload\)/);
  assert.match(py, /file=sys\.stderr\)/, 'one line on stderr, as every queue line');
  assert.match(py, /print\("arcod: queue " \+ topic[^\n]*\.join\(extra\)[^\n]*file=sys\.stderr\)/, 'the line prints the joined names');

  // An operator greps one sentence across three runtimes: the tail must match
  // the Node template word for word, whatever each language puts in front.
  const tail = 'beyond the declared parameters; the job does not receive them';
  assert.ok(consumerSource([{ topic: 'ping', handler: 'h', params: ['seq'], retry: 1 }]).includes(tail), 'Node says the sentence');
  assert.ok(go.includes(tail), 'Go says the same sentence');
  assert.ok(py.includes(tail), 'Python says the same sentence');
});

test('an unknown topic is left to the verb check, and a nested object key is not a top-level key', () => {
  assert.deepEqual(shape(body('io.queuePublish("other", { seq: input.seq })')), []);
  const nested = shape(body('io.queuePublish("ping", { seq: input.seq, meta: { messageId: 1 } })'));
  assert.equal(nested.length, 1, JSON.stringify(nested));
  assert.match(nested[0]!.message, /"meta"/);
});
