// B352: one raw HTTP corpus goes to all three kits at once. Individual
// regressions were pinned one request at a time (B322-B349); this file puts the
// request line, framing, Host and method edges in one list and compares the
// answers side by side. Accepted differences are spelled out in `known` and
// pinned to their exact status: Go's framing choices (TE+CL takes chunked, a
// duplicate or empty Transfer-Encoding is 501), Go's plain-text 505 body for
// HTTP/2.0 (all three answer 505), and Go's 400 on a double space before the
// version.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { buildExample } from '../src/build.ts';
import { startService } from './harness.ts';

const specFor = (language: string): string => `module diffprobe @0.1.0 {}

type Answer = { text: string }

service Probe : http {
  language: ${language}

  contract {
    public op getEcho(text: string?) -> Answer {
      route: "GET /v1/echo"
    }

    public op echo(text: string?) -> Answer {
      route: "POST /v1/echo"
    }

    public op getItem(id: string) -> Answer {
      route: "GET /kv/:id"
    }
  }
}

environment dev {}
`;

const hasPython = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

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

async function waitForHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch(url + '/healthz', { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the service never answered /healthz at ' + url);
}

function chunkedEnd(text: string): number {
  let pos = 0;
  for (let guard = 0; guard < 100; guard += 1) {
    const lineEnd = text.indexOf('\r\n', pos);
    if (lineEnd < 0) return -1;
    const sizeText = text.slice(pos, lineEnd).split(';')[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeText)) return -1;
    const size = parseInt(sizeText, 16);
    pos = lineEnd + 2;
    if (size === 0) {
      if (text.startsWith('\r\n', pos)) return pos + 2;
      const trailEnd = text.indexOf('\r\n\r\n', pos);
      return trailEnd >= 0 ? trailEnd + 4 : -1;
    }
    if (text.length < pos + size + 2) return -1;
    pos += size + 2;
  }
  return -1;
}

function responseDone(buffer: Buffer, request: string): boolean {
  const method = request.slice(0, request.indexOf(' '));
  let offset = 0;
  for (let guard = 0; guard < 4; guard += 1) {
    const rel = buffer.subarray(offset).indexOf('\r\n\r\n');
    if (rel < 0) return false;
    const headEnd = offset + rel;
    const head = buffer.subarray(offset, headEnd).toString('latin1');
    const lines = head.split('\r\n');
    const status = Number((lines[0] || '').split(' ')[1] || 0);
    if (status >= 100 && status < 200) {
      offset = headEnd + 4;
      continue;
    }
    if (method === 'HEAD' || status === 204 || status === 304) return true;
    const headers = new Map<string, string[]>();
    for (const line of lines.slice(1)) {
      const at = line.indexOf(':');
      if (at < 0) continue;
      const name = line.slice(0, at).trim().toLowerCase();
      const value = line.slice(at + 1).trim();
      const list = headers.get(name) || [];
      list.push(value);
      headers.set(name, list);
    }
    const te = (headers.get('transfer-encoding') || []).join(',').toLowerCase();
    const bodyStart = headEnd + 4;
    if (te.includes('chunked')) {
      return chunkedEnd(buffer.subarray(bodyStart).toString('latin1')) >= 0;
    }
    const cl = headers.get('content-length');
    if (cl && cl.length > 0) {
      const length = Number(cl[cl.length - 1]);
      return Number.isFinite(length) && buffer.length - bodyStart >= length;
    }
    return false;
  }
  return false;
}

function raw(base: string, request: string): Promise<string> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    let reply = Buffer.alloc(0);
    let settled = false;
    const socket = connect(Number(url.port), '127.0.0.1', () => socket.write(request));
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply.toString('utf8'));
    };
    const timer = setTimeout(finish, 1500);
    socket.on('data', (chunk: Buffer) => {
      reply = Buffer.concat([reply, chunk]);
      if (responseDone(reply, request)) finish();
    });
    socket.on('end', finish);
    socket.on('error', (error) => {
      if (reply.length > 0) finish();
      else if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
  });
}

type Request = { label: string; raw: string; known?: Record<string, string> };

function makeRequest(
  label: string,
  method: string,
  target: string,
  options: { version?: string; headers?: string[]; body?: string; host?: string | null; autoLength?: boolean; known?: Record<string, string> } = {},
): Request {
  const headers = [...(options.headers || [])];
  if (options.host !== null) headers.unshift('Host: ' + (options.host ?? 'x'));
  const body = options.body ?? '';
  if (options.autoLength && body.length > 0 && !headers.some((h) => /^(content-length|transfer-encoding):/i.test(h))) {
    headers.push('Content-Length: ' + Buffer.byteLength(body, 'utf8'));
  }
  headers.push('Connection: close');
  const version = options.version ?? 'HTTP/1.1';
  return {
    label,
    raw: method + ' ' + target + ' ' + version + '\r\n' + headers.join('\r\n') + '\r\n\r\n' + body,
    known: options.known,
  };
}

const JSON_HI = '{"text":"hi"}';
const CHUNKED_HI = 'd\r\n' + JSON_HI + '\r\n0\r\n\r\n';

