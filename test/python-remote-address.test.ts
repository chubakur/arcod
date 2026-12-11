// B303: io.remote in the Python kit reached the host by the address family the
// resolver happened to list first. Node pins the order (ipv4first, #42); python
// has no such switch, so the emitter installs one for the same bind and keeps
// one retry for ENETUNREACH. The error names the endpoint and the families the
// name answers with, because "Network is unreachable" alone says nothing about
// which half of a dual-stack name failed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildExample } from '../src/build.ts';
import { parse } from '../src/parser.ts';

function specFor(url: string): string {
  return [
    'module pyremote @0.1.0 {}',
    '',
    'external service Ledger : http {',
    '  contract {',
    '    op record(amount: int) -> { id: string } {',
    '      route: "POST /v1/entries"',
    '    }',
    '  }',
    '}',
    '',
    'service Front : http {',
    '  language: python',
    '',
    '  contract {',
    '    public op pay(amount: int) -> { id: string } {',
    '      route: "POST /v1/pay"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  deploy docker',
    '  bind Ledger -> endpoint(url: "' + url + '")',
    '}',
    '',
  ].join('\n');
}

const BODY = 'def pay(input, io):\n    out = io.remote("Ledger", "record", {"amount": input["amount"]})\n    return {"id": out["body"]["id"]}\n';

async function build(url: string): Promise<{ main: string; facade: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-python-address-'));
  await mkdir(join(dir, 'impl'), { recursive: true });
  const spec = specFor(url);
  await writeFile(join(dir, 'main.arc'), spec, 'utf8');
  await writeFile(join(dir, 'impl', 'pay.py'), BODY, 'utf8');
  const built = await buildExample(parse(spec, 'main.arc'), dir);
  return {
    main: join(built.dir, 'service', 'main.py'),
    facade: await readFile(join(built.dir, 'service', 'arcodio.py'), 'utf8'),
  };
}

test('a python service bound to the host asks getaddrinfo for IPv4 first', async () => {
  const { facade } = await build('http://localhost:9009');
  assert.match(facade, /^_GETADDRINFO = socket\.getaddrinfo$/m);
  assert.match(facade, /^def _ipv4_first\(host, port, family=0, type=0, proto=0, flags=0\):$/m);
  assert.match(facade, /socket\.getaddrinfo = _ipv4_first/);
  // The patch has to be installed before any call can resolve a name.
  assert.ok(facade.indexOf('socket.getaddrinfo = _ipv4_first') < facade.indexOf('def _remote_call('), 'the address order is pinned before a call is made');
  // A non-default family is honoured: only the unresolved case is reordered.
  assert.match(facade, /if family not in \(0, socket\.AF_UNSPEC\):/);
  // A name with no A record still resolves every family it does have.
  const fallback = facade.slice(facade.indexOf('def _ipv4_first('), facade.indexOf('def _remote_call('));
  assert.match(fallback, /return _GETADDRINFO\(host, port, family, type, proto, flags\)/);
  // An IPv6-only name must not become an error at the IPv4 probe.
  assert.match(fallback, /except socket\.gaierror:/);
});

test('a python service bound to a remote name keeps the runtime order', async () => {
  const { facade } = await build('https://api.example.com');
  assert.doesNotMatch(facade, /_ipv4_first/);
  assert.doesNotMatch(facade, /socket\.getaddrinfo = /);
  // The endpoint still reports its family when a call fails.
  assert.match(facade, /def _remote_address\(url\):/);
});

test('a failing call retries once and names the endpoint and its family', async () => {
  const { facade } = await build('http://localhost:9009');
  assert.match(facade, /attempts = 0/);
  assert.match(facade, /if getattr\(error, "errno", None\) == errno\.ENETUNREACH and attempts < 2:/);
  assert.match(facade, /cannot reach " \+ url \+ " \(" \+ target \+ ", " \+ family \+ "\)/);
  assert.match(facade, /if socket\.AF_INET6 in families and socket\.AF_INET in families:/);
});

function remoteWithoutRoute(): boolean {
  const probe = spawnSync('python3', ['-c', [
    'import errno, socket, sys',
    'sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)',
    'sock.settimeout(1)',
    'try:',
    '    sock.connect(("2001:db8::1", 9))',
    'except OSError as error:',
    '    sys.exit(0 if error.errno == errno.ENETUNREACH else 1)',
    'sys.exit(1)',
  ].join('\n')], { encoding: 'utf8' });
  return probe.status === 0;
}

test('an IPv6 endpoint with no route is reported with its family, not a bare 101', async (t) => {
  if (!remoteWithoutRoute()) {
    t.skip('this host has an IPv6 route to 2001:db8::1');
    return;
  }
  const { main } = await build('http://localhost:9009');
  const run = spawnSync('python3', ['-c', [
    'import sys',
    'sys.path.insert(0, ' + JSON.stringify(main.replace(/main\.py$/, '')) + ')',
    'import arcodio',
    'io = arcodio.connect()',
    'io.remote("Ledger", "record", {"amount": 1})',
  ].join('\n')], {
    env: { ...process.env, LEDGER_URL: 'http://[2001:db8::1]:9' },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0, 'the call has to fail');
  const text = String(run.stderr) + String(run.stdout);
  assert.match(text, /cannot reach http:\/\/\[2001:db8::1\]:9\/v1\/entries \(2001:db8::1, IPv6\)/);
  assert.match(text, /ENETUNREACH|Network is unreachable/);
});

test('a hostname endpoint still reaches an IPv4 listener', async () => {
  const { main } = await build('http://localhost:9009');
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'entry-1' }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const address = upstream.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    // spawn, not spawnSync: the listener lives in this process, so a blocking
    // wait would starve it and every call would time out.
    const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn('python3', ['-c', [
        'import sys',
        'sys.path.insert(0, ' + JSON.stringify(main.replace(/main\.py$/, '')) + ')',
        'import arcodio',
        'io = arcodio.connect()',
        'print(io.remote("Ledger", "record", {"amount": 2}))',
      ].join('\n')], { env: { ...process.env, LEDGER_URL: 'http://localhost:' + port } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /entry-1/);
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
