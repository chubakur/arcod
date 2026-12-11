// B306: a module may mix node, python and go services. impl writes the node
// and python bodies and must not lose them because one service is go: the go
// tasks are reported as skipped, no .mjs is written under a go label, and the
// command exits 0 when at least one body was written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatImplReport, runImpl } from '../src/impl.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

const SPEC = `module mixed @0.1.0 {}

service NodeSvc : http {
  language: node

  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}

service PySvc : http {
  language: python

  contract {
    public op echo(name: string) -> string {
      route: "POST /v1/echo"
    }
  }
}

service GoSvc : http {
  language: go

  contract {
    public op tick() -> string {
      route: "GET /v1/tick"
    }
  }
}

environment dev {}
`;

const NODE_BODY = 'export async function ping(input, io) {\n  return "pong";\n}\n';
const PY_BODY = 'def echo(input, io):\n    return input["name"]\n';

async function mockModel(): Promise<{ endpoint: string; prompts: string[]; close: () => Promise<void> }> {
  const prompts: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw) as { system?: string; prompt?: string };
      prompts.push(String(body.prompt ?? ''));
      const python = /Python/.test(String(body.system ?? ''));
      const text = python ? '\`\`\`python\n' + PY_BODY + '\`\`\`\n' : '\`\`\`js\n' + NODE_BODY + '\`\`\`\n';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ response: text }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: 'http://127.0.0.1:' + port,
    prompts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-impl-multi-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  return dir;
}

test('a go service is skipped, node and python bodies are written', async () => {
  const model = await mockModel();
  try {
    const dir = await project();
    const { results, options } = await runImpl(parse(SPEC, 'main.arc'), dir, { endpoint: model.endpoint, cache: false });
    assert.equal(results.length, 3);
    const byOp = new Map(results.map((item) => [item.op, item]));
    assert.equal(byOp.get('ping')?.ok, true, byOp.get('ping')?.error ?? '');
    assert.equal(byOp.get('echo')?.ok, true, byOp.get('echo')?.error ?? '');
    assert.equal(byOp.get('tick')?.ok, false);
    assert.equal(byOp.get('tick')?.skipped, 'go body is hand-written');
    assert.equal(byOp.get('tick')?.file, '');
    // Two model calls, one per writable body: the go op costs nothing.
    assert.equal(model.prompts.length, 2);
    assert.equal(await readFile(join(dir, 'impl', 'NodeSvc', 'ping.mjs'), 'utf8') !== '', true);
    assert.match(await readFile(join(dir, 'impl', 'PySvc', 'echo.py'), 'utf8'), /def echo\(input, io\)/);
    assert.deepEqual(await readdir(join(dir, 'impl', 'GoSvc')).catch(() => []), [], 'no file is written under a go service');

    const report = formatImplReport(results, options);
    assert.match(report, /impl: 2\/3 bodies, 1 skipped/);
    assert.match(report, /skip tick\s+go body is hand-written/);
  } finally {
    await model.close();
  }
});

test('impl --json carries the skipped op and exits 0 when a body was written', async () => {
  const model = await mockModel();
  try {
    const dir = await project();
    const out: string[] = [];
    const realLog = console.log;
    const before = process.exitCode;
    process.exitCode = 0;
    console.log = (...args: unknown[]) => { out.push(args.join(' ')); };
    try {
      await main(['impl', dir, '--endpoint', model.endpoint, '--json']);
    } finally {
      console.log = realLog;
      process.exitCode = before;
    }
    const code = Number(process.exitCode ?? 0);
    process.exitCode = before;
    assert.equal(code, 0, 'a skipped go op does not fail the run');
    const results = JSON.parse(out.join('\n')) as Array<{ op: string; skipped?: string; ok: boolean }>;
    const tick = results.find((item) => item.op === 'tick');
    assert.equal(tick?.skipped, 'go body is hand-written');
    assert.equal(results.filter((item) => item.ok).length, 2);
    assert.equal(existsSync(join(dir, 'impl', 'GoSvc')), false);
  } finally {
    await model.close();
  }
});
