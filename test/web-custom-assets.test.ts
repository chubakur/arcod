import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';

const head = 'module custom @0.1.0 {}\n';
const SPEC = head + [
  'service Api : http {',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'ui Web {',
  '  kind: spa',
  '  route: "/"',
  '  title: "Custom frontend"',
  '  assets: "frontend"',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

function a147(source: string): string[] {
  return check(parse(source, 'main.arc')).filter((item) => item.code === 'A147').map((item) => item.message);
}

test('assets survives parse and fmt', () => {
  const source = head + 'ui Web {\n  kind: spa\n  assets: "frontend/dist"\n}\n';
  const out = formatSource(source, 'main.arc');
  assert.match(out, /^  assets: "frontend\/dist"$/m);
  assert.equal(formatSource(out, 'main.arc'), out, 'stable on a second pass');
});

test('check accepts a custom assets page without generated-layout warnings', () => {
  const diags = check(parse(SPEC, 'main.arc'));
  assert.deepEqual(diags.filter((item) => item.code === 'A147'), []);
  assert.equal(diags.filter((item) => item.code === 'A042').length, 0);
});

test('A147 refuses an absolute, escaping or empty assets path', () => {
  for (const bad of ['', '/web', '../web', 'web/../x', 'web//x', 'web\\x']) {
    const source = SPEC.replace('assets: "frontend"', 'assets: ' + JSON.stringify(bad));
    assert.ok(a147(source).length > 0, 'path should be refused: ' + JSON.stringify(bad));
  }
});

test('A147 refuses generated-page clauses beside assets', () => {
  const variants = [
    SPEC.replace('  assets: "frontend"', '  layout: forms\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  render: ssr\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  locale: "ru"\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  theme: dark\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  start: Api.ping\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  route: "/app"\n  assets: "frontend"'),
    SPEC.replace('  assets: "frontend"', '  assets: "frontend"\n  slide "One" {\n    body: "Hello"\n  }'),
  ];
  for (const source of variants) {
    assert.ok(a147(source).length > 0, 'variant should be refused:\n' + source);
  }
});

test('build copies the custom frontend tree byte-for-byte into the web context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-custom-ui-'));
  try {
    await mkdir(join(root, 'frontend', 'assets'), { recursive: true });
    const html = '<!doctype html><title>My frontend</title><script src="app.js"></script>\n';
    const js = 'document.body.append("hello");\n';
    const binary = Buffer.from([0, 1, 2, 3, 254, 255]);
    await writeFile(join(root, 'main.arc'), SPEC);
    await writeFile(join(root, 'frontend', 'index.html'), html);
    await writeFile(join(root, 'frontend', 'app.js'), js);
    await writeFile(join(root, 'frontend', 'assets', 'logo.bin'), binary);
    // A browser-side .mjs is not a backend impl body and must not be syntax-checked
    // as one (this file is intentionally not valid JavaScript for the backend).
    await writeFile(join(root, 'frontend', 'browser.mjs'), 'export const broken = ;\n');
    await writeFile(join(root, 'frontend', '.DS_Store'), 'finder\n');

    const result = await buildExample(parse(SPEC, 'main.arc'), root);
    const web = join(result.dir, 'web');
    assert.equal(await readFile(join(web, 'index.html'), 'utf8'), html);
    assert.equal(await readFile(join(web, 'app.js'), 'utf8'), js);
    assert.deepEqual(await readFile(join(web, 'assets', 'logo.bin')), binary);
    assert.equal(await readFile(join(web, 'browser.mjs'), 'utf8'), 'export const broken = ;\n');
    const nginx = await readFile(join(web, 'nginx.conf'), 'utf8');
    assert.match(nginx, /location \/v1\/ping \{/);
    assert.match(nginx, /proxy_pass http:\/\/service:3000;/);
    const dockerfile = await readFile(join(web, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /COPY \. \/usr\/share\/nginx\/html/);
    const compose = await readFile(join(result.dir, 'docker-compose.yml'), 'utf8');
    assert.match(compose, /\n  web:\n/);
    assert.ok(existsSync(join(web, 'app.js')));
    assert.equal(existsSync(join(web, '.DS_Store')), false, '.DS_Store is skipped, not copied');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('build re-applies the lexical assets rule even without check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-custom-ui-escape-'));
  try {
    const spec = SPEC.replace('assets: "frontend"', 'assets: "../escape"');
    await writeFile(join(root, 'main.arc'), spec);
    await assert.rejects(buildExample(parse(spec, 'main.arc'), root),
      /ui assets: assets path cannot contain empty, "\." or "\.\." segments/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('build refuses a FIFO inside the assets tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-custom-ui-fifo-'));
  try {
    await writeFile(join(root, 'main.arc'), SPEC);
    await mkdir(join(root, 'frontend'), { recursive: true });
    await writeFile(join(root, 'frontend', 'index.html'), '<!doctype html>\n');
    execFileSync('mkfifo', [join(root, 'frontend', 'pipe')]);
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /ui assets contains a special file: frontend\/pipe/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('build refuses a symlinked assets directory and a plain file in its place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-custom-ui-link-'));
  try {
    await writeFile(join(root, 'main.arc'), SPEC);
    const outside = join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'index.html'), '<!doctype html>\n');
    await symlink(outside, join(root, 'frontend'));
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /ui assets directory cannot be a symbolic link: frontend/);

    await rm(join(root, 'frontend'));
    await writeFile(join(root, 'frontend'), 'not a directory\n');
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /ui assets path is not a directory: frontend/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('build refuses missing assets, missing index and reserved files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-custom-ui-bad-'));
  try {
    await writeFile(join(root, 'main.arc'), SPEC);
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /ui assets directory not found: frontend/);

    await mkdir(join(root, 'frontend'), { recursive: true });
    await writeFile(join(root, 'frontend', 'app.js'), 'console.log(1);\n');
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /must contain index\.html/);

    await writeFile(join(root, 'frontend', 'index.html'), '<!doctype html>\n');
    await writeFile(join(root, 'frontend', 'nginx.conf'), 'server {}\n');
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /cannot contain nginx\.conf/);
    await rm(join(root, 'frontend', 'nginx.conf'));

    await writeFile(join(root, 'outside.txt'), 'secret\n');
    await symlink(join(root, 'outside.txt'), join(root, 'frontend', 'leak.txt'));
    await assert.rejects(buildExample(parse(SPEC, 'main.arc'), root), /symbolic link/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
