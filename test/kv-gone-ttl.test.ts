// B181: the body facade's `io.takeIf` read `CONFIG.goneTtlMs`, and nothing
// ever defined that name — the generated CONFIG carried ttlMs and instant
// only. On redis the call therefore sent `SET gone:<id> 1 PX undefined`, which
// redis refuses, so the one-time-message read answered 500 exactly once (after
// the record was deleted); the memory driver hid it by adding undefined to the
// clock, which is NaN, which compares false against every deadline and so kept
// the marker forever by accident.
//
// Two rules now hold and this test pins both: the config names the marker's
// ttl, and a ttl of zero means "no expiry" rather than "PX 0", in the scripts
// as well as in the in-process driver.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';

const NO_TTL_SPEC = [
  'module notes @0.1.0 {}',
  '',
  'use capability arcod.std.kv @1',
  '',
  'type Key = string',
  'error NotFound',
  'error Gone',
  '',
  'service Api : http {',
  '  language: node',
  '  uses store: kv',
  '',
  '  contract {',
  '    public op create(body: string) -> { id: string } {',
  '      route: "POST /notes"',
  '      status: 201',
  '    }',
  '',
  '    public op read(id: Key) -> string {',
  '      route: "GET /notes/:id"',
  '      errors: NotFound, Gone',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '}',
  '',
].join('\n');

const source = emitService(parse(NO_TTL_SPEC, 'main.arc'), {});

test('the generated config names the gone marker ttl', () => {
  // A service that declares no ttl keeps ttlMs 0, and the marker follows it.
  // The config is emitted as JSON, so the key arrives quoted.
  assert.match(source, /"ttlMs": 0,/);
  assert.match(source, /"goneTtlMs": 0,/);
});

test('a ttl of zero writes a marker without an expiry', () => {
  // Redis refuses PX 0 and PX undefined, and an in-process marker must not
  // live forever by accident, so both take paths branch on zero.
  assert.ok(source.includes("if ARGV[1] == '0' then"), 'the take script has no zero-ttl branch');
  assert.ok(source.includes("if ARGV[2] == '0' then"), 'the takeIf script has no zero-ttl branch');
  assert.ok(
    source.includes("expires: Number(ttlMs) > 0 ? Date.now() + Number(ttlMs) : Infinity"),
    'the in-process marker does not treat a zero ttl as "no expiry"',
  );
});
