// B396/B397: bundling a locked module whose internal service is Python or Go.
// The Node bundle path is covered through the CLI builds; this suite calls
// bundleUsedModules directly so the kit branches are exercised in-process:
// body loaders, dialect selection, the optional runtime files and the
// BundleError refusals that stop a build before half a kit is emitted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { bundleUsedModules, BundleError, bundleServiceKey, type BundleUsedModulesOptions } from '../src/bundle-modules.ts';

async function bundle(spec: string, options: BundleUsedModulesOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'arcod-bundle-kits-'));
  try {
    const module = parse(spec, 'main.arc');
    return await bundleUsedModules(root, { modules: [{ name: 'shared.kit', version: '1.0.0', module }], problems: [] }, options);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function paths(entries: Array<[string, string]>): string[] {
  return entries.map(([path]) => path).sort();
}

function source(entries: Array<[string, string]>, path: string): string {
  const found = entries.find(([item]) => item === path);
  assert.ok(found, 'expected ' + path + ' in ' + paths(entries).join(', '));
  return found[1];
}

const BASE = 'modules/shared.kit/1.0.0/service/';

const PY_EMPTY = [
  'module shared.kit @1.0.0 {}',
  '',
  'service Py : http {',
  '  language: python',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const PY_SQL_ONLY = [
  'module shared.kit @1.0.0 {}',
  '',
  'type Doc = { id: string }',
  '',
  'service Py : http {',
  '  language: python',
  '  uses store: sql',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const PY_REFUSED = [
  'module shared.kit @1.0.0 {}',
  '',
  'service Py : http {',
  '  language: python',
  '  uses mail: mail',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const GO_PLAIN = [
  'module shared.kit @1.0.0 {}',
  '',
  'service GoSvc : http {',
  '  language: go',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const GO_SQL = [
  'module shared.kit @1.0.0 {}',
  '',
  'type Doc = { id: string }',
  '',
  'service GoSvc : http {',
  '  language: go',
  '  uses cache: kv',
  '  uses store: sql',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

const GO_ALL = [
  'module shared.kit @1.0.0 {}',
  '',
  'use capability arcod.std.queue @1',
  'use capability arcod.std.identity @1',
  'use capability arcod.std.blob @1',
  'use capability arcod.std.vector @1',
  'use capability arcod.std.stream @1',
  'use capability arcod.std.olap @1',
  'use capability arcod.std.mail @1',
  '',
  'service GoSvc : http {',
  '  language: go',
  '  uses events: queue',
  '  uses auth: identity',
  '  uses files: blob',
  '  uses vec: vector',
  '  uses live: stream',
  '  uses analytics: olap',
  '  uses mail: mail',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

test('a Python service without uses keeps no facade and tolerates guards off', async () => {
  const built = await bundle(PY_EMPTY, { guards: 'off' });
  assert.deepEqual(paths(built.files), ['modules.json', BASE + 'Dockerfile', BASE + 'main.py']);
  const dockerfile = source(built.files, BASE + 'Dockerfile');
  assert.match(dockerfile, /COPY main\.py \.\//);
  assert.doesNotMatch(dockerfile, /pip install/, 'no sql and no vector means no client');
  const main = source(built.files, BASE + 'main.py');
  assert.match(main, /\/v1\/ping/);
  assert.equal(built.entries[0]!.language, 'python');
});

test('a Python sql service names the dialect and carries the body and its imports', async () => {
  const seen: Array<{ names: string[]; single: boolean }> = [];
  const built = await bundle(PY_SQL_ONLY, {
    dialect: 'postgres',
    pythonBodies: async (_root, names, single) => {
      seen.push({ names, single });
      return [{ bodies: { ping: 'def ping(input, io):\n    return "marker-body"\n' }, imports: ['import math'] }];
    },
  });
  assert.deepEqual(seen, [{ names: ['Py'], single: true }]);
  const dockerfile = source(built.files, BASE + 'Dockerfile');
  assert.match(dockerfile, /COPY main\.py arcodsql\.py \.\//);
  assert.match(dockerfile, /psycopg/, 'postgres picks the psycopg client');
  assert.ok(built.files.some(([path]) => path === BASE + 'arcodsql.py'), 'sql carries arcodsql.py');
  const main = source(built.files, BASE + 'main.py');
  assert.match(main, /marker-body/, 'the loaded body is spliced');
  assert.match(main, /import math/, 'the body imports travel');
});

test('a Python sql service defaults to the mysql client when no dialect is chosen', async () => {
  const built = await bundle(PY_SQL_ONLY, {
    pythonBodies: async () => [{ bodies: { ping: 'def ping(input, io):\n    return "no-imports"\n' } }],
  });
  const dockerfile = source(built.files, BASE + 'Dockerfile');
  assert.match(dockerfile, /COPY main\.py arcodsql\.py \.\//);
  assert.match(dockerfile, /mysql/, 'the default dialect is mysql');
  assert.match(source(built.files, BASE + 'main.py'), /no-imports/, 'a body without imports still splices');
});

test('a Python vector service carries arcodio and installs psycopg without sql', async () => {
  const vectorOnly = PY_EMPTY.replace('  language: python', '  language: python\n  uses vec: vector');
  const built = await bundle(vectorOnly);
  assert.ok(built.files.some(([path]) => path === BASE + 'arcodio.py'), 'vector needs the facade');
  assert.ok(!built.files.some(([path]) => path === BASE + 'arcodsql.py'), 'no sql, no sql module');
  const dockerfile = source(built.files, BASE + 'Dockerfile');
  assert.match(dockerfile, /COPY main\.py arcodio\.py \.\//);
  assert.match(dockerfile, /pip install.*psycopg/);
});

test('a Python service the kit does not carry is refused with the module and service named', async () => {
  await assert.rejects(
    () => bundle(PY_REFUSED),
    (error: Error) => error instanceof BundleError && /shared\.kit@1\.0\.0: service Py asks for python, but the Python kit does not carry uses mail: mail/.test(error.message),
  );
});

test('a Go service without uses emits only the base kit and tolerates a missing body loader', async () => {
  const built = await bundle(GO_PLAIN);
  assert.deepEqual(paths(built.files), [
    'modules.json',
    BASE + 'Dockerfile',
    BASE + 'arcodio/arcodio.go',
    BASE + 'go.mod',
    BASE + 'main.go',
    BASE + 'ops.go',
  ]);
  assert.equal(built.entries[0]!.language, 'go');
});

test('a Go sql service picks mysql by default and postgres when asked', async () => {
  const mysql = await bundle(GO_SQL);
  assert.ok(mysql.files.some(([path]) => path === BASE + 'arcodio/mysql.go'));
  assert.ok(!mysql.files.some(([path]) => path === BASE + 'arcodio/pg.go'));
  const pg = await bundle(GO_SQL, { dialect: 'postgres' });
  assert.ok(pg.files.some(([path]) => path === BASE + 'arcodio/pg.go'));
  assert.ok(!pg.files.some(([path]) => path === BASE + 'arcodio/mysql.go'));
});

test('a Go vector service gets the pg client beside vector and its loaded helpers', async () => {
  const built = await bundle(GO_ALL, {
    goBodies: async (_root, names, single) => [{ bodies: { ping: '// marker-go-body' }, helpers: ['// marker-go-helper'] }],
  });
  const pathsSeen = paths(built.files);
  for (const rel of ['arcodio/identity.go', 'arcodio/queue.go', 'arcodio/blob.go', 'arcodio/vector.go', 'arcodio/stream.go', 'arcodio/olap.go', 'arcodio/mail.go', 'arcodio/pg.go']) {
    assert.ok(pathsSeen.includes(BASE + rel), 'expected ' + rel + ' in ' + pathsSeen.join(', '));
  }
  assert.ok(!pathsSeen.includes(BASE + 'arcodio/mysql.go'), 'vector forces the pg client');
  const ops = source(built.files, BASE + 'ops.go');
  assert.match(ops, /marker-go-body/);
  assert.match(ops, /marker-go-helper/);
});

test('a Go service the kit does not carry is refused by name', async () => {
  const llm = GO_PLAIN.replace('  language: go', '  language: go\n  uses ai: llm');
  await assert.rejects(
    () => bundle(llm),
    (error: Error) => error instanceof BundleError && /shared\.kit@1\.0\.0: service GoSvc asks for go, but the Go kit does not carry llm/.test(error.message),
  );
});

test('a Go ServiceMux pattern collision is refused before any file is emitted', async () => {
  const clash = [
    'module shared.kit @1.0.0 {}',
    '',
    'type ItemId = uuid',
    '',
    'service GoSvc : http {',
    '  language: go',
    '  contract {',
    '    public op read(id: ItemId) -> string {',
    '      route: "GET /v1/items/:id"',
    '    }',
    '',
    '    public op show(key: ItemId) -> string {',
    '      route: "GET /v1/items/:key"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  await assert.rejects(
    () => bundle(clash),
    (error: Error) => error instanceof BundleError && /Go ServeMux would panic on GET \/v1\/items\/\{id\} is read and show/.test(error.message),
  );
});

test('bundleServiceKey names the first service service and later ones by kebab name', () => {
  assert.equal(bundleServiceKey({ name: 'Orders' }, 0), 'service');
  assert.equal(bundleServiceKey({ name: 'PyTools' }, 1), 'service-py-tools');
});

const NODE_SPEC = [
  'module shared.kit @1.0.0 {}',
  '',
  'service Web : http {',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {}',
  '',
].join('\n');

test('a Node module service uses its impl loader and library', async () => {
  const loads: string[][] = [];
  const built = await bundle(NODE_SPEC, {
    nodeImpl: async (_root, names) => {
      loads.push(names);
      return {
        bodies: { ping: 'export async function ping() { return { result: "node-marker" }; }' },
        lib: 'export const libMarker = 1;',
      };
    },
  });
  assert.deepEqual(loads, [['Web']]);
  const index = source(built.files, BASE + 'index.mjs');
  assert.match(index, /node-marker/);
  assert.match(index, /libMarker/);
  assert.equal(built.entries[0]!.language, 'node');

});

test('a reference bundle emits the kit without calling the body loaders', async () => {
  const built = await bundle(PY_EMPTY, {
    reference: true,
    pythonBodies: async () => {
      throw new Error('a reference bundle must not read impl bodies');
    },
  });
  assert.ok(built.files.some(([path]) => path === BASE + 'main.py'));
});

test('a Go body loader without helpers still emits ops.go', async () => {
  const built = await bundle(GO_PLAIN, {
    goBodies: async () => [{ bodies: { ping: '// go-body-only' } }],
  });
  const ops = source(built.files, BASE + 'ops.go');
  assert.match(ops, /go-body-only/);
});

test('modules.json records each service with the sha256 of its primary file', async () => {
  const spec = [
    'module shared.kit @1.0.0 {}',
    '',
    'service Py : http {',
    '  language: python',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/ping"',
    '    }',
    '  }',
    '}',
    '',
    'service GoSvc : http {',
    '  language: go',
    '  contract {',
    '    public op ping() -> string {',
    '      route: "GET /v1/go-ping"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {}',
    '',
  ].join('\n');
  const built = await bundle(spec);
  assert.deepEqual(built.entries.map((entry) => entry.service + ':' + entry.language + ':' + entry.file), [
    'Py:python:modules/shared.kit/1.0.0/service/main.py',
    'GoSvc:go:modules/shared.kit/1.0.0/service-go-svc/main.go',
  ]);
  for (const entry of built.entries) {
    const emitted = source(built.files, entry.file);
    assert.equal(entry.sha256, createHash('sha256').update(emitted).digest('hex'));
  }
  const manifest = JSON.parse(source(built.files, 'modules.json'));
  assert.deepEqual(manifest, { modules: built.entries });
});
