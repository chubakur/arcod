// B96: the runtime half of the mail capability. A fake SMTP server answers
// the conversation, so the test proves the letter that arrives — headers,
// Cyrillic subject and body — instead of trusting a socket write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mailRuntime } from '../src/emit/mail-runtime.ts';

type Letter = { subject?: string; text: string; to: string; from?: string };

async function loadAdapter(port: number, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mail-'));
  const file = join(dir, 'adapter.mjs');
  await writeFile(file, mailRuntime() + String.fromCharCode(10) + 'export { mailSend };' + String.fromCharCode(10), 'utf8');
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(port);
  process.env.SMTP_SECURE = '0';
  process.env.SMTP_STARTTLS = '0';
  process.env.SMTP_USER = '';
  process.env.SMTP_PASSWORD = '';
  process.env.SMTP_FROM = 'noreply@arcod.test';
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const mod = await import(pathToFileURL(file).href + '?v=' + Date.now() + Math.random());
  return mod as { mailSend: (message: Letter) => Promise<void> };
}

function fakeSmtp(onLetter: (raw: string) => void, refuse = '') {
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let data = '';
    socket.write('220 fake ESMTP' + String.fromCharCode(13, 10));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf(String.fromCharCode(13, 10) + '.' + String.fromCharCode(13, 10));
          if (end < 0) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          onLetter(data);
          socket.write('250 2.0.0 queued' + String.fromCharCode(13, 10));
          continue;
        }
        const index = buffer.indexOf(String.fromCharCode(10));
        if (index < 0) return;
        const line = buffer.slice(0, index).replace(String.fromCharCode(13), '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('EHLO')) socket.write('250-fake' + String.fromCharCode(13, 10) + '250 AUTH PLAIN LOGIN' + String.fromCharCode(13, 10));
        else if (line.startsWith('AUTH')) socket.write('235 2.7.0 accepted' + String.fromCharCode(13, 10));
        else if (line.startsWith('MAIL FROM')) socket.write('250 ok' + String.fromCharCode(13, 10));
        else if (line.startsWith('RCPT TO')) socket.write(refuse ? refuse + String.fromCharCode(13, 10) : '250 ok' + String.fromCharCode(13, 10));
        else if (line === 'DATA') { inData = true; socket.write('354 end with .' + String.fromCharCode(13, 10)); }
        else if (line === 'QUIT') { socket.write('221 bye' + String.fromCharCode(13, 10)); socket.end(); }
        else socket.write('250 ok' + String.fromCharCode(13, 10));
      }
    });
  });
  return server;
}

test('a letter with a Cyrillic subject and body arrives whole', async () => {
  let raw = '';
  const server = fakeSmtp((letter) => { raw = letter; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port);
  try {
    await adapter.mailSend({ to: 'user@example.com', subject: 'Счёт за ноябрь', text: 'Добрый день! Счёт во вложении.' });
  } finally {
    server.close();
  }
  const head = raw.split(String.fromCharCode(13, 10, 13, 10))[0];
  const body = raw.split(String.fromCharCode(13, 10, 13, 10)).slice(1).join(String.fromCharCode(13, 10));
  assert.match(head, /From: noreply@arcod\.test/);
  assert.match(head, /To: user@example\.com/);
  assert.match(head, /Subject: =\?UTF-8\?B\?/);
  assert.match(head, /Content-Transfer-Encoding: base64/);
  const decoded = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  assert.equal(decoded, 'Добрый день! Счёт во вложении.');
});

test('a malformed address is Invalid before a socket opens', async () => {
  const adapter = await loadAdapter(9);
  await assert.rejects(adapter.mailSend({ to: 'not-an-address', text: 'x' }), (error: { error?: string }) => error.error === 'Invalid');
  await assert.rejects(adapter.mailSend({ to: 'a@b.c', subject: 'x' + String.fromCharCode(10) + 'Bcc: evil@x.y', text: 'x' }), (error: { error?: string }) => error.error === 'Invalid');
});

test('a relay that refuses the recipient is Unavailable, not Invalid', async () => {
  const server = fakeSmtp(() => {}, '550 5.1.1 no such user');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port);
  try {
    await assert.rejects(adapter.mailSend({ to: 'user@example.com', text: 'hi' }), (error: { error?: string }) => error.error === 'Unavailable');
  } finally {
    server.close();
  }
});

