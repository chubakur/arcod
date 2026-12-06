// B122.2: the live half of the mail contract, runnable on this host. A real
// generated service starts with examples/mail, speaks SMTP to a socket on
// 127.0.0.1, and the letters are read back from that socket — not from the
// emitter's return value. The same example runs against Mailpit in CI; this
// test is the local proof, and it also drives the retry → dead-letter branch
// by closing the relay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

const SPEC_PATH = new URL('../examples/mail/main.arc', import.meta.url);

async function specText(): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile(SPEC_PATH, 'utf8');
}

interface FakeSmtp {
  port: number;
  messages: string[];
  close: () => Promise<void>;
}

// The smallest relay that accepts a letter: EHLO advertises no STARTTLS, so
// the client sends AUTH only if SMTP_USER is set (it is not), and DATA is the
// only place a letter appears. No package, same spirit as the adapter.
function fakeSmtp(): Promise<FakeSmtp> {
  const messages: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.write('220 fake ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let data = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push(data);
            data = '';
            socket.write('250 2.0.0 Ok: queued\r\n');
          } else {
            data += line + '\r\n';
          }
        } else {
          const command = line.toUpperCase();
          if (command.startsWith('EHLO') || command.startsWith('HELO')) {
            socket.write('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 HELP\r\n');
          } else if (command.startsWith('DATA')) {
            inData = true;
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (command.startsWith('QUIT')) {
            socket.write('221 Bye\r\n');
            socket.end();
          } else {
            socket.write('250 2.0.0 Ok\r\n');
          }
        }
        index = buffer.indexOf('\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        messages,
        close: () => new Promise<void>((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for ' + what);
}

function letter(base: string, to: string, subject: string, text: string): Promise<any> {
  return fetch(base + '/v1/letters', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to, subject, text }),
  }).then((response) => {
    assert.equal(response.status, 202, 'POST /v1/letters answered ' + response.status);
    return response.json();
  });
}

async function peek(base: string, id: string): Promise<any> {
  const response = await fetch(base + '/v1/letters/' + id);
  assert.equal(response.status, 200, 'GET /v1/letters/:id answered ' + response.status);
  return response.json();
}

test('the example sends three letters, Cyrillic included, and dead-letters when the relay is down', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mail-live-'));
  const relay = await fakeSmtp();
  let child: ReturnType<typeof spawn> | null = null;
  const output: string[] = [];
  try {
    const spec = await specText();
    const built = await buildExample(parse(spec, 'main.arc'), join(dir, 'project'), {
      implDir: new URL('../examples/mail/impl', import.meta.url).pathname,
    });
    const port = await freePort();
    const base = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, [join(built.dir, 'service', 'index.mjs')], {
      env: {
        ...process.env,
        KV_DRIVER: 'memory',
        PORT: String(port),
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(relay.port),
        SMTP_SECURE: '0',
        SMTP_STARTTLS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));

    await waitFor('the service to answer /healthz', async () => {
      try {
        const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) });
        return response.ok;
      } catch {
        return false;
      }
    });

    const letters = [
      await letter(base, 'one@example.com', 'Plain hello', 'first letter'),
      await letter(base, 'two@example.com', 'Привет, мир', 'Тело письма'),
      await letter(base, 'three@example.com', 'Third', 'third letter'),
    ];

    await waitFor('three letters to reach the relay', async () => relay.messages.length >= 3);
    assert.equal(relay.messages.length, 3);
    for (const item of letters) {
      await waitFor('letter ' + item.id + ' to be sent', async () => (await peek(base, item.id)).status === 'sent');
    }

    // The Cyrillic subject travels as an RFC 2047 word; the body is base64.
    const cyrillic = relay.messages.find((message) => message.includes('two@example.com'));
    assert.ok(cyrillic, 'the relay saw the second letter');
    assert.match(cyrillic!, /^Subject: =\?UTF-8\?B\?/m);
    assert.ok(cyrillic!.includes(Buffer.from('Привет, мир', 'utf8').toString('base64')));
    assert.ok(cyrillic!.includes(Buffer.from('Тело письма', 'utf8').toString('base64')));

    // Stop the relay: the next attempt cannot open a socket. The job retries
    // twice and the third failure becomes a dead letter instead of a lost row.
    await relay.close();
    const failed = await letter(base, 'four@example.com', 'After the outage', 'never sent');
    await waitFor('the failed letter in the dead-letter list', async () => {
      const response = await fetch(base + '/v1/dead');
      if (!response.ok) return false;
      const body = await response.json();
      return body.items.some((item: any) => item && item.payload && item.payload.id === failed.id);
    });
    const dead = await (await fetch(base + '/v1/dead')).json();
    const entry = dead.items.find((item: any) => item.payload.id === failed.id);
    assert.equal(entry.attempts, 3);
    assert.match(entry.lastError, /Unavailable|ECONNREFUSED|connect/i);
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await relay.close().catch(() => {});
    if (output.length > 0 && process.env.ARCOD_TEST_VERBOSE === '1') console.error(output.join(''));
  }
});
