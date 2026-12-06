// B241: a request body is bytes on the wire. `chunk.toString('utf8')` per
// chunk corrupts a multi-byte character split at a chunk boundary, and the
// fake upstream then sees a replacement character or fails JSON.parse. Node's
// own request decoder is a StringDecoder; plain concatenation is the same
// guarantee without sharing a stream between handlers.
import type { IncomingMessage } from 'node:http';

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
