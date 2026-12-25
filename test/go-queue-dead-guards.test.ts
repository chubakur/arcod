// Quality pass on the Go kit's dead-letter guards: QueueDeadLetters and
// QueueDrop answer ErrNoQueue when the service bound no broker, and a broker
// that answers LLEN/LRANGE with a non-array reply reads as an empty dead
// letter rather than a panic or a fake entry. The test compiles the emitted
// arcodio package alone; skipped while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { arcodioQueueSource, arcodioSource } from '../src/emit/arcodio.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const GO_TEST = String.raw`package arcodio

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func readCommand(r *bufio.Reader) ([]string, error) {
	line, err := r.ReadString('\n')
	if err != nil {
		return nil, err
	}
	if len(line) == 0 || line[0] != '*' {
		return nil, fmt.Errorf("unexpected command line %q", line)
	}
	count, err := strconv.Atoi(strings.TrimSpace(line[1:]))
	if err != nil {
		return nil, err
	}
	args := make([]string, 0, count)
	for i := 0; i < count; i++ {
		head, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		if len(head) == 0 || head[0] != '$' {
			return nil, fmt.Errorf("unexpected bulk line %q", head)
		}
		size, err := strconv.Atoi(strings.TrimSpace(head[1:]))
		if err != nil {
			return nil, err
		}
		buf := make([]byte, size+2)
		if _, err := io.ReadFull(r, buf); err != nil {
			return nil, err
		}
		args = append(args, string(buf[:size]))
	}
	return args, nil
}

func TestDeadLettersWithoutQueue(t *testing.T) {
	if queueConnection() != nil {
		t.Fatal("queueConnection opened a broker with no queue env")
	}
	io := &IO{}
	entries, err := io.QueueDeadLetters("bad")
	if entries != nil || !errors.Is(err, ErrNoQueue) {
		t.Fatalf("QueueDeadLetters answered entries=%v err=%v, want nil/ErrNoQueue", entries, err)
	}
	removed, err := io.QueueDrop("bad", map[string]any{"task": "x"})
	if removed || !errors.Is(err, ErrNoQueue) {
		t.Fatalf("QueueDrop answered removed=%v err=%v, want false/ErrNoQueue", removed, err)
	}
}

func TestDeadLettersOnNonArrayRange(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				r := bufio.NewReader(c)
				for {
					args, err := readCommand(r)
					if err != nil {
						return
					}
					switch args[0] {
					case "LLEN":
						if len(args) > 1 && strings.HasPrefix(args[1], "arcod:q:worse") {
							_, _ = c.Write([]byte("+not-a-count\r\n"))
						} else {
							_, _ = c.Write([]byte(":1\r\n"))
						}
					case "LRANGE":
						_, _ = c.Write([]byte("+not-an-array\r\n"))
					default:
						_, _ = c.Write([]byte(":0\r\n"))
					}
				}
			}(conn)
		}
	}()
	t.Setenv("QUEUE_REDIS_URL", "redis://"+ln.Addr().String())
	queueOnce = sync.Once{}
	queueClient = nil
	io := &IO{}
	entries, err := io.QueueDeadLetters("bad")
	if err != nil {
		t.Fatalf("QueueDeadLetters on a non-array reply errored: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("QueueDeadLetters on a non-array reply answered %d entries", len(entries))
	}
	removed, err := io.QueueDrop("bad", "x")
	if err != nil || removed {
		t.Fatalf("QueueDrop on a non-array reply answered %v err=%v", removed, err)
	}
	entries, err = io.QueueDeadLetters("worse")
	if err != nil || len(entries) != 0 {
		t.Fatalf("QueueDeadLetters on a non-integer LLEN answered %d entries err=%v", len(entries), err)
	}
	removed, err = io.QueueDrop("worse", "x")
	if err != nil || removed {
		t.Fatalf("QueueDrop on a non-integer LLEN answered %v err=%v", removed, err)
	}
}
`;

test(
  'the go dead-letter calls guard a missing broker and a non-array range reply',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-goqnil-'));
    try {
      await mkdir(join(dir, 'arcodio'), { recursive: true });
      await writeFile(join(dir, 'go.mod'), 'module arcodqnil\n\ngo 1.21\n', 'utf8');
      await writeFile(join(dir, 'arcodio', 'arcodio.go'), arcodioSource(), 'utf8');
      await writeFile(join(dir, 'arcodio', 'queue.go'), arcodioQueueSource(), 'utf8');
      await writeFile(join(dir, 'arcodio', 'queue_nil_test.go'), GO_TEST, 'utf8');
      const env: NodeJS.ProcessEnv = { ...process.env, GOFLAGS: '-mod=mod' };
      delete env.QUEUE_REDIS_URL;
      delete env.KV_URL;
      delete env.KV_HOST;
      delete env.KV_PORT;
      delete env.REDIS_URL;
      delete env.KV_DRIVER;
      const run = spawnSync('go', ['test', './arcodio/', '-count=1', '-run', 'TestDeadLetters'], {
        cwd: dir,
        encoding: 'utf8',
        env,
      });
      assert.equal(run.status, 0, 'go test failed:\n' + run.stdout + run.stderr);
      assert.match(run.stdout, /^ok\s/m, 'go test did not report ok:\n' + run.stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
