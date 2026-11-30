// ast --check is documented as the same gate as check. It used to run check()
// without the impl/ scanners, so a spec that check refused — a node body under a
// python service, say — printed "diagnostics": [] and exited 0. A CI step that
// reads the JSON saw a green gate on a module the compiler cannot build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;

function run(args: string[]): { out: string; err: string; code: number } {
  const r = spawnSync(process.execPath, ['bin/arcod.mjs', ...args], { encoding: 'utf8', cwd: root });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status ?? 1 };
}

const PYTHON_SPEC = [
  'module gate @0.1.0 {}',
  '',
  'service Api : http {',
  '  language: python',
  '',
  '  contract {',
  '    public op create(title: string) -> string {',
  '      route: "POST /v1/create"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const NODE_BODY = 'export async function create(input, io) {\n  return input.title;\n}\n';

test('ast --check runs the impl/ scanners check runs, and fails the same spec', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-ast-gate-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  await writeFile(join(dir, 'main.arc'), PYTHON_SPEC, 'utf8');
  await writeFile(join(dir, 'impl', 'create.mjs'), NODE_BODY, 'utf8');

  const check = run(['check', dir]);
  assert.equal(check.code, 1, check.out + check.err);
  assert.match(check.out, /A105/);

  const human = run(['ast', '--check', dir]);
  assert.equal(human.code, 1, 'the human ast gate exits on the error check names');
  assert.match(human.out, /A105/);

  const machine = run(['ast', '--check', '--json', dir]);
  assert.equal(machine.code, 1, 'the JSON ast gate keeps the exit code');
  const report = JSON.parse(machine.out) as { diagnostics: Array<{ code: string }> };
  assert.deepEqual(report.diagnostics.map((d) => d.code), ['A105'], 'the gate names the body check refuses');
});

test('ast --check stays clean on a module check accepts', () => {
  const r = run(['ast', '--check', '--json', 'examples/tasks-sql-py']);
  assert.equal(r.code, 0, r.out + r.err);
  const report = JSON.parse(r.out) as { diagnostics: unknown[] };
  assert.deepEqual(report.diagnostics, []);
});
