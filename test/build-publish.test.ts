// publishTree swaps the staging directory in only after every file is written;
// a failed swap must restore the previous tree, not leave the project with no
// build at all. The move is injected so the failure is deterministic instead
// of racing a filesystem permission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishTree } from '../src/build.ts';

test('a failed swap puts the previous tree back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-publish-'));
  try {
    const staging = join(root, 'build.tmp-1');
    const target = join(root, 'build');
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, 'new.txt'), 'new', 'utf8');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'old.txt'), 'old', 'utf8');

    // 1: target -> old, 2: staging -> target (the failure), 3: old -> target.
    let calls = 0;
    const move = async (from: string, to: string): Promise<void> => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('EACCES: injected'), { code: 'EACCES' });
      await rename(from, to);
    };

    await assert.rejects(() => publishTree(staging, target, move), /EACCES/);
    assert.equal(calls, 3, 'the old tree was moved back');
    assert.equal(await readFile(join(target, 'old.txt'), 'utf8'), 'old', 'the previous build is intact');
    assert.equal(existsSync(join(root, 'build.old-' + process.pid)), false, 'no rollback directory is left');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
