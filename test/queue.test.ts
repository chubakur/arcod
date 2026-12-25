import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QUEUE_SOURCE, consumerSource } from '../src/emit/queue.ts';

// The queue driver is emitted as source into the generated service; evaluating
// that source against a fake socket is the only place it runs in this repo.
function loadQueue(replies: string[]) {
  const sent: string[] = [];
  const net = {
    createConnection(_options: unknown, connected: () => void) {
      const handlers: Record<string, (chunk?: Buffer) => void> = {};
      const socket = {
        destroyed: false,
        on(event: string, handler: (chunk?: Buffer) => void) { handlers[event] = handler; },
        write(text: string) {
          sent.push(text);
          const reply = replies.shift();
          setTimeout(() => { if (reply != null) handlers.data?.(Buffer.from(reply)); }, 0);
        },
        destroy() { socket.destroyed = true; },
      };
      setTimeout(() => connected(), 0);
      return socket;
    },
  };
  const process = { env: { QUEUE_REDIS_URL: 'redis://kv:6379' } };
  const factory = new Function('process', 'net', 'Buffer', 'setTimeout', 'clearTimeout',
    QUEUE_SOURCE + '\nreturn { queueDriver };');
  return { ...(factory(process, net, Buffer, setTimeout, clearTimeout) as { queueDriver: { dead(topic: string): Promise<string[]> } }), sent };
}

function consumerInputOf(params: string[]) {
  const src = consumerSource([{ topic: 'checkout', handler: 'mark', params, retry: 2 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'mark',
    src + '\nreturn { consumerInput };');
  const loaded = factory({}, () => ({}), setTimeout, () => ({})) as {
    consumerInput: (spec: { params: string[] }, payload: unknown) => Record<string, unknown>;
  };
  return (payload: unknown) => loaded.consumerInput({ params }, payload);
}

test('dead() reads the LRANGE array instead of throwing on *', async () => {
  const queue = loadQueue([':2\r\n', '*2\r\n$1\r\na\r\n$1\r\nb\r\n']);
  assert.deepEqual(await queue.queueDriver.dead('deliveries'), ['a', 'b']);
  assert.match(queue.sent[1], /^\*4\r\n\$6\r\nLRANGE/);
});

test('an empty dead letter queue answers *0', async () => {
  const queue = loadQueue([':0\r\n']);
  assert.deepEqual(await queue.queueDriver.dead('deliveries'), []);
  assert.equal(queue.sent.length, 1, 'no LRANGE on an empty list');
});

test('a nested array is parsed recursively', async () => {
  const queue = loadQueue([':1\r\n', '*1\r\n*2\r\n$1\r\na\r\n$1\r\nb\r\n']);
  assert.deepEqual(await queue.queueDriver.dead('deliveries'), ['a,b']);
});

test('a single job parameter takes its field out of an object payload', () => {
  const input = consumerInputOf(['label']);
  assert.deepEqual(input({ label: 'one-time' }), { label: 'one-time' });
  assert.deepEqual(input({ label: 'x', extra: true }), { label: 'x' });
});

test('a job parameter named toString is null when the payload omits it', () => {
  // The in operator answers true for toString on any plain object, so the
  // absent parameter used to arrive as the inherited function.
  const input = consumerInputOf(['toString', 'id']);
  assert.deepEqual(input({ id: 'x' }), { toString: null, id: 'x' });
  assert.deepEqual(input({ toString: 'sent', id: 'x' }), { toString: 'sent', id: 'x' });
});

test('a scalar and an object without the key stay whole', () => {
  const input = consumerInputOf(['label']);
  assert.deepEqual(input('one-time'), { label: 'one-time' });
  assert.deepEqual(input(42), { label: 42 });
  assert.deepEqual(input({ other: 1 }), { label: { other: 1 } });
  assert.deepEqual(input(null), { label: null });
});

test('two parameters still spread the payload by name', () => {
  const input = consumerInputOf(['label', 'count']);
  assert.deepEqual(input({ label: 'x', count: 2 }), { label: 'x', count: 2 });
  assert.deepEqual(input({ label: 'x' }), { label: 'x', count: null });
});

// The consumer loop acks a message when the body returns. A job that declares
// `-> Type` promises a result: a body that looked up an id, got null and fell
// through must retry, not ack. A bare job has no result to promise, so
// `return;` after its effects is success (B114).
function consumerRun(params: string[], retry: number, fn: (input: unknown) => Promise<unknown>, declaresResult = false) {
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params, retry, declaresResult }]);
  const calls: Array<[string, string]> = [];
  let delivered = false;
  const queueDriver = {
    async receive() {
      if (delivered) return null;
      delivered = true;
      return JSON.stringify({ payload: { reportId: 'missing' }, attempts: 0 });
    },
    async requeue(_topic: string, raw: string) { calls.push(['requeue', raw]); },
    async toDead(_topic: string, raw: string) { calls.push(['dead', raw]); },
  };
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params, retry, declaresResult });
  return { calls, run, stop: loaded.stop };
}

