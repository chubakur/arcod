import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { boundsNote, boundsOf, constraintOf, constraintTable, describeViolation, lengthBoundsOf, lengthUnitOf } from '../src/constraints.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { migrationPlan } from '../src/migrate.ts';
import { startService } from './harness.ts';

// A constrained type is one fact with three consumers: the OpenAPI schema
// (format/enum), the migration (still a string column) and the service
// boundary, which answers 400 for a client mistake instead of letting the
// body crash with a 500. These tests keep the three in step.

const signupUrl = new URL('../examples/signup/main.arc', import.meta.url);

async function load(): Promise<{ source: string; impl: Record<string, string> }> {
  const source = await readFile(signupUrl, 'utf8');
  return { source, impl: { create: await readFile(new URL('impl/create.mjs', signupUrl), 'utf8') } };
}

function specOf(mod: ReturnType<typeof parse>) {
  const svc = mod.services.find((item) => !item.external);
  assert.ok(svc, 'the module has a local service');
  return svc;
}

test('OpenAPI publishes email/url as formats and enums as components', async () => {
  const { source } = await load();
  const doc = emitOpenapi(parse(source, 'main.arc'));
  const schemas = (doc.components as { schemas: Record<string, any> }).schemas;
  assert.deepEqual(schemas.Plan, { type: 'string', enum: ['free', 'pro', 'team'] });
  assert.equal(schemas.Account.properties.email.format, 'email', 'email is format: email');
  assert.equal(schemas.Account.properties.website.anyOf[0].format, 'uri', 'url is format: uri');
  const create = (doc.paths as any)['/v1/accounts'].post;
  assert.equal(create.requestBody.content['application/json'].schema.properties.email.format, 'email');
});

test('a constrained column stays a string column in the migration', async () => {
  const { source } = await load();
  const mod = parse(source, 'main.arc');
  const plan = migrationPlan(mod, specOf(mod));
  const account = plan.migrations.find((m) => m.name === 'account');
  assert.ok(account, 'the account table is migrated');
  // A unique constrained field is indexed, so it stays a bounded VARCHAR.
  assert.match(account.up, /`email` VARCHAR\(191\) NOT NULL/);
  assert.match(account.up, /`website` TEXT/);
  assert.match(account.up, /DEFAULT 'free'/);
});

test('A060 rejects a default that violates the constrained type', () => {
  const base = `module m @0.1.0 {}
type Account = { id: uuid, email: email = "nope", plan: Plan = "trial" }
enum Plan { free, pro }
service S : http {
  contract { public op create(id: uuid) -> Account { route: "POST /v1/a" } }
}
`;
  const diags = check(parse(base, 'main.arc')).filter((item) => item.code === 'A060');
  assert.equal(diags.length, 2, 'both the email and the enum default are rejected');
  assert.ok(diags.some((item) => /must be an email/.test(item.message)));
  assert.ok(diags.some((item) => /must be one of free, pro/.test(item.message)));
});

test('A061 rejects an unknown string format', () => {
  const source = `module m @0.1.0 {}
type Account = { id: uuid, phone: string(format: phone) }
service S : http {
  contract { public op create(id: uuid) -> Account { route: "POST /v1/a" } }
}
`;
  const diags = check(parse(source, 'main.arc')).filter((item) => item.code === 'A061');
  assert.equal(diags.length, 1);
  assert.match(diags[0].message, /unknown string format phone/);
});

