// The body ceiling is documented as a 400 Invalid, and it used to be a reset
// socket above CONFIG.maxBody + 4096: the reader destroyed the request the
// moment it saw the limit, so the handler's 400 had nowhere to go and the
// caller saw "other side closed"/ECONNRESET — a network failure instead of a
// described refusal. The three sizes below pin the whole ladder: under the
// ceiling (accepted), over maxBody but inside the read ceiling (400 from the
// size check), and far over the read ceiling (400 from the reader).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { startService } from './harness.ts';

const source = await readFile(new URL('../examples/onetimemessage/main.arc', import.meta.url), 'utf8');

async function post(base: string, body: string): Promise<{ status: number; text: string }> {
  const response = await fetch(base + '/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return { status: response.status, text: await response.text() };
}

test('a body far over the read ceiling is a 400, not a reset connection', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const huge = JSON.stringify({ body: 'x'.repeat(200 * 1024) });
    const answer = await post(svc.base, huge);
    assert.equal(answer.status, 400);
    assert.match(answer.text, /"error":"Invalid"/);

    // The socket is still usable: the same connection pool can ask again.
    const small = await post(svc.base, JSON.stringify({ body: 'hi' }));
    assert.equal(small.status, 201, 'the service stopped answering after a refused body');
  } finally {
    await svc.stop();
  }
});

test('a body over maxBody but inside the read ceiling answers 400 Invalid', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const over = JSON.stringify({ body: 'x'.repeat(66 * 1024) });
    const answer = await post(svc.base, over);
    assert.equal(answer.status, 400);
    assert.match(answer.text, /"error":"Invalid"/);
  } finally {
    await svc.stop();
  }
});

test('a body under the ceiling is still accepted', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const ok = await post(svc.base, JSON.stringify({ body: 'y'.repeat(8 * 1024) }));
    assert.equal(ok.status, 201);
  } finally {
    await svc.stop();
  }
});


// B266: the ceiling is the operation's own bytes parameter, not the one
// operation the service happened to declare first. maxBodyBytes took create
// (or the first op) and CONFIG.maxBody applied it to every route, so
// bytes(max: 1mb) on createSnapshot was refused at 64 KiB while a 300 KiB
// body passed into bytes(max: 256kb) — declared bounds that never ran.
const sized = [
  'module sized @0.1.0 {}',
  'service Sized : http {',
  '  contract {',
  '    op ping(text: string) -> string {',
  '      route: "POST /v1/ping"',
  '    }',
  '    op createSnapshot(blob: bytes(min: 1, max: 1mb)) -> string {',
  '      route: "POST /v1/snapshots"',
  '    }',
  '    op upload(blob: bytes(min: 1, max: 256kb)) -> string {',
  '      route: "POST /v1/upload"',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const sizedBodies = {
  ping: 'export async function ping(input, io) { return { result: String(input.text).length }; }',
  createSnapshot: 'export async function createSnapshot(input, io) { return { result: String(input.blob).length }; }',
  upload: 'export async function upload(input, io) { return { result: String(input.blob).length }; }',
};

async function send(base: string, path: string, body: string): Promise<number> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  await response.text();
  return response.status;
}

test('a bytes parameter sets the ceiling of its own operation', async () => {
  const svc = await startService(sized, { impl: sizedBodies });
  try {
    const big = await send(svc.base, '/v1/snapshots', JSON.stringify({ blob: 'x'.repeat(178 * 1024) }));
    assert.ok(big === 200 || big === 201, 'bytes(max: 1mb) accepts 178 KiB on createSnapshot: ' + big);
    assert.equal(
      await send(svc.base, '/v1/snapshots', JSON.stringify({ blob: 'x'.repeat(1200 * 1024) })),
      400,
      'the same route still refuses a body over 1mb',
    );
    const allowed = await send(svc.base, '/v1/upload', JSON.stringify({ blob: 'x'.repeat(200 * 1024) }));
    assert.ok(allowed === 200 || allowed === 201, 'bytes(max: 256kb) accepts 200 KiB: ' + allowed);
    assert.equal(
      await send(svc.base, '/v1/upload', JSON.stringify({ blob: 'x'.repeat(300 * 1024) })),
      400,
      'bytes(max: 256kb) refuses 300 KiB on upload, not only on create',
    );
    assert.equal(
      await send(svc.base, '/v1/ping', JSON.stringify({ text: 'x'.repeat(70 * 1024) })),
      400,
      'an operation with no bytes parameter keeps the 64 KiB default',
    );
  } finally {
    await svc.stop();
  }
});

