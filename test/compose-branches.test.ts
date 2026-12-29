import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { composeModel, composeYaml, localEnvironment, nginxConf, routeRoot, serviceEndpoints } from '../src/emit/compose.ts';

// The helpers here are the parts a route renders from: a route may arrive
// with or without a method, and only its static prefix belongs in the nginx
// location, everything after the first :param is the handler's business.
test('routeRoot keeps only the static prefix of a route', () => {
  assert.equal(routeRoot('GET /v1/users/:id'), '/v1/users');
  assert.equal(routeRoot('/v1/users/:id/items'), '/v1/users', 'a route without a method is still a path');
  assert.equal(routeRoot('GET /:id'), '/', 'a leading param has no static prefix');
  assert.equal(routeRoot('POST /v1/orders'), '/v1/orders');
});

// The browser talks to the IdP through the same origin as the page. A bind
// whose host or port is not a literal cannot be resolved at build time; the
// generated config keeps the provider defaults instead of printing undefined.
test('nginx: a stream service gets /ws and a runtime IdP keeps the provider defaults', () => {
  const source = (route: string, stream: boolean) => [
    'module feed @0.1.0 {}',
    stream ? 'use capability arcod.std.stream @1' : '',
    'service Feed : http {',
    stream ? '  uses ws: stream' : '',
    '  contract {',
    '    public op root() -> string { route: "GET /" }',
    '    public op list() -> string { route: "' + route + '" }',
    '  }',
    '}',
    'environment dev {',
    stream ? '  bind ws -> websocket()' : '',
    '  bind auth -> keycloak(host: env("IDP_HOST"), port: env("IDP_PORT"))',
    '  deploy docker',
    '}',
  ].filter((line) => line.length > 0).join('\n');
  const conf = nginxConf(parse(source('GET /api/feed/:id', true), 'main.arc'));
  assert.match(conf, /location \/ws \{\n    proxy_pass http:\/\/service:3000;/);
  assert.match(conf, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(conf, /proxy_read_timeout 3600s;/);
  assert.match(conf, /location \/realms\/ \{\n    proxy_pass http:\/\/keycloak:8080;/);
  assert.match(conf, /location \/api\/feed \{/);
  assert.doesNotMatch(conf, /location \/api\/feed\/:id/);
  assert.doesNotMatch(conf, /location \/ \{\n    proxy_pass/, 'the root route is served by the SPA fallback');

  const plain = nginxConf(parse(source('GET /api/feed', false), 'main.arc'));
  assert.doesNotMatch(plain, /location \/ws/);
  assert.match(plain, /location \/api\/feed \{/);

  // A capability may also be spelled with its module prefix.
  const qualified = nginxConf(parse(source('GET /api/feed', true).replace('  uses ws: stream', '  uses ws: arcod.std.stream'), 'main.arc'));
  assert.match(qualified, /location \/ws \{/);
});

// The compose file is the local view, so an unknown environment name must
// resolve like an omitted one instead of dropping every provider.
test('composeModel falls back to the local environment when the named one is missing', () => {
  const spec = [
    'module cache @0.1.0 {}',
    'service App : http {',
    '  uses store: kv',
    '  contract { public op get() -> string { route: "GET /v1/get" } }',
    '}',
    'environment dev {',
    '  bind store -> redis(host: "kv", port: 6379)',
    '  deploy docker',
    '}',
    'environment prod {',
    '  bind store -> redis(host: "prod-kv", port: 6380)',
    '  deploy yandex(region: "ru-central1", folder: "f", service: "cache")',
    '}',
  ].join('\n');
  const model = composeModel(parse(spec, 'main.arc'), 8080, false, undefined, 'mysql', 'staging');
  assert.equal(model.providers.length, 1);
  assert.equal(model.providers[0]!.host, 'kv', 'the docker environment is the fallback');
  assert.equal(model.appEnv.KV_HOST, 'kv');
});

test('localEnvironment prefers docker and accepts an environment without deploy', () => {
  const bare = parse('module bare @0.1.0 {}\n', 'main.arc');
  assert.equal(localEnvironment(bare), undefined);
  const noDeploy = parse('module local @0.1.0 {}\nenvironment dev { }\n', 'main.arc');
  assert.equal(localEnvironment(noDeploy)?.name, 'dev');
});

// Every service after the first publishes on the next host port so a run
// summary can name all of them.
test('serviceEndpoints assigns the next host port to each later service', () => {
  const spec = [
    'module shop @0.1.0 {}',
    'service Items : http { contract { public op a() -> string { route: "GET /a" } } }',
    'service Orders : http { contract { public op b() -> string { route: "GET /b" } } }',
  ].join('\n');
  const endpoints = serviceEndpoints(parse(spec, 'main.arc'), 8080);
  assert.deepEqual(endpoints.map((item) => item.port), [8080, 8081]);
  assert.equal(endpoints[1]!.url, 'http://localhost:8081');
  assert.equal(endpoints[1]!.key, 'service-orders');
});

// A local environment may still name a shared docker network and a provider
// with volumes; both are declared once at the bottom of the compose file.
test('compose: a shared network, provider volumes and published ports are rendered', () => {
  const spec = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.sql @1',
    'service App : http {',
    '  uses db: sql',
    '  contract { public op list() -> string { route: "GET /api/items" } }',
    '}',
    'environment dev {',
    '  bind db -> postgres(host: "pg")',
    '  bind auth -> keycloak(host: "idp", expose: true)',
    '  bind Ledger -> endpoint(url: "http://ledger:9009", network: "shared")',
    '  deploy docker',
    '}',
  ].join('\n');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.match(yaml, /command: \["start-dev"\]/);
  assert.match(yaml, /start_period: 20s/);
  assert.match(yaml, /ports:\n      - "8080:8080"/);
  assert.match(yaml, /^volumes:\n  pgdata:$/m);
  assert.match(yaml, /^networks:\n  "shared":\n    external: true$/m);
  assert.match(yaml, /LEDGER_URL: "http:\/\/ledger:9009"/);
  assert.equal(/extra_hosts/.test(yaml), false);
});

// A module that never declares an environment still has a working nginx
// config: no IdP locations, but the route locations stay.
test('nginx: a module without environments keeps only the route locations', () => {
  const spec = [
    'module bare @0.1.0 {}',
    'service A : http {',
    '  contract { public op a() -> string { route: "GET /api/a" } }',
    '}',
  ].join('\n');
  const conf = nginxConf(parse(spec, 'main.arc'));
  assert.doesNotMatch(conf, /location \/realms\//);
  assert.doesNotMatch(conf, /location \/ws/);
  assert.match(conf, /location \/api\/a \{/);
});

// Importing a realm into keycloak mounts the file and starts the server with
// --import-realm; an external capability such as websocket adds no container.
test('compose: a keycloak realm import is mounted and appends --import-realm', () => {
  const spec = [
    'module shop @0.1.0 {}',
    'use capability arcod.std.stream @1',
    'service App : http {',
    '  uses ws: stream',
    '  contract { public op ping() -> string { route: "GET /api/ping" } }',
    '}',
    'environment dev {',
    '  bind auth -> keycloak(host: "idp", import: "./realm.json")',
    '  bind ws -> websocket()',
    '  deploy docker',
    '}',
  ].join('\n');
  const yaml = composeYaml(parse(spec, 'main.arc'), 8080, false);
  assert.match(yaml, /command: \["start-dev","--import-realm"\]/);
  assert.match(yaml, /- \.\/realm\.json:\/opt\/keycloak\/data\/import\/realm\.json:ro/);
  assert.equal(/^  websocket:/m.test(yaml), false, 'an external capability has no container');
});

