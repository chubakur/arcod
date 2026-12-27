// The printer had no direct tests for component screens or the service
// `migrations:` clause: slide-only coverage left those branches unexecuted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSource } from '../src/fmt.ts';

function fmt(source: string): string {
  const once = formatSource(source, 'screen.arc');
  assert.equal(formatSource(once, 'screen.arc'), once, 'formatting is idempotent');
  return once;
}

const screenSource = [
  'module m @0.1.0 {}',
  'ui Board {',
  '  kind: component',
  '  route: "/"',
  '  screen room {',
  '    title: "Room"',
  '    data: Api.state',
  '    every: 3000',
  '    live: "room:{{query.id}}"',
  '    Heading { text: "Hello", level: 1 }',
  '    Card {',
  '      title: "Rm"',
  '      active: true',
  '      count: 3',
  '      owner: Api.owner',
  '      Stack {',
  '        Text { text: "Nested" }',
  '      }',
  '    }',
  '  }',
  '}',
].join('\n');

test('a component screen prints every clause and a component tree', () => {
  const out = fmt(screenSource);
  assert.match(out, /^  screen room \{$/m);
  assert.match(out, /^    title: "Room"$/m);
  assert.match(out, /^    data: Api\.state$/m);
  assert.match(out, /^    every: 3000$/m);
  assert.match(out, /^    live: "room:\{\{query\.id\}\}"$/m);
  assert.match(out, /^    Heading \{ text: "Hello", level: 1 \}$/m);
  assert.match(out, /^    Card \{$/m);
  assert.match(out, /^      active: true$/m);
  assert.match(out, /^      count: 3$/m);
  assert.match(out, /^      owner: Api\.owner$/m);
  assert.match(out, /^      Stack \{$/m);
  assert.match(out, /^        Text \{ text: "Nested" \}$/m);
  assert.match(out, /^      \}$/m);
  assert.match(out, /^    \}$/m);
});

test('an empty component prints as a bare pair of braces', () => {
  const src = [
    'module m @0.1.0 {}',
    'ui Board {',
    '  kind: component',
    '  route: "/"',
    '  screen blank {',
    '    Spacer {}',
    '  }',
    '}',
  ].join('\n');
  assert.match(fmt(src), /^    Spacer \{\}$/m);
});

test('comments inside a screen stay on their clauses and components', () => {
  const src = [
    'module m @0.1.0 {}',
    'ui Board {',
    '  kind: component',
    '  route: "/"',
    '  // first screen',
    '  screen room {',
    '    // the heading',
    '    title: "Room"',
    '    Stack {',
    '      // top bar',
    '      Heading { text: "Hello" }',
    '    }',
    '    // end of room',
    '  }',
    '}',
  ].join('\n');
  const out = fmt(src);
  assert.match(out, /^  \/\/ first screen\n  screen room \{$/m);
  assert.match(out, /^    \/\/ the heading\n    title: "Room"$/m);
  assert.match(out, /^      \/\/ top bar\n      Heading \{ text: "Hello" \}$/m);
  assert.match(out, /^    \/\/ end of room\n  \}$/m);
});

test('a comment inside a component with children stays above its property', () => {
  const src = [
    'module m @0.1.0 {}',
    'ui Board {',
    '  kind: component',
    '  route: "/"',
    '  screen room {',
    '    Card {',
    '      // the card label',
    '      title: "Rm"',
    '      Stack {',
    '        // a child',
    '        Text { text: "Nested" }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const out = fmt(src);
  assert.match(out, /^      \/\/ the card label\n      title: "Rm"$/m);
  assert.match(out, /^        \/\/ a child\n        Text \{ text: "Nested" \}$/m);
});

test('service migrations clause prints with its comment', () => {
  const src = [
    'module m @0.1.0 {}',
    'service S : http {',
    '  // run by the Job before the Deployment',
    '  migrations: manual',
    '  contract {',
    '    public op ping() -> { ok: bool } {',
    '      route: "GET /ping"',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const out = fmt(src);
  assert.match(out, /^  \/\/ run by the Job before the Deployment\n  migrations: manual$/m);
  assert.match(out, /^service S : http \{$/m);
});

test('ui assets and locale clauses print and stay idempotent', () => {
  const src = [
    'module m @0.1.0 {}',
    'ui Web {',
    '  kind: spa',
    '  assets: "frontend"',
    '}',
    'ui Site {',
    '  kind: spa',
    '  locale: "ru"',
    '  locales: "en, ru"',
    '}',
  ].join('\n');
  const out = fmt(src);
  assert.match(out, /^  assets: "frontend"$/m);
  assert.match(out, /^  locale: "ru"$/m);
  assert.match(out, /^  locales: "en, ru"$/m);
});

test('a false boolean component prop prints as false', () => {
  const src = [
    'module m @0.1.0 {}',
    'ui Board {',
    '  kind: component',
    '  route: "/"',
    '  screen room {',
    '    title: "Room"',
    '    Card {',
    '      active: false',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const out = fmt(src);
  assert.match(out, /Card \{ active: false \}/);
});
