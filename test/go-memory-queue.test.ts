// KV_DRIVER=memory: the Go queue falls back to the in-process store, which
// answers the list and sorted-set commands publish, receive and delay drive.
// Without it queueBroker returned nil under arcod test and every publish
// answered ErrNoQueue, while the Node and Python kits ran the queue in process.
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
  '    job work(id: string) {',
  '      on: events.orders',
  '      retry: 0',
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
  } finally {
    service?.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});