async function settle(job: { run: Promise<void>; stop: () => void }) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  job.stop();
  await job.run;
}

// A requeued attempt now backs off (250ms for the first retry), so a test that
// waits for the second outcome cannot use a fixed 30ms window.
async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + 'ms');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('retry backoff is 250ms doubling to a 30s cap', () => {
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: [], retry: 3 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process',
    src + '\nreturn { retryDelayMs };');
  const loaded = factory({}, () => ({}), setTimeout, 1, null) as { retryDelayMs: (attempts: number) => number };
  assert.deepEqual([1, 2, 3, 4, 9].map(loaded.retryDelayMs), [250, 500, 1000, 2000, 30000]);
});

test('a bare job that returns nothing is acked, not dead-lettered', async () => {
  const job = consumerRun(['reportId'], 0, async () => undefined);
  await settle(job);
  assert.deepEqual(job.calls, [], 'finishing is the success signal when no result is declared');
});

test('a job that declares a result and returns nothing goes to dead letter', async () => {
  const job = consumerRun(['reportId'], 0, async () => null, true);
  await settle(job);
  assert.equal(job.calls.length, 1);
  assert.equal(job.calls[0][0], 'dead');
  const dead = JSON.parse(job.calls[0][1]);
  assert.equal(dead.payload.reportId, 'missing');
  assert.match(dead.lastError, /no result for its input/);
});

test('a job that returns an error is retried and not acked', async () => {
  const job = consumerRun(['reportId'], 0, async () => ({ error: 'NotFound' }));
  await settle(job);
  assert.equal(job.calls.length, 1);
  assert.equal(job.calls[0][0], 'dead');
  assert.match(JSON.parse(job.calls[0][1]).lastError, /returned error: NotFound/);
});

test('a job with a result is acked', async () => {
  const job = consumerRun(['reportId'], 0, async () => ({ result: true }));
  await settle(job);
  assert.deepEqual(job.calls, []);
});


// A job used to vanish into the dead-letter key without a word in the service
// log. The operator now gets one line per requeue and per dead letter, and the
// payload stays out of it.
test('a failing consumer logs the requeue and the dead letter without payload', async () => {
  const calls: Array<[string, string]> = [];
  const log: Array<[string, string]> = [];
  const fakeConsole = {
    warn: (line: string) => log.push(['warn', line]),
    error: (line: string) => log.push(['error', line]),
  };
  let queue: string[] = [JSON.stringify({ payload: { reportId: 'secret-value-123' }, attempts: 0 })];
  const queueDriver = {
    async receive() {
      return queue.length > 0 ? queue.shift()! : null;
    },
    async requeue(_topic: string, raw: string) {
      calls.push(['requeue', raw]);
      queue.push(raw);
    },
    async toDead(_topic: string, raw: string) {
      calls.push(['dead', raw]);
    },
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async () => { throw new Error('downstream is down'); };
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, fakeConsole) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  await waitFor(() => calls.length === 2, 3000);
  loaded.stop();
  await run;
  assert.deepEqual(calls.map((call) => call[0]), ['requeue', 'dead']);
  assert.deepEqual(log.map((entry) => entry[0]), ['warn', 'error']);
  for (const [, line] of log) {
    assert.match(line, /jobs/);
    assert.match(line, /2/);
    assert.match(line, /downstream is down/);
  }
  assert.doesNotMatch(log.map((entry) => entry[1]).join(' '), /secret-value-123/);
});

