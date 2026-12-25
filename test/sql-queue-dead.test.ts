// A service whose store is sql and whose events are a queue: publish goes
// through the outbox row in the sql store and the relay hands it to the
// broker; a job that fails with retry 0 lands in the dead letter the body
// reads with io.dead and removes with io.drop. The sql memory driver keeps
// both sides in process, so the path runs without a database or a broker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService } from './harness.ts';

const spec = `module sqlqdlq @0.1.0 {}

use capability arcod.std.sql @1
use capability arcod.std.queue @1

service Worker : http {
  uses store: sql
  uses events: queue

  contract {
    public op send(task: string) -> { ok: boolean } {
      route: "POST /v1/send"
    }

    public op dead() -> { count: int, tasks: list<string>, attempts: int, lastError: string } {
      route: "GET /v1/dead"
    }

    public op drop(task: string) -> { removed: boolean } {
      route: "POST /v1/drop"
    }

    job fail(task: string) {
      on: events.bad
      retry: 0
    }
  }
}
`;

const impl = {
  send: `export async function send(input, io) {
  return { ok: await io.queuePublish("bad", { task: input.task }) };
}
`,
  dead: `export async function dead(input, io) {
  const items = await io.dead("bad");
  const tasks = [];
  let attempts = 0;
  let lastError = "";
  for (const item of items) {
    if (item.payload && typeof item.payload.task === "string") tasks.push(item.payload.task);
    attempts += item.attempts;
    if (item.lastError) lastError = item.lastError;
  }
  return { count: items.length, tasks, attempts, lastError };
}
`,
  drop: `export async function drop(input, io) {
  return { removed: await io.drop("bad", { task: input.task }) };
}
`,
  fail: `export async function fail(input, io) {
  throw new Error("poison pill");
}
`,
};

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

test('a sql-store service reads the dead letter of its outbox-published job', async () => {
  const svc = await startService(spec, { impl });
  try {
    const dead = async (): Promise<{ count: number; tasks: string[]; attempts: number; lastError: string }> => {
      const response = await fetch(svc.base + '/v1/dead');
      assert.equal(response.status, 200);
      return (await response.json()) as { count: number; tasks: string[]; attempts: number; lastError: string };
    };
    assert.deepEqual(await dead(), { count: 0, tasks: [], attempts: 0, lastError: '' }, 'no dead letter before any job');

    const sent = await fetch(svc.base + '/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'p1' }),
    });
    assert.equal(sent.status, 201);
    assert.deepEqual(await sent.json(), { ok: true });

    await waitFor('the failing job to reach the dead letter', async () => (await dead()).count === 1);
    assert.deepEqual(await dead(), { count: 1, tasks: ['p1'], attempts: 1, lastError: 'poison pill' });

    const other = await fetch(svc.base + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'other' }),
    });
    assert.equal(other.status, 201);
    assert.deepEqual(await other.json(), { removed: false }, 'a payload that is not there is not removed');

    const removed = await fetch(svc.base + '/v1/drop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'p1' }),
    });
    assert.equal(removed.status, 201);
    assert.deepEqual(await removed.json(), { removed: true });
    await waitFor('the dead letter to be empty', async () => (await dead()).count === 0);
  } finally {
    await svc.stop();
  }
});
