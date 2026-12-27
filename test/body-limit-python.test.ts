// B309 live half (python): the generated handler read the announced length with
// no ceiling at all, so a 1.2 MiB body reached json.loads on a route that
// declared bytes(max: 1mb), and bytes(min: 1) never named the minimum. This
// test runs the service python3 wrote and walks the same ladder the Node and
// Go runtimes walk. Skipped while no python3 is on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';

const spec = `module pybodylimits @0.1.0 {}

service Sized : http {
  language: python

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

    public op remove(text: string) -> string {
      route: "DELETE /v1/read"
    }
  }
}

environment dev {}
`;

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
// Raw sockets answer on 'end'; this timer is only the fallback for a hung
// service. 3 s was tight under the loaded VM (the full suite once failed
// here while the file passed four times in parallel); 10 s still failed once
// on a loaded CI runner, so the fallback is generous now.
const SOCKET_DEADLINE_MS = 30000;

function body(name: string): string {
  return 'def ' + name + '(input, io):\n' + '    return "ok"\n';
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
// 300 tries ran out in 30 s and a python child still starting under a loaded
// batch looked dead. Keep a wall-clock deadline, and notice the child exiting
// instead of waiting the whole budget out on a dead process.
const HEALTH_DEADLINE_MS = 60000;

async function waitForHealth(url: string, child: ReturnType<typeof spawn>, log: string[]): Promise<void> {
  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  let healthy = 0;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('the python service exited before answering /healthz at ' + url + ': ' + log.join('').slice(-2000));
    }
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000), headers: { connection: 'close' } });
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
  throw new Error('the python service never answered /healthz at ' + url + ' in ' + HEALTH_DEADLINE_MS + 'ms: ' + log.join('').slice(-2000));
}

