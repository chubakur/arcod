// The analytical half of the Go kit (B275 slice 2), live: the generated
// service sends INSERT ... FORMAT JSONEachRow to a ClickHouse in this process,
// over the same HTTP interface and with the same table list the Node adapter
// uses. The fake answers 200 and keeps the request, so the statement text, the
// idempotency settings and the JSON row are all under test; a kit that drifted
// from the Node dialect would ask for a table the model never declared.
//
// docker is not on this VM, so ClickHouse is an in-process HTTP server. Skipped
// while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { arcodioOlapSource } from '../src/emit/arcodio-olap.ts';
import { goUnsupported } from '../src/emit/go.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const spec = `module events @0.1.0 {}

type DeliveryEvent = { id: string, at: datetime, bytes: int, note: string }

service Events : http {
  language: go
  uses events: olap(orderBy: "at")

  effects {
    allow events.append
  }

  contract {
    public op record(id: string, bytes: int, at: string) -> { ok: bool } {
      route: "POST /v1/record"
      effects: events.append
      errors: none
    }

    public op batch(id: string) -> { ok: bool } {
      route: "POST /v1/batch"
      effects: events.append
      errors: none
    }

    public op broken() -> { ok: bool } {
      route: "POST /v1/broken"
      effects: events.append
      errors: none
    }
  }
}

environment dev {
  bind events -> clickhouse
  deploy docker
}
`;

const recordBody = `func opRecord(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	at, _ := in["at"].(string)
	var bytes int64
	switch number := in["bytes"].(type) {
	case int64:
		bytes = number
	case float64:
		bytes = int64(number)
	}
	err := io.OlapAppend("DeliveryEvent", map[string]any{
		"id":    id,
		"at":    at,
		"bytes": bytes,
		"note":  "go",
	}, arcodio.OlapOptions{IdempotencyKey: "batch-" + id})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

const batchBody = `func opBatch(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	id, _ := in["id"].(string)
	rows := []map[string]any{
		{"id": id + "-1", "at": "2026-12-07T10:00:00Z", "bytes": 1, "note": "go"},
		{"id": id + "-2", "at": "2026-12-07T10:00:01Z", "bytes": 2, "note": "go"},
	}
	err := io.OlapAppendMany("DeliveryEvent", rows, arcodio.OlapOptions{IdempotencyKey: "rollup-" + id})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

const brokenBody = `func opBroken(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	err := io.OlapAppend("Nope", map[string]any{"id": "x"})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

type Request = { query: string; settings: Record<string, string>; body: string; user: string | undefined };

async function fakeClickhouse(): Promise<{ port: number; requests: Request[]; close: () => Promise<void> }> {
  const requests: Request[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const address = new URL(request.url ?? '/', 'http://127.0.0.1');
      requests.push({
        query: address.searchParams.get('query') ?? '',
        settings: Object.fromEntries(address.searchParams),
        body: Buffer.concat(chunks).toString('utf8'),
        user: typeof request.headers['x-clickhouse-user'] === 'string' ? request.headers['x-clickhouse-user'] : undefined,
      });
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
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

test('the go olap kit carries the table list and no module dependency', () => {
  const source = arcodioOlapSource([
    { name: 'DeliveryEvent', columns: [{ name: 'id', type: 'String' }, { name: 'at', type: 'DateTime64(3)' }], orderBy: [] },
  ]);
  assert.ok(source.includes('func (s *IO) OlapAppend('));
  assert.ok(source.includes('func (s *IO) OlapAppendMany('));
  assert.match(source, /FORMAT JSONEachRow/);
  assert.match(source, /insert_deduplication_token/);
  assert.ok(source.includes('Columns: []OlapColumn{'));
  // No module import: go.mod stays dependency-free and CI builds offline.
  assert.equal(source.includes('golang.org') || source.includes('github.com'), false);
});

test('a go service may declare olap', () => {
  const loc = { line: 1, column: 1, offset: 0 };
  const base = { contract: [], sagas: [], roles: [], uses: [] };
  const svc = { ...base, uses: [{ alias: 'events', capability: 'arcod.std.olap', params: {}, loc }] };
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never), []);
});

test(
  'the go service appends rows to clickhouse with the node statement and settings',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goolap-'));
    const clickhouse = await fakeClickhouse();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'record.go'), recordBody, 'utf8');
      await writeFile(join(dir, 'impl', 'batch.go'), batchBody, 'utf8');
      await writeFile(join(dir, 'impl', 'broken.go'), brokenBody, 'utf8');
      const result = await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'olap.go'))), 'olap.go is emitted');
      const ddl = result.files.find((file) => file.endsWith(join('clickhouse', 'schema.sql')));
      assert.ok(ddl, 'the olap schema is emitted for the go service');
      assert.ok(ddl && result.files.includes(ddl), 'schema path is in the report');
      const source = await import('node:fs/promises').then((fs) => fs.readFile(join(dir, '.arcod', 'build', 'clickhouse', 'schema.sql'), 'utf8'));
      assert.match(source, /DeliveryEvent/);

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
      service = spawn(binary, [], {
        env: {
          ...process.env,
          PORT: String(port),
          CLICKHOUSE_URL: 'http://127.0.0.1:' + clickhouse.port,
          CLICKHOUSE_USER: 'arcod',
        },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const record = await fetch(url + '/v1/record', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'e1', bytes: 42, at: '2026-12-07T22:00:00Z' }),
      });
      assert.equal(record.status, 201, 'record answered ' + record.status + ': ' + (await record.text()));
      assert.equal(clickhouse.requests.length, 1);
      const first = clickhouse.requests[0]!;
      assert.equal(first.query, 'INSERT INTO "DeliveryEvent" FORMAT JSONEachRow');
      assert.equal(first.settings.insert_deduplicate, '1');
      assert.equal(first.settings.insert_deduplication_token, 'batch-e1');
      assert.equal(first.user, 'arcod');
      const row = JSON.parse(first.body.trim());
      assert.deepEqual(row, { id: 'e1', at: '2026-12-07 22:00:00', bytes: 42, note: 'go' });

      const batch = await fetch(url + '/v1/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'r1' }),
      });
      assert.equal(batch.status, 201, 'batch answered ' + batch.status + ': ' + (await batch.text()));
      assert.equal(clickhouse.requests.length, 2);
      const second = clickhouse.requests[1]!;
      assert.equal(second.settings.insert_deduplication_token, 'rollup-r1');
      const lines = second.body.trim().split(String.fromCharCode(10));
      assert.equal(lines.length, 2, 'one request carries the whole batch');
      assert.equal(JSON.parse(lines[0]!).at, '2026-12-07 10:00:00');

      // A table the model never declared is refused before any statement
      // leaves the process: the fake sees no third request.
      const broken = await fetch(url + '/v1/broken', { method: 'POST' });
      assert.equal(broken.status, 500);
      assert.equal(clickhouse.requests.length, 2);
    } finally {
      if (service) {
        service.kill('SIGKILL');
        await new Promise((resolve) => service!.once('exit', resolve));
      }
      await clickhouse.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
