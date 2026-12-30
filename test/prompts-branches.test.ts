// The compact prompt is the task a local model sees. These cases pin the
// branches an ordinary CRUD service never touches: a wildcard route's
// request() helper, named success statuses, a download body, the service
// rules that mention an operation, and the auth guard note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { buildPrompts } from '../src/prompts.ts';

function prompt(source: string, op: string, format: 'compact' | 'full' = 'compact'): string {
  const set = buildPrompts(parse(source, 'main.arc'), { format });
  const task = set.tasks.find((item) => item.op === op);
  assert.ok(task, 'prompt for ' + op + ' exists');
  return task.prompt;
}

test('a wildcard http route gets the request() helper in its prompt', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'service Files : http {',
    '  contract {',
    '    public op rest() -> string {',
    '      route: "GET /v1/files/*"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const promptText = prompt(source, 'rest', 'full');
  assert.match(promptText, /request\(\) -> \{ method, path, suffix, query, headers \} \| null/);
  // An ANY route gets the same helper.
  const anyRoute = prompt(source.replace('route: "GET /v1/files/*"', 'route: "ANY /v1/files"'), 'rest', 'full');
  assert.match(anyRoute, /request\(\)/);
});

test('named success statuses appear in the out line and the answer note', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'service Items : http {',
    '  contract {',
    '    public op create(id: string) -> string {',
    '      route: "POST /v1/items"',
    '      status: created 201, existed 200',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const promptText = prompt(source, 'create');
  assert.match(promptText, /out: \{ result: string \}, status: 'created' \| 'existed'/);
  assert.match(promptText, /Answer status: "created" \(201\) or "existed" \(200\)/);
  // The full format carries the same names.
  assert.match(prompt(source, 'create', 'full'), /status: 'created' \| 'existed'/);
});

test('a file download operation teaches the body its bytes answer', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'use capability arcod.std.blob @1',
    'error NotFound',
    '',
    'service Files : http {',
    '  uses files: blob',
    '  contract {',
    '    public op report(id: string) -> bytes {',
    '      route: "GET /v1/report/:id"',
    '      file: "text/csv", "report.csv"',
    '      errors: NotFound',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind files -> s3(host: "s3", port: 9000)',
    '}',
    '',
  ].join('\n');
  const promptText = prompt(source, 'report');
  assert.match(promptText, /file: the body is the download, served as text\/csv with filename "report\.csv"/);
  assert.match(promptText, /return bytes \(Uint8Array\) or one string, never a record and never JSON\.stringify/);
});

test('service rules reach only the operations they name, with takeIf when kv is used', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'use capability arcod.std.kv @1',
    'error Gone',
    '',
    'service Box : http {',
    '  uses store: kv(ttl: 60s)',
    '  rules {',
    '    invariant read.at_most_once: once(read, by: id, else: Gone)',
    '    atomic read { get; del }',
    '    atomic other { get; del }',
    '  }',
    '  contract {',
    '    public op read(id: string) -> string {',
    '      route: "GET /v1/items/:id"',
    '    }',
    '    public op other(id: string) -> string {',
    '      route: "GET /v1/other/:id"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> redis(host: "kv")',
    '}',
    '',
  ].join('\n');
  const read = prompt(source, 'read');
  assert.match(read, /atomic: takeIf\(id, expected\)/, 'kv uses the atomic takeIf step');
  assert.match(read, /once\(read/, 'the invariant naming read is shown');
  assert.ok(!read.includes('atomic other'), 'another operation\'s atomic rule is left out');
});

test('an atomic rule on a non-kv service keeps its own steps', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'use capability arcod.std.sql @1',
    '',
    'service Box : http {',
    '  uses store: sql',
    '  rules {',
    '    atomic read { get; del }',
    '    invariant box.one: count(read) <= 1',
    '  }',
    '  contract {',
    '    public op read(id: string) -> string {',
    '      route: "GET /v1/items/:id"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const promptText = prompt(source, 'read');
  assert.match(promptText, /atomic: get; del/);
  assert.match(promptText, /count\(read\)/);
});

test('an auth operation is told the runtime already ran the guards', () => {
  const source = [
    'module probes @0.1.0 {}',
    '',
    'use capability arcod.std.identity @1',
    '',
    'service Vault : http {',
    '  uses auth: identity',
    '  contract {',
    '    auth op mine() -> string {',
    '      route: "GET /v1/mine"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind auth -> keycloak()',
    '}',
    '',
  ].join('\n');
  assert.match(prompt(source, 'mine'), /guards: the runtime already rejected anonymous \(401\) and non-owner \(403\) callers/);
});