test('the service answers 400 for a bad email, plan or url', async () => {
  const { source, impl } = await load();
  const svc = await startService(source, { impl });
  const send = (body: unknown) =>
    fetch(svc.base + '/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const badEmail = await send({ email: 'not-an-email' });
    assert.equal(badEmail.status, 400, 'a malformed email is a client error');
    assert.equal((await badEmail.json()).error, 'Invalid');

    const badPlan = await send({ email: 'a@example.com', plan: 'trial' });
    assert.equal(badPlan.status, 400, 'a value outside the enum is a client error');
    assert.match((await badPlan.json()).message, /must be one of free, pro, team/);

    const badUrl = await send({ email: 'a@example.com', website: 'example.com' });
    assert.equal(badUrl.status, 400, 'a url without a scheme is a client error');

    const ok = await send({ email: 'a@example.com', website: 'https://example.com', plan: 'pro' });
    assert.equal(ok.status, 201, 'a matching body is accepted');
    const created = await ok.json();
    assert.equal(created.email, 'a@example.com');
    assert.equal(created.plan, 'pro');
  } finally {
    await svc.stop();
  }
});

test('an omitted optional constrained field is not a violation', async () => {
  const { source, impl } = await load();
  const svc = await startService(source, { impl });
  try {
    const created = await fetch(svc.base + '/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'b@example.com' }),
    });
    assert.equal(created.status, 201);
    const account = await created.json();
    assert.equal(account.website, null);
    assert.equal(account.plan, 'free', 'the schema default fills the enum');
  } finally {
    await svc.stop();
  }
});

// The url rule had no test through describeViolation: the service test above
// exercises the copy inlined into the emitter, so a drift between the two
// would go unnoticed until a default hit it. Pin the rule itself.
test('describeViolation enforces a url scheme and rejects non-strings', () => {
  const uri = { format: 'uri' as const, enumValues: null };
  assert.equal(describeViolation(uri, 'https://example.com/a?b=c'), null);
  assert.equal(describeViolation(uri, 'ftp://files.example.com'), null, 'any scheme is a url');
  assert.equal(describeViolation(uri, 'example.com'), 'must be a url', 'a bare host has no scheme');
  assert.equal(describeViolation(uri, 'https://exa mple.com'), 'must be a url', 'spaces are not a url');
  assert.equal(describeViolation(uri, 42), 'must be a url', 'a non-string is not a url');
  assert.equal(describeViolation(uri, null), null, 'absence is required-ness, not a violation');
});

// A default is the one place check() and the boundary read the same rule, so a
// bad url default is a model error before it can ever reach a request.
test('A060 rejects a url default without a scheme and accepts one with it', () => {
  const source = `module urls @0.1.0 {
  meta {
    owner: "@test"
    status: "draft"
  }
}

type Site = {
  bad: string(format: uri) = "example.com",
  good: string(format: url) = "https://example.com",
  alias: uri = "ftp://files.example.com"
}

service api : http {
  contract {
    public op add(site: Site) -> Site {
      route: "POST /v1/sites"
    }
  }
}
`;
  const diags = check(parse(source, 'main.arc'));
  const a060 = diags.filter((item) => item.code === 'A060');
  assert.equal(a060.length, 1, 'only the bad default is reported');
  assert.equal(a060[0].path, 'types.Site.bad');
  assert.match(a060[0].message, /must be a url/);
});

test('describeViolation enforces email, enum and geometry directly', () => {
  const plan = { format: null, enumValues: ['free', 'pro'] };
  assert.equal(describeViolation(plan, 'pro'), null, 'an allowed enum value passes');
  assert.equal(describeViolation(plan, 'trial'), 'must be one of free, pro');
  const email = { format: 'email' as const, enumValues: null };
  assert.equal(describeViolation(email, 'a@example.com'), null, 'a valid email passes');
  assert.equal(describeViolation(email, 'nope'), 'must be an email');
  const geometry = { format: 'geometry' as const, enumValues: null };
  assert.equal(describeViolation(geometry, 'POLYGON ((0 0, 1 0, 1 1, 0 0))'), null, 'a valid WKT passes');
  assert.match(String(describeViolation(geometry, 'not a geometry')), /^must be a geometry \(WKT or GeoJSON\):/);
});

