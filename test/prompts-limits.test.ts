// Bounds comments in the compact prompt: an optional type is resolved to its
// inner type, a min-only bound prints as >=N, and an alias carries the bounds
// of its declaration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { buildPrompts } from '../src/prompts.ts';

function inputLine(source: string): string {
  const set = buildPrompts(parse(source, 'limits.arc'), { format: 'compact' });
  const task = set.tasks.find((item) => item.op === 'bounded');
  assert.ok(task, 'the operation has a compact prompt');
  const line = task.prompt.split('\n').find((text) => text.startsWith('in: '));
  assert.ok(line, 'the prompt has an in: line');
  return line;
}

test('an optional bounded string keeps its limit in the compact prompt', () => {
  const source = `module lim @0.1.0 {}
service S : http {
  contract {
    public op bounded(tag: string(max: 5)?) -> string { route: "POST /v1/b" }
  }
}
`;
  assert.equal(inputLine(source), 'in: { tag: string | null /* 5 chars */ }');
});

test('a min-only bound prints as >=N', () => {
  const source = `module lim @0.1.0 {}
service S : http {
  contract {
    public op bounded(name: string(min: 3)) -> string { route: "POST /v1/b" }
  }
}
`;
  assert.equal(inputLine(source), 'in: { name: string /* >=3 chars */ }');
});

test('an alias resolves to the bounds of its declaration', () => {
  const source = `module lim @0.1.0 {}
type Slug = string(min: 2, max: 7)
service S : http {
  contract {
    public op bounded(slug: Slug) -> string { route: "POST /v1/b" }
  }
}
`;
  assert.equal(inputLine(source), 'in: { slug: string /* 2..7 chars */ }');
});

test('a bounded alias with a min-only use site prints the tighter bound', () => {
  const source = `module lim @0.1.0 {}
type Slug = string(max: 9)
service S : http {
  contract {
    public op bounded(slug: Slug(min: 4)) -> string { route: "POST /v1/b" }
  }
}
`;
  assert.equal(inputLine(source), 'in: { slug: string /* 4..9 chars */ }');
});
