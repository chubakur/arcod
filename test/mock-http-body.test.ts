// B245: the mock upstream behind 47 tests captured its request body as
// chunk.toString('utf8') per chunk, so a Cyrillic letter split at a TCP
// boundary arrived as U+FFFD — or made the handler's JSON.parse throw. The
// body is bytes; harness.ts now uses readBody, which decodes once.
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { mockHttp } from './harness.ts';

test('mockHttp: a body cut inside a Cyrillic letter is the caller\u2019s text', async () => {
  const seen: string[] = [];
  const mock = await mockHttp((req) => {
    seen.push(req.body);
    return { status: 200, body: { ok: true } };
  });
  const url = new URL(mock.base);
  const port = Number(url.port);
  const text = JSON.stringify({ note: 'привет, счёт' });
  const bytes = Buffer.from(text, 'utf8');
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      let response = '';
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('POST /hook HTTP/1.1\r\nHost: arcod.test\r\nContent-Type: application/json\r\nContent-Length: ' + bytes.length + '\r\nConnection: close\r\n\r\n');
        socket.write(bytes.subarray(0, 10)); // 10 lands inside the first Cyrillic letter
        setTimeout(() => socket.write(bytes.subarray(10)), 20);
      });
      socket.on('data', (chunk: Buffer) => { response += chunk.toString('utf8'); });
      socket.on('end', () => resolve(response));
      socket.on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 200/);
    assert.equal(seen[0], text, 'the handler saw the whole text, not a replacement character');
    assert.equal(mock.requests[0].body, text);
    assert.ok(!mock.requests[0].body.includes('\uFFFD'));
  } finally {
    await mock.stop();
  }
});
