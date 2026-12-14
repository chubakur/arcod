// B297: one letter to several recipients. The owner chose to: email |
// list<email> plus cc/bcc lists, with one DATA and one RCPT TO per address in
// one connection, so Cc/Bcc keep one thread and one letter. A fake SMTP
// server keeps the envelope, so the test sees the commands the relay sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mailRuntime } from '../src/emit/mail-runtime.ts';

type Letter = {
  from?: string;
  to: string | string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text: string;
};

type Transcript = { rcpts: string[]; datas: number; connections: number };

async function loadAdapter(port: number) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mail-multi-'));
  const file = join(dir, 'adapter.mjs');
  await writeFile(file, mailRuntime() + String.fromCharCode(10) + 'export { mailSend };' + String.fromCharCode(10), 'utf8');
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(port);
  process.env.SMTP_SECURE = '0';
  process.env.SMTP_STARTTLS = '0';
  process.env.SMTP_USER = '';
  process.env.SMTP_PASSWORD = '';
  process.env.SMTP_FROM = 'noreply@arcod.test';
  const mod = await import(pathToFileURL(file).href + '?v=' + Date.now() + Math.random());
  return mod as { mailSend: (message: Letter) => Promise<void> };
}

function fakeSmtp(transcript: Transcript, onData?: (raw: string) => void) {
  const CRLF = String.fromCharCode(13, 10);
  const server = net.createServer((socket) => {
    transcript.connections += 1;
    let buffer = '';
    let inData = false;
    let data = '';
    socket.write('220 fake ESMTP' + CRLF);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf(CRLF + '.' + CRLF);
          if (end < 0) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          transcript.datas += 1;
          if (onData) onData(data);
          socket.write('250 2.0.0 queued' + CRLF);
          continue;
        }
        const index = buffer.indexOf(String.fromCharCode(10));
        if (index < 0) return;
        const line = buffer.slice(0, index).replace(String.fromCharCode(13), '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('EHLO')) socket.write('250 fake' + CRLF);
        else if (line.startsWith('MAIL FROM')) socket.write('250 ok' + CRLF);
        else if (line.startsWith('RCPT TO')) {
          transcript.rcpts.push(line.slice(line.indexOf('<') + 1, line.indexOf('>')));
          socket.write('250 ok' + CRLF);
        } else if (line === 'DATA') {
          inData = true;
          socket.write('354 end with .' + CRLF);
        } else if (line === 'QUIT') {
          socket.write('221 bye' + CRLF);
          socket.end();
        } else socket.write('250 ok' + CRLF);
      }
    });
  });
  return server;
}

async function withSmtp(run: (port: number, transcript: Transcript, letters: string[]) => Promise<void>) {
  const transcript: Transcript = { rcpts: [], datas: 0, connections: 0 };
  const letters: string[] = [];
  const server = fakeSmtp(transcript, (raw) => letters.push(raw));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await run(port, transcript, letters);
  } finally {
    server.close();
  }
}

test('one letter to two to-recipients is one connection, two RCPT TO and one DATA', async () => {
  await withSmtp(async (port, transcript, letters) => {
    const adapter = await loadAdapter(port);
    await adapter.mailSend({ to: ['ann@example.com', 'bob@example.com'], subject: 'Hello', text: 'one letter' });
    assert.equal(transcript.connections, 1);
    assert.deepEqual(transcript.rcpts, ['ann@example.com', 'bob@example.com']);
    assert.equal(transcript.datas, 1);
    assert.equal(letters.length, 1);
    const head = letters[0].split(String.fromCharCode(13, 10, 13, 10))[0];
    assert.match(head, /To: ann@example\.com, bob@example\.com/);
  });
});

test('cc and bcc are lists on the same letter; bcc stays out of the headers', async () => {
  await withSmtp(async (port, transcript, letters) => {
    const adapter = await loadAdapter(port);
    await adapter.mailSend({
      to: ['ann@example.com', 'bob@example.com'],
      cc: ['carol@example.com', 'dave@example.com'],
      bcc: ['eve@example.com'],
      subject: 'Thread',
      text: 'kept together',
    });
    assert.equal(transcript.datas, 1);
    assert.deepEqual(transcript.rcpts, [
      'ann@example.com',
      'bob@example.com',
      'carol@example.com',
      'dave@example.com',
      'eve@example.com',
    ]);
    const head = letters[0].split(String.fromCharCode(13, 10, 13, 10))[0];
    assert.match(head, /To: ann@example\.com, bob@example\.com/);
    assert.match(head, /Cc: carol@example\.com, dave@example\.com/);
    assert.doesNotMatch(head, /eve@example\.com/);
  });
});

test('a single address still works as one RCPT TO', async () => {
  await withSmtp(async (port, transcript) => {
    const adapter = await loadAdapter(port);
    await adapter.mailSend({ to: 'ann@example.com', subject: 'One', text: 'single' });
    assert.deepEqual(transcript.rcpts, ['ann@example.com']);
    assert.equal(transcript.datas, 1);
  });
});

test('an invalid address in a list is Invalid naming the address before the socket opens', async () => {
  await withSmtp(async (port, transcript) => {
    const adapter = await loadAdapter(port);
    await assert.rejects(
      adapter.mailSend({ to: ['ann@example.com', 'not-an-address'], subject: 'x', text: 'y' }),
      (error: { error?: string; message?: string }) =>
        error.error === 'Invalid' && /not-an-address/.test(error.message ?? ''),
    );
    await assert.rejects(
      adapter.mailSend({ to: 'ann@example.com', cc: ['bad@'], subject: 'x', text: 'y' }),
      (error: { error?: string; message?: string }) =>
        error.error === 'Invalid' && /bad@/.test(error.message ?? ''),
    );
    assert.equal(transcript.connections, 0);
    assert.deepEqual(transcript.rcpts, []);
  });
});

test('an empty recipient list is Invalid, not an empty letter', async () => {
  await withSmtp(async (port, transcript) => {
    const adapter = await loadAdapter(port);
    for (const message of [
      { to: [] as string[], subject: 'x', text: 'y' },
      { to: 'ann@example.com', cc: [] as string[], subject: 'x', text: 'y' },
      { to: 'ann@example.com', bcc: [] as string[], subject: 'x', text: 'y' },
    ]) {
      await assert.rejects(
        adapter.mailSend(message),
        (error: { error?: string; message?: string }) =>
          error.error === 'Invalid' && /must not be empty/.test(error.message ?? ''),
      );
    }
    assert.equal(transcript.connections, 0);
  });
});
