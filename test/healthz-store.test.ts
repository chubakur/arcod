// The health probe names the store it actually pinged. A sql service answered
// `kv: up`, which reads as a healthy cache while the database is the thing the
// probe just tested; kv keeps its key, a sql service answers `sql`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

function spec(store: 'kv' | 'sql'): string {
  const bind = store === 'kv' ? 'redis(host: "kv", port: 6379)' : 'mysql';
  return [
    'module health' + store + ' @0.1.0 {}',
    '',
    'use capability arcod.std.' + store + ' @1',
    '',
    'type Row = { id: string }',
    '',
    'service Health' + (store === 'kv' ? 'Kv' : 'Sql') + ' : http {',
    '  uses store: ' + store,
    '',
    '  effects {',
    '    allow store.find',
    '  }',
    '',
    '  contract {',
    '    public op list() -> { items: list<Row> } {',
    '      route: "GET /v1/rows"',
    '      effects: store.find',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  bind store -> ' + bind,
    '}',
    '',
  ].join(String.fromCharCode(10));
}

const impl = {
  list: [
    'export async function list(input, io) {',
    "  const page = await io.find('Row', {});",
    '  return { result: { items: page.items } };',
    '}',
  ].join(String.fromCharCode(10)),
};

for (const store of ['kv', 'sql'] as const) {
  test(store + ': /healthz names the store it pinged', async () => {
    const svc = await startService(spec(store), { impl });
    try {
      const res = await fetch(svc.base + '/healthz', { signal: AbortSignal.timeout(1000) });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, {
        status: 'ok',
        service: store === 'kv' ? 'HealthKv' : 'HealthSql',
        [store]: 'up',
      });
      assert.equal(Object.prototype.hasOwnProperty.call(body, store === 'kv' ? 'sql' : 'kv'), false, 'the other store is not named');

      // B326: both paths exist, so a POST is a 405 with Allow, not a 404.
      const posted = await fetch(svc.base + '/healthz', { method: 'POST' });
      assert.equal(posted.status, 405, 'a probe is a read; a POST is not answered by it');
      assert.equal(posted.headers.get('allow'), 'GET, HEAD', 'the probe names its methods');
      const scraped = await fetch(svc.base + '/metrics', { method: 'POST' });
      assert.equal(scraped.status, 405, 'a scrape is a read too');
      assert.equal(scraped.headers.get('allow'), 'GET, HEAD');
      const metrics = await fetch(svc.base + '/metrics');
      assert.equal(metrics.status, 200, 'GET /metrics still answers');
    } finally {
      await svc.stop();
    }
  });
}


// A service may declare no store at all (a mail-only notifier, a pure relay).
// The facade still instantiates the kv driver and pings it, so the probe has to
// name that driver: CONFIG.store was null there and the answer read
// {"null":"up"}, which hides which dependency was actually checked.
test('no store: /healthz names the kv driver it still pings', async () => {
  const source = [
    'module healthnone @0.1.0 {}',
    '',
    'type Ack = { ok: boolean }',
    '',
    'service HealthNone : http {',
    '  contract {',
    '    public op ping() -> Ack {',
    '      route: "GET /v1/ping"',
    '      errors: none',
    '      post: result.ok == true',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '}',
    '',
  ].join(String.fromCharCode(10));
  const svc = await startService(source, {
    impl: {
      ping: [
        'export async function ping(input, io) {',
        '  return { result: { ok: true } };',
        '}',
      ].join(String.fromCharCode(10)),
    },
  });
  try {
    const res = await fetch(svc.base + '/healthz', { signal: AbortSignal.timeout(1000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: 'ok', service: 'HealthNone', kv: 'up' });
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'null'), false, 'the probe does not name a null store');
    const ping = await fetch(svc.base + '/v1/ping');
    assert.equal(ping.status, 200);
  } finally {
    await svc.stop();
  }
});
