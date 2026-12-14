// Issue #69: a Go service keeps its bodies in impl/<service>/<op>.go, which
// the *.mjs map cannot see. Before this, a Go service with every body present
// was still called "has no body in impl/" (W052), a job consumer was called a
// declared-but-unused queue (W011), and a missing Go body pointed at a .mjs
// file the kit would never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { main } from '../src/cli.ts';

const GO_SOURCE = `module scannedgo @0.1.0 {}

service Ledger {
  language: go
  uses events: queue

  contract {
    public op ledger(period: string) -> { total: int } {
      route: "GET /v1/ledger"
    }

    job record(id: string) {
      on: events.payment
      retry: 0
    }
  }
}

environment dev {
  bind events -> redis(host: "kv", port: 6379)
}
`;

function bodyDiags(implGo: Set<string>) {
  return check(parse(GO_SOURCE, 'main.arc'), { impl: undefined, implScanned: true, implGo })
    .filter((item) => item.code === 'W050' || item.code === 'W052');
}

test('W052: go bodies in impl/<service>/<op>.go count as bodies', () => {
  assert.deepEqual(bodyDiags(new Set(['Ledger/ledger', 'Ledger/record'])), []);
});

test('W052: a partly filled go service gets W050 naming the missing .go file', () => {
  const diags = bodyDiags(new Set(['Ledger/ledger']));
  assert.deepEqual(diags.map((item) => item.code), ['W050']);
  assert.equal(diags[0].path, 'services.Ledger.ops.record');
  assert.match(diags[0].hint ?? '', /impl\/Ledger\/record\.go/);
});

test('W052: a go service with no bodies at all names the .go layout', () => {
  const diags = bodyDiags(new Set());
  assert.deepEqual(diags.map((item) => item.code), ['W052']);
  assert.match(diags[0].hint ?? '', /impl\/Ledger\/<operation>\.go/);
});

test('W011: a job consuming a queue uses the capability', () => {
  const warnings = check(parse(GO_SOURCE, 'main.arc'))
    .filter((item) => item.code === 'W011')
    .map((item) => item.message);
  assert.deepEqual(warnings, []);
});

test('W011: a queue with no consumer and no call stays unused', () => {
  const source = GO_SOURCE.replace('    job record(id: string) {\n      on: events.payment\n      retry: 0\n    }\n', '');
  const warnings = check(parse(source, 'main.arc'))
    .filter((item) => item.code === 'W011')
    .map((item) => item.message);
  assert.deepEqual(warnings, ['capability queue is declared but not used']);
});

// The CLI is the path the issue used, and it is the one that has to pass the
// Go keys into check. A Go-only module (no *.mjs body at all) is the case the
// direct check() call above cannot see.
async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try {
    await main(argv);
    return { out: out.join('\n'), err: err.join('\n'), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

test('check: a go-only module with its bodies is clean', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-bodies-'));
  try {
    await writeFile(join(dir, 'main.arc'), GO_SOURCE, 'utf8');
    await mkdir(join(dir, 'impl', 'Ledger'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Ledger', 'ledger.go'), 'func ledger(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) { return nil, nil }\n', 'utf8');
    await writeFile(join(dir, 'impl', 'Ledger', 'record.go'), 'func record(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) { return nil, nil }\n', 'utf8');
    const result = await run(['check', join(dir, 'main.arc')]);
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.out, /W050|W052|W011/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A mixed-language module refuses a flat impl/<op>.mjs (A106), so a missing-body
// hint must not teach that layout: the author would follow it into an error.
const MIXED_SOURCE = `module mixed @0.1.0 {}

service Ledger {
  language: go

  contract {
    public op ledger(period: string) -> { total: int } {
      route: "GET /v1/ledger"
    }
  }
}

service Side {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}
`;

test('W050: a go body missing beside a node body names impl/<service>/<op>.go', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mixed-hint-'));
  try {
    await writeFile(join(dir, 'main.arc'), MIXED_SOURCE, 'utf8');
    await mkdir(join(dir, 'impl', 'Side'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Side', 'ping.mjs'), 'export function ping() { return "pong"; }\n', 'utf8');
    const result = await run(['check', join(dir, 'main.arc')]);
    assert.match(result.out, /W050/);
    assert.match(result.out, /add impl\/Ledger\/ledger\.go/);
    assert.doesNotMatch(result.out, /add impl\/ledger\.mjs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('W052: a node service beside go bodies names impl/<service>/<operation>.mjs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mixed-hint-'));
  try {
    await writeFile(join(dir, 'main.arc'), MIXED_SOURCE, 'utf8');
    await mkdir(join(dir, 'impl', 'Ledger'), { recursive: true });
    await writeFile(join(dir, 'impl', 'Ledger', 'ledger.go'), 'func ledger(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) { return nil, nil }\n', 'utf8');
    const result = await run(['check', join(dir, 'main.arc')]);
    assert.match(result.out, /W052/);
    assert.match(result.out, /add impl\/Side\/<operation>\.mjs/);
    assert.doesNotMatch(result.out, /add impl\/<operation>\.mjs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
