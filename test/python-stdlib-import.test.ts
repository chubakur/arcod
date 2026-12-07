// B202: a Python body could not import anything — arcod splices the function
// into main.py, whose header owns the imports. A body that needs hashlib wrote
// SHA-256 by hand. An allow-list of stdlib modules now moves the statement to
// the header and leaves the function alone; anything else is refused with the
// file and the line instead of becoming a NameError on the first request.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC = [
  'module pystdlib @0.1.0 {}',
  '',
  'service Digest : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op digest(text: string) -> { hex: string } {',
  '      route: "POST /v1/digest"',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

const BODY = [
  'import datetime',
  'import hashlib',
  'import json',
  '',
  'def digest(input, io):',
  '    stamp = datetime.datetime.now(datetime.timezone.utc).year',
  '    data = json.dumps({"text": input["text"], "year": stamp})',
  '    return {"hex": hashlib.sha256(input["text"].encode("utf-8")).hexdigest()}',
  '',
].join(String.fromCharCode(10));

async function project(body: string): Promise<{ dir: string; main: string; built: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-pystdlib-'));
  await writeFile(join(dir, 'main.arc'), SPEC, 'utf8');
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'impl', 'digest.py'), body, 'utf8');
  const built = await buildExample(parse(SPEC, 'main.arc'), dir);
  const main = await readFile(join(built.dir, 'service', 'main.py'), 'utf8');
  return { dir, main, built: join(built.dir, 'service') };
}

test('an allow-listed stdlib import moves to the header, once (B202)', async () => {
  const { main } = await project(BODY);
  assert.equal(main.match(/^import hashlib$/gm)?.length, 1);
  // datetime and json were already in the header: the body does not repeat them.
  assert.equal(main.match(/^import datetime$/gm)?.length, 1);
  assert.equal(main.match(/^import json$/gm)?.length, 1);
  // The import left the function; the call stayed.
  assert.doesNotMatch(main, /def digest\(input, io\):\n\s+import /);
  assert.match(main, /hashlib\.sha256\(input\["text"\]\.encode\("utf-8"\)\)/);
});

test('a from-import of an allow-listed module is carried too (B202)', async () => {
  const body = [
    'from datetime import timezone',
    '',
    'def digest(input, io):',
    '    return {"hex": str(timezone.utc), "text": input["text"]}',
    '',
  ].join(String.fromCharCode(10));
  const { main, built, dir } = await project(body);
  assert.equal(main.match(/^from datetime import timezone$/gm)?.length, 1);
  // The header already has `import datetime`; a from-import is its own line and
  // must not be folded into it.
  assert.equal(main.match(/^import datetime$/gm)?.length, 1);
  // py_compile is the build's own gate for a body it spliced.
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(built, 'main.py')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, (compiled.stdout || '') + (compiled.stderr || ''));
  assert.ok(dir);
});

test('an import outside the allow-list is refused by name and line (B202)', async () => {
  const body = [
    'import requests',
    '',
    'def digest(input, io):',
    '    return {"hex": requests.utils.quote(input["text"])}',
    '',
  ].join(String.fromCharCode(10));
  await assert.rejects(async () => { await project(body); }, (error: unknown) => {
    const message = String((error as Error).message);
    assert.match(message, /impl\/digest\.py:1 imports requests/);
    assert.match(message, /may import base64, csv, datetime, hashlib, hmac, json, math, re/);
    return true;
  });
});

test('a stdlib body runs: SHA-256 of "abc" is the published vector (B202)', async () => {
  const { dir, built } = await project(BODY);
  await writeFile(
    join(dir, 'run_digest.py'),
    [
      'import json',
      'import os',
      'import sys',
      'sys.path.insert(0, os.environ["SERVICE_DIR"])',
      'import main',
      'print(json.dumps(main.digest({"text": "abc"}, main.IO)))',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const result = spawnSync('python3', [join(dir, 'run_digest.py')], {
    encoding: 'utf8',
    cwd: built,
    env: { ...process.env, SERVICE_DIR: built },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  assert.equal(out.hex, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});


// B268: csv formats rows into any object with write(); it never opens a file
// or a socket, so a report body may import it instead of hand-rolling quoting.
// The header owns the import and the body writes into a local sink.
test('csv is allow-listed and writes rows into a local sink (B268)', async () => {
  const body = [
    'import csv',
    '',
    'class Sink:',
    '    def __init__(self):',
    '        self.parts = []',
    '',
    '    def write(self, text):',
    '        self.parts.append(text)',
    '',
    'def digest(input, io):',
    '    sink = Sink()',
    '    writer = csv.writer(sink)',
    '    writer.writerow(["id", "amount", "note"])',
    '    writer.writerow(["1", "10.50", input["text"]])',
    '    return {"hex": "".join(sink.parts)}',
    '',
  ].join(String.fromCharCode(10));
  const { main, built, dir } = await project(body);
  assert.equal(main.match(/^import csv$/gm)?.length, 1, 'the header imports csv once');
  assert.doesNotMatch(main, /def digest\(input, io\):\n\s+import /);
  const compiled = spawnSync('python3', ['-m', 'py_compile', join(built, 'main.py')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, (compiled.stdout || '') + (compiled.stderr || ''));

  await writeFile(
    join(dir, 'run_csv.py'),
    [
      'import json',
      'import os',
      'import sys',
      'sys.path.insert(0, os.environ["SERVICE_DIR"])',
      'import main',
      'print(json.dumps(main.digest({"text": "a,b"}, main.IO)))',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  const result = spawnSync('python3', [join(dir, 'run_csv.py')], {
    encoding: 'utf8',
    cwd: built,
    env: { ...process.env, SERVICE_DIR: built },
  });
  assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  const out = JSON.parse(result.stdout.trim().split(String.fromCharCode(10)).pop()!);
  assert.equal(out.hex, 'id,amount,note\r\n1,10.50,"a,b"\r\n', 'csv quoted the comma itself');
});