// A broker restart fails the LPOP in flight. That rejection used to end the
// consumer loop for good: HTTP kept answering while no job was consumed.
test('a failing receive keeps the consumer alive and logs the outage once', async () => {
  const log: Array<[string, string]> = [];
  const fakeConsole = {
    warn: (line: string) => log.push(['warn', line]),
    error: (line: string) => log.push(['error', line]),
  };
  let calls = 0;
  const queueDriver = {
    async receive() {
      calls += 1;
      if (calls <= 2) throw new Error('socket hang up');
      return null;
    },
    async requeue() {},
    async toDead() {},
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async () => ({ result: true });
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, fakeConsole) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  loaded.stop();
  await run;
  // Two failed polls, then the loop goes on polling instead of ending.
  assert.ok(calls >= 3, 'consumer stopped after a failed receive');
  assert.deepEqual(log.map((entry) => entry[0]), ['error', 'warn']);
  assert.match(log[0][1], /jobs/);
  assert.match(log[0][1], /socket hang up/);
  assert.match(log[1][1], /recovered after 2 failed attempt/);
});

// The broker can die between the failed attempt and the requeue. That throw
// used to end the consumer loop too.
test('a failing requeue does not end the consumer', async () => {
  const log: Array<[string, string]> = [];
  const fakeConsole = {
    warn: (line: string) => log.push(['warn', line]),
    error: (line: string) => log.push(['error', line]),
  };
  let calls = 0;
  const queueDriver = {
    async receive() {
      calls += 1;
      if (calls > 1) return null;
      return JSON.stringify({ payload: { reportId: 'x' }, attempts: 0 });
    },
    async requeue() { throw new Error('broker down'); },
    async toDead() {},
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async () => { throw new Error('work failed'); };
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, fakeConsole) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  // The attempt backs off 250ms before it even tries the requeue; the point of
  // the test is the next receive after the failed requeue, not the 20ms window.
  await waitFor(() => calls >= 2, 3000);
  loaded.stop();
  await run;
  assert.ok(calls >= 2, 'consumer stopped after a failed requeue');
  assert.deepEqual(log.map((entry) => entry[0]), ['warn', 'error']);
  assert.match(log[1][1], /jobs/);
  assert.match(log[1][1], /could not record a failed attempt/);
  assert.match(log[1][1], /broker down/);
});

test('an unreadable message logs one error line without the raw payload', async () => {
  const log: Array<[string, string]> = [];
  const fakeConsole = {
    warn: (line: string) => log.push(['warn', line]),
    error: (line: string) => log.push(['error', line]),
  };
  let delivered = false;
  const dead: string[] = [];
  const queueDriver = {
    async receive() {
      if (delivered) return null;
      delivered = true;
      return 'not json at all secret-value-123';
    },
    async requeue() {},
    async toDead(_topic: string, raw: string) { dead.push(raw); },
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async () => ({ result: true });
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, fakeConsole) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  loaded.stop();
  await run;
  assert.equal(dead.length, 1);
  assert.deepEqual(log.map((entry) => entry[0]), ['error']);
  assert.match(log[0][1], /jobs/);
  assert.match(log[0][1], /unreadable message/);
  assert.doesNotMatch(log[0][1], /secret-value-123/);
});

test('a JSON scalar or array envelope is dead-lettered as unreadable, like Go', async () => {
  const queue = ['[]', '5', 'true'];
  const dead: string[] = [];
  const inputs: unknown[] = [];
  const queueDriver = {
    async receive() {
      return queue.length > 0 ? queue.shift()! : null;
    },
    async requeue() {},
    async toDead(_topic: string, raw: string) { dead.push(raw); },
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async (input: unknown) => { inputs.push(input); return null; };
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, { warn() {}, error() {} }) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  await waitFor(() => dead.length === 3, 3000);
  loaded.stop();
  await run;
  assert.deepEqual(inputs, [], 'none of the non-envelope values reaches the job');
  assert.deepEqual(dead.map((line) => JSON.parse(line)), [
    { payload: null, attempts: 0, lastError: 'unreadable message' },
    { payload: null, attempts: 0, lastError: 'unreadable message' },
    { payload: null, attempts: 0, lastError: 'unreadable message' },
  ]);
});

