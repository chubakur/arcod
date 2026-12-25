// B298 (issue #142): the publish stamps an id on the envelope, and only the
// Node consumer handed it to the body as io.messageId. A Go or Python job saw
// nothing, so an idempotent consumer had to demand an id field from every
// publisher -- a contract check cannot see. The id is now io.MessageID() in Go
// and io.message_id in Python, the same string for the same message.
//
// The live half runs one Node publisher and both consumers on one fake broker
// and compares the string each body recorded with the envelope's own id. The
// source half pins the shape a foreign producer relies on: the envelope reads
// the id as any (a numeric id must not dead-letter the message), a numeric id
// keeps its digits, and a Python operation outside a job reads None.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { goMain } from '../src/emit/go.ts';
import { pythonArcodio, pythonMain } from '../src/emit/python.ts';
import { arcodioSource } from '../src/emit/arcodio.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

const SPEC = [
  'module ids @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.queue @1',
  '',
  'service Api : http {',
  '  uses events: queue',
  '',
  '  contract {',
  '    public op send(msg: string) -> { ok: bool } {',
  '      route: "POST /v1/send"',
  '      effects: events.publish',
  '    }',
  '  }',
  '}',
  '',
  'service GoWorker : http {',
  '  language: go',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    job take(msg: string) {',
  '      on: events.goIds',
  '      retry: 0',
  '    }',
  '  }',
  '}',
  '',
  'service PyWorker : http {',
  '  language: python',
  '  uses store: kv',
  '  uses events: queue',
  '',
  '  contract {',
  '    job take(msg: string) {',
  '      on: events.pyIds',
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
].join(String.fromCharCode(10));

const SEND_BODY = [
  'export async function send(input, io) {',
  // B300: the extra key is the point of the second half: a job declares only
  // msg, so both foreign consumers must name messageId once and print no value.
  // A publish of the sentinel message stays quiet, so the test also pins that
  // the line is a disagreement, not a per-message notice.
  "  const extra = input.msg === 'plain' ? {} : { messageId: 'secret-extra' };",
  "  await io.queuePublish('goIds', { msg: input.msg, ...extra });",
  "  await io.queuePublish('pyIds', { msg: input.msg, ...extra });",
  '  return { ok: true };',
  '}',
  '',
].join(String.fromCharCode(10));

// An empty id is recorded as "missing": the body has no exception to raise
// without another import, and the assertion then says which side lost the id.
const GO_BODY = [
  'func opTake(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {',
  '	id := io.MessageID()',
  '	if id == "" {',
  '		id = "missing"',
  '	}',
  '	return nil, io.KV.Set("seen:go", id, 0)',
  '}',
  '',
].join(String.fromCharCode(10));

const PY_BODY = [
  'def take(input, io):',
  '    seen = io.message_id',
  '    io.set("seen:py", "missing" if seen is None else seen)',
  '    return None',
  '',
].join(String.fromCharCode(10));

type FakeStore = {
  port: number;
  data: Map<string, string>;
  lists: Map<string, string[]>;
  // Every RPUSH'd value, kept after the consumer takes it: reading the id off
  // the list itself races the consumer, which LPOPs the message as soon as it
  // polls (CI lost that race and the list was empty).
  pushed: Map<string, string[]>;
  close: () => Promise<void>;
};

function fakeStore(): Promise<FakeStore> {
  const data = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const pushed = new Map<string, string[]>();
  const crlf = String.fromCharCode(13, 10);
  const list = (key: string): string[] => {
    const found = lists.get(key);
    if (found) return found;
    const created: string[] = [];
    lists.set(key, created);
    return created;
  };
  const take = (buf: Buffer): { args: string[]; used: number } | null => {
    if (buf.length === 0 || buf[0] !== 42) return null;
    let pos = buf.indexOf('\r\n');
    if (pos < 0) return null;
    const count = Number(buf.subarray(1, pos).toString());
    pos += 2;
    const args: string[] = [];
    for (let i = 0; i < count; i += 1) {
      if (buf[pos] !== 36) return null;
      const end = buf.indexOf('\r\n', pos);
      if (end < 0) return null;
      const len = Number(buf.subarray(pos + 1, end).toString());
      const start = end + 2;
      if (buf.length < start + len + 2) return null;
      args.push(buf.subarray(start, start + len).toString());
      pos = start + len + 2;
    }
    return { args, used: pos };
  };
  const bulk = (value: string): string => '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
  const server = createServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    // The services are killed with SIGKILL at cleanup; a reset socket must not
    // fail the file with an unhandled ECONNRESET while this broker writes.
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = take(buf);
        if (parsed === null) return;
        buf = buf.subarray(parsed.used);
        const [command, ...args] = parsed.args;
        const name = (command ?? '').toUpperCase();
        if (name === 'GET') {
          const value = data.get(args[0]!);
          socket.write(value === undefined ? '$-1\r\n' : bulk(value));
        } else if (name === 'SET') {
          data.set(args[0]!, args[1]!);
          socket.write('+OK\r\n');
        } else if (name === 'DEL') {
          socket.write(':' + (data.delete(args[0]!) ? 1 : 0) + '\r\n');
        } else if (name === 'EXISTS') {
          socket.write(':' + (data.has(args[0]!) ? 1 : 0) + '\r\n');
        } else if (name === 'RPUSH') {
          const target = list(args[0]!);
          const kept = pushed.get(args[0]!) ?? [];
          for (const value of args.slice(1)) {
            target.push(value);
            kept.push(value);
          }
          pushed.set(args[0]!, kept);
          socket.write(':' + target.length + '\r\n');
        } else if (name === 'LPUSH') {
          const target = list(args[0]!);
          for (const value of args.slice(1)) target.unshift(value);
          socket.write(':' + target.length + '\r\n');
        } else if (name === 'LPOP') {
          const target = lists.get(args[0]!);
          const value = target && target.length > 0 ? target.shift()! : undefined;
          socket.write(value === undefined ? '$-1\r\n' : bulk(value));
        } else if (name === 'ZRANGEBYSCORE') {
          socket.write('*0' + crlf);
        } else if (name === 'ZADD' || name === 'ZREM') {
          socket.write(':0' + crlf);
        } else if (name === 'LLEN') {
          socket.write(':' + (lists.get(args[0]!) ?? []).length + '\r\n');
        } else if (name === 'LRANGE') {
          const target = lists.get(args[0]!) ?? [];
          const start = Number(args[1]);
          const stop = Number(args[2]);
          const slice = target.slice(start, stop < 0 ? undefined : stop + 1);
          socket.write('*' + slice.length + '\r\n' + slice.map(bulk).join(''));
        } else if (name === 'PING') {
          socket.write('+PONG\r\n');
        } else {
          socket.write('-ERR unknown command ' + name + '\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        data,
        lists,
        pushed,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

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
  for (let attempt = 0; attempt < 150; attempt += 1) {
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

function record(id: string): string {
  return JSON.stringify({ b: id, h: null });
}

test(
  'the generated Go and Python consumers see the id the Node publisher stamped',
  { skip: hasGo && hasPython ? false : 'needs both a go toolchain and python3' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-msgid-'));
    const store = await fakeStore();
    let api: ReturnType<typeof spawn> | null = null;
    let goWorker: ReturnType<typeof spawn> | null = null;
    let pyWorker: ReturnType<typeof spawn> | null = null;
    const log: string[] = [];
    try {
      for (const service of ['Api', 'GoWorker', 'PyWorker']) {
        await mkdir(join(dir, 'impl', service), { recursive: true });
      }
      await writeFile(join(dir, 'impl', 'Api', 'send.mjs'), SEND_BODY, 'utf8');
      await writeFile(join(dir, 'impl', 'GoWorker', 'take.go'), GO_BODY, 'utf8');
      await writeFile(join(dir, 'impl', 'PyWorker', 'take.py'), PY_BODY, 'utf8');
      await buildExample(parse(SPEC, 'main.arc'), dir, {});

      const goDir = join(dir, '.arcod', 'build', 'service-go-worker');
      const binary = join(dir, 'goworker');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: goDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      const goPort = await freePort();
      goWorker = spawn(binary, [], {
        env: { ...process.env, PORT: String(goPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      goWorker.stderr?.on('data', (chunk: Buffer) => log.push('go: ' + chunk.toString()));
      goWorker.stdout?.on('data', (chunk: Buffer) => log.push('go: ' + chunk.toString()));
      await waitFor('the go worker to answer /healthz', () => health('http://127.0.0.1:' + goPort));

      const pyPort = await freePort();
      pyWorker = spawn('python3', [join(dir, '.arcod', 'build', 'service-py-worker', 'main.py')], {
        env: { ...process.env, PORT: String(pyPort), KV_HOST: '127.0.0.1', KV_PORT: String(store.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      pyWorker.stderr?.on('data', (chunk: Buffer) => log.push('py: ' + chunk.toString()));
      pyWorker.stdout?.on('data', (chunk: Buffer) => log.push('py: ' + chunk.toString()));
      await waitFor('the python worker to answer /healthz', () => health('http://127.0.0.1:' + pyPort));

      const apiPort = await freePort();
      api = spawn(process.execPath, [join(dir, '.arcod', 'build', 'service', 'index.mjs')], {
        env: {
          ...process.env,
          PORT: String(apiPort),
          QUEUE_REDIS_URL: 'redis://127.0.0.1:' + store.port,
          SQL_DRIVER: 'memory',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      api.stderr?.on('data', (chunk: Buffer) => log.push('api: ' + chunk.toString()));
      api.stdout?.on('data', (chunk: Buffer) => log.push('api: ' + chunk.toString()));
      const apiBase = 'http://127.0.0.1:' + apiPort;
      await waitFor('the node api to listen', async () => {
        try {
          return (await fetch(apiBase + '/nope', { signal: AbortSignal.timeout(1000) })).status === 404;
        } catch {
          return false;
        }
      });

      const response = await fetch(apiBase + '/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msg: 'hello' }),
      });
      assert.equal(response.status, 201, 'the node op answered ' + response.status);

      // Each consumer drains its own topic -- two consumers on one topic are
      // competitors, and the faster one would starve the other -- so the id a
      // body must report is read off the wire of its own topic.
      const stamped = (topic: string): string => {
        const queued = store.pushed.get('arcod:q:' + topic) ?? [];
        assert.equal(queued.length, 1, 'one message was published to ' + topic + ': ' + JSON.stringify(queued));
        const id = String(JSON.parse(queued[0]!).id);
        assert.match(id, /^[0-9a-f-]{36}$/, 'the publisher stamped a uuid on ' + topic + ': ' + id);
        return id;
      };
      const goId = stamped('goIds');
      const pyId = stamped('pyIds');
      assert.notEqual(goId, pyId, 'one publish, one id each');

      try {
        await waitFor('the go worker to record the id', async () => store.data.get('msg:seen:go') === record(goId));
        await waitFor('the python worker to record the id', async () => store.data.get('msg:seen:py') === record(pyId));
        // B300: the body never sees messageId, and the message is acked, so one
        // line per consumer is the only sign. Counted on the whole stream: a
        // line may be split across two data events.
        const said = log.join('');
        const warnings = said.match(/payload carries messageId beyond the declared parameters/g) ?? [];
        assert.equal(warnings.length, 2, 'each foreign consumer names the extra key once: ' + said);
        assert.match(said, /go: .*queue goIds: payload carries messageId/, 'the go consumer says it');
        assert.match(said, /py: .*arcod: queue pyIds: payload carries messageId/, 'the python consumer says it');
        assert.ok(!said.includes('secret-extra'), 'a payload value never reaches the log');

        // A matching payload is silent: the second round declares no extra key.
        const plain = await fetch(apiBase + '/v1/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ msg: 'plain' }),
        });
        assert.equal(plain.status, 201, 'the plain op answered ' + plain.status);
        const goPlain = String(JSON.parse(store.pushed.get('arcod:q:goIds')![1]!).id);
        const pyPlain = String(JSON.parse(store.pushed.get('arcod:q:pyIds')![1]!).id);
        await waitFor('the go worker to record the plain id', async () => store.data.get('msg:seen:go') === record(goPlain));
        await waitFor('the python worker to record the plain id', async () => store.data.get('msg:seen:py') === record(pyPlain));
        const after = log.join('').match(/payload carries messageId beyond the declared parameters/g) ?? [];
        assert.equal(after.length, 2, 'a matching payload adds no line: ' + log.join(''));
      } catch (error) {
        throw new Error(
          String(error) +
            '\nwant go: ' + goId + ' py: ' + pyId +
            '\ndata: ' + JSON.stringify([...store.data.entries()]) +
            '\nservices said: ' + log.join(''),
        );
      }
    } finally {
      api?.kill('SIGKILL');
      goWorker?.kill('SIGKILL');
      pyWorker?.kill('SIGKILL');
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('the generated sources carry the id the way each language spells it', () => {
  const mod = parse(SPEC, 'main.arc');
  const go = goMain(mod, mod.services.find((item) => item.name === 'GoWorker')!);
  assert.match(go, /ID\s+any .json:"id"./, 'the envelope carries the id');
  assert.match(go, /arc\.WithMessageID\(envelopeID\(envelope\.ID\)\)/, 'the body gets the id');
  assert.match(go, /strconv\.FormatFloat\(typed, 'f', -1, 64\)/, 'a numeric id keeps its digits');
  assert.match(go, /"attempts": attempts, "id": envelope\.ID/, 'the requeue keeps the id');
  const kit = arcodioSource();
  assert.match(kit, /func \(io \*IO\) MessageID\(\) string \{/, 'the kit answers io.MessageID()');
  assert.match(kit, /func \(io \*IO\) WithMessageID\(id string\) \*IO \{/, 'the consumer hands the id over a copy');

  const py = pythonArcodio(mod, mod.services.find((item) => item.name === 'PyWorker')!);
  assert.match(py, /def set_message_id\(value\):/);
  assert.match(py, /def message_id\(self\):/, 'the body reads io.message_id');
  assert.match(py, /return getattr\(_MESSAGE, "id", None\)/, 'outside a job the id is None');
  assert.match(py, /if isinstance\(value, float\) and value\.is_integer\(\):/, 'a numeric id keeps its digits');
  const pyMain = pythonMain(mod, mod.services.find((item) => item.name === 'PyWorker')!);
  assert.match(pyMain, /"attempts": attempts, "id": message_id/, 'the requeue keeps the id');
});
