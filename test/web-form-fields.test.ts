import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { emitWeb } from '../src/emit/web.ts';

// The generated page reads its fields from the contract. A record parameter
// has no input control, so it becomes a JSON field; a bytes limit arrives as a
// max in characters, which means the kb/mb/gb units are converted, not copied.

const source = `module fields @0.1.0 {}

type Filter = { q: string, limit: int }

enum Plan { free, pro, team }

service S : http {
  contract {
    public op search(filter: Filter, plan: Plan, coupon: Plan?, body: bytes(max: 2kb), small: string(max: 12)) -> string {
      route: "POST /v1/search"
    }
    public op upload(a: bytes(max: 1mb), b: bytes(max: 1gb), mail: email, n: int(min: 2, max: 7)) -> string {
      route: "POST /v1/upload"
    }
  }
}

ui Web {
  kind: spa
  route: "/"
  title: "Fields"
  uses S.search, S.upload
}

environment dev {
  deploy docker
}
`;

function fields(html: string, name: string): { kind: string; where: string; optional: boolean; max: number | null; min?: number | null; options?: string[]; format?: string | null } {
  const match = html.match(new RegExp('\\{"name":"' + name + '"[^}]*\\}'));
  assert.ok(match, 'field ' + name + ' exists');
  return JSON.parse(match![0]);
}

test('a record parameter of a form becomes a JSON field', () => {
  const html = emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 });
  const field = fields(html, 'filter');
  assert.equal(field.kind, 'json');
  assert.equal(field.where, 'body');
});

test('a textarea field carries the limit the API enforces', () => {
  const html = emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 });
  const body = html.match(/function fieldControl\(p\) \{[\s\S]*?\n\}/);
  assert.ok(body, 'the page ships fieldControl');
  // Run the emitted control builder against a minimal document: the form is
  // plain DOM, so the check needs no browser.
  const build = new Function('document', body![0] + '; return fieldControl;') as (doc: unknown) => (p: unknown) => Record<string, unknown>;
  const doc = {
    createElement: (tag: string) => ({
      tag,
      setAttribute(name: string, value: string) {
        (this as Record<string, unknown>)[name] = value;
      },
    }),
  };
  const textarea = build(doc)({ name: 'body', kind: 'textarea', max: 2048, optional: false });
  assert.equal(textarea.tag, 'textarea');
  assert.equal(textarea.maxLength, 2048, '2kb is a character ceiling on the textarea too');
  const plain = build(doc)({ name: 'small', kind: 'text', max: 12, optional: false });
  assert.equal(plain.maxLength, 12);
});

test('a bytes limit is converted from its unit before it reaches maxlength', () => {
  const html = emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 });
  assert.equal(fields(html, 'body').max, 2048);
  assert.equal(fields(html, 'body').kind, 'textarea', '2kb is over the default input threshold');
  assert.equal(fields(html, 'small').max, 12);
  assert.equal(fields(html, 'small').kind, 'text');
  assert.equal(fields(html, 'a').max, 1024 * 1024);
  assert.equal(fields(html, 'b').max, 1024 * 1024 * 1024);
});

// An enum is a closed set in the contract: the service answers 400 "must be one
// of ..." for anything else, so the form offers the values instead of a text
// field. The same resolver feeds OpenAPI, so the list cannot drift.
test('a declared enum becomes a dropdown of the accepted values', () => {
  const html = emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 });
  const plan = fields(html, 'plan');
  assert.equal(plan.kind, 'select');
  assert.deepEqual(plan.options, ['free', 'pro', 'team']);
  const coupon = fields(html, 'coupon');
  assert.equal(coupon.kind, 'select', 'an optional enum is still a closed set');
  assert.equal(coupon.optional, true);
  assert.deepEqual(coupon.options, ['free', 'pro', 'team']);
  assert.equal(fields(html, 'small').kind, 'text', 'a plain string stays a text field');
});

type FakeEl = { tag: string; children: FakeEl[]; [key: string]: unknown; setAttribute(name: string, value: string): void; appendChild(child: FakeEl): void };

function fakeDoc() {
  return {
    createElement: (tag: string): FakeEl => ({
      tag,
      children: [],
      setAttribute(name: string, value: string) {
        this[name] = value;
      },
      appendChild(child: FakeEl) {
        this.children.push(child);
      },
    }),
  };
}

// The page is plain DOM, so the emitted control builder runs against a minimal
// document instead of a browser.
function controlBuilder(html: string): (p: Record<string, unknown>) => FakeEl {
  const body = html.match(/function fieldControl\(p\) \{[\s\S]*?\n\}/);
  assert.ok(body, 'the page ships fieldControl');
  const build = new Function('document', body![0] + '; return fieldControl;') as (doc: unknown) => (p: Record<string, unknown>) => FakeEl;
  return (p) => build(fakeDoc())(p);
}