test(
  'python applies the per-operation body ceiling and names the bytes bound',
  { skip: hasPython ? false : 'no python3 on PATH' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arcod-pybodylimit-'));
    let service: ReturnType<typeof spawn> | null = null;
    try {
      const implDir = join(dir, 'impl', 'Sized');
      await mkdir(implDir, { recursive: true });
      await writeFile(join(implDir, 'ping.py'), body('ping'), 'utf8');
      await writeFile(join(implDir, 'snap.py'), body('snap'), 'utf8');
      await writeFile(join(implDir, 'up.py'), body('up'), 'utf8');
      await writeFile(join(implDir, 'pair.py'), body('pair'), 'utf8');
      await writeFile(join(implDir, 'save.py'), body('save'), 'utf8');
      await writeFile(join(implDir, 'read.py'), body('read'), 'utf8');
      await writeFile(join(implDir, 'remove.py'), body('remove'), 'utf8');
      const built = await buildExample(parse(spec, 'main.arc'), dir, { implDir: join(dir, 'impl') });
      let serviceDir: string | null = null;
      for (const entry of await readdir(built.dir)) {
        const files = await readdir(join(built.dir, entry)).catch(() => [] as string[]);
        if (files.includes('main.py')) serviceDir = join(built.dir, entry);
      }
      assert.ok(serviceDir, 'the build wrote main.py for the python service');
      // A free port can be lost to another test file's child between the
      // probe and the listen; a fresh port is cheaper than reporting the
      // neighbour's EADDRINUSE as a missing health answer.
      let url = '';
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const port = await freePort();
        url = 'http://127.0.0.1:' + port;
        const log: string[] = [];
        const child = spawn('python3', [join(serviceDir!, 'main.py')], {
          cwd: serviceDir!,
          env: { ...process.env, PORT: String(port) },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        service = child;
        child.stdout?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
        child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
        try {
          await waitForHealth(url, child, log);
          break;
        } catch (error) {
          child.kill('SIGKILL');
          // A port lost to a neighbour is worth a fresh port: the child
          // exited with that reason in the log; otherwise the message says why.
          if (attempt === 2) throw new Error((error as Error).message + ': ' + log.join(''));
        }
      }

      // The generated handler is HTTP/1.0 (it closes the socket after each
      // answer), while fetch keeps a pool: a reused closed socket fails as
      // EPIPE before the request is read. Retrying is what a client does; the
      // assertion is still about the service's answer, not about the pool.
      const post = async (path: string, payload: string): Promise<{ status: number; text: string }> => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            const response = await fetch(url + path, {
              method: 'POST',
              headers: { 'content-type': 'application/json', connection: 'close' },
              body: payload,
            });
            return { status: response.status, text: await response.text() };
          } catch (error) {
            if (attempt >= 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
          }
        }
      };

      const postRaw = async (path: string, type: string, payload: string): Promise<{ status: number; text: string }> => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            const response = await fetch(url + path, {
              method: 'POST',
              headers: { 'content-type': type, connection: 'close' },
              body: payload,
            });
            return { status: response.status, text: await response.text() };
          } catch (error) {
            if (attempt >= 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
          }
        }
      };

      // B312: no content-length, Transfer-Encoding: chunked. Node's http client
      // frames each write as its own chunk; the generated Python handler used
      // to read only content-length and answered the minimum for a real file.
      const postChunked = async (path: string, type: string, pieces: string[]): Promise<{ status: number; text: string }> => {
        const parsed = new URL(url);
        const once = (): Promise<{ status: number; text: string }> =>
          new Promise((resolve, reject) => {
            const req = httpRequest(
              {
                host: parsed.hostname,
                port: Number(parsed.port),
                path,
                method: 'POST',
                headers: { 'content-type': type, 'transfer-encoding': 'chunked', connection: 'close' },
                agent: false,
              },
              (response) => {
                let text = '';
                response.setEncoding('utf8');
                response.on('data', (chunk: string) => {
                  text += chunk;
                });
                response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
              },
            );
            req.on('error', reject);
            for (const piece of pieces) req.write(piece);
            req.end();
          });
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await once();
          } catch (error) {
            if (attempt >= 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
          }
        }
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
      assert.match(unannounced.text, /"error": "Invalid"/);
      assert.doesNotMatch(unannounced.text, /must be at most/, 'no bytes parameter to name');

      assert.equal(
        (await post('/v1/ping', JSON.stringify({ text: 'x'.repeat(8 * 1024) }))).status,
        201,
        'a body under the default ceiling is accepted',
      );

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
      assert.equal(rawMulti.status, 400, 'two missing parameters and a raw body stay Invalid: ' + rawMulti.text);
      assert.match(rawMulti.text, /"error": "Invalid"/);
      const rawEmpty = await postRaw('/v1/snap', 'application/octet-stream', '');
      assert.equal(rawEmpty.status, 400, 'an empty raw body on bytes(min: 1) is described');
      assert.match(rawEmpty.text, /blob must be at least 1 bytes/);

      // B312: a chunked stream without content-length is the same file as an
      // announced one, and an empty stream is the same empty file.
      const chunkedRaw = await postChunked('/v1/snap', 'application/octet-stream', ['ab', 'c']);
      assert.equal(chunkedRaw.status, 201, 'a chunked raw body fills blob: ' + chunkedRaw.status + ' ' + chunkedRaw.text);
      const chunkedText = await postChunked('/v1/snap', 'text/plain', ['hello']);
      assert.equal(chunkedText.status, 201, 'a chunked text body fills blob: ' + chunkedText.status + ' ' + chunkedText.text);
      const chunkedJson = await postChunked('/v1/snap', 'application/json', [JSON.stringify({ blob: 'abc' })]);
      assert.equal(chunkedJson.status, 201, 'a chunked JSON body fills blob: ' + chunkedJson.status + ' ' + chunkedJson.text);
      const chunkedOver = await postChunked('/v1/up', 'application/octet-stream', ['x'.repeat(200 * 1024), 'x'.repeat(100 * 1024)]);
      assert.equal(chunkedOver.status, 400, 'a chunked body over 256kb is refused');
      assert.match(chunkedOver.text, /blob must be at most 262144 bytes/);
      const chunkedEmpty = await postChunked('/v1/snap', 'application/octet-stream', []);
      assert.equal(chunkedEmpty.status, 400, 'an empty chunked body on bytes(min: 1) is described');
      assert.match(chunkedEmpty.text, /blob must be at least 1 bytes/);
      const chunkedNoMin = await postChunked('/v1/save', 'application/octet-stream', []);
      assert.equal(chunkedNoMin.status, 400, 'an empty chunked body on bytes(min: 0) is a refusal');
      assert.match(chunkedNoMin.text, /missing parameter blob/);

      // A Content-Length that is not a number used to raise ValueError out of
      // the handler: the client saw a dropped socket, while the Node and Go
      // runtimes answer 400. Send the header by hand; fetch refuses to.
      const badLength = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(url);
        const socket = connect(Number(parsed.port), parsed.hostname, () => {
          socket.write('POST /v1/snap HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: abc\r\n\r\n');
        });
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          answer += chunk;
        });
        socket.on('end', () => resolve(answer));
        socket.on('error', reject);
        socket.setTimeout(SOCKET_DEADLINE_MS, () => {
          socket.destroy();
          resolve(answer);
        });
      });
      assert.match(badLength, /^HTTP\/1\.[01] 400/, 'a non-numeric content-length is a 400: ' + JSON.stringify(badLength.slice(0, 80)));
      assert.match(badLength, /"error": "Invalid"/);

      // A chunk extension and a trailer are part of the framing, not of the
      // file: the parser must skip both and hand the three bytes on.
      const rawChunked = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(url);
        const socket = connect(Number(parsed.port), parsed.hostname, () => {
          socket.write('POST /v1/snap HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n3;note=1\r\nabc\r\n0\r\nX-Trailer: y\r\n\r\n');
        });
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          answer += chunk;
        });
        socket.on('end', () => resolve(answer));
        socket.on('error', reject);
        socket.setTimeout(SOCKET_DEADLINE_MS, () => {
          socket.destroy();
          resolve(answer);
        });
      });
      assert.match(rawChunked, /^HTTP\/1\.[01] 201/, 'a chunk extension and trailer fill blob: ' + JSON.stringify(rawChunked.slice(0, 80)));
      assert.match(rawChunked, /"ok"/);

      // A broken chunk size after a good chunk must not become a successful
      // truncated upload: the client is told the framing was bad.
      const brokenChunk = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(url);
        const socket = connect(Number(parsed.port), parsed.hostname, () => {
          socket.write('POST /v1/snap HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\nzz\r\n');
        });
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          answer += chunk;
        });
        socket.on('end', () => resolve(answer));
        socket.on('error', reject);
        socket.setTimeout(SOCKET_DEADLINE_MS, () => {
          socket.destroy();
          resolve(answer);
        });
      });
      assert.match(brokenChunk, /^HTTP\/1\.[01] 400/, 'a broken chunk size is a 400: ' + JSON.stringify(brokenChunk.slice(0, 80)));
      assert.match(brokenChunk, /malformed chunked body/);

      // B315: a chunk header that announces more than the route ceiling is a
      // refusal before its bytes. rfile.read(0xffffffff) used to wait for the
      // whole 4 GiB the header claims, so a peer that sent a little data and
      // kept the socket open got no answer at all; Node and Go stop at the
      // bound and answer 400.
      const hugeChunk = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(url);
        const socket = connect(Number(parsed.port), parsed.hostname, () => {
          socket.write('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\nffffffff\r\n');
          socket.write('x'.repeat(8 * 1024));
        });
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
        socket.setTimeout(SOCKET_DEADLINE_MS, () => {
          socket.destroy();
          resolve(answer);
        });
      });
      assert.match(hugeChunk, /^HTTP\/1\.[01] 400/, 'a chunk over the route ceiling is a 400, not a hang: ' + JSON.stringify(hugeChunk.slice(0, 80)));
      assert.match(hugeChunk, /blob must be at most 262144 bytes/);

      // B316: a chunk size is hex digits only. int(text, 16) also read 0x3,
      // +3 and 1_0, so a frame llhttp and net/http refuse as malformed was a
      // real three-byte chunk here.
      for (const header of ['0x3', '+3', '1_0']) {
        const oddSize = await new Promise<string>((resolve, reject) => {
          const parsed = new URL(url);
          const socket = connect(Number(parsed.port), parsed.hostname, () => {
            socket.write('POST /v1/snap HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n' + header + '\r\nabc\r\n0\r\n\r\n');
          });
          let answer = '';
          socket.setEncoding('utf8');
          socket.on('data', (chunk: string) => {
            answer += chunk;
          });
          socket.on('end', () => resolve(answer));
          socket.on('error', reject);
          socket.setTimeout(SOCKET_DEADLINE_MS, () => {
            socket.destroy();
            resolve(answer);
          });
        });
        assert.match(oddSize, /^HTTP\/1\.[01] 400/, 'a chunk size ' + header + ' is malformed: ' + JSON.stringify(oddSize.slice(0, 80)));
        assert.match(oddSize, /malformed chunked body/);
      }

      // B317: a stream that ends inside the framing is a truncated upload. The
      // handler dropped the CRLF after the data and stopped at EOF with no
      // terminating zero chunk, so three bytes were stored as a whole file:
      // Go's io.ReadAll answers 400 on the same unexpected EOF.
      const cutChunk = await new Promise<string>((resolve, reject) => {
        const parsed = new URL(url);
        const socket = connect(Number(parsed.port), parsed.hostname, () => {
          socket.end('POST /v1/snap HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc');
        });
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
        socket.setTimeout(SOCKET_DEADLINE_MS, () => {
          socket.destroy();
          resolve(answer);
        });
      });
      assert.match(cutChunk, /^HTTP\/1\.[01] 400/, 'a chunk stream cut inside the framing is a 400: ' + JSON.stringify(cutChunk.slice(0, 80)));
      assert.match(cutChunk, /malformed chunked body/);

      // B318: the trailer section of a chunked body is header fields. A peer
      // could send megabytes of trailers (Node's llhttp answers 431 past its
      // 16 KiB header budget, Go answers 400), a trailer line without a colon,
      // or stop after the zero chunk; Python read that section until a blank
      // line or EOF with no bound and no shape and answered 201 for all three.
      const rawAnswer = (payload: string): Promise<string> =>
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
          socket.setTimeout(SOCKET_DEADLINE_MS, () => {
            socket.destroy();
            resolve(answer);
          });
          socket.on('connect', () => socket.end(payload));
        });
      const chunkHead = 'POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n';
      const codeOf = (answer: string): string => answer.split(' ')[1] ?? '';

      const validTrailer = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\nX: y\r\n\r\n');
      assert.equal(codeOf(validTrailer), '201', 'a trailer field is allowed: ' + JSON.stringify(validTrailer.slice(0, 80)));

      const hugeTrailer = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\nX: ' + 'y'.repeat(100 * 1024) + '\r\n\r\n');
      assert.equal(codeOf(hugeTrailer), '431', 'a trailer section past 16 KiB is a 431: ' + JSON.stringify(hugeTrailer.slice(0, 80)));
      assert.match(hugeTrailer, /trailer section too large/);

      const manyTrailers = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\n' + 'X: y\r\n'.repeat(5000) + '\r\n');
      assert.equal(codeOf(manyTrailers), '431', 'many trailer fields are still one header budget: ' + JSON.stringify(manyTrailers.slice(0, 80)));

      const noColon = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\ngarbage\r\n\r\n');
      assert.equal(codeOf(noColon), '400', 'a trailer line without a colon is malformed: ' + JSON.stringify(noColon.slice(0, 80)));
      assert.match(noColon, /malformed chunked body/);

      const spaceBeforeColon = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\nX : y\r\n\r\n');
      assert.equal(codeOf(spaceBeforeColon), '400', 'a space before the colon is not a field name: ' + JSON.stringify(spaceBeforeColon.slice(0, 80)));

      // llhttp refuses a bare LF as the end of a chunk-size line, and Python
      // readline accepted one: '3' plus LF began a real three-byte chunk.
      const bareLfSize = await rawAnswer(chunkHead + '3\nabc\r\n0\r\n\r\n');
      assert.equal(codeOf(bareLfSize), '400', 'a chunk-size line ends in CRLF: ' + JSON.stringify(bareLfSize.slice(0, 80)));
      assert.match(bareLfSize, /malformed chunked body/);

      // A stream that stops inside the trailer section no longer looks whole.
      const cutTrailer = await rawAnswer(chunkHead + '3\r\nabc\r\n0\r\nX: y\r\n');
      assert.equal(codeOf(cutTrailer), '400', 'a cut trailer section is malformed: ' + JSON.stringify(cutTrailer.slice(0, 80)));
      assert.match(cutTrailer, /malformed chunked body/);

      const zeroOnly = await rawAnswer(chunkHead + '0\r\n');
      assert.equal(codeOf(zeroOnly), '400', 'the zero chunk needs its blank line: ' + JSON.stringify(zeroOnly.slice(0, 80)));

      // B319: Transfer-Encoding next to Content-Length is the classic request
      // smuggling pair. llhttp and net/http refuse the request outright;
      // Python preferred chunked and read a body it had announced twice, and
      // a transfer coding it does not decode (gzip) fell back to reading
      // Content-Length bytes as the body.
      const tePlusCl = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nContent-Length: 100\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
      assert.equal(codeOf(tePlusCl), '400', 'Transfer-Encoding with Content-Length is a 400: ' + JSON.stringify(tePlusCl.slice(0, 80)));
      assert.match(tePlusCl, /content-length with transfer-encoding/);

      const teUndecoded = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: gzip\r\nContent-Length: 3\r\n\r\nabc');
      // B328: net/http answers 501 to a coding it does not decode, and this
      // branch is that status now - 400 belongs to the smuggling pair above.
      assert.equal(codeOf(teUndecoded), '501', 'an undecoded transfer coding is a 501: ' + JSON.stringify(teUndecoded.slice(0, 80)));
      assert.match(teUndecoded, /unsupported transfer-encoding/);

      const plainCl = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\n\r\nabc');
      assert.equal(codeOf(plainCl), '201', 'Content-Length alone is still the ordinary body: ' + JSON.stringify(plainCl.slice(0, 80)));

      // B320: a Content-Length is a run of ASCII digits. Python's int() also
      // read '+3' and '1_0' as numbers, so a length llhttp and net/http both
      // refuse became a real body; surrounding whitespace is still trimmed.
      for (const header of ['+3', '1_0']) {
        const oddLength = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ' + header + '\r\n\r\nabc');
        assert.equal(codeOf(oddLength), '400', 'Content-Length ' + header + ' is malformed: ' + JSON.stringify(oddLength.slice(0, 80)));
        assert.match(oddLength, /invalid content-length/);
      }
      const paddedLength = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length:  3\r\n\r\nabc');
      assert.equal(codeOf(paddedLength), '201', 'surrounding whitespace in Content-Length is trimmed: ' + JSON.stringify(paddedLength.slice(0, 80)));
      const zeroPaddedLength = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 03\r\n\r\nabc');
      assert.equal(codeOf(zeroPaddedLength), '201', 'a zero-padded length is still digits: ' + JSON.stringify(zeroPaddedLength.slice(0, 80)));

      // B321: two Content-Length values that disagree make the body ambiguous:
      // llhttp refuses any repeat, Go a differing one, and Python read the
      // first value as the body while a proxy might read the second.
      const diffLengths = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabc');
      assert.equal(codeOf(diffLengths), '400', 'differing Content-Length values are a 400: ' + JSON.stringify(diffLengths.slice(0, 80)));
      assert.match(diffLengths, /invalid content-length/);
      const sameLengths = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\nContent-Length: 3\r\n\r\nabc');
      assert.equal(codeOf(sameLengths), '201', 'an identical repeat is still one length: ' + JSON.stringify(sameLengths.slice(0, 80)));

      // B322: GET, HEAD and DELETE carry their parameters in the URL. Node and
      // Go never read a request body for them; Python read the announced
      // length anyway, so a GET that announced a body nobody sent blocked the
      // handler until the socket closed, and a GET body over the route
      // ceiling answered 400 where the same request answered the route in
      // Node and Go. The body of a bodiless method is not input and not a
      // size to judge.
      const heldAnswer = (payload: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const parsed = new URL(url);
          const socket = connect(Number(parsed.port), parsed.hostname);
          let answer = '';
          socket.setEncoding('utf8');
          // Resolve on the first bytes: the point is that the answer arrives
          // without the body, not that the service closes the socket.
          socket.on('data', (chunk: string) => {
            answer += chunk;
            socket.destroy();
            resolve(answer);
          });
          socket.on('error', (error) => {
            if (answer) resolve(answer);
            else reject(error);
          });
          socket.setTimeout(SOCKET_DEADLINE_MS, () => {
            socket.destroy();
            resolve(answer);
          });
          socket.on('connect', () => socket.write(payload));
        });

      // Under the ceiling the old handler waited for all 60000 bytes, so the
      // answer only came when the client gave up; over it, the length check
      // answered 400 before reading. Both are the body the route never reads.
      // HEAD answers the GET route and DELETE has its own route: both are
      // bodiless methods, and route() takes the verb, so the check reads the
      // request line (self.command), not the route verb.
      for (const [verb, expected] of [['GET', '200'], ['HEAD', '200'], ['DELETE', '201']]) {
        for (const length of [60000, 200000]) {
          const held = await heldAnswer(verb + ' /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: ' + length + '\r\n\r\n');
          assert.equal(codeOf(held), expected, verb + ' body of ' + length + ' is not awaited: ' + JSON.stringify(held.slice(0, 80)));
        }
      }

      for (const [verb, expected] of [['GET', '200'], ['DELETE', '201']]) {
        const sentBody = await rawAnswer(verb + ' /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 70000\r\n\r\n' + 'x'.repeat(70000));
        assert.equal(codeOf(sentBody), expected, 'a ' + verb + ' body over the route ceiling is still ignored: ' + JSON.stringify(sentBody.slice(0, 80)));
      }

      // B323: an HTTP/1.1 request needs a Host field (RFC 9112 3.2). llhttp and
      // net/http answer 400 without one; Python read the path as usual. An
      // empty Host stays accepted (llhttp accepts it), and HTTP/1.0 has no
      // such requirement.
      const noHost = await rawAnswer('GET /v1/read?text=hi HTTP/1.1\r\n\r\n');
      assert.equal(codeOf(noHost), '400', 'an HTTP/1.1 request without Host is a 400: ' + JSON.stringify(noHost.slice(0, 80)));
      assert.match(noHost, /missing Host header/);
      const emptyHost = await rawAnswer('GET /v1/read?text=hi HTTP/1.1\r\nHost:\r\n\r\n');
      assert.equal(codeOf(emptyHost), '200', 'an empty Host is still a Host: ' + JSON.stringify(emptyHost.slice(0, 80)));
      const oldVersion = await rawAnswer('GET /v1/read?text=hi HTTP/1.0\r\n\r\n');
      assert.equal(codeOf(oldVersion), '200', 'HTTP/1.0 has no Host requirement: ' + JSON.stringify(oldVersion.slice(0, 80)));

      // B325: the Host value itself has to be a host (RFC 3986 3.2.2).
      // net/http answers 400 "malformed Host header"; llhttp and this handler
      // kept any value, so a proxy that spliced a space-separated second name
      // into Host reached the route. The Go rule runs before the route match,
      // in HTTP/1.0 too, and leaves an empty Host alone.
      const crlf = String.fromCharCode(13, 10);
      for (const version of ['HTTP/1.1', 'HTTP/1.0']) {
        const badHost = await rawAnswer('GET /v1/read?text=hi ' + version + crlf + 'Host: good.example attacker.example' + crlf + crlf);
        assert.equal(codeOf(badHost), '400', 'a Host with a space is a 400 in ' + version + ': ' + JSON.stringify(badHost.slice(0, 80)));
        assert.match(badHost, /malformed Host header/);
      }
      // The Host check sits before the probe and the route table: a malformed
      // Host on /healthz is a 400, not a green 200 ok.
      const badProbe = await rawAnswer('GET /healthz HTTP/1.1' + crlf + 'Host: a b' + crlf + crlf);
      assert.equal(codeOf(badProbe), '400', 'the probe is behind the Host check: ' + JSON.stringify(badProbe.slice(0, 80)));
      const slashHost = await rawAnswer('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: a/b' + crlf + crlf);
      assert.equal(codeOf(slashHost), '400', 'a slash is outside the host grammar: ' + JSON.stringify(slashHost.slice(0, 80)));
      const hashHost = await rawAnswer('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: a#b' + crlf + crlf);
      assert.equal(codeOf(hashHost), '400', 'a fragment delimiter is outside the host grammar: ' + JSON.stringify(hashHost.slice(0, 80)));
      // A host net/http accepts keeps the route: sub-delims and a port.
      const oddHost = await rawAnswer('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: a_b~c:8080' + crlf + crlf);
      assert.equal(codeOf(oddHost), '200', 'a legal odd host still routes: ' + JSON.stringify(oddHost.slice(0, 80)));

      // B324: one request carries one Host field (RFC 9112 3.2). net/http
      // answers 400 to a repeat in either HTTP version; llhttp accepted the
      // second line and Python read only the first. Two Host lines are
      // ambiguous in HTTP/1.0 too, so the check does not ask the version.
      for (const version of ['HTTP/1.1', 'HTTP/1.0']) {
        const twoHosts = await rawAnswer('GET /v1/read?text=hi ' + version + '\r\nHost: a\r\nHost: b\r\n\r\n');
        assert.equal(codeOf(twoHosts), '400', 'two Host lines in ' + version + ' are a 400: ' + JSON.stringify(twoHosts.slice(0, 80)));
        assert.match(twoHosts, /multiple Host headers/);
      }

      // B324: Transfer-Encoding is one field. llhttp answers 400 to a repeated
      // field and net/http 501; Python read the first "chunked" and decoded a
      // stream the header had named twice.
      const twoEncodings = await rawAnswer('POST /v1/up HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
      assert.equal(codeOf(twoEncodings), '400', 'two Transfer-Encoding lines are a 400: ' + JSON.stringify(twoEncodings.slice(0, 80)));
      assert.match(twoEncodings, /multiple transfer-encoding headers/);

      const getChunked = await rawAnswer('GET /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nffffffff\r\n');
      assert.equal(codeOf(getChunked), '200', 'a chunked GET body is ignored, not decoded: ' + JSON.stringify(getChunked.slice(0, 80)));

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
    } finally {
      service?.kill('SIGKILL');
      await rm(dir, { recursive: true, force: true });
    }
  },
);
