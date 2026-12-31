// Remaining prompt branches: a multi-field kv payload, a single-field payload,
// an internal op without a route, an effect with no registered signature and
// an effect alias the service did not declare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { buildPrompts } from '../src/prompts.ts';

function promptOf(source: string, op: string, format: 'compact' | 'full'): string {
  const set = buildPrompts(parse(source, 'more.arc'), { format });
  const task = set.tasks.find((item) => item.op === op);
  assert.ok(task, 'prompt for ' + op + ' exists');
  return task.prompt;
}

test('a kv payload with several fields prints the record shape', () => {
  const source = `module more @0.1.0 {}
service S : http {
  uses store: kv
  uses uuid: ids
  contract {
    public op save(title: string, body: string, mark: uuid) -> string {
      route: "POST /v1/save"
      effects: store.set, uuid.new
    }
    public op one(title: string) -> string {
      route: "POST /v1/one"
      effects: store.set
    }
  }
}
`;
  const many = promptOf(source, 'save', 'compact');
  assert.match(many, /record: \{b: \{title: string, body: string\}, h: null\}/);
  const single = promptOf(source, 'one', 'compact');
  assert.match(single, /record: \{b: string, h: null\}/);
});

test('an internal op has no route line and still gets a prompt', () => {
  const source = `module more @0.1.0 {}
service S : http {
  contract {
    internal op hidden(title: string) -> string {
      effects: store.get
    }
  }
}
`;
  const promptText = promptOf(source, 'hidden', 'full');
  assert.match(promptText, /\nroute \n/);
});

test('an effect whose op has no signature and an undeclared alias are still named', () => {
  const source = `module more @0.1.0 {}
service S : http {
  uses store: kv
  effects {
    allow store.bogus, cache.get
  }
  contract {
    public op read(id: string) -> string {
      route: "GET /v1/read/:id"
    }
  }
}
`;
  const full = promptOf(source, 'read', 'full');
  assert.match(full, /io\.bogus\(\.\.\.\) — no signature registered/);
  assert.match(full, /io\.get\(\.\.\.\) — no signature registered/);
});