test('a JSON null envelope runs the job with a null payload instead of stopping the consumer', async () => {
  let delivered = false;
  const dead: string[] = [];
  const inputs: unknown[] = [];
  const queueDriver = {
    async receive() {
      if (delivered) return null;
      delivered = true;
      return 'null';
    },
    async requeue() {},
    async toDead(_topic: string, raw: string) { dead.push(raw); },
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process', 'console',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async (input: unknown) => { inputs.push(input); return null; };
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn, { warn() {}, error() {} }) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  for (let tries = 0; tries < 100 && inputs.length === 0; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  loaded.stop();
  await run;
  assert.deepEqual(inputs, [{ reportId: null }]);
  assert.deepEqual(dead, []);
});

test('a bad or fractional attempts in the envelope falls back and truncates like the dead-letter reader', async () => {
  const calls: Array<[string, string]> = [];
  const queue: string[] = [
    JSON.stringify({ payload: { reportId: 'bad' }, attempts: 'abc' }),
    JSON.stringify({ payload: { reportId: 'frac' }, attempts: 2.9 }),
  ];
  const queueDriver = {
    async receive() {
      return queue.length > 0 ? queue.shift()! : null;
    },
    async requeue(_topic: string, raw: string) {
      calls.push(['requeue', raw]);
      queue.push(raw);
    },
    async toDead(_topic: string, raw: string) {
      calls.push(['dead', raw]);
    },
  };
  const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
  const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process',
    src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
  const fn = async () => { throw new Error('downstream is down'); };
  const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn) as {
    runConsumer: (spec: unknown) => Promise<void>;
    stop: () => void;
  };
  const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
  await waitFor(() => calls.length === 3, 3000);
  loaded.stop();
  await run;
  assert.deepEqual(calls.map((call) => call[0]), ['requeue', 'dead', 'dead']);
  assert.equal(JSON.parse(calls[0][1]).attempts, 1, 'a non-numeric attempts counts as 0, so the first failure requeues');
  assert.equal(JSON.parse(calls[1][1]).attempts, 3, '2.9 truncates to 2, plus this failure, same as Go and Python');
  assert.equal(JSON.parse(calls[2][1]).attempts, 2, 'the requeued message fails once more and dead-letters');
});

test(
  'a failing attempt is requeued and the next one exhausts the budget',
  async () => {
    const calls: Array<[string, string]> = [];
    let queue: string[] = [JSON.stringify({ payload: { reportId: 'x' }, attempts: 0 })];
    const queueDriver = {
      async receive() {
        return queue.length > 0 ? queue.shift()! : null;
      },
      async requeue(_topic: string, raw: string) {
        calls.push(['requeue', raw]);
        queue.push(raw);
      },
      async toDead(_topic: string, raw: string) {
        calls.push(['dead', raw]);
      },
    };
    const src = consumerSource([{ topic: 'jobs', handler: 'process', params: ['reportId'], retry: 1 }]);
    const factory = new Function('queueDriver', 'makeIo', 'setTimeout', 'QUEUE_POLL_MS', 'process',
      src + '\nreturn { runConsumer, stop() { consumersStopped = true; } };');
    const fn = async () => { throw new Error(
      'downstream is down',
    ); };
    const loaded = factory(queueDriver, () => ({}), setTimeout, 1, fn) as {
      runConsumer: (spec: unknown) => Promise<void>;
      stop: () => void;
    };
    const run = loaded.runConsumer({ topic: 'jobs', fn, params: ['reportId'], retry: 1 });
    await waitFor(() => calls.length === 2, 3000);
    loaded.stop();
    await run;
    assert.deepEqual(calls.map((call) => call[0]), ['requeue', 'dead']);
    const dead = JSON.parse(calls[1][1]);
    assert.equal(dead.attempts, 2);
    assert.match(dead.lastError, /downstream is down/);
  },
);

