// B241: a fake upstream accumulates a request body as bytes, not as one
// string per chunk. `chunk.toString('utf8')` turns half a Cyrillic letter at
// a chunk boundary into U+FFFD, so the upstream sees a different body than
// the client sent (the same class as B235/B236, over HTTP instead of RESP/LSP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { readBody } from './body.ts';

function stream(chunks: Buffer[]): Promise<string> {
  const input = new PassThrough();
  const body = readBody(input as unknown as IncomingMessage);
  for (const chunk of chunks) input.write(chunk);
  input.end();
  return body;
}

test('a body split inside a multi-byte character comes back whole', async () => {
  const text = '{"name":"Счёт за ноябрь"}';
  const bytes = Buffer.from(text, 'utf8');
  // The first two bytes of "С" (0xD0 0xA1) are split across the chunk edge.
  assert.equal(await stream([bytes.subarray(0, 12), bytes.subarray(12)]), text);
});

test('an empty body is an empty string, not a rejected promise', async () => {
  assert.equal(await stream([]), '');
});
