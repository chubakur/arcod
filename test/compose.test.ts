import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { composeYaml, nginxConf } from '../src/emit/compose.ts';

const twoBinds = `
module saga @0.1.0 {}

use capability arcod.std.kv @1

type Item = { id: uuid, label: string }

service Orders : http {
  uses store: kv
  uses events: queue

  contract {
    public op put(label: string) -> Item {
      route: "POST /v1/put"
      effects: store.insert
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind events -> redis(host: "kv", port: 6379)
  deploy docker
}
`;

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test('two binds to the same redis host render one compose service', () => {
  const yaml = composeYaml(parse(twoBinds, 'main.arc'), 8080, false);
  assert.equal(count(yaml, '\n  kv:\n'), 1, 'the kv service key appears once');
  assert.equal(count(yaml, 'redis:7-alpine'), 1, 'the image is written once');
  assert.equal(count(yaml, '\n      kv:\n'), 1, 'depends_on names kv once');
  // Both binds keep their environment, disambiguated by alias.
  assert.match(yaml, /KV_HOST: "kv"/);
  assert.match(yaml, /KV_HOST_EVENTS: "kv"/);
});

test('different hosts still render separate services', () => {
  const yaml = composeYaml(parse(twoBinds.replace('bind events -> redis(host: "kv", port: 6379)', 'bind events -> redis(host: "bus", port: 6379)'), 'main.arc'), 8080, false);
  assert.equal(count(yaml, '\n  kv:\n'), 1);
  assert.equal(count(yaml, '\n  bus:\n'), 1);
  assert.equal(count(yaml, 'redis:7-alpine'), 2);
});

test('the saga example builds a compose file with a single kv', async () => {
  const spec = await readFile(new URL('../examples/saga/main.arc', import.meta.url), 'utf8');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.equal(count(yaml, '\n  kv:\n'), 1);
  assert.equal(count(yaml, '\n      kv:\n'), 1);
});

test('the broker URL comes from the bind that carries the capability, not the first redis', () => {
  const spec = `
module cache @0.1.0 {}

use capability arcod.std.kv @1
use capability arcod.std.stream @1

service Chat : http {
  uses store: kv
  uses bus: stream

  effects {
    allow bus.publish
  }

  contract {
    public op send(text: string) -> bool {
      route: "POST /v1/send"
    }
  }
}

environment dev {
  bind store -> redis(host: "cache", port: 6379)
  bind bus -> redis(host: "bus", port: 6379)
  deploy docker
}
`;
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.match(yaml, /STREAM_REDIS_URL: "redis:\/\/bus:6379"/);
  assert.match(yaml, /REDIS_URL: "redis:\/\/cache:6379"/);
  assert.equal(/QUEUE_REDIS_URL/.test(yaml), false, 'nothing uses the queue');
});

test('a kv-only app gets no broker URL', () => {
  const spec = `
module plain @0.1.0 {}

use capability arcod.std.kv @1

service Notes : http {
  uses store: kv

  contract {
    public op get(id: string) -> string {
      route: "GET /v1/notes/:id"
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  deploy docker
}
`;
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.match(yaml, /REDIS_URL: "redis:\/\/kv:6379"/);
  assert.equal(/STREAM_REDIS_URL/.test(yaml), false);
  assert.equal(/QUEUE_REDIS_URL/.test(yaml), false);
});

const paymentsUrl = new URL('../examples/payments/main.arc', import.meta.url);

// A URL rewritten to host.docker.internal is a promise the app can reach the
// developer machine. Docker Desktop resolves the name by itself; a Linux engine
// needs the host gateway declared, and the bind cannot know which one it will
// meet, so the declaration follows the URL (issue #42).
test('a host-local endpoint declares the host gateway on its own', async () => {
  const spec = await readFile(paymentsUrl, 'utf8');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.match(yaml, /LEDGER_URL: "http:\/\/host\.docker\.internal:9009"/);
  assert.ok(yaml.includes('    extra_hosts:\n      - "host.docker.internal:host-gateway"'), yaml);
});

test('an endpoint on the compose network asks for no host gateway', async () => {
  const spec = (await readFile(paymentsUrl, 'utf8'))
    .replace('bind Ledger -> endpoint(url: "http://localhost:9009")', 'bind Ledger -> endpoint(url: "http://ledger:9009")');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.equal(/extra_hosts/.test(yaml), false, 'nothing points at the host');
  assert.match(yaml, /LEDGER_URL: "http:\/\/ledger:9009"/);
});

