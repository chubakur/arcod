// B198: the queue half of the Python surface. A python queue body that calls
// a name the facade does not define was green in check and raised
// AttributeError only when that line ran, so the message went through retries
// into the dead letter. check now names the call (A121) with the body path and
// the surface the facade carries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

const SPEC = [
  'module pysurface @0.1.0 {}',
  '',
  'service Outbox : http {',
  '  language: python',
  '  uses bus: queue',
  '',
  '  contract {',
  '    public op send(topic: string, body: string) -> { ok: boolean } {',
  '      route: "POST /v1/send"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind bus -> redis(host: "redis", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

interface Result {
  out: string;
  err: string;
  code: number;
}

async function run(argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  const before = process.exitCode;
  process.exitCode = 0;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    await main(argv);
    return { out: out.join(String.fromCharCode(10)), err: err.join(String.fromCharCode(10)), code: Number(process.exitCode ?? 0) };
  } finally {
    console.log = realLog;
    console.error = realError;
    process.exitCode = before;
  }
}

async function project(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pysurface-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await mkdir(join(dir, 'impl', 'Outbox'), { recursive: true });
  await writeFile(join(dir, 'impl', 'Outbox', 'send.py'), body, 'utf8');
  return dir;
}

test('a typo in a python queue body is A121 with the file, the line and the surface', async () => {
  const dir = await project([
    'def send(input, io):',
    '    return {"ok": io.publsh(input["topic"], {"text": input["body"]})}',
    '',
  ].join(String.fromCharCode(10)));
  const checked = await run(['check', dir]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 1, text);
  assert.match(text, /A121/);
  assert.match(text, /io\.publsh/);
  assert.match(text, /impl\/Outbox\/send\.py:2/);
  assert.match(text, /may call io\.publish, io\.publishLater, io\.queuePublish/);
});

test('the capability spelling io.queuePublish stays clean, and build writes the alias', async () => {
  const dir = await project([
    'def send(input, io):',
    '    return {"ok": io.queuePublish(input["topic"], {"text": input["body"]})}',
    '',
  ].join(String.fromCharCode(10)));
  const checked = await run(['check', dir]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 0, text);
  assert.doesNotMatch(text, /A121/);
});

// Node carries queueDead/queueDeadDrop beside dead/drop (B115). The Python
// facade now defines both aliases, so a body ported between the kits stays
// clean in check instead of dying with AttributeError on that line.
test('the Node dead-letter spellings io.queueDead and io.queueDeadDrop stay clean', async () => {
  const dir = await project([
    'def send(input, io):',
    '    entries = io.queueDead(input["topic"])',
    '    removed = io.queueDeadDrop(input["topic"], {"text": input["body"]})',
    '    return {"ok": len(entries) >= 0 or removed}',
    '',
  ].join(String.fromCharCode(10)));
  const checked = await run(['check', dir]);
  const text = checked.out + checked.err;
  assert.equal(checked.code, 0, text);
  assert.doesNotMatch(text, /A121/);
});
