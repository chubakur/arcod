// B309 live half: the Go runtime used to decode a JSON body of any size —
// no MaxBytesReader, no per-operation ceiling, and bytes(min: 1) never named
// the minimum. The table below is the same ladder the Node runtime walks:
// 64 KiB by default, the declared bytes(max) per route, and the minimum on an
// empty body. The Go toolchain is the only judge of the generated handler, so
// this test builds and runs it; it is skipped on a checkout without Go.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = `module gobodylimits @0.1.0 {}

service Sized : http {
  language: go

  contract {
    public op ping(text: string) -> string {
      route: "POST /v1/ping"
    }

    public op snap(blob: bytes(min: 1, max: 1mb)) -> string {
      route: "POST /v1/snap"
    }

    public op up(blob: bytes(min: 1, max: 256kb)) -> string {
      route: "POST /v1/up"
    }

    public op pair(name: string, blob: bytes(min: 1, max: 256kb)) -> string {
      route: "POST /v1/pair"
    }

    public op save(blob: bytes(min: 0, max: 256kb)) -> string {
      route: "POST /v1/save"
    }

    public op read(text: string) -> string {
      route: "GET /v1/read"
    }
  }
}

environment dev {}
`;

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

function opBody(symbol: string): string {
  return (
    'func op' + symbol + '(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n' +
    '\treturn "ok", nil\n' +
    '}\n'
  );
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

// A fixed attempt count is not a time budget: a refused fetch costs ~0 ms, so
// 100 tries ran out in 10 s and a go child still starting under a loaded batch
// looked dead. Keep a wall-clock deadline, and notice the child exiting
// instead of waiting the whole budget out on a dead process.
const HEALTH_DEADLINE_MS = 30000;

async function waitForHealth(url: string, child: ReturnType<typeof spawn>, log: string[]): Promise<void> {
  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  let healthy = 0;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('the go service exited before answering /healthz at ' + url + ': ' + log.join('').slice(-2000));
    }
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) });
      // A single answer can come from a neighbour that owns the port; two
      // with our child alive mean the socket is ours.
      healthy = response.ok ? healthy + 1 : 0;
      if (healthy >= 2) return;
    } catch {
      // The socket is not up yet; retry until the budget runs out.
      healthy = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the go service never answered /healthz at ' + url + ' in ' + HEALTH_DEADLINE_MS + 'ms: ' + log.join('').slice(-2000));
}

test(
  'go applies the per-operation body ceiling and names the bytes bound',
  { skip: hasGo ? false : 'no go toolchain on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-gobodylimit-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl');
      await mkdir(implDir, { recursive: true });
      await writeFile(
        join(implDir, 'ops.go'),
        opBody('Ping') + opBody('Snap') + opBody('Up') + opBody('Pair') + opBody('Save') + opBody('Read'),
        'utf8',
      );
      await buildExample(parse(spec, 'main.arc'), dir, { implDir });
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
      const log: string[] = [];
      service = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
      service.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      service.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
      await waitForHealth(url, service, log);

      const post = async (path: string, body: string): Promise<{ status: number; text: string }> => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        return { status: response.status, text: await response.text() };
      };
      const postRaw = async (path: string, type: string, body: string): Promise<{ status: number; text: string }> => {
        const response = await fetch(url + path, {
          method: 'POST',
          headers: { 'content-type': type },
          body,
        });
        return { status: response.status, text: await response.text() };
      };

      const big = await post('/v1/snap', JSON.stringify({ blob: 'x'.repeat(178 * 1024) }));
      assert.equal(big.status, 201, 'bytes(max: 1mb) accepts 178 KiB: ' + big.status + ' ' + big.text);

      const tooBig = await post('/v1/snap', JSON.stringify({ blob: 'x'.repeat(1200 * 1024) }));
      assert.equal(tooBig.status, 400, 'the same route refuses 1.2 MiB');
      assert.match(tooBig.text, /blob must be at most 1048576 bytes/);

      assert.equal(
        (await post('/v1/up', JSON.stringify({ blob: 'x'.repeat(200 * 1024) }))).status,
        201,
        'bytes(max: 256kb) accepts 200 KiB',
      );
      const overUpload = await post('/v1/up', JSON.stringify({ blob: 'x'.repeat(300 * 1024) }));
      assert.equal(overUpload.status, 400, 'bytes(max: 256kb) refuses 300 KiB');
      assert.match(overUpload.text, /blob must be at most 262144 bytes/);

      const unannounced = await post('/v1/ping', JSON.stringify({ text: 'x'.repeat(70 * 1024) }));
      assert.equal(unannounced.status, 400, 'a route without bytes keeps the 64 KiB default');
      assert.match(unannounced.text, /"error":"Invalid"/);
      assert.doesNotMatch(unannounced.text, /must be at most/, 'no bytes parameter to name');

      assert.equal(
        (await post('/v1/ping', JSON.stringify({ text: 'x'.repeat(8 * 1024) }))).status,
        201,
        'a body under the default ceiling is accepted',
      );

      // A chunked body has no Content-Length to refuse, so the reader itself
      // must stop it: MaxBytesReader answers 400 instead of parsing forever.
      const chunked = await fetch(url + '/v1/snap', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ blob: 'x'.repeat(1200 * 1024) })));
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      const chunkedText = await chunked.text();
      assert.equal(chunked.status, 400, 'a chunked body over 1mb is refused: ' + chunkedText);
      assert.match(chunkedText, /blob must be at most 1048576 bytes/);

      const empty = await post('/v1/snap', '');
      assert.equal(empty.status, 400, 'an empty body on bytes(min: 1) is a described refusal');
      assert.match(empty.text, /blob must be at least 1 bytes/);

      // B310: a raw body is a file upload, not a broken JSON document.
      const rawOctet = await postRaw('/v1/snap', 'application/octet-stream', 'abc');
      assert.equal(rawOctet.status, 201, 'octet-stream fills blob: ' + rawOctet.status + ' ' + rawOctet.text);
      const rawText = await postRaw('/v1/snap', 'text/plain', 'hello');
      assert.equal(rawText.status, 201, 'text/plain fills blob: ' + rawText.status + ' ' + rawText.text);
      const rawOver = await postRaw('/v1/snap', 'application/octet-stream', 'x'.repeat(1200 * 1024));
      assert.equal(rawOver.status, 400, 'a raw body over 1mb is refused');
      assert.match(rawOver.text, /blob must be at most 1048576 bytes/);
      const rawMulti = await postRaw('/v1/pair', 'application/octet-stream', 'abc');
      assert.equal(rawMulti.status, 400, 'two missing parameters and a raw body stay Invalid');
      assert.match(rawMulti.text, /"error":"Invalid"/);
      const rawEmpty = await postRaw('/v1/snap', 'application/octet-stream', '');
      assert.equal(rawEmpty.status, 400, 'an empty raw body on bytes(min: 1) is described');
      assert.match(rawEmpty.text, /blob must be at least 1 bytes/);

      // B312: the same raw upload without a content-length. Go decodes the
      // chunked stream below net/http, so the reader must fill blob and an
      // empty stream must stay the ordinary empty body.
      const chunkedRaw = await fetch(url + '/v1/snap', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('ab'));
            controller.enqueue(new TextEncoder().encode('c'));
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      const chunkedRawText = await chunkedRaw.text();
      assert.equal(chunkedRaw.status, 201, 'a chunked raw body fills blob: ' + chunkedRawText);
      const chunkedEmpty = await fetch(url + '/v1/snap', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      const chunkedEmptyText = await chunkedEmpty.text();
      assert.equal(chunkedEmpty.status, 400, 'an empty chunked body is described');
      assert.match(chunkedEmptyText, /blob must be at least 1 bytes/);

      // B311: an explicit min: 0 declares no minimum, so an empty body is the missing
      // parameter rather than a "at least 0 bytes" the contract never promised.
      const noMin = await post('/v1/save', '');
      assert.equal(noMin.status, 400, 'an empty body on bytes(max:) is a refusal');
      assert.match(noMin.text, /missing parameter blob/);
      assert.doesNotMatch(noMin.text, /must be at least 0 bytes/);
      // B311 follow-up: an explicit empty string is a zero-byte file.
      const emptyFile = await post('/v1/save', JSON.stringify({ blob: '' }));
      assert.equal(emptyFile.status, 201, 'an empty blob passes bytes(min: 0): ' + emptyFile.status + ' ' + emptyFile.text);
      const shortFile = await post('/v1/snap', JSON.stringify({ blob: '' }));
      assert.equal(shortFile.status, 400, 'an empty blob fails bytes(min: 1)');
      assert.match(shortFile.text, /blob must be at least 1 bytes/);
      // B318: the trailer section of a chunked body is header fields. Go's
      // net/http answers 400 to a section past its budget ("suspiciously long
      // trailer after chunked body"), to a trailer line without a colon
      // ("malformed MIME header") and to a bare LF after a chunk size; it
      // accepts a short trailer field. The python handler used to answer 201
      // to every one of these, so this pins the reference answers.
      const goAnswer = (payload: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const parsed = new URL(url);
          const socket = connect(Number(parsed.port), parsed.hostname);
          let answer = '';
          socket.setEncoding('utf8');
          socket.on('data', (chunk: string) => {
            answer += chunk;
          });
          socket.on('end', () => resolve(answer));
          socket.on('error', (error) => {
            if (answer) resolve(answer);
            else reject(error);
          });
          socket.setTimeout(4000, () => {
            socket.destroy();
            resolve(answer);
          });
          socket.on('connect', () => socket.end(payload));
        });
      const goHead = 'POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n';
      const goCode = (answer: string): string => answer.split(' ')[1] ?? '';

      const goTrailer = await goAnswer(goHead + '3\r\nabc\r\n0\r\nX: y\r\n\r\n');
      assert.equal(goCode(goTrailer), '201', 'a trailer field is allowed: ' + JSON.stringify(goTrailer.slice(0, 80)));
      const goHugeTrailer = await goAnswer(goHead + '3\r\nabc\r\n0\r\nX: ' + 'y'.repeat(100 * 1024) + '\r\n\r\n');
      assert.equal(goCode(goHugeTrailer), '400', 'a trailer section past the budget is a 400: ' + JSON.stringify(goHugeTrailer.slice(0, 80)));
      const goNoColon = await goAnswer(goHead + '3\r\nabc\r\n0\r\ngarbage\r\n\r\n');
      assert.equal(goCode(goNoColon), '400', 'a trailer line without a colon is a 400: ' + JSON.stringify(goNoColon.slice(0, 80)));
      const goLfSize = await goAnswer(goHead + '3\nabc\r\n0\r\n\r\n');
      assert.equal(goCode(goLfSize), '400', 'a chunk-size line needs CRLF: ' + JSON.stringify(goLfSize.slice(0, 80)));
      // B321: Go refuses two Content-Length values that disagree and accepts
      // an identical repeat (unlike llhttp, which refuses any repeat).
      const goDiffLengths = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabc');
      assert.equal(goCode(goDiffLengths), '400', 'differing Content-Length values are a 400: ' + JSON.stringify(goDiffLengths.slice(0, 80)));
      const goSameLengths = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\nContent-Length: 3\r\n\r\nabc');
      assert.equal(goCode(goSameLengths), '201', 'an identical repeat is still one length: ' + JSON.stringify(goSameLengths.slice(0, 80)));
      // B320: Go also reads a Content-Length as digits only: '+3' and '1_0'
      // are 400, '03' is three bytes.
      const goPlusLength = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: +3\r\n\r\nabc');
      assert.equal(goCode(goPlusLength), '400', 'Content-Length +3 is a 400: ' + JSON.stringify(goPlusLength.slice(0, 80)));
      const goUnderLength = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1_0\r\n\r\nabc');
      assert.equal(goCode(goUnderLength), '400', 'Content-Length 1_0 is a 400: ' + JSON.stringify(goUnderLength.slice(0, 80)));
      const goPadded = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 03\r\n\r\nabc');
      assert.equal(goCode(goPadded), '201', 'a zero-padded length is digits: ' + JSON.stringify(goPadded.slice(0, 80)));
      // B319: llhttp refuses Transfer-Encoding next to Content-Length, Go
      // overrides Content-Length with the chunked stream (RFC 9112 makes the
      // choice the server's) and answers 201, and an undecoded coding is a
      // 501. Python used to read the body either way; the answer it gives now
      // (400 for both, the llhttp shape) is recorded in DECISIONS.md.
      const goTePlusCl = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nContent-Length: 100\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
      assert.equal(goCode(goTePlusCl), '201', 'Go overrides Content-Length with chunked: ' + JSON.stringify(goTePlusCl.slice(0, 80)));
      // B322: Go reads a body only for POST, PUT and PATCH; a GET carries
      // its parameters in the URL and a body-sized Content-Length is ignored,
      // not refused. The same request answers 200 in Node and Python.
      const goGetBody = await goAnswer('GET /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 200000\r\n\r\n');
      assert.equal(goCode(goGetBody), '200', 'a GET body is ignored: ' + JSON.stringify(goGetBody.slice(0, 80)));

      // B325: the Host value itself has to be a host (RFC 3986 3.2.2).
      // net/http answers 400 "malformed Host header", and the Python and Node
      // kits apply the same rule, so all three refuse a spliced second name.
      const crlf = String.fromCharCode(13, 10);
      const goBadHost = await goAnswer('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: good.example attacker.example' + crlf + crlf);
      assert.equal(goCode(goBadHost), '400', 'a Host with a space is a 400 in Go: ' + JSON.stringify(goBadHost.slice(0, 80)));
      const goOddHost = await goAnswer('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: a_b~c:8080' + crlf + crlf);
      assert.equal(goCode(goOddHost), '200', 'a legal odd host still routes in Go: ' + JSON.stringify(goOddHost.slice(0, 80)));

      // B324: one Host field per request (RFC 9112 3.2). net/http answers 400
      // to a repeat in either HTTP version, and Python now follows it; llhttp
      // keeps the first line, which is why the rule needed a decision.
      for (const version of ['HTTP/1.1', 'HTTP/1.0']) {
        const goTwoHosts = await goAnswer('GET /v1/read?text=hi ' + version + '\r\nHost: a\r\nHost: b\r\n\r\n');
        assert.equal(goCode(goTwoHosts), '400', 'two Host lines in ' + version + ' are a 400 in Go: ' + JSON.stringify(goTwoHosts.slice(0, 80)));
      }
      // B324: a repeated Transfer-Encoding is a 501 in net/http ("too many
      // transfer encodings"), a 400 in llhttp; Python answers 400.
      const goTwoEncodings = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
      assert.equal(goCode(goTwoEncodings), '501', 'a repeated Transfer-Encoding is a 501 in Go: ' + JSON.stringify(goTwoEncodings.slice(0, 80)));

      const goUndecoded = await goAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: gzip\r\nContent-Length: 3\r\n\r\nabc');
      assert.equal(goCode(goUndecoded), '501', 'an undecoded transfer coding is a 501: ' + JSON.stringify(goUndecoded.slice(0, 80)));
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