// #115: a path parameter usually comes before the file, so the bytes parameter
// is not params[0] (`uploadDocument(roomId, content: bytes(max: 16mb))`). The
// emitter read only params[0]: the ceiling stayed 64 KiB and the recorded name
// was the path id, so the upload was refused with Invalid.
const afterPath = [
  'module afterPath @0.1.0 {}',
  'service AfterPath : http {',
  '  contract {',
  '    op ingest(roomId: string, payload: bytes(min: 1, max: 1mb)) -> string {',
  '      route: "POST /v1/rooms/:roomId/ingest"',
  '    }',
  '    op pair(name: string, content: bytes(min: 1, max: 256kb)) -> string {',
  '      route: "POST /v1/pair"',
  '    }',
  '    op save(blob: bytes(min: 0, max: 256kb)) -> string {',
  '      route: "POST /v1/save"',
  '    }',
  '    op rename(roomId: string, content: bytes(min: 1, max: 256kb)) -> string {',
  '      route: "POST /v1/rooms/:roomId/rename"',
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const afterPathBodies = {
  ingest: 'export async function ingest(input, io) { return { result: String(input.payload).length }; }',
  rename: 'export async function rename(input, io) { return { result: String(input.content).length }; }',
  pair: 'export async function pair(input, io) { return { result: String(input.content).length }; }',
  save: 'export async function save(input, io) { return { result: String(input.blob).length }; }',
};

test('a bytes parameter after a path parameter still owns the ceiling', async () => {
  const svc = await startService(afterPath, { impl: afterPathBodies });
  try {
    const big = await send(svc.base, '/v1/rooms/r1/ingest', JSON.stringify({ payload: 'x'.repeat(178 * 1024) }));
    assert.ok(big === 200 || big === 201, 'bytes(max: 1mb) after roomId accepts 178 KiB: ' + big);
    assert.equal(
      await send(svc.base, '/v1/rooms/r1/ingest', JSON.stringify({ payload: 'x'.repeat(1200 * 1024) })),
      400,
      'the same route refuses a body over 1mb',
    );
    const allowed = await send(svc.base, '/v1/rooms/r1/rename', JSON.stringify({ content: 'x'.repeat(200 * 1024) }));
    assert.ok(allowed === 200 || allowed === 201, 'bytes(max: 256kb) after roomId accepts 200 KiB, not 64 KiB: ' + allowed);
    assert.equal(
      await send(svc.base, '/v1/rooms/r1/rename', JSON.stringify({ content: 'x'.repeat(300 * 1024) })),
      400,
      'the declared 256kb still refuses 300 KiB',
    );
  } finally {
    await svc.stop();
  }
});

// B310: a client that uploads a file as a raw body (application/octet-stream
// or text/plain) used to work only on the Node runtime: Go and Python parsed
// every body as JSON. The contract is the same as the Node reader's — a raw
// body fills the single missing parameter, while two missing parameters stay
// Invalid — so the test pins the Node half of that contract.
test('a raw body fills the only missing parameter', async () => {
  const svc = await startService(afterPath, { impl: afterPathBodies });
  try {
    const post = async (path: string, type: string, body: string): Promise<{ status: number; text: string }> => {
      const response = await fetch(svc.base + path, {
        method: 'POST',
        headers: { 'content-type': type },
        body,
      });
      return { status: response.status, text: await response.text() };
    };

    const binary = await post('/v1/rooms/r1/ingest', 'application/octet-stream', 'abc');
    assert.ok(binary.status === 200 || binary.status === 201, 'octet-stream fills payload: ' + binary.status + ' ' + binary.text);

    // B312: the same upload may arrive chunked, without a content-length. The
    // Node reader consumed the stream already; this pins it next to the Go
    // and Python cases, so a future reader change cannot regress one kit.
    const chunked = await fetch(svc.base + '/v1/rooms/r1/ingest', {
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
    assert.ok(
      chunked.status === 200 || chunked.status === 201,
      'a chunked octet-stream fills payload: ' + chunked.status + ' ' + (await chunked.text()),
    );

    const plain = await post('/v1/rooms/r1/ingest', 'text/plain', 'hello');
    assert.ok(plain.status === 200 || plain.status === 201, 'text/plain fills payload: ' + plain.status + ' ' + plain.text);

    const multi = await post('/v1/pair', 'application/octet-stream', 'abc');
    assert.equal(multi.status, 400, 'two missing parameters and a raw body stay Invalid: ' + multi.text);
    assert.match(multi.text, /"error":"Invalid"/);

    const empty = await post('/v1/rooms/r1/ingest', 'application/octet-stream', '');
    assert.equal(empty.status, 400, 'an empty raw body on bytes(min: 1) is named');
    assert.match(empty.text, /payload must be at least 1 bytes/);

    const chunkedEmpty = await fetch(svc.base + '/v1/rooms/r1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    assert.equal(chunkedEmpty.status, 400, 'an empty chunked body on bytes(min: 1) is named');
    assert.match(await chunkedEmpty.text(), /payload must be at least 1 bytes/);

    // B311: an explicit min: 0 has no minimum to name; an empty body is
    // the missing parameter, the same answer Node gives on this route.
    const noMin = await post('/v1/save', 'application/octet-stream', '');
    assert.equal(noMin.status, 400, 'an empty body on bytes(max:) is a refusal');
    assert.match(noMin.text, /missing parameter blob/);
    assert.doesNotMatch(noMin.text, /must be at least 0 bytes/);
    // B311 follow-up: an explicit empty string is a zero-byte file — accepted
    // where min: 0, refused with the minimum where min: 1.
    const emptyFile = await post('/v1/save', 'application/json', JSON.stringify({ blob: '' }));
    assert.ok(emptyFile.status === 200 || emptyFile.status === 201, 'an empty blob passes bytes(min: 0): ' + emptyFile.status + ' ' + emptyFile.text);
    const shortFile = await post('/v1/rooms/r1/ingest', 'application/json', JSON.stringify({ payload: '' }));
    assert.equal(shortFile.status, 400, 'an empty payload fails bytes(min: 1)');
    assert.match(shortFile.text, /payload must be at least 1 bytes/);
  } finally {
    await svc.stop();
  }
});

// B317: the python handler used to store a stream that stopped inside the
// chunk framing as a whole file. This pins the Node runtime's answer to the
// same truncated stream, so the three runtimes stay comparable.
test('a chunked stream cut inside the framing is a 400', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const parsed = new URL(svc.base);
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(Number(parsed.port), parsed.hostname, () => {
        socket.end('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc');
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', () => resolve(text));
      socket.setTimeout(4000, () => {
        socket.destroy();
        resolve(text);
      });
    });
    assert.match(answer, /^HTTP\/1\.[01] 400/, 'a truncated chunk stream is a 400: ' + JSON.stringify(answer.slice(0, 80)));
  } finally {
    await svc.stop();
  }
});

// B318: the trailer section of a chunked upload is header fields, and llhttp
// bounds the whole section at 16 KiB: a trailer line without a colon, a
// section past the budget and a stream cut after the zero chunk are all
// refusals here. The Python handler used to answer 201 to each; this pins the
// reference answers next to the python cases.
test('a chunked stream with a broken trailer section is refused', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const parsed = new URL(svc.base);
    const answer = (payload: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = connect(Number(parsed.port), parsed.hostname);
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          text += chunk;
        });
        socket.on('end', () => resolve(text));
        socket.on('error', () => resolve(text));
        socket.setTimeout(4000, () => {
          socket.destroy();
          resolve(text);
        });
        socket.on('connect', () => socket.end(payload));
      });
    const head = 'POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n';
    const codeOf = (raw: string): string => raw.split(' ')[1] ?? '';

    const validTrailer = await answer(head + '3\r\nabc\r\n0\r\nX: y\r\n\r\n');
    assert.equal(codeOf(validTrailer), '201', 'a trailer field is allowed: ' + JSON.stringify(validTrailer.slice(0, 80)));

    const hugeTrailer = await answer(head + '3\r\nabc\r\n0\r\nX: ' + 'y'.repeat(100 * 1024) + '\r\n\r\n');
    assert.equal(codeOf(hugeTrailer), '431', 'a trailer section past 16 KiB is a 431: ' + JSON.stringify(hugeTrailer.slice(0, 80)));

    const noColon = await answer(head + '3\r\nabc\r\n0\r\ngarbage\r\n\r\n');
    assert.equal(codeOf(noColon), '400', 'a trailer line without a colon is a 400: ' + JSON.stringify(noColon.slice(0, 80)));

    const cutTrailer = await answer(head + '3\r\nabc\r\n0\r\nX: y\r\n');
    assert.equal(codeOf(cutTrailer), '400', 'a cut trailer section is a 400: ' + JSON.stringify(cutTrailer.slice(0, 80)));
  } finally {
    await svc.stop();
  }
});

