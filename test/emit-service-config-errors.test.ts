// Emission branches around CONFIG and ERRORS that examples do not all hit:
// declared error fields/status, the Gone consumed error, migrations: manual
// and guards: off.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';

const CONFIG_SPEC = [
  'module cfg @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'error Locked status 423 { until: string }',
  'error Gone',
  'service S : http {',
  '  migrations: manual',
  '  uses store: kv',
  '  contract {',
  '    public op create(x: string) -> string { route: "POST /v1/c" errors: Locked, Gone }',
  '    public op read(id: string) -> string { route: "GET /v1/r/:id" errors: Gone }',
  '  }',
  '}',
].join('\n');

test('config carries migrateOnBoot, Gone consumed error and guards off', () => {
  const mod = parse(CONFIG_SPEC, 'cfg.arc');
  const out = emitService(mod, {
    guards: 'off',
    impl: {
      create: 'export async function create() { return { result: "ok" }; }',
      read: 'export async function read() { return { result: "ok" }; }',
    },
  });
  assert.match(out, /"migrateOnBoot": false/);
  assert.match(out, /"consumedError": "Gone"/);
  assert.match(out, /"guards": "off"/);
  assert.match(out, /const ERRORS = \{[\s\S]*?"Locked": \{[\s\S]*?"status": 423,[\s\S]*?"fields": \[[\s\S]*?"until"/);
  assert.match(out, /"Gone": \{[\s\S]*?"status": 410,[\s\S]*?"message": "already consumed"/);
});