test('the dropdown keeps an empty choice only when the parameter is optional', () => {
  const control = controlBuilder(emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 }));
  const required = control({ name: 'plan', kind: 'select', options: ['free', 'pro', 'team'], optional: false });
  assert.equal(required.tag, 'select');
  assert.deepEqual(required.children.map((child) => child.value), ['free', 'pro', 'team']);
  const optional = control({ name: 'coupon', kind: 'select', options: ['free'], optional: true });
  assert.deepEqual(optional.children.map((child) => child.value), ['', 'free']);
  assert.equal(optional['aria-required'], undefined, 'an optional field is not marked required');
});

test('an email parameter is an email field and a bounded int carries its bounds', () => {
  const html = emitWeb(parse(source, 'fields.arc'), { maxBytes: 65536 });
  assert.equal(fields(html, 'mail').format, 'email');
  assert.equal(fields(html, 'n').min, 2);
  assert.equal(fields(html, 'n').max, 7);
  const control = controlBuilder(html);
  const mail = control({ name: 'mail', kind: 'text', format: 'email' });
  assert.equal(mail.type, 'email', 'the browser checks the format the API enforces');
  const bounded = control({ name: 'n', kind: 'number', min: 2, max: 7 });
  assert.equal(bounded.type, 'number');
  assert.equal(bounded.min, '2');
  assert.equal(bounded.max, '7');
  const unbounded = control({ name: 'limit', kind: 'number', min: null, max: null });
  assert.equal(unbounded.min, undefined, 'no invented bound when the contract has none');
});

test('a byte limit in bare bytes stays a plain text field with that max', () => {
  const bare = `module bare @0.1.0 {}

service S : http {
  contract {
    public op one(exact: bytes(max: 5b), short: bytes(max: 2kb)) -> string { route: "POST /v1/one" }
  }
}
ui Web { kind: spa route: "/" title: "Bare" uses S.one }
environment dev { deploy docker }
`;
  const html = emitWeb(parse(bare, 'bare.arc'), { maxBytes: 65536 });
  const exact = fields(html, 'exact');
  assert.equal(exact.kind, 'text');
  assert.equal(exact.max, 5, 'a bare byte unit is not scaled');
  const short = fields(html, 'short');
  assert.equal(short.kind, 'textarea', 'over 512 bytes gets a textarea');
  assert.equal(short.max, 2048);
});

// The helpers also see partial ASTs (older caches, tooling that patches a
// tree by hand): a max that is not an expression, a duration without a unit
// and an empty route clause all keep their safe defaults instead of throwing.
test('ui-ops keeps defaults for a malformed bound and an empty route clause', async () => {
  const { uiParam, routeOfOp } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
service S : http {
  contract { public op save(blob: bytes(max: 2kb)) -> string { route: "POST /v1/save" } }
}
environment dev { deploy docker }
`, 'm.arc');
  const op = mod.services[0]!.contract[0]!;
  assert.equal(op.kind, 'op');
  const type = op.params[0]!.type;
  assert.equal(type.kind, 'named');
  if (type.kind !== 'named') return;
  const arg = type.args.find((item) => item.name === 'max')!;
  (arg as { value: unknown }).value = 7;
  assert.equal(uiParam(mod, op.params[0]!, 'body').max, null, 'a bare number is not an expression');
  (arg as { value: unknown }).value = { kind: 'duration', value: 10 };
  assert.equal(uiParam(mod, op.params[0]!, 'body').max, 10, 'a unitless duration keeps its count');
  const empty = { name: '', clauses: [{ kind: 'route', value: '' }] } as unknown as Parameters<typeof routeOfOp>[0];
  assert.deepEqual(routeOfOp(empty), { method: 'GET', path: '/' });
});

test('a non-literal bound leaves the form field without a max instead of guessing', async () => {
  const { uiParam } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
service S : http {
  contract { public op one(limit: string(max: Bound)) -> string { route: "POST /v1/one" } }
}
environment dev { deploy docker }
`, 'm.arc');
  const op = mod.services[0]!.contract[0]!;
  assert.equal(op.kind, 'op');
  const param = uiParam(mod, op.params[0]!, 'body');
  assert.equal(param.kind, 'text');
  assert.equal(param.max, null);
});

