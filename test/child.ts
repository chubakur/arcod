// B238: a child spawned with stdio ['ignore', 'pipe', 'pipe'] has a stderr
// pipe, and a pipe that nobody reads is a 64 KiB trap: once the child fills
// it, the child blocks mid-write and stops answering, which in a test looks
// like "the service never listened" (CI run 47575752210). Draining also keeps
// the tail, so a failure can say what the child wrote instead of nothing.
import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export function drainStderr(child: ChildProcess, limit = 4000): () => string {
  // B242: a chunk boundary is a byte boundary, not a character boundary.
  // Decoding each chunk on its own turned a Cyrillic letter cut in half into
  // U+FFFD in the failure message — the one place the tail is read. The
  // decoder holds the unfinished bytes until the next chunk.
  const decoder = new StringDecoder('utf8');
  let tail = '';
  const push = (text: string) => {
    tail += text;
    // Keep twice the limit: the final slice then always has enough characters,
    // and a child that writes megabytes cannot grow this without bound.
    if (tail.length > limit * 2) tail = tail.slice(-limit * 2);
  };
  child.stderr?.on('data', (chunk: Buffer) => push(decoder.write(chunk)));
  child.stderr?.on('end', () => push(decoder.end()));
  return () => {
    let text = tail.slice(-limit);
    // The slice can also land between the halves of a surrogate pair.
    const first = text.charCodeAt(0);
    if (first >= 0xdc00 && first <= 0xdfff) text = text.slice(1);
    return text;
  };
}