// B319: llhttp refuses a request that carries Transfer-Encoding and
// Content-Length at once (the classic smuggling pair) and any transfer coding
// it cannot decode. The Python handler used to prefer chunked and read a body
// the caller had announced twice, and read Content-Length bytes for a coding
// it does not decode; this pins the reference answers next to the python cases.
test('a request that announces its body twice is refused', async () => {
  const svc = await startService(source, { reference: true });
  try {
    const parsed = new URL(svc.base);
    const answer = (payload: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = connect(Number(parsed.port), parsed.hostname);
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          text += chunk;
        });
        socket.on('end', () => resolve(text));
        socket.on('error', () => resolve(text));
        socket.setTimeout(4000, () => {
          socket.destroy();
          resolve(text);
        });
        socket.on('connect', () => socket.end(payload));
      });
    const codeOf = (raw: string): string => raw.split(' ')[1] ?? '';

    const twice = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nContent-Length: 100\r\n\r\n3\r\nabc\r\n0\r\n\r\n');
    assert.equal(codeOf(twice), '400', 'Transfer-Encoding with Content-Length is a 400: ' + JSON.stringify(twice.slice(0, 80)));

    const undecoded = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: gzip\r\nContent-Length: 3\r\n\r\nabc');
    assert.equal(codeOf(undecoded), '400', 'an undecoded transfer coding is a 400: ' + JSON.stringify(undecoded.slice(0, 80)));



    // B321: llhttp refuses any repeated Content-Length, even an identical one.
    const repeated = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\nabc');
    assert.equal(codeOf(repeated), '400', 'differing Content-Length values are a 400: ' + JSON.stringify(repeated.slice(0, 80)));
    // B320: a Content-Length is digits only; llhttp refuses '+3' and '1_0'
    // and trims the surrounding whitespace of '03'.
    const plusLength = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: +3\r\n\r\nabc');
    assert.equal(codeOf(plusLength), '400', 'Content-Length +3 is a 400: ' + JSON.stringify(plusLength.slice(0, 80)));
    const underLength = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1_0\r\n\r\nabc');
    assert.equal(codeOf(underLength), '400', 'Content-Length 1_0 is a 400: ' + JSON.stringify(underLength.slice(0, 80)));
    const padded = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 03\r\n\r\nabc');
    assert.equal(codeOf(padded), '201', 'a zero-padded length is digits: ' + JSON.stringify(padded.slice(0, 80)));
    const plain = await answer('POST /api/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 3\r\n\r\nabc');
    assert.equal(codeOf(plain), '201', 'Content-Length alone is still the ordinary body: ' + JSON.stringify(plain.slice(0, 80)));
  } finally {
    await svc.stop();
  }
});


