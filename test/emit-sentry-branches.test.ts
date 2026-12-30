// The Sentry runtime test drives a real build, which reaches sentryProviderBound
// through the default provider table. These cases pin the branch where a
// registry is passed in and the provider spec is missing or answers a
// different capability, plus the release string's JSON encoding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { builtinRegistry } from '../src/registry.ts';
import { sentryProviderBound, sentrySource } from '../src/emit/sentry.ts';

function spec(bind: string): string {
  return [
    'module sentryprobe @0.1.0 {}',
    '',
    'service Api : http {',
    '  contract {',
    '    public op boom() -> string {',
    '      route: "GET /v1/boom"',
    '    }',
    '  }',
    '}',
    '',
    'environment dev {',
    '  ' + bind,
    '}',
    '',
  ].join('\n');
}

test('sentrySource embeds the release as a JSON string literal', () => {
  const source = sentrySource({ release: 'probe@1.0.0"quoted' });
  assert.ok(source.startsWith('\nconst SENTRY_RELEASE = '));
  assert.ok(source.includes('const SENTRY_RELEASE = "probe@1.0.0\\"quoted";'));
  assert.ok(source.includes('uncaughtException'), 'the runtime body is carried');
});

test('sentryProviderBound finds an errors provider through a given registry', () => {
  const mod = parse(spec('bind errors -> sentry(dsn: "http://public@127.0.0.1:1/42")'), 'main.arc');
  const registry = builtinRegistry();
  assert.equal(sentryProviderBound(mod, registry), true);
  assert.equal(sentryProviderBound(mod), true, 'the default provider table agrees');
});

test('sentryProviderBound is false when the provider answers another capability or is unknown', () => {
  const other = parse(spec('bind store -> redis(host: "kv")'), 'main.arc');
  assert.equal(sentryProviderBound(other, builtinRegistry()), false);
  const unknown = parse(spec('bind errors -> nosuch()'), 'main.arc');
  assert.equal(sentryProviderBound(unknown, builtinRegistry()), false);
  assert.equal(sentryProviderBound(unknown), false);
});
