// The page's operation table is explicit: a chat or presentation page names
// the operations it calls, and emitWeb refuses a missing or foreign reference
// instead of shipping a page with a hole. ssrFirstScreenOp skips ops that can
// never fill the first screen (private, path-bound, not named by the ui).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitWeb, ssrFirstScreenOp } from '../src/emit/web.ts';

function spec(uiBody: string, ops = ''): string {
  return [
    'module chat @0.1.0 {}',
    '',
    'service Chat : http {',
    '  contract {',
    '    public op start() -> string {',
    '      route: "POST /v1/start"',
    '    }',
    '    public op send(id: string, text: string) -> string {',
    '      route: "POST /v1/send/:id"',
    '    }',
    '    public op history(id: string) -> string {',
    '      route: "GET /v1/history/:id"',
    '    }',
    ops,
    '    public op ping(id: string) -> string {',
    '      route: "POST /v1/ping/:id"',
    '    }',
    '  }',
    '}',
    '',
    'ui Web {',
    '  kind: spa',
    '  route: "/"',
    '  title: "Chat"',
    uiBody,
    '}',
    '',
    'environment dev {',
    '  deploy docker',
    '}',
    '',
  ].join('\n');
}

const CHAT = [
  '  layout: chat',
  '  start: Chat.start',
  '  history: Chat.history',
  '  send: Chat.send',
  '  uses Chat.start, Chat.send, Chat.history',
].join('\n');

test('a chat page names its message parameter', () => {
  const html = emitWeb(parse(spec(CHAT), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /"textParam":"text"/);
});

test('a chat page whose history names a foreign service is refused', () => {
  const source = spec(CHAT.replace('history: Chat.history', 'history: Other.history'));
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /chat needs history and send operations/);
});

test('a chat page whose send names an unknown or private operation is refused', () => {
  const unknown = spec(CHAT.replace('send: Chat.send', 'send: Chat.nope'));
  assert.throws(() => emitWeb(parse(unknown, 'main.arc'), { maxBytes: 65536 }), /chat needs history and send operations/);

  const priv = spec(
    CHAT.replace('send: Chat.send', 'send: Chat.hidden'),
    '    op hidden(text: string) -> string {\n      route: "POST /v1/hidden"\n    }',
  );
  assert.throws(() => emitWeb(parse(priv, 'main.arc'), { maxBytes: 65536 }), /chat needs history and send operations/);
});

test('a chat send operation with only path parameters has no message field', () => {
  const source = spec(CHAT.replace('send: Chat.send', 'send: Chat.ping'));
  assert.throws(() => emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 }), /send operation has no message parameter/);
});

test('a presentation page names every operation it needs', () => {
  const slides = '  slide "One" {\n    body: "b"\n  }';
  const full = [
    '  layout: presentation',
    '  start: Chat.start',
    '  join: Chat.start',
    '  state: Chat.start',
    '  advance: Chat.start',
    slides,
  ].join('\n');
  const html = emitWeb(parse(spec(full), 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /"advance":\{"name":"start"/);

  const noJoin = spec(full.replace('  join: Chat.start\n', ''));
  assert.throws(() => emitWeb(parse(noJoin, 'main.arc'), { maxBytes: 65536 }), /presentation needs a join operation/);

  const foreign = spec(full.replace('advance: Chat.start', 'advance: Other.start'));
  assert.throws(() => emitWeb(parse(foreign, 'main.arc'), { maxBytes: 65536 }), /presentation needs a advance operation/);
});

test('ssrFirstScreenOp: no ui or no service is null, not a guess', () => {
  const noUi = 'module m @0.1.0 {}\n\nservice Api : http {\n  contract {\n    public op list() -> string {\n      route: "GET /v1/x"\n    }\n  }\n}\n';
  assert.equal(ssrFirstScreenOp(parse(noUi, 'main.arc')), null);
  const noSvc = 'module m @0.1.0 {}\n\nui Web {\n  kind: spa\n  route: "/"\n  title: "T"\n}\n';
  assert.equal(ssrFirstScreenOp(parse(noSvc, 'main.arc')), null);
});

test('ssrFirstScreenOp skips private, path-bound and unlisted GET operations', () => {
  const ops = [
    '    op hidden() -> string {',
    '      route: "GET /v1/hidden"',
    '    }',
    '    public op byId(id: string) -> string {',
    '      route: "GET /v1/items/:id"',
    '    }',
    '    public op write() -> string {',
    '      route: "POST /v1/items"',
    '    }',
    '    public op extra() -> string {',
    '      route: "GET /v1/extra"',
    '    }',
    '    public op other() -> string {',
    '      route: "GET /v1/other"',
    '    }',
  ].join('\n');
  const mod = parse(spec([
    '  layout: forms',
    '  uses Chat.start, Chat.other',
  ].join('\n'), ops), 'main.arc');
  // start is a POST, hidden private, byId path-bound, extra not named by the
  // ui: the first screen is the listed GET other.
  assert.equal(ssrFirstScreenOp(mod), 'other');
});

test('ssrFirstScreenOp: only an unlisted GET list op, or none at all, is null-safe', () => {
  const ops = [
    '    public op other() -> string {',
    '      route: "GET /v1/other"',
    '    }',
  ].join('\n');
  const none = parse(spec(['  uses Chat.other'].join('\n').replace('Chat.other', 'Chat.start'), [
    '    public op pathOnly(id: string) -> string {',
    '      route: "GET /v1/items/:id"',
    '    }',
  ].join('\n')), 'main.arc');
  assert.equal(ssrFirstScreenOp(none), null);
});