test('the queue URL follows the queue alias when the binds point at different hosts', () => {
  const yaml = composeYaml(parse(twoBinds.replace('bind events -> redis(host: "kv", port: 6379)', 'bind events -> redis(host: "bus", port: 6379)'), 'main.arc'), 8080, false);
  assert.match(yaml, /QUEUE_REDIS_URL: "redis:\/\/bus:6379"/);
});

// issue #67: an OpenAI-compatible baseUrl that points at the developer machine
// is the same host-local address endpoint has rewritten since #42. Without the
// rewrite the container calls its own loopback and gets ECONNREFUSED; without
// extra_hosts the rewritten name does not resolve on a Linux engine.
const llmBind = (baseUrl: string) => [
  'module proxy @0.1.0 {}',
  '',
  'use capability arcod.std.llm @1',
  '',
  'service Proxy : http {',
  '  uses model: llm',
  '',
  '  effects {',
  '    allow model.chat',
  '  }',
  '',
  '  contract {',
  '    public op ask(q: string) -> { answer: string } {',
  '      route: "POST /v1/ask"',
  '      effects: model.chat',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  bind model -> openai(baseUrl: "' + baseUrl + '")',
  '  deploy docker',
  '}',
  '',
].join(String.fromCharCode(10));

test('an openai baseUrl on loopback is rewritten to the host gateway', () => {
  const yaml = composeYaml(parse(llmBind('http://localhost:9099/v1'), 'main.arc'), 8080, false);
  assert.match(yaml, /LLM_BASE_URL: "http:\/\/host\.docker\.internal:9099\/v1"/);
  assert.ok(yaml.includes('    extra_hosts:\n      - "host.docker.internal:host-gateway"'), yaml);
});

test('an external openai baseUrl is left alone and asks for no gateway', () => {
  const yaml = composeYaml(parse(llmBind('https://api.openai.com/v1'), 'main.arc'), 8080, false);
  assert.match(yaml, /LLM_BASE_URL: "https:\/\/api\.openai\.com\/v1"/);
  assert.equal(/extra_hosts/.test(yaml), false, 'nothing points at the host');
});

// An external service is a `mod.services` entry with external: true, and it
// never appears in `uses` (that list carries capabilities). Filtering the
// endpoint bind by alias therefore dropped INSURER_URL from every service but
// the front one, and a Go or Python caller answered "is not bound" (B280).
const twoCallers = `
module telehealth @0.1.0 {}

external service Insurer : http {
  contract {
    op quote(plan: string) -> string {
      route: "POST /v1/quote"
    }
  }
}

service Coverage : http {
  contract {
    public op plan(name: string) -> string {
      route: "POST /v1/plan"
    }
  }
}

service Claims : http {
  contract {
    public op file(id: string) -> string {
      route: "POST /v1/file"
    }
  }
}

environment dev {
  bind Insurer -> endpoint(url: "http://localhost:9100")
  deploy docker
}
`;

test('the external service URL reaches every internal service, not just the front', () => {
  const yaml = composeYaml(parse(twoCallers, 'main.arc'), 8080, false);
  const blocks = yaml.split(String.fromCharCode(10) + '  service').slice(1);
  assert.equal(blocks.length, 2, yaml);
  for (const block of blocks) {
    assert.ok(block.includes('INSURER_URL: ' + String.fromCharCode(34) + 'http://host.docker.internal:9100' + String.fromCharCode(34)), block);
  }
  // The endpoint is an address, not a container: it is not rendered as a
  // compose service of its own.
  const insurerBlock = String.fromCharCode(10) + '  Insurer:' + String.fromCharCode(10);
  assert.equal(yaml.includes(insurerBlock), false, yaml);
});

test('nginx proxies the browser IdP paths to keycloak and falls back to its defaults', () => {
  const source = (bind: string) => [
    'module webapp @0.1.0 {}',
    'service App : http {',
    '  contract {',
    '    public op ping() -> string { route: "GET /api/ping" }',
    '  }',
    '}',
    'environment dev {',
    '  ' + bind,
    '  deploy docker',
    '}',
  ].join('\n');

  const explicit = nginxConf(parse(source('bind auth -> keycloak(host: "idp", port: 9090)'), 'main.arc'));
  assert.match(explicit, /location \/realms\/ \{\n    proxy_pass http:\/\/idp:9090;/);
  assert.match(explicit, /location \/resources\/ \{\n    proxy_pass http:\/\/idp:9090;/);
  assert.match(explicit, /location \/admin\/ \{\n    proxy_pass http:\/\/idp:9090;/);
  assert.match(explicit, /proxy_set_header Host \$host;/);

  const defaults = nginxConf(parse(source('bind auth -> keycloak()'), 'main.arc'));
  assert.match(defaults, /location \/realms\/ \{\n    proxy_pass http:\/\/keycloak:8080;/);
});
