import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

// `arcod test --url` holds an already running service to the contract examples,
// and a JSON media type is case-insensitive (RFC 9110) with a +json suffix
// still naming JSON (RFC 6839). Reading the raw header made a record answer a
// string, so the example failed with "got false" on a service that was right.
const SPEC = `module probe @0.1.0 {
  meta {
    owner: "@a"
  }
}

service Api : http {
  contract {
    public op ping() -> { ok: bool } {
      route: "GET /v1/ping"
    }
  }
  examples {
    example ping_ok {
      when {
        let v = ping()
      }
      then {
        v.ok == true
      }
    }
  }
}
`;

async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

async function withServer<T>(type: string, body: string, fn: (url: string) => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': type });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    return await fn('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('test --url reads a record answer under any JSON media type spelling', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-url-json-'));
  try {
    await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
    for (const type of ['application/json', 'Application/JSON', 'application/vnd.api+json; charset=utf-8']) {
      const report = await withServer(type, JSON.stringify({ ok: true }), (url) => run(['test', dir, '--url', url]));
      assert.equal(report.code, 0, type + ': ' + report.out + '\n' + report.err);
      assert.match(report.out, /1 passed, 0 failed/, type);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