// B322: a GET, HEAD or DELETE carries its parameters in the URL; the Node
// runtime never reads a request body for those methods, so a GET that
// announces a body-sized Content-Length is answered at once. The handler is
// the parity target for the same request against the Python service.
test('a GET body is not read: the answer does not wait for its bytes', async () => {
  const source = [
    'module getbody @0.1.0 {}',
    'service Read : http {',
    '  contract {',
    '    op read(text: string) -> string {',
    '      route: "GET /v1/read"',
    '    }',
    '  }',
    '}',
  ].join(String.fromCharCode(10));
  const svc = await startService(source, {
    impl: { read: 'export async function read(input, io) { return { result: String(input.text) }; }' },
  });
  try {
    const answer = await new Promise<string>((resolve, reject) => {
      const parsed = new URL(svc.base);
      const socket = connect(Number(parsed.port), parsed.hostname, () => {
        socket.write('GET /v1/read?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 200000\r\n\r\n');
      });
      let text = '';
      socket.setEncoding('utf8');
      // Resolve on the first bytes: the point is that the answer arrives
      // without the body, not that the service closes the socket.
      socket.on('data', (chunk: string) => {
        text += chunk;
        socket.destroy();
        resolve(text);
      });
      socket.on('error', (error) => {
        if (text) resolve(text);
        else reject(error);
      });
      socket.setTimeout(3000, () => {
        socket.destroy();
        resolve(text);
      });
    });
    assert.match(answer, /^HTTP\/1\.[01] 200/, 'a GET is answered without its body: ' + JSON.stringify(answer.slice(0, 80)));
    // B323: the same request without a Host is a parse error in llhttp, the
    // shape the Python handler now follows.
    const noHost = await new Promise<string>((resolve, reject) => {
      const parsed = new URL(svc.base);
      const socket = connect(Number(parsed.port), parsed.hostname, () => {
        socket.end('GET /v1/read?text=hi HTTP/1.1\r\n\r\n');
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', (error) => {
        if (text) resolve(text);
        else reject(error);
      });
      socket.setTimeout(3000, () => {
        socket.destroy();
        resolve(text);
      });
    });
    assert.match(noHost, /^HTTP\/1\.[01] 400/, 'a request without Host is a 400: ' + JSON.stringify(noHost.slice(0, 80)));
    // B325: the Host value itself has to be a host (RFC 3986 3.2.2). llhttp
    // keeps any value, so the runtime applies the rule net/http applies and
    // refuses a spliced second name before the route match.
    const crlf = String.fromCharCode(13, 10);
    const badHost = await new Promise<string>((resolve, reject) => {
      const parsed = new URL(svc.base);
      const socket = connect(Number(parsed.port), parsed.hostname, () => {
        socket.end('GET /v1/read?text=hi HTTP/1.1' + crlf + 'Host: good.example attacker.example' + crlf + crlf);
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', (error) => {
        if (text) resolve(text);
        else reject(error);
      });
      socket.setTimeout(3000, () => {
        socket.destroy();
        resolve(text);
      });
    });
    assert.match(badHost, /^HTTP[/]1[.][01] 400/, 'a Host with a space is a 400: ' + JSON.stringify(badHost.slice(0, 80)));
    assert.match(badHost, /malformed Host header/);
    // The Host check runs before the probe and the route table.
    const badProbe = await new Promise<string>((resolve, reject) => {
      const parsed = new URL(svc.base);
      const socket = connect(Number(parsed.port), parsed.hostname, () => {
        socket.end('GET /healthz HTTP/1.1' + crlf + 'Host: a b' + crlf + crlf);
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', (error) => {
        if (text) resolve(text);
        else reject(error);
      });
      socket.setTimeout(3000, () => {
        socket.destroy();
        resolve(text);
      });
    });
    assert.match(badProbe, /^HTTP[/]1[.][01] 400/, 'a probe behind a malformed Host is a 400: ' + JSON.stringify(badProbe.slice(0, 80)));
  } finally {
    await svc.stop();
  }
});