test('no SMTP_HOST is Unavailable, so the job retries instead of shipping a lie', async () => {
  const adapter = await loadAdapter(9, { SMTP_HOST: '' });
  await assert.rejects(adapter.mailSend({ to: 'user@example.com', text: 'hi' }), (error: { error?: string }) => error.error === 'Unavailable');
});

test('three letters reach the relay with their own recipient and subject', async () => {
  const letters: string[] = [];
  const server = fakeSmtp((letter) => { letters.push(letter); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port);
  const people = [
    { to: 'alice@example.com', subject: 'Launch' },
    { to: 'bob@example.com', subject: 'Invoice 41' },
    { to: 'carol@example.com', subject: 'Счёт за ноябрь' },
  ];
  try {
    for (const person of people) await adapter.mailSend({ to: person.to, subject: person.subject, text: 'hello ' + person.to });
  } finally {
    server.close();
  }
  assert.equal(letters.length, 3);
  for (const [index, person] of people.entries()) {
    const head = letters[index].split(String.fromCharCode(13, 10, 13, 10))[0];
    assert.match(head, new RegExp('To: ' + person.to.replace('.', '\\.')));
    assert.ok(head.includes('Subject: '));
  }
  // The Cyrillic subject arrives as a decodable RFC 2047 word, not as bytes.
  const third = letters[2].split(String.fromCharCode(13, 10, 13, 10))[0];
  const word = /Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/.exec(third);
  assert.ok(word, 'the third subject is an encoded word');
  assert.equal(Buffer.from(word[1], 'base64').toString('utf8'), 'Счёт за ноябрь');
});


test('a relay that only offers AUTH LOGIN gets the account step by step', async () => {
  const seen: string[] = [];
  let raw = '';
  const CRLF = String.fromCharCode(13, 10);
  const server = net.createServer((socket) => {
    let buffer = '';
    let step = 0;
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
          raw = data;
          socket.write('250 queued' + CRLF);
          continue;
        }
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        const line = buffer.slice(0, index).replace(String.fromCharCode(13), '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('EHLO')) socket.write('250-fake' + CRLF + '250 AUTH LOGIN' + CRLF);
        else if (line === 'AUTH LOGIN') { step = 1; socket.write('334 VXNlcm5hbWU6' + CRLF); }
        else if (step === 1) { seen.push(Buffer.from(line, 'base64').toString('utf8')); step = 2; socket.write('334 UGFzc3dvcmQ6' + CRLF); }
        else if (step === 2) { seen.push(Buffer.from(line, 'base64').toString('utf8')); step = 3; socket.write('235 2.7.0 accepted' + CRLF); }
        else if (line.startsWith('MAIL FROM')) socket.write('250 ok' + CRLF);
        else if (line.startsWith('RCPT TO')) socket.write('250 ok' + CRLF);
        else if (line === 'DATA') { inData = true; socket.write('354 end with .' + CRLF); }
        else if (line === 'QUIT') { socket.write('221 bye' + CRLF); socket.end(); }
        else socket.write('250 ok' + CRLF);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port, { SMTP_USER: 'robot', SMTP_PASSWORD: 'secret' });
  try {
    await adapter.mailSend({ to: 'user@example.com', text: 'login please' });
  } finally {
    server.close();
  }
  assert.deepEqual(seen, ['robot', 'secret']);
  assert.match(raw.split(CRLF + CRLF)[0], /To: user@example\.com/);
});


test('a relay that never answers becomes Unavailable at the deadline', async () => {
  // Accept the connection and say nothing: the greeting never arrives.
  const server = net.createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port, { SMTP_TIMEOUT_MS: '300' });
  try {
    await assert.rejects(adapter.mailSend({ to: 'user@example.com', text: 'hi' }), (error: { error?: string }) => error.error === 'Unavailable');
  } finally {
    server.close();
  }
});

