// B97: a body may import a relative module inside impl/ (owner decision
// 2026-11-24, issue #39). The generated service is one module, so the imported
// file is inlined as an IIFE chunk that returns its exports; each body binds
// what it needs inside its own function. This file pins the positive case and
// the three mistakes the owner named: leaving impl/, a missing file, a cycle --
// plus a package import, which the sandbox still refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { buildExample, implBodiesFor, implIgnoredDirs, implLibFor, implModulesFor } from '../src/build.ts';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const run = promisify(execFile);

const SPEC = `module importdemo @0.1.0 {
  meta {
    owner: "@test"
    status: "draft"
    since: "2026-11-28"
  }
}

service Words : http {
  contract {
    public op one(text: string) -> string {
      route: "POST /v1/one"
      post: result != null
    }

    public op two(text: string) -> string {
      route: "POST /v1/two"
      post: result != null
    }
  }
}
`;

const TOKENIZE = 'export function tokenize(text) { return String(text).split(/\\s+/).filter(Boolean); }\n';
const ONE = "import { tokenize } from './lib/tokenize.mjs';\n\nexport async function one(input) {\n  return { result: tokenize(input.text).join('|') };\n}\n";
const TWO = "import { tokenize as words } from './lib/tokenize.mjs';\n\nexport async function two(input) {\n  return { result: words(input.text).length };\n}\n";

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-imports-'));
  await writeFile(join(dir, 'main.arc'), SPEC);
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, 'impl', name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return dir;
}

