// The mail half of the Go kit (B275 slice 3), live: the generated service
// speaks SMTP to a relay in this process and writes the letter the Node
// runtime writes — base64 body in 76-character lines, an RFC 2047 subject,
// MAIL FROM from SMTP_FROM when the body names no sender. The fake keeps the
// transcript, so the commands and the letter are both under test; a kit that
// drifted from the Node letter would show here.
//
// docker is not on this VM, so the relay is an in-process TCP server. Skipped
// while no Go toolchain is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { arcodioMailSource } from '../src/emit/arcodio-mail.ts';
import { goUnsupported } from '../src/emit/go.ts';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const spec = `module mailex @0.1.0 {}

type Note = { id: string, to: string }

service Notify : http {
  language: go
  uses mail: mail

  effects {
    allow mail.send
  }

  contract {
    public op send(to: string, subject: string, text: string) -> { ok: bool } {
      route: "POST /v1/send"
      effects: mail.send
      errors: none
    }
  }
}

environment dev {
  bind mail -> mailpit
  deploy docker
}
`;

const sendBody = `func opSend(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {
	to, _ := in["to"].(string)
	subject, _ := in["subject"].(string)
	text, _ := in["text"].(string)
	err := io.MailSend(arcodio.MailMessage{To: []string{to, "copy@example.com"}, Cc: []string{"cc@example.com"}, Bcc: []string{"bcc@example.com"}, Subject: subject, Text: text})
	if err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}
`;

type Transcript = {
  commands: string[];
  rcpts: string[];
  from: string;
  data: string;
};

async function fakeSmtp(): Promise<{ port: number; transcript: Transcript; close: () => Promise<void> }> {
  const transcript: Transcript = { commands: [], rcpts: [], from: '', data: '' };
  const server = createServer((socket) => {
    let buffer = '';
    let inData = false;
    socket.setEncoding('utf8');
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          transcript.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 queued\r\n');
          continue;
        }
        const newline = buffer.indexOf('\r\n');
        if (newline === -1) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        transcript.commands.push(line);
        const verb = line.split(' ')[0]!.toUpperCase();
        if (verb === 'EHLO') socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (verb === 'AUTH') socket.write('235 authenticated\r\n');
        else if (verb === 'MAIL') {
          transcript.from = line.slice(line.indexOf('<') + 1, line.indexOf('>'));
          socket.write('250 ok\r\n');
        } else if (verb === 'RCPT') {
          transcript.rcpts.push(line.slice(line.indexOf('<') + 1, line.indexOf('>')));
          socket.write('250 ok\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 end with .\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { port, transcript, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(what: string, check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for ' + what);
}

async function health(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

test('the go mail kit carries the SMTP letter and no module dependency', () => {
  const source = arcodioMailSource();
  assert.ok(source.includes('func (s *IO) MailSend('));
  assert.ok(source.includes('STARTTLS'));
  assert.ok(source.includes('AUTH PLAIN'));
  assert.ok(source.includes('Content-Transfer-Encoding: base64'));
  assert.equal(source.includes('golang.org') || source.includes('github.com'), false);
});

test('a go service may declare mail', () => {
  const loc = { line: 1, column: 1, offset: 0 };
  const base = { contract: [], sagas: [], roles: [], uses: [] };
  const svc = { ...base, uses: [{ alias: 'mail', capability: 'arcod.std.mail', params: {}, loc }] };
  assert.deepEqual(goUnsupported({ uis: [] } as never, svc as never), []);
});

test(
  'the go service sends the node letter through an smtp relay',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gomail-'));
    const smtp = await fakeSmtp();
    let service: ReturnType<typeof spawn> | null = null;
    try {
      await mkdir(join(dir, 'impl'), { recursive: true });
      await writeFile(join(dir, 'impl', 'send.go'), sendBody, 'utf8');
      const result = await buildExample(parse(spec, 'main.arc'), dir, { reference: true });
      assert.ok(result.files.some((file) => file.endsWith(join('arcodio', 'mail.go'))), 'mail.go is emitted');

      const serviceDir = join(dir, '.arcod', 'build', 'service');
      const binary = join(dir, 'service');
      const built = spawnSync('go', ['build', '-o', binary, '.'], {
        cwd: serviceDir,
        encoding: 'utf8',
        env: { ...process.env, GOFLAGS: '-mod=mod' },
      });
      assert.equal(built.status, 0, 'go build failed: ' + built.stderr);

      const port = await freePort();
      const url = 'http://127.0.0.1:' + port;
      service = spawn(binary, [], {
        env: {
          ...process.env,
          PORT: String(port),
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(smtp.port),
          SMTP_STARTTLS: '0',
          SMTP_FROM: 'svc@arcod.dev',
          SMTP_USER: 'arcod',
          SMTP_PASSWORD: 'secret',
        },
        stdio: 'ignore',
      });
      await waitFor('the service to answer /healthz', () => health(url));

      const sent = await fetch(url + '/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: 'ann@example.com', subject: 'Итог', text: 'Готово: 42' }),
      });
      assert.equal(sent.status, 201, 'send answered ' + sent.status + ': ' + (await sent.text()));

      assert.equal(smtp.transcript.from, 'svc@arcod.dev');
      assert.deepEqual(smtp.transcript.rcpts, ['ann@example.com', 'copy@example.com', 'cc@example.com', 'bcc@example.com']);
      const header = smtp.transcript.data.split('\r\n\r\n')[0]!;
      const body = smtp.transcript.data.split('\r\n\r\n')[1]!;
      assert.match(header, /Subject: =\?UTF-8\?B\?/);
      assert.match(header, /Message-ID: <[0-9a-f]+@arcod>/);
      assert.match(header, /Content-Transfer-Encoding: base64/);
      const decoded = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
      assert.equal(decoded, 'Готово: 42');
      // The AUTH PLAIN token carries user and password.
      const auth = smtp.transcript.commands.find((line) => line.startsWith('AUTH PLAIN '))!;
      const credentials = Buffer.from(auth.slice('AUTH PLAIN '.length), 'base64').toString('utf8').split(String.fromCharCode(0));
      assert.deepEqual(credentials, ['', 'arcod', 'secret']);

      // A bad address or an empty recipient list is 400 before the relay sees a command.
      const before = smtp.transcript.commands.length;
      const bad = await fetch(url + '/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: 'not-an-address', subject: 'x', text: 'y' }),
      });
      assert.equal(bad.status, 400);
      assert.match(await bad.text(), /not-an-address/);
      const empty = await fetch(url + '/v1/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: [], subject: 'x', text: 'y' }),
      });
      assert.equal(empty.status, 400);
      assert.equal(smtp.transcript.commands.length, before);
    } finally {
      if (service) {
        service.kill('SIGKILL');
        await new Promise((resolve) => service!.once('exit', resolve));
      }
      await smtp.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
