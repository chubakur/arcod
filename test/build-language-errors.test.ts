// Two build-time refusals had no test: a language the emitters do not know,
// and a Python body whose file name does not match the def inside it. Both are
// author mistakes that would otherwise surface as a service that starts but
// cannot answer, so the message must name the service/body and the reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const RUST_SPEC = [
  'module rustdemo @0.1.0 {}',
  '',
  'service Rust : http {',
  '  language: rust',
  '',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const PY_SPEC = [
  'module pybad @0.1.0 {}',
  '',
  'service Py : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-build-errors-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  return dir;
}

test('a language no emitter speaks is refused by name at build time', async () => {
  const dir = await project();
  try {
    await assert.rejects(
      () => buildExample(parse(RUST_SPEC, 'main.arc'), dir),
      /service Rust asks for language: rust, but this build emits node, go and python/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a Python body without its def is refused with the file and the signature', async () => {
  const dir = await project();
  try {
    await writeFile(join(dir, 'impl', 'ping.py'), 'print("not a body")\n');
    await assert.rejects(
      () => buildExample(parse(PY_SPEC, 'main.arc'), dir),
      /Python body impl\/ping\.py has no def ping\(input, io\) signature/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const GO_SPEC = [
  'module gobad @0.1.0 {}',
  '',
  'service GoSvc : http {',
  '  language: go',
  '',
  '  contract {',
  '    public op ping() -> string {',
  '      route: "GET /v1/ping"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

test('an empty Python body is refused with its file name', async () => {
  const dir = await project();
  try {
    await writeFile(join(dir, 'impl', 'ping.py'), '  \n\n');
    await assert.rejects(
      () => buildExample(parse(PY_SPEC, 'main.arc'), dir),
      /Python body impl\/ping\.py is empty/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty Go body is refused with its file name', async () => {
  const dir = await project();
  try {
    await writeFile(join(dir, 'impl', 'ping.go'), '  \n');
    await assert.rejects(
      () => buildExample(parse(GO_SPEC, 'main.arc'), dir),
      /Go body impl\/ping\.go is empty/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
