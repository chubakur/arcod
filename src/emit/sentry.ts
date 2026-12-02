// Sentry error reporting for the generated Node service.
// The emitted source is spliced by the service template; see src/emit/service.ts.

import type { ModuleNode } from '../ast.ts';
import type { ProviderRegistry } from '../registry.ts';
import { providerFor } from '../providers.ts';

export interface SentrySourceOptions {
  release: string;
}

// The runtime half of the errors capability. It reads the DSN the bind put in
// the environment and posts Sentry envelopes with fetch; nothing is imported.
export function sentrySource(options: SentrySourceOptions): string {
  return '\nconst SENTRY_RELEASE = ' + JSON.stringify(options.release) + ';\n' + BODY + '\n';
}

// Any environment that binds an errors provider means a deployment may set
// SENTRY_DSN for this build; the dialect is per environment, reporting is not.
export function sentryProviderBound(mod: ModuleNode, registry?: ProviderRegistry): boolean {
  return mod.environments.some((env) => env.binds.some((bind) => {
    const spec = registry ? registry.get(bind.provider) : providerFor(bind.provider);
    return Boolean(spec && spec.capability === 'errors');
  }));
}

const BODY = String.raw`// Sentry error reporting for the generated Node service.
//
// The provider half is data: bind errors -> sentry(dsn: "...") puts
// SENTRY_DSN and SENTRY_ENVIRONMENT into the container and provisions nothing.
// This module is the runtime half: a failed request and a process-level
// exception are reported in the Sentry envelope format over plain fetch, so
// the generated service stays dependency-free — the same choice OTLP tracing
// made. The operation body never names a vendor and never calls a reporter.
//
// With no SENTRY_DSN the code is dormant: a build for an environment without
// the bind carries it, and a deployment that adds the bind starts reporting
// without a rebuild. That is also why the emitter includes this source
// whenever any environment binds an errors provider, not only the one whose
// dialect the build happens to speak.

const SENTRY_CLIENT = 'arcod/0.1.0';
const SENTRY_MAX_QUEUE = 50;
const sentryQueue = [];
let sentryActive = null;
let sentryAuthFailed = false;

function sentryDsn() {
  const dsn = String(process.env.SENTRY_DSN || '').trim();
  if (!dsn) return null;
  const match = /^(https?):\/\/(?:([^@/]+)@)?([^/]+)\/(\d+)\/?$/.exec(dsn);
  if (!match) return null;
  const userinfo = String(match[2] || '');
  const colon = userinfo.indexOf(':');
  const key = colon === -1 ? userinfo : userinfo.slice(0, colon);
  if (!key) return null;
  return { scheme: match[1], key: key, host: match[3], project: match[4] };
}

function sentryEventId() {
  const raw = globalThis.crypto && globalThis.crypto.randomUUID
    ? globalThis.crypto.randomUUID()
    : Date.now().toString(16) + Math.random().toString(16).slice(2);
  return raw.replace(/-/g, '').slice(0, 32).padEnd(32, '0');
}

// Sentry wants the oldest frame first; a V8 stack lists the newest first.
// Frames outside node: and the bundle are the ones a reader can act on.
function sentryFrames(stack) {
  const frames = [];
  const lines = String(stack || '').split('\n');
  for (let i = 1; i < lines.length; i++) {
    const match = /^\s*at\s+(?:(.*?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/.exec(lines[i]);
    if (!match) continue;
    frames.push({
      filename: match[2],
      function: match[1] || '<anonymous>',
      lineno: Number(match[3]),
      colno: Number(match[4]),
      in_app: match[2].indexOf('node:') !== 0,
    });
  }
  return frames.reverse();
}

function sentryEvent(err, ctx) {
  const error = err && typeof err === 'object' ? err : null;
  const tags = { service: CONFIG.service, status: String((ctx && ctx.status) || 500) };
  if (ctx && ctx.operation) tags.operation = String(ctx.operation);
  if (ctx && ctx.route) tags.route = String(ctx.route);
  if (ctx && ctx.method) tags.method = String(ctx.method);
  if (ctx && ctx.requestId) tags.request_id = String(ctx.requestId);
  const event = {
    event_id: sentryEventId(),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    logger: 'arcod',
    environment: String(process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development'),
    release: SENTRY_RELEASE,
    tags: tags,
    exception: {
      values: [{
        type: error && error.name ? String(error.name) : 'Error',
        value: error ? String(error.message || error) : String(err),
        mechanism: { type: 'generic', handled: Boolean(ctx && ctx.handled) },
        stacktrace: { frames: error && error.stack ? sentryFrames(error.stack) : [] },
      }],
    },
  };
  if (ctx && ctx.operation) event.transaction = String(ctx.operation);
  if (ctx && (ctx.requestId || ctx.actorId)) {
    event.extra = {};
    if (ctx.requestId) event.extra.request_id = String(ctx.requestId);
    if (ctx.actorId) event.extra.actor_id = String(ctx.actorId);
  }
  // The path, never the query: an id in the URL is the route's business, a
  // token in a query string is not a thing to ship to a third party.
  if (ctx && ctx.path) event.request = { method: String(ctx.method || 'GET'), url: String(ctx.path) };
  return event;
}

async function sentryDrain(timeoutMs) {
  if (typeof fetch !== 'function' || typeof AbortSignal === 'undefined' || !AbortSignal.timeout) return;
  const deadline = Date.now() + (timeoutMs || 3000);
  while (sentryQueue.length > 0) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const item = sentryQueue[0];
    const url = item.config.scheme + '://' + item.config.host + '/api/' + item.config.project + '/envelope/';
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': 'Sentry sentry_version=7, sentry_key=' + item.config.key + ', sentry_client=' + SENTRY_CLIENT,
        },
        body: item.envelope,
        signal: AbortSignal.timeout(Math.max(1, left)),
      });
      sentryQueue.shift();
      // A wrong key will not become right on the next event; stop trying
      // instead of turning every 500 into another refused request.
      if (response.status === 401 || response.status === 403) sentryAuthFailed = true;
    } catch (ignored) {
      // An offline collector must not become a retry storm: drop this event,
      // the next one gets a fresh attempt.
      sentryQueue.shift();
      break;
    }
  }
}

function sentryFlush(timeoutMs) {
  if (sentryActive) return sentryActive;
  if (sentryQueue.length === 0 || sentryAuthFailed) return Promise.resolve();
  sentryActive = sentryDrain(timeoutMs).finally(() => { sentryActive = null; });
  return sentryActive;
}

function sentryCapture(err, ctx) {
  try {
    const config = sentryDsn();
    if (!config) return;
    const event = sentryEvent(err, ctx);
    const payload = JSON.stringify(event);
    // Envelope: a header line, an item header line, then the payload. The
    // length is bytes, not characters — the runtime is UTF-8.
    const envelope = JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() }) + '\n'
      + JSON.stringify({ type: 'event', content_type: 'application/json', length: Buffer.byteLength(payload) }) + '\n'
      + payload + '\n';
    sentryQueue.push({ config: config, envelope: envelope });
    while (sentryQueue.length > SENTRY_MAX_QUEUE) sentryQueue.shift();
    sentryFlush(3000);
  } catch (ignored) {
    // Reporting must never change the answer a request gets.
  }
}

// An uncaught exception under the default Node mode is also how an unhandled
// rejection arrives (--unhandled-rejections=throw). The process still exits
// non-zero, but only after the event had a bounded chance to reach Sentry.
process.on('uncaughtException', (err) => {
  console.error('uncaught exception:', err && err.stack ? err.stack : err);
  sentryCapture(err, { route: 'uncaughtException', handled: false });
  sentryFlush(2000).finally(() => process.exit(1));
});
`;