// A geometry has no HTML input type and is not a format the browser knows:
// the form keeps it a text field so the server can answer 400 for non-WKT
// text. A bool is a checkbox candidate rather than a text box.
test('geometry stays a text field without a format and bool is its own kind', async () => {
  const { uiParam, describeOp, routeOfOp } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
service S : http {
  contract {
    public op track(shape: geometry, flag: bool) -> string { route: "POST /v1/track" }
    public op ping() { route: "GET /v1/ping" }
    internal op hidden(x: string) -> string { }
  }
}
environment dev { deploy docker }
`, 'm.arc');
  const ops = mod.services[0]!.contract;
  const track = ops[0]!;
  const ping = ops[1]!;
  const hidden = ops[2]!;
  assert.equal(track.kind, 'op');
  const shape = uiParam(mod, track.params[0]!, 'body');
  assert.equal(shape.kind, 'text');
  assert.equal(shape.format, null, 'geometry is not an input format');
  assert.equal(uiParam(mod, track.params[1]!, 'body').kind, 'bool');
  // An operation without a declared return is void to the page.
  assert.equal(describeOp(mod, ping).returns, 'void');
  // An internal op has no route clause; the fallback never becomes a page
  // route because describeOp is called only for published operations.
  assert.deepEqual(routeOfOp(hidden), { method: 'HIDDEN', path: '/' });
});

// A list, map or json parameter has no single input control either: the page
// ships a JSON field, and the server parses it. The alias-cycle guard keeps a
// recursive type from expanding forever while the form is built.
test('list, map, json and a recursive alias become JSON or text without looping', async () => {
  const { uiParam, describeOp } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
type Loop = Loop
service S : http {
  contract {
    public op put(tags: list<string>, attrs: map<string, int>, raw: json, loop: Loop) -> string { route: "POST /v1/put" }
    public op head(x: string) -> string { route: "HEAD /v1/head" }
  }
}
environment dev { deploy docker }
`, 'm.arc');
  const ops = mod.services[0]!.contract;
  const put = ops[0]!;
  const head = ops[1]!;
  assert.equal(put.kind, 'op');
  assert.equal(head.kind, 'op');
  assert.equal(uiParam(mod, put.params[0]!, 'body').kind, 'json');
  assert.equal(uiParam(mod, put.params[1]!, 'body').kind, 'json');
  assert.equal(uiParam(mod, put.params[2]!, 'body').kind, 'json');
  assert.equal(uiParam(mod, put.params[3]!, 'body').kind, 'text', 'a recursive alias stays text instead of looping');
  // HEAD is body-less like GET: its parameters travel in the query string.
  assert.equal(describeOp(mod, head).params[0]!.where, 'query');
});

// A type alias carries the limit to the use site: Note = bytes(max: 2kb)
// still renders a textarea with 2048. An alias that points nowhere has no
// bound and no kind of its own, so the page keeps the plain text default.
test('an alias to bytes keeps its limit and an unknown alias stays text', async () => {
  const { uiParam } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
type Note = bytes(max: 2kb)
type Unknown = Missing
service S : http {
  contract { public op save(note: Note, other: Unknown) -> string { route: "POST /v1/save" } }
}
environment dev { deploy docker }
`, 'm.arc');
  const op = mod.services[0]!.contract[0]!;
  assert.equal(op.kind, 'op');
  const note = uiParam(mod, op.params[0]!, 'body');
  assert.equal(note.kind, 'textarea');
  assert.equal(note.max, 2048);
  const other = uiParam(mod, op.params[1]!, 'body');
  assert.equal(other.kind, 'text');
  assert.equal(other.max, null);
});

// A route parameter belongs in the path, not in a form field: the page builds
// the URL from it. The rest of the parameters follow the method — query for
// GET, body for a write.
test('a path parameter stays in the path while the rest follow the method', async () => {
  const { describeOp } = await import('../src/emit/ui-ops.ts');
  const mod = parse(`module m @0.1.0 {}
service S : http {
  contract {
    public op get(id: uuid, verbose: bool) -> string { route: "GET /v1/items/:id" }
    public op update(id: uuid, note: string) -> string { route: "PATCH /v1/items/:id" }
  }
}
environment dev { deploy docker }
`, 'm.arc');
  const ops = mod.services[0]!.contract;
  const get = ops[0]!;
  const update = ops[1]!;
  assert.equal(get.kind, 'op');
  assert.equal(update.kind, 'op');
  const read = describeOp(mod, get);
  assert.equal(read.params.find((p) => p.name === 'id')!.where, 'path');
  assert.equal(read.params.find((p) => p.name === 'verbose')!.where, 'query');
  const write = describeOp(mod, update);
  assert.equal(write.params.find((p) => p.name === 'id')!.where, 'path');
  assert.equal(write.params.find((p) => p.name === 'note')!.where, 'body');
});
