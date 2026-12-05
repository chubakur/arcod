// Docker Desktop resolves host.docker.internal in both families. The service
// rewrites a localhost endpoint to that name, Node picked the AAAA record, the
// host listener is IPv4-only, and io.remote failed with `fetch failed` while
// `wget` in the same container answered (issue #42). A build that reaches the
// host by name now asks Node for IPv4 first; nothing else in the module changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { emitService } from '../src/emit/service.ts';
import { parse } from '../src/parser.ts';

const paymentsUrl = new URL('../examples/payments/main.arc', import.meta.url);
const signupUrl = new URL('../examples/signup/main.arc', import.meta.url);
const chatUrl = new URL('../examples/chat/main.arc', import.meta.url);

async function paymentsWith(url: string): Promise<string> {
  const source = (await readFile(paymentsUrl, 'utf8'))
    .replace('bind Ledger -> endpoint(url: "http://localhost:9009")', 'bind Ledger -> endpoint(url: "' + url + '")');
  return emitService(parse(source, 'main.arc'), { impl: {} });
}

test('a build with a localhost endpoint resolves names IPv4 first', async () => {
  const mod = parse(await readFile(paymentsUrl, 'utf8'), 'main.arc');
  const source = emitService(mod, { impl: {} });
  assert.match(source, /^import dns from 'node:dns';$/m);
  assert.match(source, /^dns\.setDefaultResultOrder\('ipv4first'\);$/m);
  // The order matters: the call has to run before any request can be made.
  assert.ok(
    source.indexOf('ipv4first') < source.indexOf('const CONFIG ='),
    'the DNS order is set before the config is read',
  );
});

test('a build without a host endpoint keeps the runtime order', async () => {
  const mod = parse(await readFile(signupUrl, 'utf8'), 'main.arc');
  const source = emitService(mod, { impl: {} });
  assert.doesNotMatch(source, /node:dns/);
  assert.doesNotMatch(source, /ipv4first/);
});

test('the v6 loopback is rewritten too, so it asks for IPv4 first', async () => {
  const source = await paymentsWith('http://[::1]:9009');
  assert.match(source, /dns\.setDefaultResultOrder\('ipv4first'\)/);
});

test('a path that contains localhost is not a host and keeps the runtime order', async () => {
  const source = await paymentsWith('https://api.example.com/localhost/health');
  assert.doesNotMatch(source, /ipv4first/);
});

test('an OpenAI-compatible proxy on the host asks for IPv4 first as well', async () => {
  const source = (await readFile(chatUrl, 'utf8'))
    .replace('bind llm -> openai(model: "gpt-4o-mini")', 'bind llm -> openai(model: "gpt-4o-mini", baseUrl: "http://localhost:8100/v1")');
  const emitted = emitService(parse(source, 'main.arc'), { impl: {} });
  assert.match(emitted, /dns\.setDefaultResultOrder\('ipv4first'\)/);
});