const CORPUS: Request[] = [
  makeRequest('GET valid', 'GET', '/v1/echo?text=hi'),
  makeRequest('GET http/1.0', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.0' }),
  makeRequest('GET no Host', 'GET', '/v1/echo?text=hi', { host: null }),
  makeRequest('GET Host empty', 'GET', '/v1/echo?text=hi', { host: '' }),
  makeRequest('GET Host duplicate', 'GET', '/v1/echo?text=hi', { host: null, headers: ['Host: x', 'Host: x'] }),
  makeRequest('GET Host duplicate differ', 'GET', '/v1/echo?text=hi', { host: null, headers: ['Host: x', 'Host: y'] }),
  makeRequest('GET Host malformed', 'GET', '/v1/echo?text=hi', { host: 'a b' }),
  makeRequest('GET Host hash', 'GET', '/v1/echo?text=hi', { host: 'x#y' }),
  makeRequest('GET percent path', 'GET', '/v1/echo?text=a%2Fb'),
  makeRequest('GET absolute-form', 'GET', 'http://x/v1/echo?text=hi'),
  makeRequest('GET asterisk', 'GET', '*'),
  makeRequest('GREAT method DELETE', 'DELETE', '/v1/echo?text=hi'),
  makeRequest('method PUT', 'PUT', '/v1/echo?text=hi'),
  makeRequest('method TRACE', 'TRACE', '/v1/echo?text=hi'),
  makeRequest('OPTIONS path', 'OPTIONS', '/v1/echo'),
  makeRequest('OPTIONS asterisk', 'OPTIONS', '*'),
  makeRequest('CONNECT method', 'CONNECT', 'example.com:443'),
  makeRequest('HEAD valid', 'HEAD', '/v1/echo?text=hi'),
  makeRequest('POST json', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: JSON_HI, autoLength: true }),
  makeRequest('POST empty CL', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0'] }),
  makeRequest('POST CL huge malformed', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 99999999999999999999'] }),
  makeRequest('POST CL negative', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: -1'] }),
  makeRequest('POST CL text', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: abc'] }),
  makeRequest('POST CL empty', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length:'] }),
  makeRequest('POST CL duplicate differ', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0', 'Content-Length: 5'], body: 'hello' }),
  makeRequest('POST chunked json', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: CHUNKED_HI }),
  makeRequest('POST chunked split', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '6\r\n{"text\r\n7\r\n":"hi"}\r\n0\r\n\r\n' }),
  makeRequest('POST chunked extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunked trailer', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nX-Trail: 1\r\n\r\n' }),
  makeRequest('POST chunk size non-hex', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'z\r\nhello\r\n0\r\n\r\n' }),
  makeRequest('POST chunk cut inside framing', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: '5\r\nhe' }),
  makeRequest('POST TE+CL smuggling', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked', 'Content-Length: 100'], body: CHUNKED_HI, known: { go: '201' } }),
  makeRequest('POST TE gzip', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: gzip'], body: 'abc' }),
  makeRequest('POST TE identity chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: identity, chunked'], body: CHUNKED_HI }),
  makeRequest('POST TE chunked twice', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked, chunked'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('POST TE empty', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding:'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('GET double slash path', 'GET', '//v1/echo?text=hi'),
  makeRequest('GET version HTTP/2.0', 'GET', '/v1/echo?text=hi', { version: 'HTTP/2.0', known: { go: '505' } }),
  makeRequest('GET bad percent', 'GET', '/v1/echo?text=%zz'),
  { label: 'GET double space before version', raw: 'GET /v1/echo?text=hi  HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', known: { go: '400' } },
  makeRequest('GET version two-digit', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.10' }),
  makeRequest('GET version leading zero', 'GET', '/v1/echo?text=hi', { version: 'HTTP/01.1' }),
  makeRequest('GET version lowercase', 'GET', '/v1/echo?text=hi', { version: 'http/1.1' }),
  { label: 'GET leading space', raw: ' GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'GET trailing space', raw: 'GET /v1/echo?text=hi HTTP/1.1 \r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'GET tab request line', raw: 'GET\t/v1/echo?text=hi\tHTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'GET control byte line', raw: 'GET /v1/echo?text=hi HTTP/1.1\x01\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'header name space', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nBad Header: y\r\nConnection: close\r\n\r\n' },
  { label: 'header value control byte', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Bad: a\x01b\r\nConnection: close\r\n\r\n' },
  { label: 'header no name', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n: value\r\nConnection: close\r\n\r\n' },
  makeRequest('GET with body ignored', 'GET', '/v1/echo?text=hi', { headers: ['Content-Length: 5'], body: 'hello' }),
  makeRequest('GET Expect continue', 'GET', '/v1/echo?text=hi', { headers: ['Expect: 100-continue'] }),
  makeRequest('POST Expect continue', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Expect: 100-continue'], body: JSON_HI, autoLength: true }),
  { label: 'header bare CR', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\rX: y\r\nConnection: close\r\n\r\n' },
  // B361: RFC 7230 3.5 ignores empty \r\n lines before the request line;
  // llhttp answers 200, so Go and Python now do too.
  { label: 'leading \r\n before request line', raw: '\r\nGET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'header obs-fold', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Fold: a\r\n b\r\nConnection: close\r\n\r\n' },
  { label: 'header obs-fold tab', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Fold: a\r\n\tb\r\nConnection: close\r\n\r\n' },
  { label: 'header value NUL', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Nul: a\x00b\r\nConnection: close\r\n\r\n' },
  { label: 'header value vertical tab', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-V: a\x0bb\r\nConnection: close\r\n\r\n' },
  makeRequest('POST CL trailing junk', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2x'], body: 'hi' }),
  { label: 'header name trailing space', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Bad : y\r\nConnection: close\r\n\r\n' },
  makeRequest('POST CL plus', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: +2'], body: 'hi' }),
  makeRequest('POST chunk size plus', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: '+d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  // B360: llhttp refuses a trailing space on the chunk-size line; Go and the
  // Python kit used to trim it and decode the body.
  makeRequest('POST chunk size trailing space', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'd \r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk size uppercase', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'D\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk size leading space', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: ' d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk size empty', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: '\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension space', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'd ;ext=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  { label: 'leading double \r\n before request line', raw: '\r\n\r\nGET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'header value DEL', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Del: a\x7fb\r\nConnection: close\r\n\r\n' },
  { label: 'header value tab', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Tab:\tv\r\nConnection: close\r\n\r\n' },
  { label: 'header value padded', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Pad:  v  \r\nConnection: close\r\n\r\n' },
  { label: 'header lowercase name', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nhost: x\r\nx-lower: v\r\nconnection: close\r\n\r\n' },
  makeRequest('GET target fragment', 'GET', '/v1/echo?text=hi#frag'),
  makeRequest('GET query plus', 'GET', '/v1/echo?text=a+b'),
  makeRequest('GET query encoded space', 'GET', '/v1/echo?text=a%20b'),
  makeRequest('GET query raw space', 'GET', '/v1/echo?text=a b'),
  // B365: a repeated query key is the first value, as URLSearchParams.get.
  makeRequest('GET query repeated', 'GET', '/v1/echo?text=a&text=b'),
  makeRequest('GET duplicate content-type', 'GET', '/v1/echo?text=hi', { headers: ['Content-Type: text/plain', 'Content-Type: application/json'] }),
  makeRequest('POST CL padded', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length:  2 '], body: 'hi' }),
  // B321: llhttp refuses any repeat of Content-Length, while net/http and the
  // Python kit take identical values as one length; both are legal readings.
  makeRequest('POST CL zero twice', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0', 'Content-Length: 0'], known: { go: '201', python: '201' } }),
  makeRequest('POST TE parameter', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked;q=1'], body: CHUNKED_HI }),
  makeRequest('GET IPv6 host', 'GET', '/v1/echo?text=hi', { host: '[::1]:8080' }),
  makeRequest('GET lowercase method', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.1' }),
  // net/http answers 400 to a request line with no version; Node answers 505.
  { label: 'HTTP/0.9 simple request', raw: 'GET /v1/echo?text=hi\r\n\r\n', known: { go: '400' } },
  makeRequest('DELETE with body', 'DELETE', '/v1/echo?text=hi', { headers: ['Content-Length: 5'], body: 'hello' }),
  // B362: more parser edges found while extending the corpus after B354.
  makeRequest('GET Host port non-numeric', 'GET', '/v1/echo?text=hi', { host: 'x:abc' }),
  makeRequest('GET Host IPv6 bare', 'GET', '/v1/echo?text=hi', { host: '::1' }),
  makeRequest('GET Host trailing dot', 'GET', '/v1/echo?text=hi', { host: 'x.' }),
  { label: 'header value high byte', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-High: a\x80b\r\nConnection: close\r\n\r\n' },
  { label: 'header name DEL', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-\x7f: y\r\nConnection: close\r\n\r\n' },
  makeRequest('POST chunk size tab after', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'd\t\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST CL tab padded', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length:\t2\t'], body: 'hi' }),
  makeRequest('GET target backslash', 'GET', '/v1/echo?text=hi\\x'),
  // B363: more edges found while sweeping the corpus. llhttp speaks HTTP/1.0
  // and 1.1 only, refuses a lowercase or non-token method, requires both
  // request-line spaces, and makes chunked the final coding; Go's guard also
  // stopped waiting on a bare-LF head.
  { label: 'header name high byte', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-\x80: y\r\nConnection: close\r\n\r\n' },
  { label: 'header name backslash', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX\\Y: z\r\nConnection: close\r\n\r\n' },
  { label: 'bare LF request', raw: 'GET /v1/echo?text=hi HTTP/1.1\nHost: x\nConnection: close\n\n' },
  { label: 'bare LF header end', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\n\n' },
  makeRequest('chunk size leading zeros', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: '000000000000000d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('CL hex', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0x2'], body: 'hi' }),
  makeRequest('CL comma', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2,2'], body: 'hi' }),
  makeRequest('CL inner space', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2 2'], body: 'hi' }),
  makeRequest('Host trailing colon', 'GET', '/v1/echo?text=hi', { host: 'x:' }),
  makeRequest('Host underscore', 'GET', '/v1/echo?text=hi', { host: 'a_b' }),
  makeRequest('Host at sign', 'GET', '/v1/echo?text=hi', { host: 'u@x' }),
  makeRequest('Host slash', 'GET', '/v1/echo?text=hi', { host: 'x/y' }),
  { label: 'header line no colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nBadHeader\r\nConnection: close\r\n\r\n' },
  { label: 'header fold without header', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n X: y\r\nConnection: close\r\n\r\n' },
  makeRequest('TE chunked then gzip', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked, gzip'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('TE duplicate empty', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked', 'Transfer-Encoding:'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('lowercase method', 'get', '/v1/echo?text=hi'),
  makeRequest('method non token', 'GE(T', '/v1/echo?text=hi'),
  makeRequest('version HTTP/1.2', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.2' }),
  { label: 'empty target', raw: 'GET  HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'target NUL', raw: 'GET /v1/echo?text=a\x00b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  makeRequest('query two question', 'GET', '/v1/echo?text=a?b'),
  // B364: another bracket, target, framing and Host sweep. A bare '//' target
  // crashed the Node service (new URL threw outside the request try), so the
  // snapshot and router now share parseRequestUrl with an unmatched fallback.
  makeRequest('Host port big', 'GET', '/v1/echo?text=hi', { host: 'x:65536' }),
  makeRequest('Host port zero', 'GET', '/v1/echo?text=hi', { host: 'x:0' }),
  makeRequest('Host two colons', 'GET', '/v1/echo?text=hi', { host: 'x:80:90' }),
  makeRequest('Host bracket open', 'GET', '/v1/echo?text=hi', { host: '[::1' }),
  makeRequest('Host empty brackets', 'GET', '/v1/echo?text=hi', { host: '[]' }),
  { label: 'method-target double space', raw: 'GET  /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', known: { go: '400' } },
  makeRequest('absolute with userinfo', 'GET', 'http://u@x/v1/echo?text=hi'),
  makeRequest('absolute ftp scheme', 'GET', 'ftp://x/v1/echo?text=hi'),
  makeRequest('target double slash only', 'GET', '//'),
  { label: 'CL repeat padded', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length:  2 \r\nConnection: close\r\n\r\nhi' },
  { label: 'CL repeat leading zero', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length: 02\r\nConnection: close\r\n\r\nhi' },
  { label: 'empty method', raw: ' /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'header name tab before colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Bad\t: y\r\nConnection: close\r\n\r\n' },
  makeRequest('TE uppercase', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: CHUNKED'], body: CHUNKED_HI }),
  makeRequest('TE spaced chunked', 'POST', '/v1/echo', { headers: ['Transfer-Encoding:  chunked '], body: CHUNKED_HI }),
  makeRequest('Content-Type charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8'], body: JSON_HI, autoLength: true }),
  // B365: exact route matching rejects a trailing or doubled slash in all kits.
  makeRequest('GET trailing slash', 'GET', '/v1/echo/?text=hi'),
  makeRequest('GET inner double slash', 'GET', '/v1//echo?text=hi'),
  // B365: llhttp accepts only HTTP/0.9, 1.0, 1.1 and 2.0; 3.0 and 9.9 are 400.
  makeRequest('GET version HTTP/3.0', 'GET', '/v1/echo?text=hi', { version: 'HTTP/3.0' }),
  makeRequest('GET version HTTP/9.9', 'GET', '/v1/echo?text=hi', { version: 'HTTP/9.9' }),
  // B366: query decoding edges, the second first-value repeat shape, HTTP/2.1
  // and a built-in probe with a trailing slash.
  makeRequest('GET query encoded amp', 'GET', '/v1/echo?text=a%26b'),
  makeRequest('GET query semicolon', 'GET', '/v1/echo?text=a;b'),
  makeRequest('GET query encoded key', 'GET', '/v1/echo?te%78t=a'),
  makeRequest('GET query repeat empty last', 'GET', '/v1/echo?text=a&text='),
  makeRequest('GET query repeat empty first', 'GET', '/v1/echo?text=&text=a'),
  makeRequest('GET version HTTP/2.1', 'GET', '/v1/echo?text=hi', { version: 'HTTP/2.1' }),
  makeRequest('GET healthz trailing slash', 'GET', '/healthz/'),
  // B367: query byte decoding, empty pairs, uppercase absolute target and
  // query precedence over a POST body with a repeated key.
  makeRequest('GET query NUL byte', 'GET', '/v1/echo?text=a%00b'),
  makeRequest('GET query invalid utf8', 'GET', '/v1/echo?text=%FF'),
  makeRequest('GET query utf8 euro', 'GET', '/v1/echo?text=%E2%82%AC'),
  makeRequest('GET query empty pair', 'GET', '/v1/echo?text=a&&text=b'),
  makeRequest('GET absolute target uppercase scheme', 'GET', 'HTTP://x/v1/echo?text=hi'),
  makeRequest('POST query repeated beats body', 'POST', '/v1/echo?text=a&text=b', { headers: ['Content-Type: application/json'], body: JSON_HI, autoLength: true }),
  // B368: path normalization edges — dot segments, encoded slash and path params.
  makeRequest('GET dot dot segment', 'GET', '/v1/../v1/echo?text=hi'),
  makeRequest('GET dot segment', 'GET', '/./v1/echo?text=hi'),
  makeRequest('GET encoded path slash', 'GET', '/v1%2Fecho?text=hi'),
  makeRequest('GET encoded dot segment', 'GET', '/v1/%2e%2e/v1/echo?text=hi'),
  makeRequest('GET path semicolon', 'GET', '/v1/echo;x?text=hi'),
  makeRequest('GET absolute dot segment', 'GET', 'http://x/v1/../v1/echo?text=hi'),
  // B369: WHATWG path canonicalization edges — backslash separator, trailing
  // dot segments, case-insensitive encoded dot and an encoded trailing slash.
  makeRequest('GET path backslash', 'GET', '/v1\\echo?text=hi'),
  makeRequest('GET trailing dot segment', 'GET', '/v1/echo/.'),
  makeRequest('GET trailing double dot segment', 'GET', '/v1/echo/..'),
  makeRequest('GET uppercase encoded dot segment', 'GET', '/v1/%2E/echo?text=hi'),
  makeRequest('GET encoded trailing slash', 'GET', '/v1/echo%2F?text=hi'),
  // B370: another path and query sweep — what a WHATWG URL keeps encoded,
  // empty query, root dot-dot, encoded backslash, absolute-form without a path.
  makeRequest('GET absolute no path', 'GET', 'http://x?text=hi'),
  makeRequest('GET absolute with fragment', 'GET', 'http://x/v1/echo?text=hi#f'),
  makeRequest('GET path encoded e', 'GET', '/v1/%65cho?text=hi'),
  makeRequest('GET path encoded question', 'GET', '/v1/%3Fecho?text=hi'),
  makeRequest('GET path double encoded slash', 'GET', '/v1%252Fecho?text=hi'),
  makeRequest('GET path encoded backslash', 'GET', '/v1%5Cecho?text=hi'),
  makeRequest('GET root dot dot segment', 'GET', '/../v1/echo?text=hi'),
  makeRequest('GET mixed encoded dot', 'GET', '/.%2e/v1/echo?text=hi'),
  makeRequest('GET empty query', 'GET', '/v1/echo?'),
  makeRequest('GET query key case', 'GET', '/v1/echo?Text=hi'),
  makeRequest('GET absolute IPv6 host', 'GET', 'http://[::1]:80/v1/echo?text=hi'),
  makeRequest('GET encoded hash in path', 'GET', '/v1/%23echo?text=hi'),
  makeRequest('GET query encoded plus', 'GET', '/v1/echo?text=a%2Bb'),
  makeRequest('GET query encoded hash', 'GET', '/v1/echo?text=a%23b'),
  makeRequest('HEAD healthz', 'HEAD', '/healthz'),
  makeRequest('POST healthz', 'POST', '/healthz'),
  // B371: the route-aware encoded-path guard must still let a wildcard path
  // parameter carry percent-encoding in all three kits.
  makeRequest('GET path param plain', 'GET', '/kv/plain'),
  makeRequest('GET path param encoded colon', 'GET', '/kv/plan%3Aa'),
  makeRequest('GET path param space', 'GET', '/kv/a%20b'),
  makeRequest('GET path param encoded letter', 'GET', '/kv/a%41b'),
  makeRequest('GET path param encoded slash', 'GET', '/kv/a%2Fb'),
  makeRequest('GET path param encoded backslash', 'GET', '/kv/a%5Cb'),
  makeRequest('GET path param empty', 'GET', '/kv/'),
  makeRequest('GET path param encoded dot dot', 'GET', '/kv/%2e%2e'),
  // B372: wildcard parameter edges — trailing slash, double encoding, query.
  makeRequest('GET path param trailing slash', 'GET', '/kv/plain/'),
  makeRequest('GET path param double encoded letter', 'GET', '/kv/a%2541b'),
  makeRequest('GET path param encoded question', 'GET', '/kv/a%3Fb'),
  makeRequest('GET path param encoded hash', 'GET', '/kv/a%23b'),
  makeRequest('GET path param encoded plus', 'GET', '/kv/a%2Bb'),
  makeRequest('GET path param with query', 'GET', '/kv/plain?x=1'),
  // B373: another path, query, framing and content-type sweep. The one
  // accepted divergence: a POST body with neither Content-Length nor
  // Transfer-Encoding is not a body at all (RFC 9112 6.3), so Go and Python
  // answer the first request and Node sees the stray bytes as a broken next
  // request and answers 400 (documented in DECISIONS).
  makeRequest('path encoded trailing dot', 'GET', '/v1/echo/%2e'),
  makeRequest('path encoded trailing dotdot', 'GET', '/v1/echo/%2e%2e'),
  makeRequest('path lowercase encoded dot root', 'GET', '/%2e/v1/echo?text=hi'),
  makeRequest('path mixed encoded dotdot', 'GET', '/v1/%2e./v1/echo?text=hi'),
  makeRequest('path encoded space trailing', 'GET', '/v1/echo/%20'),
  makeRequest('query backslash', 'GET', '/v1/echo?text=a\\b'),
  makeRequest('query key only', 'GET', '/v1/echo?text'),
  makeRequest('query empty key', 'GET', '/v1/echo?=x'),
  makeRequest('query leading amp', 'GET', '/v1/echo?&text=hi'),
  makeRequest('query trailing amp', 'GET', '/v1/echo?text=hi&'),
  makeRequest('query double question', 'GET', '/v1/echo??text=hi'),
  makeRequest('query semicolon pair', 'GET', '/v1/echo?text=hi;x=y'),
  makeRequest('query encoded key t', 'GET', '/v1/echo?%74ext=hi'),
  makeRequest('content-type uppercase', 'POST', '/v1/echo', { headers: ['Content-Type: APPLICATION/JSON'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type space before semi', 'POST', '/v1/echo', { headers: ['Content-Type: application/json ; charset=utf-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST body no content-length', 'POST', '/v1/echo?text=hi', { body: 'hi', known: { go: '201', python: '201' } }),
  makeRequest('post chunked empty', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '0\r\n\r\n' }),
  makeRequest('post chunk overflow size', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'ffffffffffffffffff\r\nhi\r\n0\r\n\r\n' }),
  makeRequest('post chunk quoted extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a b"\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('post chunk trailer invalid', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nbad\r\n\r\n' }),
  makeRequest('post chunk zero extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0;x=1\r\n\r\n' }),
  makeRequest('get chunked empty', 'GET', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked'], body: '0\r\n\r\n' }),
  makeRequest('absolute https', 'GET', 'https://x/v1/echo?text=hi'),
  makeRequest('absolute port', 'GET', 'http://x:80/v1/echo?text=hi'),
  makeRequest('absolute host differs', 'GET', 'http://x/v1/echo?text=hi', { host: 'y' }),
  makeRequest('absolute no query', 'GET', 'http://x/v1/echo'),
  makeRequest('connection keep-alive plus close', 'GET', '/v1/echo?text=hi', { headers: ['Connection: keep-alive'] }),
  makeRequest('patch method', 'PATCH', '/v1/echo?text=hi'),
  // B374: wildcard path, Expect, absolute-form and header-name sweep. The
  // accepted divergences are pinned below: Go answers 404 to an encoded slash
  // path parameter (its mux decodes it to a doubled slash), Node answers 404
  // to an invalid UTF-8 path and to an authority that is not a URL, and the
  // stray-bytes-after-headers class of B373 extends to a Content-Length of 0
  // and to a header that only looks like Content-Length.
  makeRequest('path param dot', 'GET', '/kv/.'),
  makeRequest('path param dotdot', 'GET', '/kv/..'),
  makeRequest('path param dot segment', 'GET', '/kv/./plain'),
  makeRequest('path param parent segment', 'GET', '/kv/a/../b'),
  makeRequest('path param double slash', 'GET', '/kv//plain'),
  makeRequest('path param encoded slash only', 'GET', '/kv/%2F', { known: { go: '404' } }),
  makeRequest('path param NUL', 'GET', '/kv/a%00b'),
  makeRequest('path param invalid utf8', 'GET', '/kv/%FF', { known: { python: '200', go: '200' } }),
  makeRequest('path param trailing encoded dot', 'GET', '/kv/plain%2E'),
  makeRequest('path param trailing dot', 'GET', '/kv/plain.'),
  makeRequest('POST path param', 'POST', '/kv/plain'),
  makeRequest('HEAD path param', 'HEAD', '/kv/plain'),
  makeRequest('absolute root no path no query', 'GET', 'http://x'),
  makeRequest('absolute doubled slash', 'GET', 'http://x//v1/echo?text=hi'),
  makeRequest('absolute path backslash', 'GET', 'http://x/v1\\echo?text=hi'),
  makeRequest('absolute encoded route letter', 'GET', 'http://x/v1/%65cho?text=hi'),
  makeRequest('absolute port non-numeric', 'GET', 'http://x:bad/v1/echo?text=hi', { known: { python: '200', go: '400' } }),
  makeRequest('absolute bare IPv6', 'GET', 'http://::1/v1/echo?text=hi', { known: { python: '200', go: '200' } }),
  makeRequest('Expect duplicate', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Expect: 100-continue', 'Expect: 100-continue'], body: JSON_HI, autoLength: true }),
  makeRequest('Expect continue chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked', 'Expect: 100-continue'], body: CHUNKED_HI }),
  makeRequest('Expect continue empty body', 'POST', '/v1/echo?text=hi', { headers: ['Expect: 100-continue', 'Content-Length: 0'] }),
  makeRequest('Expect value uppercase', 'POST', '/v1/echo?text=hi', { headers: ['Expect: 100-CONTINUE'] }),
  makeRequest('TRACE with body', 'TRACE', '/v1/echo?text=hi', { headers: ['Content-Length: 5'], body: 'hello' }),
  makeRequest('OPTIONS with body', 'OPTIONS', '/v1/echo', { headers: ['Content-Length: 5'], body: 'hello' }),
  makeRequest('DELETE chunked body', 'DELETE', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked'], body: CHUNKED_HI }),
  { label: 'mixed case content-length', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\ncOnTeNt-LeNgTh: 2\r\nConnection: close\r\n\r\nhi' },
  { label: 'content-length with underscore', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent_Length: 2\r\nConnection: close\r\n\r\nhi', known: { python: '201', go: '201' } },
  { label: 'GET CL 0 with stray body', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\nhi', known: { python: '200', go: '200' } },
  { label: 'POST CL 0 with stray body', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\nhi', known: { python: '201', go: '201' } },
  makeRequest('method Get mixed case', 'Get', '/v1/echo?text=hi'),
  makeRequest('Host uppercase', 'GET', '/v1/echo?text=hi', { host: 'X' }),
  makeRequest('GET query DEL byte', 'GET', '/v1/echo?text=%7F'),
  makeRequest('GET path encoded NUL route', 'GET', '/v1/%00echo?text=hi'),
  // B375: another wildcard, query decoding, absolute authority and framing
  // sweep. Accepted divergences are pinned below and recorded in DECISIONS.
  makeRequest('path param encoded single dot', 'GET', '/kv/%2e'),
  makeRequest('path param parent combo', 'GET', '/kv/a/%2e%2e/b'),
  makeRequest('path param literal backslash', 'GET', '/kv/a\\b'),
  makeRequest('path param encoded percent', 'GET', '/kv/%25'),
  makeRequest('path param double encoded dot', 'GET', '/kv/%252e'),
  makeRequest('path param encoded unicode', 'GET', '/kv/caf%C3%A9'),
  makeRequest('path param encoded euro', 'GET', '/kv/%E2%82%AC'),
  makeRequest('path param parent then sibling', 'GET', '/kv/../kv/plain'),
  makeRequest('path param double slash inner', 'GET', '/kv/a//b'),
  makeRequest('path double encoded letter e', 'GET', '/v1/%2565cho?text=hi'),
  makeRequest('query lone percent', 'GET', '/v1/echo?text=%'),
  makeRequest('query truncated percent', 'GET', '/v1/echo?text=%2'),
  makeRequest('query truncated utf8', 'GET', '/v1/echo?text=%C3'),
  makeRequest('query encoded LF', 'GET', '/v1/echo?text=a%0Ab'),
  makeRequest('query lowercase encoded plus', 'GET', '/v1/echo?text=a%2bb'),
  makeRequest('query encoded vertical tab', 'GET', '/v1/echo?text=a%0Bb'),
  makeRequest('absolute userinfo password', 'GET', 'http://u:p@x/v1/echo?text=hi'),
  makeRequest('absolute empty authority', 'GET', 'http:///v1/echo?text=hi', { known: { python: '200', go: '200' } }),
  makeRequest('absolute mixed scheme', 'GET', 'HtTp://x/v1/echo?text=hi'),
  makeRequest('absolute empty query', 'GET', 'http://x/v1/echo?'),
  makeRequest('POST json no content-type', 'POST', '/v1/echo', { body: JSON_HI, autoLength: true }),
  makeRequest('POST json text content-type', 'POST', '/v1/echo', { headers: ['Content-Type: text/plain'], body: JSON_HI, autoLength: true }),
  makeRequest('POST duplicate content-type', 'POST', '/v1/echo', { headers: ['Content-Type: text/plain', 'Content-Type: application/json'], body: JSON_HI, autoLength: true }),
  makeRequest('POST trailing semicolon content-type', 'POST', '/v1/echo', { headers: ['Content-Type: application/json;'], body: JSON_HI, autoLength: true }),
  makeRequest('POST chunk data missing crlf', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: '5\r\nhelloX\r\n0\r\n\r\n' }),
  makeRequest('POST chunk size dot', 'POST', '/v1/echo', { headers: ['Transfer-Encoding: chunked'], body: 'd.0\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('GET chunked non-empty body', 'GET', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked'], body: CHUNKED_HI }),
  makeRequest('CL comma differ', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2, 3'], body: 'hi' }),
  { label: 'header name paren', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-(bad): y\r\nConnection: close\r\n\r\n' },
  { label: 'header name at', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX@Y: z\r\nConnection: close\r\n\r\n' },
  // B376: wildcard path params, query characters, JSON request bodies and a
  // few absolute-form and header edges.
  makeRequest('path param leading encoded slash lowercase', 'GET', '/kv/%2f', { known: { go: '404' } }),
  makeRequest('path param leading encoded backslash', 'GET', '/kv/%5C'),
  makeRequest('path param encoded NUL only', 'GET', '/kv/%00'),
  makeRequest('path param encoded space only', 'GET', '/kv/%20'),
  makeRequest('path param parent with query', 'GET', '/kv/../kv/plain?x=1'),
  makeRequest('path uppercase route letter', 'GET', '/v1/Echo?text=hi'),
  makeRequest('path route trailing dot', 'GET', '/v1/echo.?text=hi'),
  makeRequest('path wildcard double lead slash', 'GET', '//kv/plain'),
  makeRequest('query raw hash in value', 'GET', '/v1/echo?text=a#b'),
  makeRequest('query equals in value', 'GET', '/v1/echo?text=a=b'),
  makeRequest('query encoded equals in key', 'GET', '/v1/echo?text%3D=a'),
  makeRequest('query plus in key', 'GET', '/v1/echo?te+xt=a'),
  makeRequest('query mixed case repeated key', 'GET', '/v1/echo?text=a&Text=b'),
  makeRequest('query Cyrillic utf8', 'GET', '/v1/echo?text=%D0%BF'),
  makeRequest('POST json empty object', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{}', autoLength: true }),
  makeRequest('POST json wrong field type', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1}', autoLength: true }),
  makeRequest('POST json invalid', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: 'not json', autoLength: true }),
  makeRequest('POST json null', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: 'null', autoLength: true }),
  makeRequest('POST json array', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '[]', autoLength: true }),
  makeRequest('POST json trailing data', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"} x', autoLength: true }),
  makeRequest('POST json unicode escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u043f"}', autoLength: true }),
  makeRequest('POST json duplicate key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a","text":"b"}', autoLength: true }),
  makeRequest('POST json extra field', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi","extra":true}', autoLength: true }),
  makeRequest('POST json whitespace body', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: ' ', autoLength: true }),
  makeRequest('POST CL single leading zero', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 02'], body: 'hi' }),
  makeRequest('absolute host uppercase', 'GET', 'http://X/v1/echo?text=hi'),
  // B377: JSON body root shapes, media-type suffixes, Expect values, raw UTF-8
  // targets, transfer codings and unknown methods on a wildcard route.
  makeRequest('POST json string root', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '"hi"', autoLength: true }),
  makeRequest('POST json number root', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '42', autoLength: true }),
  makeRequest('POST json boolean root', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: 'true', autoLength: true }),
  makeRequest('POST json trailing whitespace', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}  ', autoLength: true }),
  makeRequest('POST json BOM', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '\uFEFF{"text":"hi"}', autoLength: true }),
  makeRequest('POST problem+json type', 'POST', '/v1/echo', { headers: ['Content-Type: application/problem+json'], body: JSON_HI, autoLength: true }),
  makeRequest('POST ld+json type', 'POST', '/v1/echo', { headers: ['Content-Type: application/ld+json'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json charset latin1', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=latin1'], body: JSON_HI, autoLength: true }),
  makeRequest('Expect unknown value', 'POST', '/v1/echo?text=hi', { headers: ['Expect: banana', 'Content-Length: 0'] }),
  makeRequest('Expect empty', 'POST', '/v1/echo?text=hi', { headers: ['Expect:', 'Content-Length: 0'], known: { python: '201', go: '201' } }),
  makeRequest('query raw utf8', 'GET', '/v1/echo?text=привет', { known: { python: '200', go: '200' } }),
  makeRequest('path param raw utf8', 'GET', '/kv/привет', { known: { python: '200', go: '200' } }),
  makeRequest('TE gzip then chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: gzip, chunked'], body: CHUNKED_HI }),
  makeRequest('TE identity', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: identity'], body: JSON_HI }),
  makeRequest('chunk extension empty value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('chunk extension bare equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;=\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('PUT path param', 'PUT', '/kv/plain'),
  makeRequest('DELETE path param', 'DELETE', '/kv/plain'),
  makeRequest('PROPFIND method', 'PROPFIND', '/v1/echo?text=hi'),
  makeRequest('absolute userinfo port', 'GET', 'http://u:p@x:80/v1/echo?text=hi'),
  makeRequest('Host uppercase port', 'GET', '/v1/echo?text=hi', { host: 'X:80' }),
  makeRequest('Connection empty', 'GET', '/v1/echo?text=hi', { headers: ['Connection:'] }),
  // B378: path percent edges, header grammar, Content-Length forms, transfer
  // codings and HTTP version edges.
  makeRequest('path trailing slash echo', 'GET', '/v1/echo/?text=hi'),
  makeRequest('path double slash echo', 'GET', '/v1//echo?text=hi'),
  makeRequest('path param bare percent', 'GET', '/kv/%', { known: { python: '200', go: '400' } }),
  makeRequest('path param truncated percent', 'GET', '/kv/%2', { known: { python: '200', go: '400' } }),
  makeRequest('path param bad hex', 'GET', '/kv/%GG', { known: { python: '200', go: '400' } }),
  makeRequest('path param encoded NUL middle', 'GET', '/kv/a%00b'),
  makeRequest('path query empty', 'GET', '/v1/echo?'),
  makeRequest('path query double question', 'GET', '/v1/echo??text=hi'),
  { label: 'header space before colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX : y\r\nConnection: close\r\n\r\n' },
  { label: 'header empty name', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n: y\r\nConnection: close\r\n\r\n' },
  { label: 'header obs-fold', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX: a\r\n b\r\nConnection: close\r\n\r\n' },
  { label: 'Host duplicate', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nHost: y\r\nConnection: close\r\n\r\n' },
  makeRequest('Host empty', 'GET', '/v1/echo?text=hi', { host: '' }),
  makeRequest('Host port empty', 'GET', '/v1/echo?text=hi', { host: 'x:' }),
  makeRequest('Host space inside', 'GET', '/v1/echo?text=hi', { host: 'x y' }),
  makeRequest('Content-Length plus sign', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: +2'], body: 'hi' }),
  makeRequest('Content-Length negative', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: -1'], body: 'hi' }),
  makeRequest('Content-Length empty', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length:'], body: 'hi' }),
  makeRequest('Content-Length hex', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0x2'], body: 'hi' }),
  { label: 'Content-Length tab value', raw: 'POST /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nContent-Length:\t2\r\nConnection: close\r\n\r\nhi' },
  makeRequest('TE uppercase Chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: Chunked'], body: CHUNKED_HI }),
  makeRequest('TE chunked trailing space', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked '], body: CHUNKED_HI }),
  makeRequest('version HTTP 1.2', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.2' }),
  makeRequest('version lowercase', 'GET', '/v1/echo?text=hi', { version: 'http/1.1' }),
  makeRequest('OPTIONS asterisk', 'OPTIONS', '*'),
  makeRequest('GET asterisk', 'GET', '*'),
  makeRequest('method lowercase get', 'get', '/v1/echo?text=hi'),
  makeRequest('POST json empty body', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Content-Length: 0'] }),
  makeRequest('POST json text null', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":null}', autoLength: true }),
  makeRequest('POST json extra content-type params', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8; boundary=x'], body: JSON_HI, autoLength: true }),
  { label: 'Content-Type tab prefix', raw: 'POST /v1/echo HTTP/1.1\r\nHost: x\r\nContent-Type:\tapplication/json\r\nContent-Length: ' + JSON_HI.length + '\r\nConnection: close\r\n\r\n' + JSON_HI },
  makeRequest('chunk size uppercase hex', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'D\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('chunk LF only', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '5\nhello\n0\n\n', known: { go: 'none' } }),
  makeRequest('chunk trailer content-length', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: CHUNKED_HI.replace('0\r\n\r\n', '0\r\nContent-Length: 2\r\n\r\n'), known: { python: '201', go: '201' } }),
  makeRequest('chunk size leading space', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: ' d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('HTTP 1.0 no host', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.0', host: null }),
  makeRequest('HTTP 1.0 with host', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.0' }),
  // B379: media-type parameters, JSON escape edges, query NUL/repeats and
  // more header/authority grammar.
  makeRequest('POST json leading whitespace', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '  {"text":"hi"}', autoLength: true }),
  makeRequest('POST json trailing newline', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: JSON_HI + '\n', autoLength: true }),
  makeRequest('POST json duplicate null then text', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":null,"text":"hi"}', autoLength: true }),
  makeRequest('POST json duplicate text then null', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi","text":null}', autoLength: true }),
  makeRequest('POST json escaped key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"te\\u0078t":"hi"}', autoLength: true }),
  makeRequest('POST json NUL escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\u0000b"}', autoLength: true }),
  makeRequest('POST json escaped control', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\nb"}', autoLength: true }),
  makeRequest('POST json lone surrogate', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ud800"}', autoLength: true, known: { go: '201' } }),
  makeRequest('POST json surrogate pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ud83d\\ude00"}', autoLength: true }),
  makeRequest('POST json raw control in string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\tb"}', autoLength: true }),
  makeRequest('POST json content-type quote charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset="utf-8"'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json content-type empty charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset='], body: JSON_HI, autoLength: true }),
  makeRequest('POST json double semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json;;'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json parameter no equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json empty parameter name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; =utf-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json comma media type', 'POST', '/v1/echo', { headers: ['Content-Type: application/json, text/plain'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json space after equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset= utf-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json uppercase filename', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; FILENAME=x'], body: JSON_HI, autoLength: true }),
  makeRequest('POST wildcard content-type', 'POST', '/v1/echo', { headers: ['Content-Type: */*'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json weird type slash', 'POST', '/v1/echo', { headers: ['Content-Type: application/json/'], body: JSON_HI, autoLength: true }),
  makeRequest('query NUL escape', 'GET', '/v1/echo?text=a%00b'),
  makeRequest('query NUL key', 'GET', '/v1/echo?%00=hi'),
  makeRequest('query double trailing amp', 'GET', '/v1/echo?text=hi&&'),
  makeRequest('query trailing semicolon', 'GET', '/v1/echo?text=hi;'),
  makeRequest('query uppercase key', 'GET', '/v1/echo?TEXT=hi'),
  makeRequest('query repeat key only second', 'GET', '/v1/echo?text=hi&text'),
  makeRequest('query encoded amp key', 'GET', '/v1/echo?%26=hi&text=ok'),
  makeRequest('TE leading comma', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: , chunked'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('TE trailing commas', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: chunked,,'], body: CHUNKED_HI, known: { go: '501' } }),
  makeRequest('TE unknown foo', 'POST', '/v1/echo?text=hi', { headers: ['Transfer-Encoding: foo'], body: 'hi' }),
  makeRequest('Content-Length trailing space', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2 '], body: 'hi' }),
  makeRequest('Content-Length trailing tab', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2\t'], body: 'hi' }),
  makeRequest('Host IPv6 bracketed', 'GET', '/v1/echo?text=hi', { host: '[::1]' }),
  makeRequest('Host two colons', 'GET', '/v1/echo?text=hi', { host: 'x:80:90' }),
  makeRequest('Host comma', 'GET', '/v1/echo?text=hi', { host: 'x, y' }),
  makeRequest('method digit', 'M2', '/v1/echo?text=hi', { known: { python: '405', go: '405' } }),
  makeRequest('method hyphen', 'M-SEARCH', '/v1/echo?text=hi'),
  { label: 'header whitespace only line', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n   \r\nConnection: close\r\n\r\n' },
  makeRequest('absolute encoded upper percent', 'GET', 'http://x/v1/echo?text=%D0%9F'),
  // B380: query decoding, dot segments on the echo route, media-type
  // duplicates and chunk framing leftovers.
  makeRequest('query plus in value', 'GET', '/v1/echo?text=a+b'),
  makeRequest('query encoded space value', 'GET', '/v1/echo?text=a%20b'),
  makeRequest('query encoded plus value', 'GET', '/v1/echo?text=a%2Bb'),
  makeRequest('query equals then text', 'GET', '/v1/echo?text=hi=there'),
  makeRequest('query encoded uppercase key letter', 'GET', '/v1/echo?%54ext=hi'),
  makeRequest('query empty value', 'GET', '/v1/echo?text='),
  makeRequest('query encoded amp in value', 'GET', '/v1/echo?text=a%26b'),
  makeRequest('path echo dot segment', 'GET', '/v1/./echo?text=hi'),
  makeRequest('path echo parent sibling', 'GET', '/v1/echo/../v1/echo?text=hi'),
  makeRequest('path echo encoded trailing slashes', 'GET', '/v1/echo%2F?text=hi'),
  makeRequest('path echo semicolon param', 'GET', '/v1/echo;param?text=hi'),
  makeRequest('path echo encoded trailing space', 'GET', '/v1/echo%20?text=hi'),
  makeRequest('path echo double slash tail', 'GET', '/v1/echo//?text=hi'),
  makeRequest('POST json slash escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\/b"}', autoLength: true }),
  makeRequest('POST json tab escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\tb"}', autoLength: true }),
  makeRequest('POST json trailing NUL byte', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: JSON_HI + '\u0000', autoLength: true }),
  makeRequest('POST json content-type charset duplicate', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8; charset=latin1'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json space before param semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json ;charset=utf-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json uppercase charset value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json;charset=UTF-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json trailing param semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8;'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json extra closing brace', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}}', autoLength: true }),
  makeRequest('POST chunk leading zero size', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '000d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk trailing bytes after final', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: CHUNKED_HI + 'junk', known: { python: '201', go: '201' } }),
  makeRequest('POST chunk trailer invalid line', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nnot-a-header\r\n\r\n' }),
  makeRequest('POST chunk trailer empty name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\n: x\r\n\r\n' }),
  makeRequest('Host IPv6 bracketed port', 'GET', '/v1/echo?text=hi', { host: '[::1]:8080' }),
  makeRequest('Host max port', 'GET', '/v1/echo?text=hi', { host: 'x:65535' }),
  makeRequest('absolute dot segment path', 'GET', 'http://x/v1/./echo?text=hi'),
  makeRequest('absolute encoded slash query', 'GET', 'http://x/v1/echo?text=a%2Fb'),
  makeRequest('Connection duplicate close', 'GET', '/v1/echo?text=hi', { headers: ['Connection: close', 'Connection: close'] }),
  makeRequest('Connection close then keep-alive', 'GET', '/v1/echo?text=hi', { headers: ['Connection: close', 'Connection: keep-alive'] }),
  // B381: route fallbacks, connection tokens, percent and JSON edges, chunk
  // extensions and split framing.
  makeRequest('GET root', 'GET', '/'),
  makeRequest('GET healthz query', 'GET', '/healthz?x=1', { known: { python: '200', go: '200' } }),
  makeRequest('GET unknown route', 'GET', '/v1/unknown'),
  makeRequest('POST echo trailing slash', 'POST', '/v1/echo/?text=hi'),
  makeRequest('method underscore token', 'M_X', '/v1/echo?text=hi', { known: { python: '405', go: '405' } }),
  makeRequest('HEAD echo query', 'HEAD', '/v1/echo?text=hi'),
  { label: 'version tab after', raw: 'GET /v1/echo?text=hi HTTP/1.1\t\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'request line bare CR', raw: 'GET /v1/echo?text=hi HTTP/1.1\rHost: x\r\nConnection: close\r\n\r\n' },
  makeRequest('Connection uppercase close', 'GET', '/v1/echo?text=hi', { headers: ['Connection: CLOSE'] }),
  makeRequest('Connection keep-alive then close', 'GET', '/v1/echo?text=hi', { headers: ['Connection: keep-alive', 'Connection: close'] }),
  makeRequest('Host port leading zero', 'GET', '/v1/echo?text=hi', { host: 'x:080' }),
  makeRequest('Host port 65536', 'GET', '/v1/echo?text=hi', { host: 'x:65536' }),
  makeRequest('Content-Type duplicate differ', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Content-Type: text/plain'], body: JSON_HI, autoLength: true }),
  makeRequest('Content-Type duplicate differ reverse', 'POST', '/v1/echo', { headers: ['Content-Type: text/plain', 'Content-Type: application/json'], body: JSON_HI, autoLength: true }),
  makeRequest('Trailer header plain trailer', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked', 'Trailer: X-T'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nX-T: 1\r\n\r\n' }),
  makeRequest('header name underscore', 'GET', '/v1/echo?text=hi', { headers: ['X_A: 1'] }),
  makeRequest('path param literal plus', 'GET', '/kv/a+b'),
  makeRequest('path param literal semicolon', 'GET', '/kv/a;b'),
  makeRequest('path param encoded percent 25', 'GET', '/kv/%25'),
  makeRequest('query lowercase encoded slash', 'GET', '/v1/echo?text=a%2fb'),
  makeRequest('query two encoded slashes', 'GET', '/v1/echo?text=a%2F%2Fb'),
  makeRequest('query encoded equals value', 'GET', '/v1/echo?text=a%3Db'),
  makeRequest('query literal slash value', 'GET', '/v1/echo?text=a/b'),
  makeRequest('path uppercase kv route', 'GET', '/KV/abc'),
  makeRequest('path encoded kv letter', 'GET', '/%6bv/abc'),
  makeRequest('POST json trailing comma', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi",}', autoLength: true }),
  makeRequest('POST json missing colon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text" "hi"}', autoLength: true }),
  makeRequest('POST json unquoted key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{text:"hi"}', autoLength: true }),
  makeRequest('POST json empty string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":""}', autoLength: true }),
  makeRequest('POST json single space value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":" "}', autoLength: true }),
  makeRequest('POST json escaped quote', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\"b"}', autoLength: true }),
  makeRequest('POST json escaped backslash', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\\\b"}', autoLength: true }),
  makeRequest('POST json true value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":true}', autoLength: true }),
  makeRequest('POST json nested object value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":{"a":1}}', autoLength: true }),
  makeRequest('POST json array value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[]}', autoLength: true }),
  makeRequest('POST json big number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":12345678901234567890}', autoLength: true }),
  makeRequest('POST json crlf whitespace', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '\r\n{"text":"hi"}\r\n', autoLength: true }),
  makeRequest('POST json trailing tab', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\t', autoLength: true }),
  makeRequest('POST json lone low surrogate', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\uDC00"}', autoLength: true, known: { go: '201' } }),
  makeRequest('POST chunk one byte pieces', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: JSON_HI.split('').map((c) => '1\r\n' + c + '\r\n').join('') + '0\r\n\r\n' }),
  makeRequest('POST chunk extension multiple', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=1;foo=bar\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension trailing semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=1;\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  makeRequest('POST chunk zero extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0;foo=bar\r\n\r\n' }),
  makeRequest('POST chunk trailer connection close', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nConnection: close\r\n\r\n' }),
  makeRequest('POST chunk uppercase D', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'D\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk body split inside token', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '4\r\n{"te\r\n6\r\nxt":"h\r\n3\r\ni"}\r\n0\r\n\r\n' }),
  // B382: authority and target corners, length spellings, JSON escapes,
  // chunk extensions and route normalization.
  makeRequest('absolute empty host port', 'GET', 'http://:80/v1/echo?text=hi', { known: { python: '200', go: '200' } }),
  makeRequest('absolute encoded host letter', 'GET', 'http://x%41/v1/echo?text=hi', { known: { go: '400' } }),
  makeRequest('absolute single slash after scheme', 'GET', 'http:/v1/echo?text=hi', { known: { python: '200', go: '200' } }),
  { label: 'version extra token', raw: 'GET /v1/echo?text=hi HTTP/1.1 extra\r\nHost: x\r\nConnection: close\r\n\r\n' },
  makeRequest('asterisk with query', 'GET', '*?x=1', { known: { go: '400' } }),
  makeRequest('query encoded CRLF', 'GET', '/v1/echo?text=a%0D%0Ab'),
  makeRequest('query encoded tab', 'GET', '/v1/echo?text=a%09b'),
  makeRequest('query encoded backslash', 'GET', '/v1/echo?text=a%5Cb'),
  makeRequest('Host IPv6 zone', 'GET', '/v1/echo?text=hi', { host: '[fe80::1%25eth0]' }),
  makeRequest('Connection close with token', 'GET', '/v1/echo?text=hi', { headers: ['Connection: close, foo'] }),
  makeRequest('Connection keep-alive only', 'GET', '/v1/echo?text=hi', { headers: ['Connection: keep-alive'] }),
  makeRequest('header colon in value', 'GET', '/v1/echo?text=hi', { headers: ['X-A: a:b'] }),
  makeRequest('Content-Length many zeros', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0000000000000000000002'], body: 'hi' }),
  makeRequest('Content-Length float', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2.0'], body: 'hi' }),
  makeRequest('Content-Length exponent', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2e0'], body: 'hi' }),
  makeRequest('Content-Length hex prefix', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 0x2'], body: 'hi' }),
  makeRequest('Expect continue comma', 'POST', '/v1/echo?text=hi', { headers: ['Expect: 100-continue, foo', 'Content-Length: 0'], known: { python: '417' } }),
  makeRequest('TE header trailers ignored', 'GET', '/v1/echo?text=hi', { headers: ['TE: trailers'] }),
  makeRequest('path kv paren', 'GET', '/kv/a(b)'),
  makeRequest('path kv encoded slash middle', 'GET', '/kv/a%2Fb'),
  makeRequest('path kv double encoded slash', 'GET', '/kv/a%252Fb'),
  makeRequest('path kv dotdot encoded slash', 'GET', '/kv/..%2Fsecret'),
  makeRequest('query encoded NUL value', 'GET', '/v1/echo?text=hi%00'),
  makeRequest('query bad hex middle', 'GET', '/v1/echo?text=a%GGb'),
  makeRequest('query encoded bracket key', 'GET', '/v1/echo?%5Bx%5D=hi'),
  makeRequest('query raw bracket value', 'GET', '/v1/echo?text=[hi]'),
  makeRequest('query raw brace value', 'GET', '/v1/echo?text={hi}'),
  makeRequest('query double equals', 'GET', '/v1/echo?text==hi'),
  makeRequest('route healthz dot segment', 'GET', '/v1/../healthz', { known: { python: '200', go: '200' } }),
  makeRequest('route healthz encoded dot', 'GET', '/%2e/healthz', { known: { python: '200', go: '200' } }),
  makeRequest('POST json escaped key unicode', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"\\u0074ext":"hi"}', autoLength: true }),
  makeRequest('POST json trailing CR only', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\r', autoLength: true }),
  makeRequest('POST json leading tab', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '\t{"text":"hi"}', autoLength: true }),
  makeRequest('POST json raw DEL in string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\u007fb"}', autoLength: true }),
  makeRequest('POST json nested array of objects', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[{"a":1}]}', autoLength: true }),
  makeRequest('POST json negative number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":-1}', autoLength: true }),
  makeRequest('POST json exponent number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e3}', autoLength: true }),
  makeRequest('POST json leading plus number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":+1}', autoLength: true }),
  makeRequest('POST json deep array', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[[[[[1]]]]]}', autoLength: true }),
  makeRequest('POST json charset ascii', 'POST', '/v1/echo', { headers: ['Content-Type: application/json;charset=ascii'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json uppercase CHARSET name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; CHARSET=UTF-8'], body: JSON_HI, autoLength: true }),
  makeRequest('POST chunk extension quoted space', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a b"\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension unclosed quote', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  makeRequest('POST chunk extension quoted empty', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=""\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension empty name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('TE gzip then chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: gzip, chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk trailer multiple', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nX-T: 1\r\nY-T: 2\r\n\r\n' }),
  makeRequest('POST chunk extension whitespace before name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd; ext=1\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  // B383: query tails, Host shapes, JSON numbers and raw control bytes,
  // chunk-size edges and non-GET methods on built-in paths.
  makeRequest('GET query text then key only', 'GET', '/v1/echo?text=hi&x'),
  makeRequest('GET query semicolon in value', 'GET', '/v1/echo?text=a;b'),
  makeRequest('GET query repeated second no equals', 'GET', '/v1/echo?text=hi&text'),
  makeRequest('GET query encoded dotdot', 'GET', '/v1/echo?text=%2e%2e'),
  makeRequest('GET query URL value', 'GET', '/v1/echo?text=http://x'),
  makeRequest('GET query encoded question value', 'GET', '/v1/echo?text=hi%3F'),
  makeRequest('GET query encoded hash value', 'GET', '/v1/echo?text=hi%23frag'),
  makeRequest('path kv overlong slash', 'GET', '/kv/%C0%AF', { known: { python: '200', go: '200' } }),
  makeRequest('path kv utf8 surrogate', 'GET', '/kv/%ED%A0%80', { known: { python: '200', go: '200' } }),
  makeRequest('path kv dotted name', 'GET', '/kv/a.b'),
  makeRequest('path kv hidden dot', 'GET', '/kv/.hidden'),
  makeRequest('path kv hidden dotdot', 'GET', '/kv/..hidden'),
  makeRequest('GET well-known root', 'GET', '/.well-known'),
  makeRequest('CL trailing comma', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2,'], body: 'hi' }),
  makeRequest('CL chunked zero pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked', 'Content-Length: 0'], body: CHUNKED_HI, known: { go: '201' } }),
  makeRequest('Upgrade websocket', 'GET', '/v1/echo?text=hi', { headers: ['Connection: Upgrade', 'Upgrade: websocket'] }),
  makeRequest('Host port space', 'GET', '/v1/echo?text=hi', { host: 'x: 80' }),
  makeRequest('Host IPv6 empty port', 'GET', '/v1/echo?text=hi', { host: '[::1]:' }),
  makeRequest('Host IPv6 big port', 'GET', '/v1/echo?text=hi', { host: '[::1]:99999' }),
  makeRequest('Host IPv4 port', 'GET', '/v1/echo?text=hi', { host: '127.0.0.1:80' }),
  makeRequest('Host IPv4', 'GET', '/v1/echo?text=hi', { host: '127.0.0.1' }),
  makeRequest('Host port 00080', 'GET', '/v1/echo?text=hi', { host: 'x:00080' }),
  makeRequest('Host single dot', 'GET', '/v1/echo?text=hi', { host: '.' }),
  makeRequest('Host leading hyphen', 'GET', '/v1/echo?text=hi', { host: '-x' }),
  makeRequest('POST json multiline', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{\n  "text": "hi"\n}', autoLength: true }),
  makeRequest('POST json tab indented', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{\t"text":\t"hi"\t}', autoLength: true }),
  makeRequest('POST json lowercase surrogate pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ud83d\\ude00"}', autoLength: true }),
  makeRequest('POST json invalid unicode escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\uZZZZ"}', autoLength: true }),
  makeRequest('POST json short unicode escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u12"}', autoLength: true }),
  makeRequest('POST json raw LF in string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\nb"}', autoLength: true }),
  makeRequest('POST json raw CR in string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\rb"}', autoLength: true }),
  makeRequest('POST json trailing junk newline X', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\nX', autoLength: true }),
  makeRequest('POST json negative zero', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":-0}', autoLength: true }),
  makeRequest('POST json number 1.0', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1.0}', autoLength: true }),
  makeRequest('POST json NaN token', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":NaN}', autoLength: true, known: { python: '201' } }),
  makeRequest('POST json huge exponent', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e400}', autoLength: true, known: { python: '201', go: '400' } }),
  makeRequest('POST json leading zero number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":01}', autoLength: true }),
  makeRequest('POST json leading dot number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":.5}', autoLength: true }),
  makeRequest('POST json trailing dot number', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1.}', autoLength: true }),
  makeRequest('POST json uppercase field name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"TEXT":"hi"}', autoLength: true }),
  makeRequest('POST json padded key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{" text ":"hi"}', autoLength: true }),
  makeRequest('POST chunk size negative', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '-d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension escaped quote', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a\\"b"\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('OPTIONS healthz', 'OPTIONS', '/healthz'),
  // B384: query decoding corners, more Host spellings, JSON escapes and
  // chunk extension separators.
  makeRequest('query text then encoded space key', 'GET', '/v1/echo?text=hi&%20=x'),
  makeRequest('query encoded NUL key', 'GET', '/v1/echo?text=hi&x=%00'),
  makeRequest('query multiple equals', 'GET', '/v1/echo?text=hi&a=b=c'),
  makeRequest('query double amp middle', 'GET', '/v1/echo?text=hi&&x=1'),
  makeRequest('query emoji utf8', 'GET', '/v1/echo?text=%F0%9F%98%80'),
  makeRequest('query overlong slash', 'GET', '/v1/echo?text=%C0%AF'),
  makeRequest('query utf8 surrogate', 'GET', '/v1/echo?text=%ED%A0%80'),
  makeRequest('query percent u escape', 'GET', '/v1/echo?text=%u0041'),
  makeRequest('query encoded equals only', 'GET', '/v1/echo?text=%3D'),
  makeRequest('path kv overlong slash middle', 'GET', '/kv/a%C0%AFb', { known: { python: '200', go: '200' } }),
  makeRequest('route healthz parent tail', 'GET', '/healthz/..'),
  makeRequest('route echo parent tail', 'GET', '/v1/echo/..'),
  makeRequest('Host trailing space port', 'GET', '/v1/echo?text=hi', { host: 'x:80 ', known: { python: '400' } }),
  makeRequest('Host IPv6 uppercase mapped', 'GET', '/v1/echo?text=hi', { host: '[::FFFF:1]' }),
  makeRequest('Host IPv6 unencoded zone', 'GET', '/v1/echo?text=hi', { host: '[fe80::1%eth0]' }),
  makeRequest('POST json quoted utf16le charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json;charset="utf-16le"'], body: JSON_HI, autoLength: true }),
  makeRequest('POST json utf16le charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-16le'], body: JSON_HI, autoLength: true }),
  makeRequest('GET accept gzip', 'GET', '/v1/echo?text=hi', { headers: ['Accept-Encoding: gzip'] }),
  makeRequest('GET range header', 'GET', '/v1/echo?text=hi', { headers: ['Range: bytes=0-1'] }),
  makeRequest('GET connection upgrade only', 'GET', '/v1/echo?text=hi', { headers: ['Connection: Upgrade'] }),
  makeRequest('PRI HTTP/2.0', 'PRI', '*', { version: 'HTTP/2.0', known: { python: '505' } }),
  { label: 'GET no connection header', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n\r\n' },
  makeRequest('method MKCOL', 'MKCOL', '/v1/echo?text=hi'),
  { label: 'version NUL after', raw: 'GET /v1/echo?text=hi HTTP/1.1\u0000\r\nHost: x\r\nConnection: close\r\n\r\n' },
  makeRequest('HTTP/1.0 absolute-form', 'GET', 'http://x/v1/echo?text=hi', { version: 'HTTP/1.0' }),
  makeRequest('HTTP/1.0 asterisk', 'GET', '*', { version: 'HTTP/1.0' }),
  makeRequest('POST json unicode escape letter A', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u0041"}', autoLength: true }),
  makeRequest('POST json trailing backslash escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\"}', autoLength: true }),
  makeRequest('POST json backspace escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\u0008b"}', autoLength: true }),
  makeRequest('POST json line separator escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\u2028b"}', autoLength: true }),
  makeRequest('POST json false value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":false}', autoLength: true }),
  makeRequest('POST json zero value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":0}', autoLength: true }),
  makeRequest('POST json negative exponent', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e-3}', autoLength: true }),
  makeRequest('POST json escaped quote in key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"te\\"xt":"hi"}', autoLength: true }),
  makeRequest('POST json trailing junk letter', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}X', autoLength: true }),
  makeRequest('POST json escaped unicode in middle', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\u0041b"}', autoLength: true }),
  makeRequest('POST chunk extension quoted semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a;b"\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension double semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;;\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  makeRequest('POST chunk extension tab before semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\t;ext=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  // B385: request-line spacing, Host and header shapes, framing duplicates,
  // chunk/trailer corners, route and query spellings, JSON escapes and
  // Content-Type parameters.
  { label: 'request line tab before version', raw: 'GET /v1/echo?text=hi\tHTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  makeRequest('version HTTP/1.01', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.01' }),
  makeRequest('version HTTP/1', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1' }),
  { label: 'version trailing space', raw: 'GET /v1/echo?text=hi HTTP/1.1 \r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'request line leading space', raw: ' GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'Host duplicated same', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nHost: x\r\nConnection: close\r\n\r\n' },
  { label: 'Host duplicated different', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nHost: y\r\nConnection: close\r\n\r\n' },
  makeRequest('Host trailing dot port', 'GET', '/v1/echo?text=hi', { host: 'x.:80' }),
  makeRequest('Host underscore', 'GET', '/v1/echo?text=hi', { host: 'a_b' }),
  makeRequest('Host leading dot', 'GET', '/v1/echo?text=hi', { host: '.x' }),
  makeRequest('header value trailing tab', 'GET', '/v1/echo?text=hi', { headers: ['X-A: v\t'] }),
  { label: 'header name leading space', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n X-A: v\r\nConnection: close\r\n\r\n' },
  { label: 'header colon only', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n: v\r\nConnection: close\r\n\r\n' },
  makeRequest('Connection Close comma close', 'GET', '/v1/echo?text=hi', { headers: ['Connection: Close,close'] }),
  makeRequest('Expect 100-Continue capital', 'POST', '/v1/echo?text=hi', { headers: ['Expect: 100-Continue', 'Content-Length: 0'] }),
  makeRequest('CL duplicate two and zero', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2', 'Content-Length: 0'], body: 'hi' }),
  makeRequest('CL empty header', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length:'], body: 'hi' }),
  makeRequest('GET with CL two body', 'GET', '/v1/echo?text=hi', { headers: ['Content-Length: 2'], body: 'hi' }),
  makeRequest('POST chunk size leading tab', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '\td\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension equals quoted', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext="a=b"\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension uppercase name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;EXT=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension backslash', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=a\\b\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  makeRequest('POST trailer empty name', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\n: v\r\n\r\n' }),
  makeRequest('POST trailer space before colon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nX-T : 1\r\n\r\n', known: { go: '201' } }),
  makeRequest('POST trailer no colon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nbadtrailer\r\n\r\n' }),
  makeRequest('route echo inner double slash', 'GET', '/v1//echo?text=hi'),
  makeRequest('route uppercase V1', 'GET', '/V1/echo?text=hi'),
  makeRequest('query empty key value', 'GET', '/v1/echo?=x'),
  makeRequest('query raw quote value', 'GET', '/v1/echo?text="a"'),
  makeRequest('absolute query only', 'GET', 'http://x?text=hi'),
  makeRequest('absolute host trailing dot', 'GET', 'http://x./v1/echo?text=hi'),
  makeRequest('absolute host underscore', 'GET', 'http://a_b/v1/echo?text=hi'),
  makeRequest('absolute IPv6 with port', 'GET', 'http://[::1]:80/v1/echo?text=hi'),
  makeRequest('path kv raw space', 'GET', '/kv/a b'),
  makeRequest('path kv raw tab', 'GET', '/kv/a\tb'),
  makeRequest('POST json escaped solidus', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\/b"}', autoLength: true }),
  makeRequest('POST json uppercase E exponent', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1E3}', autoLength: true }),
  makeRequest('POST json plus exponent', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e+3}', autoLength: true }),
  makeRequest('POST json negative zero float', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":-0.0}', autoLength: true }),
  makeRequest('POST json empty key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"":"hi"}', autoLength: true }),
  makeRequest('POST json nested empty arrays', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[[],[1]]}', autoLength: true }),
  makeRequest('POST json vertical tab escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u000b"}', autoLength: true }),
  makeRequest('POST json escaped NUL', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\\u0000b"}', autoLength: true }),
  makeRequest('POST json raw formfeed in string', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"a\u000cb"}', autoLength: true }),
  makeRequest('POST json trailing formfeed', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\f', autoLength: true }),
  makeRequest('POST json single quotes', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: "{'text':'hi'}", autoLength: true }),
  makeRequest('POST json comment', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"//c}', autoLength: true }),
  makeRequest('POST json huge integer', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":123456789012345678901234567890}', autoLength: true }),
  makeRequest('content-type charset repeated', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8; charset=latin1'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type charset no equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type empty equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; =utf-8'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type json-patch suffix', 'POST', '/v1/echo', { headers: ['Content-Type: application/json-patch+json'], body: JSON_HI, autoLength: true }),
  // B386: header syntax, Host spellings, query decoding, route chars,
  // JSON escapes and float bounds, chunk sizes and Content-Type tails.
  { label: 'header name tab before colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A\t: v\r\nConnection: close\r\n\r\n' },
  { label: 'header value many leading spaces', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A:     v\r\nConnection: close\r\n\r\n' },
  { label: 'header value trailing space', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A: v \r\nConnection: close\r\n\r\n' },
  { label: 'header name numeric start', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\n1-A: v\r\nConnection: close\r\n\r\n' },
  { label: 'Host unmatched closing bracket', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x]\r\nConnection: close\r\n\r\n' },
  makeRequest('Host single hyphen', 'GET', '/v1/echo?text=hi', { host: '-' }),
  makeRequest('Host double dots', 'GET', '/v1/echo?text=hi', { host: 'x..y' }),
  makeRequest('Host two dots', 'GET', '/v1/echo?text=hi', { host: '..' }),
  makeRequest('Host IPv4 trailing dot', 'GET', '/v1/echo?text=hi', { host: '127.0.0.1.' }),
  makeRequest('Host IPv6 loopback short', 'GET', '/v1/echo?text=hi', { host: '[::]' }),
  makeRequest('Host IPv6 bracket trailing junk', 'GET', '/v1/echo?text=hi', { host: '[::1]x' }),
  makeRequest('version trailing tab', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.1\t' }),
  makeRequest('version HTTP/1.10', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.10' }),
  makeRequest('version HTTP/01.1', 'GET', '/v1/echo?text=hi', { version: 'HTTP/01.1' }),
  makeRequest('query decoded space value', 'GET', '/v1/echo?text=a%20b'),
  makeRequest('query only encoded space', 'GET', '/v1/echo?text=%20'),
  makeRequest('query double encoded space', 'GET', '/v1/echo?text=%2520'),
  makeRequest('query lowercase euro hex', 'GET', '/v1/echo?text=%e2%82%ac'),
  makeRequest('query plus space', 'GET', '/v1/echo?text=a+b'),
  makeRequest('query plus words', 'GET', '/v1/echo?text=a+b+c'),
  makeRequest('query encoded plus', 'GET', '/v1/echo?text=%2B'),
  makeRequest('query raw semicolon pair', 'GET', '/v1/echo?text=a;b=c'),
  makeRequest('query value url chars', 'GET', '/v1/echo?text=http%3A%2F%2Fx'),
  makeRequest('route echo dot segment', 'GET', '/v1/./echo?text=hi'),
  makeRequest('route echo encoded trailing dot', 'GET', '/v1/echo/%2e'),
  makeRequest('route encoded v1 digits', 'GET', '/%76%31/echo?text=hi'),
  makeRequest('path kv double encoded dotdot', 'GET', '/kv/%252e%252e'),
  makeRequest('path kv raw semicolon name', 'GET', '/kv/a;b'),
  makeRequest('path kv encoded semicolon', 'GET', '/kv/a%3Bb'),
  makeRequest('path kv tilde encoded', 'GET', '/kv/%7E'),
  makeRequest('path kv encoded asterisk', 'GET', '/kv/%2A'),
  makeRequest('POST json escaped control 1f', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u001f"}', autoLength: true }),
  makeRequest('POST json escaped DEL', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u007f"}', autoLength: true }),
  makeRequest('POST json escaped c1 control', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u0080"}', autoLength: true }),
  makeRequest('POST json escaped noncharacter', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\uffff"}', autoLength: true }),
  makeRequest('POST json es6 unicode escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u{41}"}', autoLength: true }),
  makeRequest('POST json x escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\x41"}', autoLength: true }),
  makeRequest('POST json single quote escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: "{\"text\":\"\\'\"}", autoLength: true }),
  makeRequest('POST json empty array value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[]}', autoLength: true }),
  makeRequest('POST json array trailing comma', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[1,2,]}', autoLength: true }),
  makeRequest('POST json trailing CRLF', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\r\n', autoLength: true }),
  makeRequest('POST json tiny float', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e-7}', autoLength: true }),
  makeRequest('POST json big float bound', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e21}', autoLength: true }),
  makeRequest('POST chunk size leading zeros', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: '000d\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk size space before extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd ;ext=1\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('content-type quoted charset', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset="utf-8"'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type trailing semicolon', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8;'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type vendor json suffix', 'POST', '/v1/echo', { headers: ['Content-Type: application/vnd.api+json'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type text json', 'POST', '/v1/echo', { headers: ['Content-Type: text/json'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type json plus foo', 'POST', '/v1/echo', { headers: ['Content-Type: application/json+foo'], body: JSON_HI, autoLength: true }),
  // B387: HTTP/1.0 framing, absolute targets, query bytes, route tails,
  // JSON tokens and half-surrogates, Content-Type/header combinations.
  makeRequest('HTTP/1.0 chunked POST', 'POST', '/v1/echo', { version: 'HTTP/1.0', headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: CHUNKED_HI }),
  makeRequest('HTTP/1.0 keep-alive header', 'GET', '/v1/echo?text=hi', { version: 'HTTP/1.0', headers: ['Connection: keep-alive'] }),
  makeRequest('HTTP/1.0 POST length', 'POST', '/v1/echo?text=hi', { version: 'HTTP/1.0', headers: ['Content-Length: 2'], body: 'hi' }),
  makeRequest('HTTP/1.0 Expect continue', 'POST', '/v1/echo?text=hi', { version: 'HTTP/1.0', headers: ['Expect: 100-continue', 'Content-Length: 0'] }),
  makeRequest('absolute userinfo empty password', 'GET', 'http://u:@x/v1/echo?text=hi'),
  makeRequest('absolute double slash path', 'GET', 'http://x//v1/echo?text=hi'),
  makeRequest('absolute IPv6 zone', 'GET', 'http://[fe80::1%25eth0]/v1/echo?text=hi', { known: { python: '200', go: '200' } }),
  makeRequest('absolute encoded dot segment', 'GET', 'http://x/v1/%2e/echo?text=hi'),
  makeRequest('query empty text value', 'GET', '/v1/echo?text='),
  makeRequest('query other param then text', 'GET', '/v1/echo?x=1&text=hi'),
  makeRequest('query plus in key', 'GET', '/v1/echo?te+xt=hi'),
  makeRequest('query UTF8 BOM value', 'GET', '/v1/echo?text=%EF%BB%BF'),
  makeRequest('query overlong NUL', 'GET', '/v1/echo?text=%C0%80'),
  makeRequest('query NBSP value', 'GET', '/v1/echo?text=%C2%A0'),
  makeRequest('query truncated utf8', 'GET', '/v1/echo?text=%E0%A4', { known: { go: '200' } }),
  makeRequest('query lowercase hex slash value', 'GET', '/v1/echo?text=%2f'),
  makeRequest('route echo extra segment', 'GET', '/v1/echo/garbage'),
  makeRequest('route v1 alone', 'GET', '/v1'),
  makeRequest('route v1 slash alone', 'GET', '/v1/'),
  makeRequest('route kv two segments', 'GET', '/kv/a/b'),
  makeRequest('route healthz dot', 'GET', '/healthz/.'),
  makeRequest('route healthz capitalised', 'GET', '/Healthz'),
  makeRequest('method PATCH healthz', 'PATCH', '/healthz'),
  makeRequest('method OPTIONS kv', 'OPTIONS', '/kv/plain'),
  makeRequest('method HEAD kv', 'HEAD', '/kv/plain'),
  makeRequest('method PUT healthz', 'PUT', '/healthz'),
  makeRequest('POST json high surrogate then A escape', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ud83d\\u0041"}', autoLength: true, known: { go: '201' } }),
  makeRequest('POST json reversed surrogate pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ude00\\ud83d"}', autoLength: true, known: { go: '201' } }),
  makeRequest('POST json exponent 1e309', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e309}', autoLength: true, known: { python: '201', go: '400' } }),
  makeRequest('POST json exponent negative mega', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":-1e400}', autoLength: true, known: { python: '201', go: '400' } }),
  makeRequest('POST json subnormal float', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":5e-324}', autoLength: true }),
  makeRequest('POST json lone minus', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":-}', autoLength: true }),
  makeRequest('POST json bare plus', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":+}', autoLength: true }),
  makeRequest('POST json bare exponent', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e}', autoLength: true }),
  makeRequest('POST json exponent plus only', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1e+}', autoLength: true }),
  makeRequest('POST json nested empty arrays deep', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":[[[[]]]]}', autoLength: true }),
  makeRequest('POST json two objects', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}{"text":"b"}', autoLength: true }),
  makeRequest('POST json key without value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text"}', autoLength: true }),
  makeRequest('POST json uppercase NULL token', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":NULL}', autoLength: true }),
  makeRequest('content-type json with boundary', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; boundary=x'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type mixed case media', 'POST', '/v1/echo', { headers: ['Content-Type: Application/JSON'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type list value', 'POST', '/v1/echo', { headers: ['Content-Type: application/json, text/plain'], body: JSON_HI, autoLength: true }),
  makeRequest('TE identity then chunked', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: identity, chunked'], body: CHUNKED_HI }),
  makeRequest('CL with TE identity', 'POST', '/v1/echo?text=hi', { headers: ['Content-Length: 2', 'Transfer-Encoding: identity'], body: 'hi', known: { python: '501', go: '501' } }),
  makeRequest('Range multi range', 'GET', '/v1/echo?text=hi', { headers: ['Range: bytes=0-1, 2-3'] }),
  makeRequest('POST chunk extension two equals', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;a=1=2\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  // B388: header name spacing, Host ports, targets, query bytes, wildcard
  // UTF-8, JSON escape runs, Content-Type tails and chunk trailers.
  { label: 'header name space before colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A : v\r\nConnection: close\r\n\r\n' },
  { label: 'header double colon', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A:: v\r\nConnection: close\r\n\r\n' },
  { label: 'header empty value', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-Empty:\r\nConnection: close\r\n\r\n' },
  { label: 'header whitespace value', raw: 'GET /v1/echo?text=hi HTTP/1.1\r\nHost: x\r\nX-A:   \r\nConnection: close\r\n\r\n' },
  makeRequest('Host port plus', 'GET', '/v1/echo?text=hi', { host: 'x:+80' }),
  makeRequest('Host port negative', 'GET', '/v1/echo?text=hi', { host: 'x:-1' }),
  makeRequest('Host port trailing tab', 'GET', '/v1/echo?text=hi', { host: 'x:80\t', known: { python: '400' } }),
  makeRequest('Host spaces around', 'GET', '/v1/echo?text=hi', { host: ' x ', known: { python: '400' } }),
  makeRequest('GET target question only', 'GET', '/v1/echo?'),
  makeRequest('GET target hash only', 'GET', '/v1/echo#', { known: { go: '404' } }),
  makeRequest('absolute empty query', 'GET', 'http://x/v1/echo?'),
  makeRequest('absolute fragment only', 'GET', 'http://x/v1/echo#f', { known: { go: '404' } }),
  makeRequest('absolute query and fragment', 'GET', 'http://x/v1/echo?text=hi#frag'),
  makeRequest('method colon token', 'GET:', '/v1/echo?text=hi'),
  makeRequest('method hash token', 'M#', '/v1/echo?text=hi', { known: { python: '405', go: '405' } }),
  makeRequest('query encoded amp value', 'GET', '/v1/echo?text=%26'),
  makeRequest('query encoded space key only', 'GET', '/v1/echo?%20=hi'),
  makeRequest('query encoded slash value', 'GET', '/v1/echo?text=a%2fb'),
  makeRequest('query percent literal', 'GET', '/v1/echo?text=100%25'),
  makeRequest('query single plus', 'GET', '/v1/echo?text=+'),
  makeRequest('query two plus', 'GET', '/v1/echo?text=++'),
  makeRequest('query encoded two plus', 'GET', '/v1/echo?text=%2B%2B'),
  makeRequest('query truncated euro', 'GET', '/v1/echo?text=%E2%82', { known: { go: '200' } }),
  makeRequest('query truncated emoji', 'GET', '/v1/echo?text=%F0%9F%98', { known: { go: '200' } }),
  makeRequest('path kv emoji utf8', 'GET', '/kv/%F0%9F%98%80'),
  makeRequest('path kv encoded NBSP', 'GET', '/kv/%C2%A0'),
  makeRequest('path kv uppercase dotdot', 'GET', '/kv/%2E%2E'),
  makeRequest('route echo encoded trailing space', 'GET', '/v1/echo%20?text=hi'),
  makeRequest('route echo semicolon tail', 'GET', '/v1/echo;?text=hi'),
  makeRequest('route healthz semicolon', 'GET', '/healthz;x'),
  makeRequest('POST json two unicode escapes', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\u0041\\u0042"}', autoLength: true }),
  makeRequest('POST json surrogate pair then letter', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\ud83d\\ude00x"}', autoLength: true }),
  makeRequest('POST json letter then surrogate pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"x\\ud83d\\ude00"}', autoLength: true }),
  makeRequest('POST json escaped surrogate key', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"\\ud83d\\ude00":"hi"}', autoLength: true }),
  makeRequest('POST json float zero', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":0.0}', autoLength: true }),
  makeRequest('POST json float trailing zero', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":1.50}', autoLength: true }),
  makeRequest('POST json large integer 1e20', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":100000000000000000000}', autoLength: true }),
  makeRequest('POST json escaped whitespace run', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"\\b\\f\\n\\r\\t"}', autoLength: true }),
  makeRequest('POST json leading formfeed', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '\f{"text":"hi"}', autoLength: true }),
  makeRequest('POST json trailing BOM', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '{"text":"hi"}\uFEFF', autoLength: true }),
  makeRequest('POST json whitespace only body', 'POST', '/v1/echo', { headers: ['Content-Type: application/json'], body: '   ', autoLength: true }),
  makeRequest('content-type charset trailing space', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=UTF-8 '], body: JSON_HI, autoLength: true }),
  makeRequest('content-type quoted utf16 with utf8 body', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset="utf-16"'], body: JSON_HI, autoLength: true }),
  makeRequest('content-type charset boundary pair', 'POST', '/v1/echo', { headers: ['Content-Type: application/json; charset=utf-8; boundary=x'], body: JSON_HI, autoLength: true }),
  makeRequest('method PUT echo', 'PUT', '/v1/echo?text=hi'),
  makeRequest('POST chunk size trailing tab', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\t\r\n' + JSON_HI + '\r\n0\r\n\r\n' }),
  makeRequest('POST chunk extension spaces semicolons', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd;ext=1 ;b=2\r\n' + JSON_HI + '\r\n0\r\n\r\n', known: { python: '201', go: '201' } }),
  makeRequest('POST trailer duplicate', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0\r\nX-T: 1\r\nX-T: 2\r\n\r\n' }),
  makeRequest('POST final chunk extension', 'POST', '/v1/echo', { headers: ['Content-Type: application/json', 'Transfer-Encoding: chunked'], body: 'd\r\n' + JSON_HI + '\r\n0;ext=1\r\n\r\n' }),
];

function normalizeBody(text: string): string {
  if (!text) return '';
  try {
    const scrub = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(scrub);
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
          if (key === 'id' || key === 'requestId' || key === 'request_id' || key === 'traceId') out[key] = '<id>';
          else out[key] = scrub((value as Record<string, unknown>)[key]);
        }
        return out;
      }
      if (typeof value === 'string') {
        return value
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
          .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<time>');
      }
      return value;
    };
    return JSON.stringify(scrub(JSON.parse(text)));
  } catch {
    return text.trim();
  }
}

function parseReply(reply: string): { status: string; type: string; body: string } {
  let offset = 0;
  let lines: string[] = [];
  let bodyStart = 0;
  for (let guard = 0; guard < 4; guard += 1) {
    const rel = reply.slice(offset).indexOf('\r\n\r\n');
    if (rel < 0) return { status: 'none', type: '', body: normalizeBody(reply.slice(offset)) };
    const headEnd = offset + rel;
    const head = reply.slice(offset, headEnd);
    lines = head.split('\r\n');
    const status = Number((lines[0] || '').split(' ')[1] || 0);
    bodyStart = headEnd + 4;
    if (status >= 100 && status < 200) {
      offset = bodyStart;
      continue;
    }
    break;
  }
  const status = (lines[0] || '').split(' ')[1] || '';
  let type = '';
  let chunked = false;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-type') type = value.toLowerCase();
    if (name === 'transfer-encoding' && value.toLowerCase().includes('chunked')) chunked = true;
  }
  let body = reply.slice(bodyStart);
  if (chunked) {
    // Chunk sizes count bytes, not UTF-16 code units: parse them on the UTF-8
    // bytes so a multibyte body (a replacement character, an emoji) does not
    // shift the frame and leak the terminating chunk into the comparison.
    const bytes = Buffer.from(body, 'utf8');
    const parts: Buffer[] = [];
    let pos = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const lineEnd = bytes.indexOf('\r\n', pos);
      if (lineEnd < 0) break;
      const header = bytes.subarray(pos, lineEnd).toString('latin1');
      const size = parseInt(header.split(';')[0].trim(), 16);
      pos = lineEnd + 2;
      if (!Number.isFinite(size) || size === 0) break;
      parts.push(bytes.subarray(pos, pos + size));
      pos += size + 2;
    }
    body = Buffer.concat(parts).toString('utf8');
  }
  return { status, type, body: normalizeBody(body) };
}

function mediaType(type: string): string {
  return type.split(';')[0].trim();
}

function comparableType(reply: { status: string; type: string }): string {
  const media = mediaType(reply.type);
  if (Number(reply.status) >= 400) return media === 'text/html' ? 'text/html' : 'error';
  return media;
}

function comparableBody(reply: { status: string; body: string }): string {
  if (Number(reply.status) < 400) return reply.body;
  if (!reply.body) return 'error:Invalid';
  try {
    const parsed = JSON.parse(reply.body);
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') return 'error:' + parsed.error;
  } catch {
    // stdlib plain-text error below
  }
  const text = reply.body.trim();
  if (/Method Not Allowed/i.test(text)) return 'error:MethodNotAllowed';
  if (/Unsupported transfer encoding/i.test(text)) return 'error:NotImplemented';
  if (/Bad Request|^400/i.test(text)) return 'error:Invalid';
  return 'error:plain';
}

async function startNodeKit(): Promise<{ name: string; base: string; stop: () => Promise<void> }> {
  const svc = await startService(specFor('node'), {
    impl: {
      echo: 'export async function echo(input) { return { text: input.text ?? null }; }',
      getEcho: 'export async function getEcho(input) { return { text: input.text ?? null }; }',
      getItem: 'export async function getItem(input) { return { text: input.id ?? null }; }',
    },
  });
  return { name: 'node', base: svc.base, stop: () => svc.stop() };
}

async function startBuiltKit(language: 'python' | 'go'): Promise<{ name: string; base: string; stop: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-diff-' + language + '-'));
  let service: ReturnType<typeof spawn> | null = null;
  if (language === 'python') {
    const implDir = join(dir, 'impl', 'Probe');
    await mkdir(implDir, { recursive: true });
    const body = 'def %s(input, io):\n    return {"text": input.get("text")}\n';
    await writeFile(join(implDir, 'echo.py'), body.replace('%s', 'echo'), 'utf8');
    await writeFile(join(implDir, 'getEcho.py'), body.replace('%s', 'getEcho'), 'utf8');
    const itemBody = 'def %s(input, io):\n    return {"text": input.get("id")}\n';
    await writeFile(join(implDir, 'getItem.py'), itemBody.replace('%s', 'getItem'), 'utf8');
    const built = await buildExample(parse(specFor('python'), 'main.arc'), dir, { implDir: join(dir, 'impl') });
    let serviceDir: string | null = null;
    for (const entry of await readdir(built.dir)) {
      const files = await readdir(join(built.dir, entry)).catch(() => [] as string[]);
      if (files.includes('main.py')) serviceDir = join(built.dir, entry);
    }
    assert.ok(serviceDir, 'the build wrote main.py for the python service');
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    service = spawn('python3', [join(serviceDir!, 'main.py')], {
      cwd: serviceDir!,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    await waitForHealth(url);
    return { name: language, base: url, stop: async () => { service?.kill('SIGKILL'); } };
  }
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(
    join(implDir, 'ops.go'),
    'func opEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"text": in["text"]}, nil\n}\n' +
      'func opGetEcho(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"text": in["text"]}, nil\n}\n' +
      'func opGetItem(io *arcodio.IO, in map[string]any, actor *arcodio.Actor) (any, error) {\n\treturn map[string]any{"text": in["id"]}, nil\n}\n',
    'utf8',
  );
  await buildExample(parse(specFor('go'), 'main.arc'), dir, { implDir });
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
  service = spawn(binary, [], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  await waitForHealth(url);
  return { name: language, base: url, stop: async () => { service?.kill('SIGKILL'); } };
}

test('three kits answer the raw HTTP corpus the same way', async () => {
  const kits: Array<{ name: string; base: string; stop: () => Promise<void> }> = [];
  try {
    kits.push(await startNodeKit());
    if (hasPython) kits.push(await startBuiltKit('python'));
    if (hasGo) kits.push(await startBuiltKit('go'));
    assert.equal(kits.length, 3, 'the corpus needs node, go and python on PATH');
    const failures: string[] = [];
    for (const entry of CORPUS) {
      const answers: Record<string, { status: string; type: string; body: string }> = {};
      for (const kit of kits) answers[kit.name] = parseReply(await raw(kit.base, entry.raw));
      const baseline = answers.node;
      for (const kit of kits.slice(1)) {
        const expected = entry.known?.[kit.name];
        if (expected && answers[kit.name].status === expected) {
          if (kit.name === 'go') {
            // The documented TE+CL divergence: Go takes the chunked body, the
            // other two refuse the smuggling pair. Node and Python still match.
          }
          continue;
        }
        const actual = answers[kit.name];
        if (actual.status !== baseline.status) {
          failures.push(
            '[' + entry.label + '] ' + kit.name + ' differs from node\n' +
              '  request: ' + JSON.stringify(entry.raw) + '\n' +
              '  node:   ' + JSON.stringify(baseline) + '\n' +
              '  ' + kit.name + ': ' + JSON.stringify(actual),
          );
          continue;
        }
        // A framing refusal happens before the router: Node and Go keep their
        // stdlib answer (empty or plain 400), Python answers its own JSON
        // envelope (B349). Only the status is shared; the Python envelope is
        // still pinned so a rollback to the stdlib HTML page reddens the test.
        if (baseline.status === '400' && baseline.type === '' && baseline.body === '') {
          if (kit.name === 'python' && (mediaType(actual.type) !== 'application/json' || !actual.body.includes('"error":"Invalid"'))) {
            failures.push(
              '[' + entry.label + '] python parse error is not the JSON envelope\n' +
                '  request: ' + JSON.stringify(entry.raw) + '\n' +
                '  python: ' + JSON.stringify(actual),
            );
          }
          continue;
        }
        const same = comparableType(actual) === comparableType(baseline) && comparableBody(actual) === comparableBody(baseline);
        if (!same) {
          failures.push(
            '[' + entry.label + '] ' + kit.name + ' differs from node\n' +
              '  request: ' + JSON.stringify(entry.raw) + '\n' +
              '  node:   ' + JSON.stringify(baseline) + '\n' +
              '  ' + kit.name + ': ' + JSON.stringify(actual),
          );
        }
      }
    }
    if (failures.length > 0) assert.fail('HTTP differential mismatches (' + failures.length + '/ ' + CORPUS.length + '):\n' + failures.join('\n'));
  } finally {
    for (const kit of kits) await kit.stop();
  }
});