test('bounds and lengths resolve through an alias and narrow at the use site', () => {
  const source = `module c @0.1.0 {}
type Count = int(max: 100)
type Score = number(min: 0.5, max: 9.5)
type Slug = string(max: 40)
type Payload = bytes(min: 1, max: 2kb)
type Tag = string(min: 3)
type Wide = number(max: 10)
service S : http {
  contract {
    public op submit(count: Count(min: 10), score: Score, slug: Slug(min: 2), payload: Payload(min: 4), tag: Tag, wide: Wide(min: 2)) -> string {
      route: "POST /v1/s"
    }
  }
}
`;
  const mod = parse(source, 'main.arc');
  const op = specOf(mod).contract[0];
  assert.ok(op.kind === 'op');
  const byName = Object.fromEntries(op.params.map((param) => [param.name, param]));
  assert.deepEqual(boundsOf(mod, byName.count.type), { min: 10, max: 100, integer: true });
  assert.deepEqual(boundsOf(mod, byName.score.type), { min: 0.5, max: 9.5, integer: false });
  assert.deepEqual(boundsOf(mod, byName.wide.type), { min: 2, max: 10, integer: false }, 'the use site narrows the alias');
  assert.deepEqual(lengthBoundsOf(mod, byName.slug.type), { min: 2, max: 40 });
  assert.deepEqual(lengthBoundsOf(mod, byName.payload.type), { min: 4, max: 2048 });
  assert.equal(boundsNote(mod, byName.tag.type), 'at least 3 characters', 'a min-only length keeps its unit');
  assert.deepEqual(constraintTable(mod, op.params), {
    count: { integer: true, min: 10, max: 100 },
    score: { min: 0.5, max: 9.5 },
    slug: { minLength: 2, maxLength: 40 },
    payload: { minLength: 4, maxLength: 2048, unit: 'bytes' },
    tag: { minLength: 3 },
    wide: { min: 2, max: 10 },
  });
});

test('constraintOf has no constraint for a union or a record', () => {
  const mod = parse('module c @0.1.0 {}\ntype Choice = string | number\ntype Pair = { a: string }\n', 'main.arc');
  const union = mod.types.find((item) => item.name === 'Choice');
  const record = mod.types.find((item) => item.name === 'Pair');
  assert.ok(union && record);
  assert.deepEqual(constraintOf(mod, union.type), { format: null, enumValues: null });
  assert.deepEqual(constraintOf(mod, record.type), { format: null, enumValues: null });
});

// The alias readers are recursive over AST input that may come from a stale
// lock, a hand-edited file or a failed parse. A cycle must terminate, and a
// chain deeper than the guard must stop instead of walking forever.
test('an alias cycle terminates in every constraint reader', () => {
  const mod = parse(`module cycle @0.1.0 {}
type A = B
type B = A
`, 'cycle.arc');
  const type = mod.types[0]!.type;
  assert.deepEqual(constraintOf(mod, type), { format: null, enumValues: null });
  assert.deepEqual(boundsOf(mod, type), { min: null, max: null, integer: false });
  assert.deepEqual(lengthBoundsOf(mod, type), { min: null, max: null });
  assert.equal(lengthUnitOf(mod, type), 'characters');
});

test('an alias chain deeper than eight stops without reading the far bound', () => {
  const lines = ['module deep @0.1.0 {}'];
  for (let i = 0; i < 10; i += 1) lines.push('type T' + i + ' = ' + (i === 9 ? 'string(max: 5)' : 'T' + (i + 1)));
  const mod = parse(lines.join('\n'), 'deep.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const top = mod.types[0]!.type;
  assert.deepEqual(lengthBoundsOf(mod, top), { min: null, max: null }, 'depth 9 is past the guard');
  assert.deepEqual(constraintOf(mod, top), { format: null, enumValues: null });
  const next = mod.types[1]!.type;
  assert.deepEqual(lengthBoundsOf(mod, next), { min: null, max: 5 }, 'depth 8 still reads the bound');
});
