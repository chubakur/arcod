// KV_DRIVER=memory: the Go queue falls back to the in-process store, which
// answers the list and sorted-set commands publish, receive and delay drive.
// Without it queueBroker returned nil under arcod test and every publish
// answered ErrNoQueue, while the Node and Python kits ran the queue in process.
// The dead letter is covered here too: QueueDeadLetters reads a failing job's
// entry and QueueDrop removes it, the Go spelling of io.dead/io.drop.
// Skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module gomemq @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  '',
  'service Worker : http {',
  '  language: go',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    public op send(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '    }',
  '',
  '    public op later(id: string) -> { ok: boolean } {',
  '      route: "POST /v1/later"',
  '    }',
  '',
  '    public op hits() -> { count: int } {',
  '      route: "GET /v1/hits"',
  '    }',
  '',
  '    public op pubraw(message: string) -> { text: string } {',
  '      route: "POST /v1/pubraw"',
  '    }',
  '',
  '    public op poison(task: string) -> { ok: boolean } {',
  '      route: "POST /v1/poison"',
  '    }',
  '',
  '    public op dead() -> { count: int, tasks: list<string>, attempts: int, lastError: string } {',
  '      route: "GET /v1/dead"',
  '    }',
  '',
  '    public op drop(task: string) -> { removed: boolean } {',
  '      route: "POST /v1/drop"',
  '    }',
  '',
  '    public op raw() -> { count: int, payload: string, attempts: int, lastError: string, removed: boolean, left: int } {',
  '      route: "GET /v1/raw"',
  '    }',
  '',
  '    public op malformed() -> { count: int, b: int, a: int, attempts: int, lastError: string, removed: boolean, left: int } {',
  '      route: "GET /v1/malformed"',
  '    }',
  '',
  '    public op frac() -> { attempts: int, lastError: string } {',
  '      route: "GET /v1/frac"',
  '    }',
  '',
  '    public op flagdrop() -> { drops: list<boolean> } {',
  '      route: "GET /v1/flagdrop"',
  '    }',
  '',
  '    public op nullpay() -> { count: int, payloadNull: boolean, attempts: int, lastError: string, stringDrop: boolean, nullDrop: boolean, left: int } {',
  '      route: "GET /v1/nullpay"',
  '    }',
  '',
  '    public op flakySend(task: string) -> { ok: boolean } {',
  '      route: "POST /v1/flaky"',
  '    }',
  '',
  '    public op flakyDead() -> { attempts: int, lastError: string } {',
  '      route: "GET /v1/flaky-dead"',
  '    }',
  '',
  '    public op flakyEnq(text: string) -> { ok: boolean } {',
  '      route: "POST /v1/flaky-enq"',
  '    }',
  '',
  '    job work(id: string) {',
  '      on: events.orders',
  '      retry: 0',
  '    }',
  '',
  '    job fail(task: string) {',
  '      on: events.bad',
  '      retry: 0',
  '    }',
  '',
  '    job flaky(task: string) {',
  '      on: events.flaky',
  '      retry: 1',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind events -> redis(host: "q", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join('\n');

const BODIES: Record<string, string> = {
  poison: `func opPoison(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	task, _ := in["task"].(string)
	ok, err := io.QueuePublish("bad", map[string]any{"task": task})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": ok}, nil
}
`,
  dead: `func opDead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	entries, err := io.QueueDeadLetters("bad")
	if err != nil {
		return nil, err
	}
	tasks := []string{}
	attempts := 0
	lastError := ""
	for _, entry := range entries {
		if payload, ok := entry.Payload.(map[string]any); ok {
			if task, ok := payload["task"].(string); ok {
				tasks = append(tasks, task)
			}
		}
		attempts += entry.Attempts
		if entry.LastError != "" {
			lastError = entry.LastError
		}
	}
	return map[string]any{"count": len(entries), "tasks": tasks, "attempts": attempts, "lastError": lastError}, nil
}
`,
  drop: `func opDrop(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	task, _ := in["task"].(string)
	removed, err := io.QueueDrop("bad", map[string]any{"task": task})
	if err != nil {
		return nil, err
	}
	return map[string]any{"removed": removed}, nil
}
`,
  fail: `func opFail(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	return nil, errors.New("poison pill")
}
`,
  // A dead letter line that is not an envelope (QueueDead writes the text as
  // given): QueueDeadLetters reads it as a payload with no retry history, like
  // the Node and Python kits do, and QueueDrop matches it by that payload.
  raw: `func opRaw(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if err := io.QueueDead("raw", "plain line"); err != nil {
		return nil, err
	}
	entries, err := io.QueueDeadLetters("raw")
	if err != nil {
		return nil, err
	}
	if len(entries) != 1 {
		return map[string]any{"count": len(entries)}, nil
	}
	payload, _ := entries[0].Payload.(string)
	removed, err := io.QueueDrop("raw", payload)
	if err != nil {
		return nil, err
	}
	left, err := io.QueueDeadLetters("raw")
	if err != nil {
		return nil, err
	}
	return map[string]any{"count": len(entries), "payload": payload, "attempts": entries[0].Attempts, "lastError": entries[0].LastError, "removed": removed, "left": len(left)}, nil
}
`,
  // An envelope of the right shape with wrong field types: attempts "3" and
  // lastError 7 read as the defaults, the payload survives, and QueueDrop
  // matches it by JSON value regardless of key order.
  malformed: `func opMalformed(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if err := io.QueueDead("malformed", \`{"payload":{"b":1,"a":2},"attempts":"3","lastError":7}\`); err != nil {
		return nil, err
	}
	entries, err := io.QueueDeadLetters("malformed")
	if err != nil {
		return nil, err
	}
	if len(entries) != 1 {
		return map[string]any{"count": len(entries)}, nil
	}
	payload, _ := entries[0].Payload.(map[string]any)
	removed, err := io.QueueDrop("malformed", map[string]any{"a": 2, "b": 1})
	if err != nil {
		return nil, err
	}
	left, err := io.QueueDeadLetters("malformed")
	if err != nil {
		return nil, err
	}
	return map[string]any{"count": len(entries), "b": payload["b"], "a": payload["a"], "attempts": entries[0].Attempts, "lastError": entries[0].LastError, "removed": removed, "left": len(left)}, nil
}
`,
  // A fractional attempts in the envelope truncates toward zero like Go
  // int(attempts), as Node (Number.parseInt) and Python (int) do.
  frac: `func opFrac(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if err := io.QueueDead("frac", \`{"payload":"f","attempts":2.9,"lastError":"boom"}\`); err != nil {
		return nil, err
	}
	entries, err := io.QueueDeadLetters("frac")
	if err != nil {
		return nil, err
	}
	if len(entries) != 1 {
		return map[string]any{"attempts": -1, "lastError": ""}, nil
	}
	return map[string]any{"attempts": entries[0].Attempts, "lastError": entries[0].LastError}, nil
}
`,
  // JSON values, not Go conversion: true, 1.0, a flag true, a flag 1, a list
  // of true and a list of 1.0 are different payloads, and 1.0 still matches
  // the number 1.
  flagdrop: `func opFlagdrop(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	seeds := [][2]string{
		{"bools", \`{"payload":true}\`},
		{"nums", \`{"payload":1.0}\`},
		{"flags", \`{"payload":{"flag":true}}\`},
		{"counts", \`{"payload":{"flag":1}}\`},
		{"flaglists", \`{"payload":[true]}\`},
		{"numlists", \`{"payload":[1.0]}\`},
	}
	for _, seed := range seeds {
		if err := io.QueueDead(seed[0], seed[1]); err != nil {
			return nil, err
		}
	}
	drops := []bool{}
	drop := func(topic string, payload any) error {
		ok, err := io.QueueDrop(topic, payload)
		if err != nil {
			return err
		}
		drops = append(drops, ok)
		return nil
	}
	checks := []struct {
		topic   string
		payload any
	}{
		{"bools", 1}, {"bools", true},
		{"nums", true}, {"nums", 1},
		{"flags", map[string]any{"flag": 1}}, {"flags", map[string]any{"flag": true}},
		{"counts", map[string]any{"flag": true}}, {"counts", map[string]any{"flag": 1}},
		{"flaglists", []any{1}}, {"flaglists", []any{true}},
		{"numlists", []any{true}}, {"numlists", []any{1}},
	}
	for _, check := range checks {
		if err := drop(check.topic, check.payload); err != nil {
			return nil, err
		}
	}
	return map[string]any{"drops": drops}, nil
}
`,
  // A JSON null payload keeps its retry history in QueueDeadLetters, and
  // QueueDrop matches it with a nil payload; the string "null" is a different
  // payload, as in the Node and Python kits.
  nullpay: `func opNullpay(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if err := io.QueueDead("nulls", \`{"payload":null,"attempts":2,"lastError":"empty"}\`); err != nil {
		return nil, err
	}
	entries, err := io.QueueDeadLetters("nulls")
	if err != nil {
		return nil, err
	}
	if len(entries) != 1 {
		return map[string]any{"count": len(entries)}, nil
	}
	stringDrop, err := io.QueueDrop("nulls", "null")
	if err != nil {
		return nil, err
	}
	nullDrop, err := io.QueueDrop("nulls", nil)
	if err != nil {
		return nil, err
	}
	left, err := io.QueueDeadLetters("nulls")
	if err != nil {
		return nil, err
	}
	return map[string]any{"count": len(entries), "payloadNull": entries[0].Payload == nil, "attempts": entries[0].Attempts, "lastError": entries[0].LastError, "stringDrop": stringDrop, "nullDrop": nullDrop, "left": len(left)}, nil
}
`,
  send: `func opSend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	ok, err := io.QueuePublish("orders", map[string]any{"id": id})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": ok}, nil
}
`,
  later: `func opLater(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	ok, err := io.QueueLater("orders", map[string]any{"id": id}, 20*time.Millisecond)
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": ok}, nil
}
`,
  pubraw: `func opPubraw(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	message, _ := in["message"].(string)
	if _, err := io.QueuePublish("echo", message); err != nil {
		return nil, err
	}
	text, ok, err := io.QueueReceive("echo")
	if err != nil {
		return nil, err
	}
	if !ok {
		return map[string]any{"text": ""}, nil
	}
	return map[string]any{"text": text}, nil
}
`,
  hits: `func opHits(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	count, err := io.KV.Incr("hits", 0)
	if err != nil {
		return nil, err
	}
	return map[string]any{"count": count}, nil
}
`,
  work: `func opWork(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	if _, err := io.KV.Incr("hits", 1); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`,
  flakySend: `func opFlakySend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	task, _ := in["task"].(string)
	ok, err := io.QueuePublish("flaky", map[string]any{"task": task})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": ok}, nil
}
`,
  flaky: `func opFlaky(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	return nil, errors.New("flaky boom")
}
`,
  flakyEnq: `func opFlakyEnq(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	text, _ := in["text"].(string)
	if err := io.QueueRequeue("flaky", text); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`,
  flakyDead: `func opFlakyDead(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	entries, err := io.QueueDeadLetters("flaky")
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return map[string]any{"attempts": 0, "lastError": ""}, nil
	}
	attempts := 0
	lastError := ""
	for _, entry := range entries {
		attempts += entry.Attempts
		if entry.LastError != "" {
			lastError = entry.LastError
		}
	}
	return map[string]any{"attempts": attempts, "lastError": lastError}, nil
}
`,
};

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

test('go queue runs in-process under KV_DRIVER=memory, without redis', { skip: hasGo ? false : 'no go toolchain on PATH' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-gomemq-'));
  let service: ReturnType<typeof spawn> | null = null;
  try {
    await mkdir(join(dir, 'impl'), { recursive: true });
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    for (const [name, body] of Object.entries(BODIES)) {
      await writeFile(join(dir, 'impl', name + '.go'), body, 'utf8');
    }
    await buildExample(parse(SPEC, 'main.arc'), dir, { reference: true });
    const serviceDir = join(dir, '.arcod', 'build', 'service');
    const binary = join(dir, 'service');
    const built = spawnSync('go', ['build', '-o', binary, '.'], {
      cwd: serviceDir,
      encoding: 'utf8',
      env: { ...process.env, GOFLAGS: '-mod=mod' },
    });
    assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), KV_DRIVER: 'memory' };
    delete env.KV_URL;
    delete env.REDIS_URL;
    delete env.KV_HOST;
    delete env.KV_PORT;
    delete env.QUEUE_REDIS_URL;
    delete env.QUEUE_URL;
    service = spawn(binary, [], { env, stdio: 'ignore' });
    await waitFor('the service to answer /healthz', () => health(url));

    const hits = async (): Promise<number> => {
      const response = await fetch(url + '/v1/hits');
      assert.equal(response.status, 200);
      return ((await response.json()) as { count: number }).count;
    };
    assert.equal(await hits(), 0);
    // The publisher stamps a fresh uuid id, like Node, so a consumer in any
    // kit sees it as io.MessageID and cancelJob can find the message.
    const pubraw = await fetch(url + '/v1/pubraw', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'stamped' }),
    });
    assert.equal(pubraw.status, 201);
    const stamped = JSON.parse(((await pubraw.json()) as { text: string }).text);
    assert.equal(stamped.payload, 'stamped');
    assert.equal(stamped.attempts, 0);
    assert.match(String(stamped.id), /^[0-9a-f-]{36}$/, 'publisher stamped a uuid id');
    const sent = await fetch(url + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a1' }),
    });
    assert.equal(sent.status, 201);
    assert.deepEqual(await sent.json(), { ok: true });
    await waitFor('the job consumer to count a1', async () => (await hits()) === 1);
    const later = await fetch(url + '/v1/later', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a2' }),
    });
    assert.equal(later.status, 201);
    assert.deepEqual(await later.json(), { ok: true });
    await waitFor('the delayed job consumer to count a2', async () => (await hits()) === 2);

    // A failing job (retry 0) lands in the topic's dead letter. QueueDeadLetters
    // reads it as the contract declares it — payload, attempts, lastError — and
    // QueueDrop removes the entry carrying the payload, as io.dead/io.drop do
    // in Node and Python.
    const deadNow = async (): Promise<{ count: number; tasks: string[]; attempts: number; lastError: string }> => {
      const response = await fetch(url + '/v1/dead');
      assert.equal(response.status, 200);
      return (await response.json()) as { count: number; tasks: string[]; attempts: number; lastError: string };
    };
    assert.deepEqual(await deadNow(), { count: 0, tasks: [], attempts: 0, lastError: '' });
    const poisoned = await fetch(url + '/v1/poison', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'p1' }),
    });
    assert.equal(poisoned.status, 201);
    assert.deepEqual(await poisoned.json(), { ok: true });
    await waitFor('the failing job to reach the dead letter', async () => (await deadNow()).count === 1);
    assert.deepEqual(await deadNow(), { count: 1, tasks: ['p1'], attempts: 1, lastError: 'poison pill' });
    const dropped = await fetch(url + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'other' }),
    });
    assert.equal(dropped.status, 201);
    assert.deepEqual(await dropped.json(), { removed: false });
    const removed = await fetch(url + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'p1' }),
    });
    assert.equal(removed.status, 201);
    assert.deepEqual(await removed.json(), { removed: true });
    await waitFor('the dead letter to be empty', async () => (await deadNow()).count === 0);

    // A plain line (QueueDead writes the text as given, no envelope) reads as a
    // payload with no retry history and drops by that payload, as in Node and
    // Python.
    const raw = await fetch(url + '/v1/raw');
    assert.equal(raw.status, 200);
    assert.deepEqual(await raw.json(), { count: 1, payload: 'plain line', attempts: 0, lastError: '', removed: true, left: 0 });

    // An envelope of the right shape with wrong field types: attempts "3" and
    // lastError 7 read as the defaults, the payload is kept, and a drop by the
    // payload with sorted keys finds it — the Go spelling of the Python
    // memory-store case.
    const malformed = await fetch(url + '/v1/malformed');
    assert.equal(malformed.status, 200);
    assert.deepEqual(await malformed.json(), { count: 1, b: 1, a: 2, attempts: 0, lastError: '', removed: true, left: 0 });

    // A fractional attempts truncates like Go int(attempts); Node and Python pin
    // the same 2.9 -> 2.
    const frac = await fetch(url + '/v1/frac');
    assert.equal(frac.status, 200);
    assert.deepEqual(await frac.json(), { attempts: 2, lastError: 'boom' });

    // true and 1 are different payloads: a wrong-type drop answers false and
    // leaves the line for the right call; 1.0 matches the number 1, as in
    // Node and Python. The Python memory test pins the same pairs.
    const flagdrop = await fetch(url + '/v1/flagdrop');
    assert.equal(flagdrop.status, 200);
    assert.deepEqual(await flagdrop.json(), { drops: [false, true, false, true, false, true, false, true, false, true, false, true] });

    // A null payload keeps its retry history and drops by nil; the string
    // "null" is a different payload. The Python and Node memory tests pin the
    // same case.
    const nullpay = await fetch(url + '/v1/nullpay');
    assert.equal(nullpay.status, 200);
    assert.deepEqual(await nullpay.json(), { count: 1, payloadNull: true, attempts: 2, lastError: 'empty', stringDrop: false, nullDrop: true, left: 0 });

    // retry: 1 requeues once through QueueRequeue on the memory store, then
    // the second failure lands in the dead letter with attempts 2, as in the
    // Node and Python memory tests.
    const flakyDead = async (): Promise<{ attempts: number; lastError: string }> => {
      const response = await fetch(url + '/v1/flaky-dead');
      assert.equal(response.status, 200);
      return (await response.json()) as { attempts: number; lastError: string };
    };
    assert.deepEqual(await flakyDead(), { attempts: 0, lastError: '' });
    const flaky = await fetch(url + '/v1/flaky', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'f1' }),
    });
    assert.equal(flaky.status, 201);
    assert.deepEqual(await flaky.json(), { ok: true });
    await waitFor('the flaky job to exhaust its retry', async () => (await flakyDead()).attempts === 2);
    assert.deepEqual(await flakyDead(), { attempts: 2, lastError: 'flaky boom' });

    // A bad attempts field reads as 0 (requeue once, dead at 2) and a
    // fractional one truncates (2.9 counts as 2, dead at 3): the same rule
    // Node and Python use, instead of dead-lettering the envelope unread as
    // Go's int field did before.
    const enqueue = async (text: object): Promise<void> => {
      const response = await fetch(url + '/v1/flaky-enq', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: JSON.stringify(text) }),
      });
      assert.equal(response.status, 201);
    };
    await enqueue({ payload: { task: 'abc' }, attempts: 'abc' });
    await waitFor('a non-numeric attempts to dead-letter at 2', async () => (await flakyDead()).attempts === 4);
    await enqueue({ payload: { task: 'frac' }, attempts: 2.9 });
    await waitFor('a fractional attempts to dead-letter at 3', async () => (await flakyDead()).attempts === 7);
    assert.deepEqual(await flakyDead(), { attempts: 7, lastError: 'flaky boom' });
  } finally {
    service?.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