test('two bodies import one module inside impl/ and both call it', async () => {
  const dir = await project({ 'lib/tokenize.mjs': TOKENIZE, 'one.mjs': ONE, 'two.mjs': TWO });
  try {
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const js = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    // One chunk for the module, whatever number of bodies import it.
    assert.equal((js.match(/const __arcodImplModule/g) ?? []).length, 1, 'the module is inlined once');
    assert.equal((js.match(/function tokenize\(/g) ?? []).length, 1, 'and its function once');
    // Each body binds the import inside its own function, so the names of two
    // bodies can never collide.
    assert.match(js, /async function implOne\(input\) \{\nconst \{ tokenize \} = __arcodImplModule0;/);
    assert.match(js, /async function implTwo\(input\) \{\nconst \{ tokenize: words \} = __arcodImplModule0;/);
    await run(process.execPath, ['--check', join(built.dir, 'service', 'index.mjs')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a side-effect import of a local module is inlined once and removed from the body', async () => {
  const dir = await project({
    'lib/register.mjs': 'globalThis.__registered = true;\n',
    'one.mjs': "import './lib/register.mjs';\n\nexport async function one(input) { return { result: String(input.text) }; }\n",
  });
  try {
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const js = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.equal((js.match(/const __arcodImplModule/g) ?? []).length, 1, 'the module is inlined once');
    assert.match(js, /globalThis\.__registered = true;/);
    assert.doesNotMatch(js, /import '\.\/lib\/register\.mjs'/);
    await run(process.execPath, ['--check', join(built.dir, 'service', 'index.mjs')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a side-effect import that leaves impl/ is refused', async () => {
  const dir = await project({
    'one.mjs': "import '../outside.mjs';\nexport async function one(input) { return { result: String(input.text) }; }\n",
  });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /impl\/one\.mjs/);
        assert.match(String(error.message), /leaves impl\//);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a side-effect import of a missing file is refused with the path named', async () => {
  const dir = await project({
    'one.mjs': "import './lib/absent.mjs';\nexport async function one(input) { return { result: String(input.text) }; }\n",
  });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /impl\/lib\/absent\.mjs/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an import that leaves impl/ is refused with the importing file named', async () => {
  const dir = await project({
    'one.mjs': "import { tokenize } from '../outside.mjs';\nexport async function one(input) { return { result: tokenize(input.text) }; }\n",
  });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /impl\/one\.mjs/);
        assert.match(String(error.message), /leaves impl\//);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an imported file that does not exist is refused with both paths named', async () => {
  const dir = await project({ 'one.mjs': "import { tokenize } from './lib/missing.mjs';\nexport async function one(input) { return { result: 'x' }; }\n" });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /impl\/one\.mjs/);
        assert.match(String(error.message), /impl\/lib\/missing\.mjs/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('impl/lib.mjs may not import: the build ships one module, not impl/', async () => {
  const dir = await project({
    'lib.mjs': "import { tokenize } from './lib/tokenize.mjs';\nexport function helper(text) { return tokenize(text).length; }\n",
    'lib/tokenize.mjs': TOKENIZE,
    'one.mjs': "export async function one(input) { return { result: helper(input.text) }; }\n",
  });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /impl\/lib\.mjs/);
        assert.match(String(error.message), /may not import/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A109 names the import line, not the top of the file', async () => {
  const dir = await project({
    'one.mjs': "const marker = 1;\n\nexport async function one(input) {\n  return { result: marker };\n}\nimport { tokenize } from './lib/missing.mjs';\n",
  });
  try {
    const found = check(parse(SPEC, 'main.arc'), {
      impl: await implBodiesFor(dir),
      implLib: await implLibFor(dir),
      implModules: await implModulesFor(dir),
    }).filter((item) => item.code === 'A109');
    assert.equal(found.length, 1);
    assert.equal(found[0].range.line, 6, 'the sixth line holds the import');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check names an import in impl/lib.mjs as A109 with its own hint', async () => {
  const dir = await project({
    'lib.mjs': "// shared helpers\nimport { tokenize } from './lib/tokenize.mjs';\nexport function helper(text) { return tokenize(text).length; }\n",
    'lib/tokenize.mjs': TOKENIZE,
    'one.mjs': "export async function one(input) { return { result: helper(input.text) }; }\n",
  });
  try {
    const found = check(parse(SPEC, 'main.arc'), {
      impl: await implBodiesFor(dir),
      implLib: await implLibFor(dir),
      implModules: await implModulesFor(dir),
    }).filter((item) => item.code === 'A109');
    assert.equal(found.length, 1);
    assert.equal(found[0].file, 'impl/lib.mjs');
    assert.equal(found[0].range.line, 2, 'the comment keeps the import on line 2');
    assert.match(found[0].message, /may not import/);
    assert.match(found[0].hint ?? '', /spliced into the service/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a cycle between two modules is refused and both are named', async () => {
  const dir = await project({
    'lib/a.mjs': "import { b } from './b.mjs';\nexport function a(n) { return b(n); }\n",
    'lib/b.mjs': "import { a } from './a.mjs';\nexport function b(n) { return a(n); }\n",
    'one.mjs': "import { a } from './lib/a.mjs';\nexport async function one(input) { return { result: a(1) }; }\n",
  });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      (error: any) => {
        assert.match(String(error.message), /import cycle/);
        assert.match(String(error.message), /impl\/lib\/a\.mjs/);
        assert.match(String(error.message), /impl\/lib\/b\.mjs/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a package import is still refused by the sandbox', async () => {
  const dir = await project({ 'one.mjs': "import { readFile } from 'node:fs/promises';\nexport async function one(input) { return { result: 'x' }; }\n" });
  try {
    await assert.rejects(
      () => buildExample(parse(SPEC, 'main.arc'), dir),
      /impl\/one\.mjs: body must not import a package \(only \.\/ inside impl\/\)/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// B97.2: the graph is also check's job, so the author learns before a build.
test('check resolves the import graph: a good import is quiet, a broken one is A109', async () => {
  const good = await project({ 'lib/tokenize.mjs': TOKENIZE, 'one.mjs': ONE });
  const bad = await project({ 'one.mjs': "import { tokenize } from './lib/missing.mjs';\nexport async function one(input) { return { result: 'x' }; }\n" });
  try {
    const mod = parse(SPEC, 'main.arc');
    const goodDiags = check(mod, {
      impl: await implBodiesFor(good),
      implLib: await implLibFor(good),
      implModules: await implModulesFor(good),
    }).filter((item) => item.code === 'A109');
    assert.deepEqual(goodDiags, [], 'a resolvable import is not a diagnostic');
    const badDiags = check(mod, {
      impl: await implBodiesFor(bad),
      implLib: await implLibFor(bad),
      implModules: await implModulesFor(bad),
    }).filter((item) => item.code === 'A109');
    assert.equal(badDiags.length, 1);
    assert.equal(badDiags[0].file, 'impl/one.mjs');
    assert.match(badDiags[0].message, /impl\/lib\/missing\.mjs/);
  } finally {
    await rm(good, { recursive: true, force: true });
    await rm(bad, { recursive: true, force: true });
  }
});

// A module folder is not a folder of dead bodies: impl/lib/x.mjs is bundled by
// its importers, so W051 ("the build never reads") would be false.
test('a folder an import reads is not reported as ignored (no W051)', async () => {
  const dir = await project({ 'lib/tokenize.mjs': TOKENIZE, 'one.mjs': ONE });
  try {
    const diags = check(parse(SPEC, 'main.arc'), {
      impl: await implBodiesFor(dir),
      implLib: await implLibFor(dir),
      implModules: await implModulesFor(dir),
      implIgnoredDirs: await implIgnoredDirs(dir),
    });
    assert.deepEqual(diags.filter((item) => item.code === 'W051'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


// B248: an alias export is a pair, not a name. \`export { tokenize as split }\`
// used to return an undefined \`split\` and leave \`export { ... };\` inside the
// IIFE -- the bundle was a syntax error the moment the service started.
test('a module exported under another name binds the local function', async () => {
  const dir = await project({
    'lib/words.mjs': 'function tokenize(text) { return String(text).split(/\\s+/).filter(Boolean); }\nexport { tokenize as split };\n',
    'one.mjs': "import { split } from './lib/words.mjs';\nexport async function one(input) { return { result: split(input.text).join('|') }; }\n",
  });
  try {
    const built = await buildExample(parse(SPEC, 'main.arc'), dir);
    const js = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.match(js, /return \{ split: tokenize \};/);
    assert.doesNotMatch(js, /export \{/);
    await run(process.execPath, ['--check', join(built.dir, 'service', 'index.mjs')]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an import must name a .mjs file', async () => {
  const dir = await project({ 'one.mjs': "import { tokenize } from './lib/tokenize.js';\nexport async function one(input) { return { result: 'x' }; }\n" });
  try {
    await assert.rejects(() => buildExample(parse(SPEC, 'main.arc'), dir), /must name a \.mjs file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('export default in an imported module is refused', async () => {
  const dir = await project({
    'lib/tokenize.mjs': 'export default function tokenize() { return []; }\n',
    'one.mjs': "import { tokenize } from './lib/tokenize.mjs';\nexport async function one(input) { return { result: 'x' }; }\n",
  });
  try {
    await assert.rejects(() => buildExample(parse(SPEC, 'main.arc'), dir), /export default is not supported in an impl module/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('importing a name the module does not export is refused', async () => {
  const dir = await project({
    'lib/tokenize.mjs': TOKENIZE,
    'one.mjs': "import { missing } from './lib/tokenize.mjs';\nexport async function one(input) { return { result: missing(input.text) }; }\n",
  });
  try {
    await assert.rejects(() => buildExample(parse(SPEC, 'main.arc'), dir), /impl\/lib\/tokenize\.mjs does not export missing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a namespace import is not a named import and is refused', async () => {
  const dir = await project({
    'lib/tokenize.mjs': TOKENIZE,
    'one.mjs': "import * as words from './lib/tokenize.mjs';\nexport async function one(input) { return { result: 'x' }; }\n",
  });
  try {
    await assert.rejects(() => buildExample(parse(SPEC, 'main.arc'), dir), /only named imports and side-effect imports/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a body that names io first is told to swap the parameters', async () => {
  const dir = await project({ 'one.mjs': "export async function one(io, input) { return { result: String(input.text) }; }\n" });
  try {
    await assert.rejects(() => buildExample(parse(SPEC, 'main.arc'), dir), /swap the parameters/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

