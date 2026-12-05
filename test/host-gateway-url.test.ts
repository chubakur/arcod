// A loopback URL is rewritten to the host gateway so a container can reach a
// service running on the developer's machine (issue #42). The rewrite names a
// host, not a substring: a path that happens to hold `localhost`, a longer
// name like `notlocalhost`, or another scheme's payload must keep its address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hostGatewayUrl, hostLocalUrl } from '../src/providers.ts';
import { parse } from '../src/parser.ts';
import { composeYaml } from '../src/emit/compose.ts';

const paymentsUrl = new URL('../examples/payments/main.arc', import.meta.url);

test('the host itself is rewritten, with its port, userinfo and path intact', () => {
  assert.equal(hostGatewayUrl('http://localhost:9009'), 'http://host.docker.internal:9009');
  assert.equal(hostGatewayUrl('https://127.0.0.1:8443/v1/chat'), 'https://host.docker.internal:8443/v1/chat');
  assert.equal(hostGatewayUrl('http://user:secret@localhost:5432/db'), 'http://user:secret@host.docker.internal:5432/db');
  // A bare authority is legal in a bind argument, not only a full URL.
  assert.equal(hostGatewayUrl('localhost:9009'), 'host.docker.internal:9009');
  // The v6 loopback is the same machine; the gateway name is IPv4, which is
  // what the host listener and dns ipv4first expect.
  assert.equal(hostGatewayUrl('http://[::1]:9009/v1'), 'http://host.docker.internal:9009/v1');
});

test('a path or a longer name that contains localhost is not a host', () => {
  assert.equal(hostGatewayUrl('https://api.example.com/localhost/health'), 'https://api.example.com/localhost/health');
  assert.equal(hostGatewayUrl('http://notlocalhost:9009'), 'http://notlocalhost:9009');
  assert.equal(hostGatewayUrl('https://api.localhost:9009'), 'https://api.localhost:9009');
  assert.equal(hostGatewayUrl('https://example.com/127.0.0.1'), 'https://example.com/127.0.0.1');
});

test('hostLocalUrl answers about the host, and compose asks the same question', async () => {
  assert.equal(hostLocalUrl('http://localhost:9009'), true);
  assert.equal(hostLocalUrl('http://host.docker.internal:11434/v1'), true);
  assert.equal(hostLocalUrl('https://api.example.com/localhost/health'), false);
  assert.equal(hostLocalUrl('http://[::1]:9009'), true);

  const source = (await readFile(paymentsUrl, 'utf8'))
    .replace('bind Ledger -> endpoint(url: "http://localhost:9009")',
      'bind Ledger -> endpoint(url: "https://api.example.com/localhost/health")');
  const yaml = composeYaml(parse(source, 'main.arc'), 8080, false);
  assert.ok(yaml.includes('LEDGER_URL: "https://api.example.com/localhost/health"'), 'the path is not a host');
  assert.ok(!yaml.includes('extra_hosts'), 'a remote URL asks for no gateway');
});
