// Quality pass on the Go kit's memory driver (B177 follow-up): the live test
// drives set/get/counter/take once, but the branches that make the driver a
// *redis twin* — an entry that expires, a counter that keeps the ttl of its
// key, a gone marker that lives exactly as long as Take's ttl — had no test.
// A wrong branch here is invisible until a customer's TTL-driven service
// behaves differently under `arcod test` (memory) than in production (redis).
// The test compiles the emitted arcodio package alone, with no service and no
// socket, and runs a Go test file against it. Skipped while no Go toolchain is
// on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { arcodioSource } from '../src/emit/arcodio.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const GO_TEST = [
  'package arcodio',
  '',
  'import (',
  '\t"testing"',
  '\t"time"',
  ')',
  '',
  '// An entry written with a ttl is readable once and gone afterwards, for Get,',
  '// Has and Del alike: redis drops the key, and the driver must not keep',
  '// answering from a map that still holds it.',
  'func TestMemoryTTLExpiresARecord(t *testing.T) {',
  '\tkv := NewMemoryKV()',
  '\tif err := kv.Set("plan:a", "100", 10*time.Millisecond); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\tif value, ok, err := kv.Get("plan:a"); err != nil || !ok || value != "100" {',
  '\t\tt.Fatalf("a fresh record reads back as %q ok=%v err=%v", value, ok, err)',
  '\t}',
  '\ttime.Sleep(25 * time.Millisecond)',
  '\tif _, ok, err := kv.Get("plan:a"); err != nil || ok {',
  '\t\tt.Fatalf("an expired record is still readable: ok=%v err=%v", ok, err)',
  '\t}',
  '\tif ok, err := kv.Has("plan:a"); err != nil || ok {',
  '\t\tt.Fatalf("Has answered %v for an expired record (err=%v)", ok, err)',
  '\t}',
  '\tif removed, err := kv.Del("plan:a"); err != nil || removed {',
  '\t\tt.Fatalf("Del answered %v for an expired record (err=%v)", removed, err)',
  '\t}',
  '}',
  '',
  '// A record written without a ttl never expires.',
  'func TestMemoryWithoutTTLLives(t *testing.T) {',
  '\tkv := NewMemoryKV()',
  '\tif err := kv.Set("plan:b", "7", 0); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\ttime.Sleep(15 * time.Millisecond)',
  '\tif value, ok, err := kv.Get("plan:b"); err != nil || !ok || value != "7" {',
  '\t\tt.Fatalf("a record without a ttl reads back as %q ok=%v err=%v", value, ok, err)',
  '\t}',
  '}',
  '',
  '// INCRBY keeps the ttl of an existing key (redis does), and an expired',
  '// counter starts again from zero instead of reviving its old value.',
  'func TestMemoryIncrKeepsTheTTL(t *testing.T) {',
  '\tkv := NewMemoryKV()',
  '\tif _, err := kv.call("SET", "usage:keep", "5", "PX", "80"); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\tif next, err := kv.Incr("usage:keep", 3); err != nil || next != 8 {',
  '\t\tt.Fatalf("Incr answered %d err=%v", next, err)',
  '\t}',
  '\tif _, err := kv.call("SET", "usage:drop", "5", "PX", "15"); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\ttime.Sleep(100 * time.Millisecond)',
  '\t// The first counter kept its 80ms ttl: it is gone now, and a fresh Incr',
  '\t// starts from zero, exactly as it would on redis.',
  '\tif next, err := kv.Incr("usage:keep", 3); err != nil || next != 3 {',
  '\t\tt.Fatalf("Incr on an expired counter answered %d err=%v", next, err)',
  '\t}',
  '\tif next, err := kv.Incr("usage:drop", 3); err != nil || next != 3 {',
  '\t\tt.Fatalf("Incr on an expired counter answered %d err=%v", next, err)',
  '\t}',
  '}',
  '',
  '// The gone marker of Take lives exactly as long as the ttl Take was given:',
  '// the loser of the race sees "gone" while it lives and "missing" afterwards.',
  'func TestMemoryTakeMarkerExpires(t *testing.T) {',
  '\tkv := NewMemoryKV()',
  '\tif err := kv.Set("voucher:1", "x", 0); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\tvalue, state, err := kv.Take("voucher:1", 40*time.Millisecond)',
  '\tif err != nil || state != "ok" || value != "x" {',
  '\t\tt.Fatalf("the winner read %q state=%q err=%v", value, state, err)',
  '\t}',
  '\tif _, state, err := kv.Take("voucher:1", 0); err != nil || state != "gone" {',
  '\t\tt.Fatalf("the loser read state=%q err=%v", state, err)',
  '\t}',
  '\ttime.Sleep(60 * time.Millisecond)',
  '\tif _, state, err := kv.Take("voucher:1", 0); err != nil || state != "missing" {',
  '\t\tt.Fatalf("after the marker expired the read answered state=%q err=%v", state, err)',
  '\t}',
  '}',
  '',
  '// Take without a ttl writes a marker that never expires, so the race stays',
  '// decided: a second caller keeps seeing "gone".',
  'func TestMemoryTakeWithoutTTLKeepsTheMarker(t *testing.T) {',
  '\tkv := NewMemoryKV()',
  '\tif err := kv.Set("voucher:2", "y", 0); err != nil {',
  '\t\tt.Fatal(err)',
  '\t}',
  '\tif _, state, err := kv.Take("voucher:2", 0); err != nil || state != "ok" {',
  '\t\tt.Fatalf("the winner read state=%q err=%v", state, err)',
  '\t}',
  '\ttime.Sleep(20 * time.Millisecond)',
  '\tif _, state, err := kv.Take("voucher:2", 0); err != nil || state != "gone" {',
  '\t\tt.Fatalf("a marker without a ttl answered state=%q err=%v", state, err)',
  '\t}',
  '}',
  '',
].join('\n');

test(
  'the go memory driver expires entries and markers like redis',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomem-ttl-'));
    try {
      await mkdir(join(dir, 'arcodio'), { recursive: true });
      await writeFile(join(dir, 'go.mod'), 'module arcodmem\n\ngo 1.21\n', 'utf8');
      await writeFile(join(dir, 'arcodio', 'arcodio.go'), arcodioSource(), 'utf8');
      await writeFile(join(dir, 'arcodio', 'memory_ttl_test.go'), GO_TEST, 'utf8');
      const run = spawnSync('go', ['test', './arcodio/', '-count=1', '-run', 'TestMemory'], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(run.status, 0, 'go test failed:\n' + run.stdout + run.stderr);
      assert.match(run.stdout, /^ok\s/m, 'go test did not report ok:\n' + run.stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
