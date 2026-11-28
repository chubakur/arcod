// B100.1: a service that names more than one sql store binds each entity to
// one alias explicitly — `rules { store Task -> archive }`. The rule is parsed,
// formatted and validated now; A110 keeps the two-store build refused until the
// generated service opens one client per alias (B100.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';
import { formatSource } from '../src/fmt.ts';

const HEAD = `module multi @0.1.0 {}

use capability arcod.std.sql @1

type Doc = { id: string, body: string }
type Log = { id: string, line: string }
`;

const OP = `
  contract {
    public op read(id: string) -> Doc {
      route: "GET /v1/docs/:id"
      effects: main.find
    }
  }
`;

function withService(rules: string): string {
  return HEAD + `
service Archive : http {
  uses main: sql
  uses archive: sql

  effects {
    allow main.find, archive.find
  }

  rules {
` + rules + `
  }
` + OP + `}

environment dev {
  bind main -> mysql
  bind archive -> mysql
}
`;
}

function diagsOf(source: string) {
  return check(parse(source, 'main.arc'));
}

test('store rule parses and formats as one line, both names kept', () => {
  const mod = parse(withService('    store Doc -> main\n    store Log -> archive'), 'main.arc');
  const svc = mod.services[0]!;
  const rules = svc.rules.filter((rule) => rule.kind === 'store');
  assert.deepEqual(rules.map((rule) => (rule as { entity: string; alias: string }).entity), ['Doc', 'Log']);
  assert.deepEqual(rules.map((rule) => (rule as { alias: string }).alias), ['main', 'archive']);
  const printed = formatSource(withService('    store Doc -> main\n    store Log -> archive'), 'main.arc');
  assert.match(printed, /^ {4}store Doc -> main$/m);
  assert.match(printed, /^ {4}store Log -> archive$/m);
  // The formatted text parses back to the same bindings.
  const again = parse(printed, 'main.arc').services[0]!;
  assert.equal(again.rules.filter((rule) => rule.kind === 'store').length, 2);
});

test('A111: store rule names an unknown record type', () => {
  const found = diagsOf(withService('    store Missing -> main')).filter((item) => item.code === 'A111');
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? '', /Missing/);
  assert.match(found[0]?.hint ?? '', /type Task/);
});

test('A112: store rule names an alias that is not a sql store here', () => {
  const source = withService('    store Doc -> main\n    store Log -> cold');
  const found = diagsOf(source).filter((item) => item.code === 'A112');
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? '', /cold/);
  assert.match(found[0]?.message ?? '', /main, archive/);
});

test('A113: one entity in two bases is refused', () => {
  const source = withService('    store Doc -> main\n    store Doc -> archive');
  const found = diagsOf(source).filter((item) => item.code === 'A113');
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? '', /main and to archive/);
});

test('A110: two stores stay refused and the message names the bindings', () => {
  const source = withService('    store Doc -> main\n    store Log -> archive');
  const found = diagsOf(source).filter((item) => item.code === 'A110');
  assert.equal(found.length, 1);
  assert.match(found[0]?.message ?? '', /Doc -> main/);
  assert.match(found[0]?.message ?? '', /Log -> archive/);
  assert.match(found[0]?.hint ?? '', /B100/);
});

test('one sql store with a store rule keeps its meaning', () => {
  const source = `module single @0.1.0 {}

use capability arcod.std.sql @1

type Doc = { id: string, body: string }

service Docs : http {
  uses main: sql

  effects {
    allow main.find
  }

  rules {
    store Doc -> main
  }
` + OP + `}

environment dev {
  bind main -> mysql
}
`;
  const codes = diagsOf(source).map((item) => item.code);
  assert.equal(codes.includes('A110'), false, JSON.stringify(codes));
  assert.equal(codes.includes('A111'), false, JSON.stringify(codes));
  assert.equal(codes.includes('A112'), false, JSON.stringify(codes));
});
