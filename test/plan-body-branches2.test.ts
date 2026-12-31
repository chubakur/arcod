// Plan-body branches beyond the example flows: effect derivation from pre/post/
// on-error clauses, password verification, once/atomic guards and storage
// envelopes, blob byte parameters, scan parameter filters and return shapes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { planBody } from '../src/plan-body.ts';

function plan(source: string, name?: string) {
  const mod = parse(source, 'main.arc');
  const svc = mod.services[0]!;
  const op = svc.contract.find((item) => item.kind === 'op' && (!name || item.name === name))!;
  assert.ok(op.kind === 'op');
  return planBody(mod, svc, op);
}

test('clauses derive effects, read path verifies a password and guards an actor', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, owner: string, title: string }
error Invalid
error Unauthorized
service S : http {
  uses store: kv
  uses passwords: hash
  uses auth: identity
  contract {
    public op check(id: uuid, password: string) -> Card {
      route: "POST /v1/checks/:id"
      pre: !store.ready(id) && passwords.lookup(id) > 0
      post: store.has(id)
      on error Invalid: store.drop(id)
      errors: Invalid, Unauthorized
    }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes('rec = await io.load(id)'), result.steps.join(' | '));
  assert.ok(result.steps.some((step) => step.includes('await io.verify(password, rec.h)')), result.steps.join(' | '));
  assert.ok(result.steps.includes('return { result: rec.b }'), result.steps.join(' | '));
});

test('once without a stored write uses io.seen and reports the declared error', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, title: string }
error NotFound
error Gone
service S : http {
  uses store: kv
  contract {
    public op read(id: uuid) -> Card {
      route: "GET /v1/read/:id"
      errors: NotFound
    }
  }
  rules {
    invariant read.once: once(read, by: id, else: Gone)
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes("if (!rec) return (await io.seen(id)) ? { error: 'Gone' } : { error: 'NotFound' }"), result.steps.join(' | '));
  assert.ok(result.steps.some((step) => step.startsWith('if (!(await io.takeIf(id, rec)))')), result.steps.join(' | '));
  assert.ok(result.steps.includes('rec = await io.load(id)'), result.steps.join(' | '));
  assert.ok(result.steps.includes('return { result: rec.b }'), result.steps.join(' | '));
});

test('atomic without a once invariant reports Gone for a consumed value', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, title: string }
error Gone
service S : http {
  uses store: kv
  contract {
    public op take(id: uuid) -> Card {
      route: "POST /v1/take/:id"
      errors: Gone
    }
  }
  rules {
    atomic take { get; del }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.some((step) => step.includes("return { error: 'Gone' }")), result.steps.join(' | '));
});

test('scan skips uuid and non-field parameters and filters by a matching field', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, title: string }
service S : http {
  uses store: kv
  contract {
    public op list(id: uuid?, title: string, ghost: string) -> list<Card> {
      route: "GET /v1/cards"
      effects: store.scan
    }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes('if (title) items = items.filter(item => item.b.title === title)'), result.steps.join(' | '));
  assert.ok(!result.steps.join(' ').includes('ghost),'));
  assert.ok(!result.steps.some((step) => step.includes('item.b.id')), result.steps.join(' | '));
  assert.ok(result.steps.includes('return { result: items }'), result.steps.join(' | '));
});

test('blob entity maps the bytes parameter to a matching <name>Id field', () => {
  const source = `module pbb @0.1.0 {}
type File = { id: uuid, contentId: uuid? }
service S : http {
  uses store: kv
  uses blobs: blob
  uses uuid: ids
  contract {
    public op upload(content: bytes) -> File {
      route: "POST /v1/files"
      effects: uuid.new, store.set, blobs.put
    }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes('record = { id: id, contentId: content ? id : null }'), result.steps.join(' | '));
  assert.ok(result.steps.includes('await io.blobPut(id, content)'), result.steps.join(' | '));
});

test('a create with an envelope saves the record with a hashed password', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, owner: string, title: string }
service S : http {
  uses store: kv
  uses passwords: hash
  uses auth: identity
  uses uuid: ids
  contract {
    public op create(title: string, password: string?) -> Card {
      route: "POST /v1/cards"
      effects: auth.actor, uuid.new, store.set, store.takeIf, passwords.hash
    }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes('record = { id: id, owner: actor.id, title: title }'), result.steps.join(' | '));
  assert.ok(result.steps.includes('await io.save(id, { b: record, h: password ? await io.hash(password) : null })'), result.steps.join(' | '));
});

test('an update with an envelope patches rec.b and saves it back', () => {
  const source = `module pbb @0.1.0 {}
type Card = { id: uuid, title: string }
error Gone
service S : http {
  uses store: kv
  contract {
    public op rename(id: uuid, title: string) -> Card {
      route: "PATCH /v1/cards/:id"
      effects: store.get, store.set, store.takeIf
      errors: Gone
    }
  }
}
`;
  const result = plan(source);
  assert.ok(result.steps.includes('rec.b = { ...rec.b, title: title }'), result.steps.join(' | '));
  assert.ok(result.steps.includes('await io.save(id, { b: rec.b, h: rec.h })'), result.steps.join(' | '));
});

test('an inline record return reads body, parameters and envelope fields', () => {
  const source = `module pbb @0.1.0 {}
error Gone
service S : http {
  uses store: kv
  uses blobs: blob
  contract {
    public op doc(id: uuid, title: string) -> { title: string, body: bytes, extra: string } {
      route: "GET /v1/docs/:id"
      effects: store.get, store.takeIf, blobs.get
      errors: Gone
    }
  }
}
`;
  const result = plan(source);
  assert.ok(
    result.steps.includes('return { result: { title: title, body: body, extra: rec.b.extra } }'),
    result.steps.join(' | '),
  );
});

test('scalar and fallback return shapes answer the right values', () => {
  const source = `module pbb @0.1.0 {}
service S : http {
  uses store: kv
  uses blobs: blob
  contract {
    public op make() -> uuid {
      route: "POST /v1/make"
      effects: uuid.new
    }
    public op exists() -> bool {
      route: "GET /v1/exists"
    }
    public op download() -> bytes {
      route: "GET /v1/download"
      effects: blobs.get
    }
    public op label() -> string {
      route: "GET /v1/label"
    }
    public op count() -> int {
      route: "GET /v1/count"
    }
  }
}
`;
  assert.ok(plan(source, 'make').steps.includes('return { result: id }'));
  assert.ok(plan(source, 'exists').steps.includes('return { result: true }'));
  const download = plan(source, 'download').steps.join(' | ');
  assert.ok(download.includes('body = await io.blobGet(id)'), download);
  assert.ok(download.includes('return { result: body }'), download);
  assert.ok(plan(source, 'label').steps.includes('return { result: body || rec }'));
  assert.ok(plan(source, 'count').steps.includes('return { result: ... }'));
});

test('effects referencing an unknown alias do not invent storage steps', () => {
  const source = `module pbb @0.1.0 {}
service S : http {
  uses store: kv
  contract {
    public op ping() -> bool {
      route: "GET /v1/ping"
      effects: ghost.get
    }
  }
}
`;
  const result = plan(source);
  assert.ok(!result.steps.some((step) => step.includes('io.get')), result.steps.join(' | '));
  assert.ok(result.steps.includes('return { result: true }'), result.steps.join(' | '));
});
