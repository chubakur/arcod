// B207 slice 1: a body routes by the request itself — method, path, query and
// headers — not only by declared parameters. An API gateway reads X-Api-Key and
// forwards the path; a job has no request, so request() is null there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { buildExample } from '../src/build.ts';
import { startService } from './harness.ts';

const spec = [
  'module gw @0.1.0 {}',
  'service Gateway : http {',
  '  contract {',
  '    public op look() -> { method: string, path: string, key: string, source: string } {',
      '      route: "POST /v1/look"' ,
  '    }',
  '  }',
  '}',
].join(String.fromCharCode(10));

const body = [
  'export async function look(input, io) {',
  '  const r = request();',
  '  return { result: { method: r.method, path: r.path, key: r.headers["x-api-key"] || "", source: r.query.source || "" } };',
  '}',
].join(String.fromCharCode(10));

test('request() carries method, path, query and headers', async () => {
  const svc = await startService(spec, { impl: { look: body } });
  try {
    const answer = await fetch(svc.base + '/v1/look?source=web', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k-1' },
      body: '{}',
    });
    const seen = await answer.json();
    assert.equal(seen.method, 'POST');
    assert.equal(seen.path, '/v1/look');
    assert.equal(seen.key, 'k-1', 'a header the contract never declared still reaches the body');
    assert.equal(seen.source, 'web', 'the query string is a map on request()');
  } finally {
    await svc.stop();
  }
});

test('only the HTTP entry installs a request, so a job sees null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-request-source-'));
  try {
    const built = await buildExample(parse(spec, 'main.arc'), dir, {});
    const source = await readFile(join(built.dir, 'service', 'index.mjs'), 'utf8');
    assert.match(source, /function request\(\)/, 'the runtime owns the helper');
    assert.match(source, /request: requestSnapshot\(req\)/, 'the server snapshots the request');
    const entries = source.split(String.fromCharCode(10)).filter((line) => line.includes('requestSnapshot(req)'));
    assert.ok(entries.length >= 1, 'the server snapshots the request');
    assert.ok(entries.some((line) => line.includes('requestCtx.run')), 'the served request installs the snapshot');
    assert.equal(source.split('request: requestSnapshot(req)').length - 1, 1, 'no other entry point installs one');
    assert.match(source, /ctx && ctx.request \? ctx.request : null/, 'a context without a request answers null');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check stays quiet about request()', () => {
  const named = check(parse(spec, 'main.arc')).filter((item) => /request/.test(item.message));
  assert.deepEqual(named, [], 'a bare request() is not an undeclared effect');
});
