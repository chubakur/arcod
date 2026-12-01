// B177: a go service has no index.mjs, so runExamples used to spawn node on a
// file the build never wrote and answer "service did not start" without naming
// the language. The harness now refuses with the one working route (--url)
// instead of an ENOENT. This pins that message so a future go runner replaces
// it deliberately, with a test.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { runExamples } from '../src/test.ts';

const SPEC = [
  'module gometer @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  '',
  'service Meter : http {',
  '  language: go',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op peek(key: Key) -> { ok: bool } {',
  '      route: "GET /peek/:key"',
  '    }',
  '  }',
  '',
  '  examples {',
  '    example answers {',
  '      when {',
  '        let reply = peek("k")',
  '      }',
  '      then {',
  '        reply.ok is true',
  '      }',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  deploy docker',
  '}',
  '',
].join('\n');

test('arcod test names a go service instead of spawning a missing index.mjs', async () => {
  const mod = parse(SPEC, 'main.arc');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-run-hint-'));
  const built = await buildExample(mod, dir, {});
  await assert.rejects(
    () => runExamples(mod, built.dir),
    (error: Error) => {
      assert.match(error.message, /service Meter is language: go/);
      assert.match(error.message, /arcod test does not start a go service yet/);
      assert.match(error.message, /--url/);
      return true;
    },
  );
});

// --url is the documented route: with an external base, the harness never
// starts the service at all, so a go module is testable against a running one
// and the refusal must not block it.
test('an external base skips the go refusal', async () => {
  const mod = parse(SPEC, 'main.arc');
  const dir = await mkdtemp(join(tmpdir(), 'arcod-go-run-hint-url-'));
  const built = await buildExample(mod, dir, {});
  const report = await runExamples(mod, built.dir, { baseUrl: 'http://127.0.0.1:1' });
  // The example itself fails (nothing listens on port 1), and that is fine:
  // what matters is that the go refusal did not throw before a single request.
  assert.equal(report.examples.length, 1);
  assert.equal(report.examples[0].ok, false);
});
