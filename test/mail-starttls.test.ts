// B96: STARTTLS. A production relay on 587 answers EHLO with STARTTLS, the
// client upgrades the socket and repeats EHLO on the encrypted one. The test
// runs a real TLS handshake with a self-signed certificate, so a broken
// upgrade (lost buffer, handlers still on the plain socket) fails here rather
// than in front of a customer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mailRuntime } from '../src/emit/mail-runtime.ts';

const CRLF = String.fromCharCode(13, 10);

async function loadAdapter(port: number, env: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-mailtls-'));
  const file = join(dir, 'adapter.mjs');
  await writeFile(file, mailRuntime() + String.fromCharCode(10) + 'export { mailSend };' + String.fromCharCode(10), 'utf8');
  const base: Record<string, string> = {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_SECURE: '0',
    SMTP_STARTTLS: '1',
    SMTP_USER: 'robot',
    SMTP_PASSWORD: 'secret',
    SMTP_FROM: 'noreply@arcod.test',
  };
  for (const [key, value] of Object.entries({ ...base, ...env })) process.env[key] = value;
  const mod = await import(pathToFileURL(file).href + '?v=' + Date.now() + Math.random());
  return mod as { mailSend: (message: Record<string, string>) => Promise<void> };
}

function startTlsRelay(key: string, cert: string, onLetter: (raw: string) => void) {
  return net.createServer((socket) => {
    let target: net.Socket = socket;
    let buffer = '';
    let inData = false;
    let data = '';
    const write = (text: string) => target.write(text);
    const pump = () => {
      for (;;) {
        if (inData) {
          const end = buffer.indexOf(CRLF + '.' + CRLF);
          if (end < 0) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          onLetter(data);
          write('250 2.0.0 queued' + CRLF);
          continue;
        }
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        const line = buffer.slice(0, index).replace(String.fromCharCode(13), '');
        buffer = buffer.slice(index + 1);
        if (line.startsWith('EHLO')) write('250-fake' + CRLF + '250-STARTTLS' + CRLF + '250 AUTH PLAIN LOGIN' + CRLF);
        else if (line === 'STARTTLS') {
          socket.removeListener('data', onData);
          socket.write('220 Ready to start TLS' + CRLF, () => {
            const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
            target = secure as unknown as net.Socket;
            secure.on('data', onData);
            secure.on('error', () => {});
          });
        }
        else if (line.startsWith('AUTH')) write('235 2.7.0 accepted' + CRLF);
        else if (line.startsWith('MAIL FROM')) write('250 ok' + CRLF);
        else if (line.startsWith('RCPT TO')) write('250 ok' + CRLF);
        else if (line === 'DATA') { inData = true; write('354 end with .' + CRLF); }
        else if (line === 'QUIT') { write('221 bye' + CRLF); target.end(); }
        else write('250 ok' + CRLF);
      }
    };
    function onData(chunk: Buffer) { buffer += chunk.toString('utf8'); pump(); }
    socket.on('data', onData);
    socket.on('error', () => {});
    socket.write('220 fake ESMTP' + CRLF);
  });
}

test('a relay that advertises STARTTLS gets the letter over TLS', async (t) => {
  let openssl = true;
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { openssl = false; }
  if (!openssl) { t.skip('openssl is not installed'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'arcod-cert-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const key = await readFile(keyPath, 'utf8');
  const cert = await readFile(certPath, 'utf8');
  let raw = '';
  const server = startTlsRelay(key, cert, (letter) => { raw = letter; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port, { SMTP_TLS_INSECURE: '1' });
  try {
    await adapter.mailSend({ to: 'user@example.com', subject: 'cipher', text: 'over tls' });
  } finally {
    server.close();
  }
  const head = raw.split(CRLF + CRLF)[0];
  assert.match(head, /To: user@example\.com/);
  assert.match(head, /Subject: cipher/);
});

test('without SMTP_TLS_INSECURE a self-signed relay is Unavailable', async (t) => {
  let openssl = true;
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { openssl = false; }
  if (!openssl) { t.skip('openssl is not installed'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'arcod-cert2-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const key = await readFile(keyPath, 'utf8');
  const cert = await readFile(certPath, 'utf8');
  const server = startTlsRelay(key, cert, () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const adapter = await loadAdapter(port, { SMTP_TLS_INSECURE: '' });
  try {
    await assert.rejects(adapter.mailSend({ to: 'user@example.com', text: 'hi' }), (error: { error?: string }) => error.error === 'Unavailable');
  } finally {
    server.close();
  }
});
