import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { parse, ParseError } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';
import { check } from '../src/check.ts';
import { emitWeb } from '../src/emit/web.ts';
import { buildExample } from '../src/build.ts';

const head = 'module demo @0.1.0 {}\n';
const SERVICE = [
  'type Room = { id: string, deck: string, phase: string, participants: list<string> }',
  '',
  'service Api : http {',
  '  contract {',
  '    public op createRoom(deck: string) -> Room {',
  '      route: "POST /v1/rooms"',
  '    }',
  '    public op state(roomId: string) -> Room {',
  '      route: "GET /v1/rooms/:roomId"',
  '    }',
  '    public op vote(roomId: string, card: string) -> Room {',
  '      route: "POST /v1/rooms/:roomId/vote"',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

const SAMPLE = head + SERVICE + [
  'ui Poker {',
  '  kind: spa',
  '  route: "/"',
  '  title: "Planning Poker"',
  '  theme: dark',
  '  locale: "ru"',
  '',
  '  screen home {',
  '    title: "Home"',
  '    Stack {',
  '      Heading { text: "Planning Poker", level: 1 }',
  '      Card {',
  '        title: "New room"',
  '        icon: plus',
  '        Stack {',
  '          Select { name: "deck", label: "Deck", options: "fibonacci=Fibonacci, tshirt=T-shirt" }',
  '          Form { op: Api.createRoom, submit: "Create", icon: "plus" }',
  '        }',
  '      }',
  '    }',
  '  }',
  '',
  '  screen room {',
  '    title: "Room"',
  '    data: Api.state',
  '    every: 3000',
  '    live: "room:{{query.roomId}}"',
  '    Stack {',
  '      Badge { text: "{{phase}}", tone: accent }',
  '      When { if: "phase", equals: "voting"',
  '        Text { text: "Voting in progress" }',
  '      }',
  '      Each { each: "participants", as: "p"',
  '        Row { justify: between',
  '          Text { text: "{{p}}" }',
  '          Icon { name: check }',
  '        }',
  '      }',
  '      Form { op: Api.vote, submit: "Vote"',
  '        Input { name: "roomId", type: hidden, value: "{{id}}" }',
  '        Input { name: "card", label: "Card" }',
  '      }',
  '    }',
  '  }',
  '}',
  '',
  'environment dev {',
  '  deploy docker',
  '}',
  '',
].join('\n');

function parseError(source: string): ParseError {
  try {
    parse(source, 'main.arc');
  } catch (error) {
    assert.ok(error instanceof ParseError, 'expected a ParseError, got ' + String(error));
    return error;
  }
  assert.fail('the spec parsed, but it should not');
}

function diagCodes(source: string): string[] {
  return check(parse(source, 'main.arc')).map((item) => item.code);
}

function screenDiag(source: string): string {
  return check(parse(source, 'main.arc'))
    .filter((item) => item.code === 'A148')
    .map((item) => item.message)
    .join('\n');
}

test('screens and components survive parse and fmt', () => {
  const out = formatSource(SAMPLE, 'main.arc');
  assert.equal(formatSource(out, 'main.arc'), out, 'stable on a second pass');
  assert.match(out, /^  screen home \{$/m);
  assert.match(out, /^\s+Heading \{ text: "Planning Poker", level: 1 \}$/m);
  assert.match(out, /^\s+data: Api\.state$/m);
  assert.match(out, /^\s+Form \{$/m);
  assert.match(out, /^\s+op: Api\.vote$/m);
  assert.match(out, /^\s+Input \{ name: "card", label: "Card" \}$/m);
});

test('parse errors name the bad screen property and a repeated component property', () => {
  const unknown = parseError(head + 'ui W {\n  screen home {\n    focus: "x"\n  }\n}\n');
  assert.match(unknown.message, /unknown screen property "focus"/);
  assert.match(unknown.message, /expected title, data, every, live or a component block/);
  assert.equal(unknown.loc.line, 4);

  const repeated = parseError(head + 'ui W {\n  screen home {\n    Heading { text: "a", text: "b" }\n  }\n}\n');
  assert.match(repeated.message, /component Heading repeats property "text"/);

  const badEvery = parseError(head + 'ui W {\n  screen home {\n    every: soon\n    Heading { text: "a" }\n  }\n}\n');
  assert.match(badEvery.message, /screen every requires milliseconds as a number/);
});

test('check accepts a clean screen page', () => {
  const diags = check(parse(SAMPLE, 'main.arc'));
  const owned = diags.filter((item) => item.code === 'A148' || item.code === 'A018' || item.code === 'A147');
  assert.deepEqual(owned, []);
  assert.equal(diags.filter((item) => item.code === 'A042').length, 0);
});

test('A148 refuses an unknown component, unknown property and missing required property', () => {
  assert.match(screenDiag(SAMPLE.replace('Heading { text: "Planning Poker", level: 1 }', 'Heding { text: "Planning Poker" }')),
    /unknown component Heding; expected one of/);
  assert.match(screenDiag(SAMPLE.replace('text: "Planning Poker", level: 1', 'text: "Planning Poker", loud: true')),
    /component Heading has no property "loud"/);
  assert.match(screenDiag(SAMPLE.replace('Heading { text: "Planning Poker", level: 1 }', 'Heading { level: 1 }')),
    /component Heading requires property "text"/);
});

test('A148 validates types, enums, icons and nested children', () => {
  assert.match(screenDiag(SAMPLE.replace('level: 1', 'level: "1"')), /Heading\.level requires a number/);
  assert.match(screenDiag(SAMPLE.replace('Heading { text: "Planning Poker", level: 1 }', 'Heading { text: 5 }')),
    /Heading\.text requires a quoted string/);
  assert.match(screenDiag(SAMPLE.replace('tone: accent', 'tone: loud')), /Badge\.tone must be one of/);
  assert.match(screenDiag(SAMPLE.replace('Icon { name: check }', 'Icon { name: nope }')), /unknown icon "nope"/);
  assert.match(screenDiag(SAMPLE.replace('Select { name: "deck", label: "Deck", options: "fibonacci=Fibonacci, tshirt=T-shirt" }',
    'Select { name: "deck", label: "Deck", options: "fibonacci=Fibonacci,,tshirt=T-shirt" }')),
    /Select\.options has an empty entry/);
  assert.match(screenDiag(SAMPLE.replace('Form { op: Api.createRoom, submit: "Create", icon: "plus" }',
    'Form { op: Api.createRoom, submit: "Create"\n          Card { title: "nested" }\n        }')),
    /Form accepts only input components/);
  assert.match(screenDiag(SAMPLE.replace('Icon { name: check }', 'Icon { name: check }\n          Divider { gap: "sm" }')),
    /component Divider has no property "gap"|component Divider takes no nested components/);
});

test('A148 checks numeric ranges, boolean props, op refs and Each.as', () => {
  assert.match(screenDiag(SAMPLE.replace('level: 1', 'level: 9')),
    /Heading\.level must be a whole number from 1 to 6/);
  assert.match(screenDiag(SAMPLE.replace('Heading { text: "Planning Poker", level: 1 }',
    'Grid { cols: 0\n        Text { text: "x" }\n      }')),
    /Grid\.cols must be a whole number from 1 to 6/);
  assert.match(screenDiag(SAMPLE.replace('Input { name: "card", label: "Card" }',
    'Input { name: "card", label: "Card", required: "yes" }')),
    /Input\.required requires true or false/);
  assert.match(screenDiag(SAMPLE.replace('Form { op: Api.vote, submit: "Vote"',
    'Form { op: "Api.vote", submit: "Vote"')),
    /Form\.op requires an operation reference like Service\.op/);
  assert.match(screenDiag(SAMPLE.replace('as: "p"', 'as: "a b"')),
    /Each\.as must be a plain identifier/);
  assert.match(screenDiag(SAMPLE.replace('  screen home {', '  slide "One" {\n    body: "x"\n  }\n\n  screen home {')),
    /screens cannot be combined with slides/);
});

test('A148 checks screen clauses and structure', () => {
  assert.match(screenDiag(SAMPLE.replace('layout: forms', 'layout: forms').replace('  theme: dark', '  layout: chat\n  theme: dark')),
    /screens build their own page; layout: chat is not used/);
  assert.match(screenDiag(SAMPLE.replace('  every: 3000', '  every: 100')), /screen every must be at least 250 milliseconds/);
  assert.match(screenDiag(SAMPLE.replace('  data: Api.state', '  data: Api.createRoom')), /screen data must be a GET operation/);
  assert.match(screenDiag(SAMPLE.replace('  screen room {', '  screen home {\n    title: "Again"\n    Stack { Text { text: "x" } }\n  }\n\n  screen room {')),
    /duplicate screen name home/);
  const empty = check(parse(head + 'ui W {\n  screen empty {\n  }\n}\n', 'main.arc'))
    .filter((item) => item.code === 'A148').map((item) => item.message).join('\n');
  assert.match(empty, /screen empty has no components/);
  assert.match(screenDiag(SAMPLE.replace('  locale: "ru"', '  locale: "ru"\n  locales: "en, ru"')),
    /locales is only read by the generated form page/);
  assert.match(screenDiag(SAMPLE.replace('  locale: "ru"', '  locale: "ru"\n  render: ssr')),
    /render: ssr is not supported/);
});

test('A147 forbids screens beside assets, and A018 names missing operations', () => {
  const withAssets = SAMPLE.replace('  theme: dark\n  locale: "ru"', '  assets: "web"');
  assert.ok(diagCodes(withAssets).includes('A147'), 'assets + screens is A147');

  const nonexistent = SAMPLE.replace('Form { op: Api.createRoom', 'Form { op: Api.nope');
  const code018 = check(parse(nonexistent, 'main.arc')).filter((item) => item.code === 'A018');
  assert.ok(code018.some((item) => /nonexistent operation Api\.nope/.test(item.message)));

  const privateOp = SAMPLE.replace('    public op vote(roomId: string, card: string) -> Room {', '    op vote(roomId: string, card: string) -> Room {');
  assert.match(screenDiag(privateOp), /operation Api\.vote is not public/);
});

test('emitWeb renders a self-contained component page with no markers left', () => {
  const html = emitWeb(parse(SAMPLE, 'main.arc'), { maxBytes: 65536 });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="ru" data-theme="dark">/);
  assert.match(html, /<title>Planning Poker<\/title>/);
  assert.deepEqual([...new Set(html.match(/__[A-Z][A-Z0-9_]*__/g) ?? [])], []);
  assert.match(html, /"name":"home"/);
  assert.match(html, /"name":"room"/);
  assert.match(html, /"Api\.vote":\{"name":"vote","method":"POST","path":"\/v1\/rooms\/:roomId\/vote"/);
  assert.match(html, /"plus"/);
  assert.match(html, /M12 5v14/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0]!));
});

test('emitWeb keeps marker-like author labels literal and escapes the title', () => {
  const source = SAMPLE.replace('text: "Planning Poker", level: 1', 'text: "__OPS__ <b>", level: 1')
    .replace('title: "Planning Poker"', 'title: "A <b> title"');
  const html = emitWeb(parse(source, 'main.arc'), { maxBytes: 65536 });
  assert.ok(html.includes('__OPS__'), 'label stays literal and is not replaced with the ops map');
  assert.match(html, /<title>A &lt;b&gt; title<\/title>/);
  assert.match(html, /<div class="arc-brand">A &lt;b&gt; title<\/div>/);
});

test('build writes the component page as web/index.html', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arcod-components-'));
  try {
    await writeFile(join(root, 'main.arc'), SAMPLE);
    const result = await buildExample(parse(SAMPLE, 'main.arc'), root);
    const html = await readFile(join(result.dir, 'web', 'index.html'), 'utf8');
    assert.match(html, /"name":"room"/);
    assert.deepEqual([...new Set(html.match(/__[A-Z][A-Z0-9_]*__/g) ?? [])], []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
