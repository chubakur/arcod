// B172 live half: a file that carries two Go bodies must compile and answer
// both routes. The text test reads ops.go; only the toolchain can say whether
// ServeMux registers both patterns and whether splicing one text twice broke
// the package (opArchive redeclared was the old failure).
//
// Skipped while no Go toolchain is on PATH (a plain checkout without Go).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = `module gobodylive @0.1.0 {}

service Catalog : http {
  language: go

  contract {
    public op validate(name: string) -> string {
      route: "POST /v1/validate"
    }

    public op archive(name: string) -> string {
      route: "POST /v1/archive"
    }
  }
}

environment dev {}
`;

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

function body(symbol: string, prefix: string): string {
  return (
    'func op' + symbol + '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\tname, _ := in["name"].(string)\n' +
    '\treturn "' + prefix + '" + name, nil\n' +
    '}\n'
  );
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url);
}

test(
  'a go file with two bodies compiles and answers both routes',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gobody-live-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      // One file, two operations: the shape that used to fail one route.
      await writeFile(join(implDir, 'validate.go'), body('Validate', 'valid:') + '\n' + body('Archive', 'archived:'), 'utf8');
      await buildExample(parse(spec, 'main.arc'), dir, { implDir });
      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);
      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
      await waitForHealth(url);
      const post = async (path: string, name: string): Promise<{ status: number; text: string }> => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        return { status: response.status, text: await response.text() };
      };
      const validate = await post('/v1/validate', 'kn');
      assert.equal(validate.status, 201, 'validate answered ' + validate.status + ': ' + validate.text);
      assert.equal(JSON.parse(validate.text), 'valid:kn');
      const archive = await post('/v1/archive', 'old');
      assert.equal(archive.status, 201, 'archive answered ' + archive.status + ': ' + archive.text);
      assert.equal(JSON.parse(archive.text), 'archived:old');
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
