// B238: a child spawned with stdio ['ignore', 'pipe', 'pipe'] has a stderr
// pipe, and a pipe that nobody reads is a 64 KiB trap: once the child fills
// it, the child blocks mid-write and stops answering, which in a test looks
// like "the service never listened" (CI run 47575752210). Draining also keeps
// the tail, so a failure can say what the child wrote instead of nothing.
import type { ChildProcess } from 'node:child_process';

export function drainStderr(child: ChildProcess, limit = 4000): () => string {
  let tail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    tail = (tail + chunk.toString('utf8')).slice(-limit);
  });
  return () => tail;
}
