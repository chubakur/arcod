import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import protobuf from 'protobufjs';
import { parse } from '../src/parser.ts';
import { grpcProto } from '../src/emit/grpc.ts';

const repo = new URL('..', import.meta.url).pathname;

// The imports the emitter may produce point at the standard well-known files.
// protobufjs ships no copies of them, so the test seeds the same definitions
// protoc would load, then resolves the generated file against them.
const WELL_KNOWN = `syntax = "proto3";
package google.protobuf;

message Timestamp { int64 seconds = 1; int32 nanos = 2; }

enum NullValue { NULL_VALUE = 0; }

message Struct { map<string, Value> fields = 1; }

message ListValue { repeated Value values = 1; }

message Value {
  oneof kind {
    NullValue null_value = 1;
    double number_value = 2;
    string string_value = 3;
    bool bool_value = 4;
    Struct struct_value = 5;
    ListValue list_value = 6;
  }
}
`;

function parseProto(source: string): protobuf.Root {
  const root = new protobuf.Root();
  protobuf.parse(WELL_KNOWN, root, { keepCase: true });
  protobuf.parse(source, root, { keepCase: true });
  root.resolveAll();
  return root;
}

const source = `module catalog @0.1.0 {
}
use capability arcod.std.sql @1

enum Status { draft, live, archived }

type Item = {
  id: uuid,
  title: string,
  status: Status,
  price: decimal,
  tags: list<string>,
  meta: map<string, string>,
  createdAt: datetime,
  publishedAt: datetime?,
}

type Page = {
  items: list<Item>,
  next: string?,
}

service Catalog : http {
  uses db: sql
  contract {
    public op list(status: Status?, limit: int?) -> Page {
      route: "GET /v1/items"
    }

    public op create(item: Item) -> Item {
      route: "POST /v1/items"
      errors: Invalid, Conflict
    }

    public op remove(id: uuid) -> void {
      route: "DELETE /v1/items/:id"
      errors: NotFound
    }
  }
}
`;

test('grpc: the proto is structurally valid and every reference resolves', () => {
  const root = parseProto(grpcProto(parse(source, 'main.arc')));
  assert.ok(root.lookupType('arcod.catalog.ListRequest'));
  assert.ok(root.lookupType('arcod.catalog.CreateResponse'));
  assert.ok(root.lookupEnum('arcod.catalog.Status'));
});

test('grpc: one rpc per routed operation, named after it', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  assert.ok(proto.includes('service Catalog {'));
  assert.ok(proto.includes('rpc List(ListRequest) returns (ListResponse);'));
  assert.ok(proto.includes('rpc Create(CreateRequest) returns (CreateResponse);'));
  assert.ok(proto.includes('rpc Remove(RemoveRequest) returns (RemoveResponse);'));
  assert.equal(proto.includes('rpc list('), false);
});

test('grpc: request messages flatten path, query and body params', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  const request = proto.slice(proto.indexOf('message RemoveRequest'), proto.indexOf('message RemoveResponse'));
  assert.ok(request.includes('string id = 1;'));

  const create = proto.slice(proto.indexOf('message CreateRequest'), proto.indexOf('message CreateResponse'));
  assert.ok(create.includes('Item item = 1;'));
});

test('grpc: a void return is an empty response, a record is wrapped as result', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  const remove = proto.slice(proto.indexOf('message RemoveResponse'));
  assert.ok(remove.startsWith('message RemoveResponse {\n}'));

  assert.ok(proto.includes('message CreateResponse {\n  Item result = 1;\n}'));
  assert.ok(proto.includes('message ListResponse {\n  Page result = 1;\n}'));
});

test('grpc: types keep their meaning instead of collapsing to string', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  assert.ok(proto.includes('optional google.protobuf.Timestamp publishedAt'));
  assert.ok(proto.includes('google.protobuf.Timestamp createdAt'));
  assert.ok(proto.includes('repeated string tags'));
  assert.ok(proto.includes('map<string, string> meta'));
  assert.ok(proto.includes('Status status'));
  assert.ok(proto.includes('string price'));
  assert.ok(proto.includes('import "google/protobuf/timestamp.proto";'));
});

test('grpc: a proto3 enum starts at zero with a prefixed value set', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  assert.ok(proto.includes('enum Status {'));
  assert.ok(proto.includes('STATUS_UNSPECIFIED = 0;'));
  assert.ok(proto.includes('STATUS_DRAFT = 1;'));
  assert.ok(proto.includes('STATUS_LIVE = 2;'));
  assert.ok(proto.includes('STATUS_ARCHIVED = 3;'));
});

test('grpc: route and error statuses stay in the file as comments', () => {
  const proto = grpcProto(parse(source, 'main.arc'));
  assert.ok(proto.includes('// HTTP: POST /v1/items'));
  assert.ok(proto.includes('Invalid (INVALID_ARGUMENT)'));
  assert.ok(proto.includes('NotFound (NOT_FOUND)'));
  assert.ok(proto.includes('// Errors: Invalid (INVALID_ARGUMENT), Conflict (ABORTED)'));
});

test('grpc: output is deterministic for the same model', () => {
  assert.equal(grpcProto(parse(source, 'main.arc')), grpcProto(parse(source, 'main.arc')));
});

test('grpc: a service named like a record is suffixed, not a duplicate symbol', () => {
  // crew-rotation has `type Rotation` and `service Rotation`. Proto keeps
  // messages, enums and services in one namespace, so both spelled the same
  // way made protobufjs refuse the whole file with "duplicate name".
  const spec = `module crew @0.1.0 {
}
use capability arcod.std.sql @1

type Rotation = { id: uuid, vessel: string }

service Rotation : http {
  contract {
    public op list() -> { items: list<Rotation> } {
      route: "GET /v1/rotations"
    }
  }
}
`;
  const proto = grpcProto(parse(spec, 'main.arc'));
  assert.ok(proto.includes('service RotationService {'), 'the service is suffixed');
  assert.ok(proto.includes('message Rotation {'), 'the record keeps its name');
  assert.ok(proto.includes('// The record Rotation and the service share a name'));
  // The suffix is only for a real clash: a free name keeps its spelling.
  assert.ok(grpcProto(parse(source, 'main.arc')).includes('service Catalog {'));
});

test('grpc: every example produces a proto that resolves', async () => {
  const root = join(repo, 'examples');
  const names = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  let checked = 0;
  for (const name of names) {
    const text = await readFile(join(root, name, 'main.arc'), 'utf8');
    const mod = parse(text, 'main.arc');
    for (const svc of mod.services) {
      if (svc.external) continue;
      parseProto(grpcProto(mod, { service: svc.name }));
      checked += 1;
    }
  }
  assert.ok(checked >= 12, 'expected a proto per example service, got ' + checked);
});

test('grpc CLI writes the proto to --out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arcod-grpc-'));
  try {
    const result = spawnSync(
      process.execPath,
      [join(repo, 'bin', 'arcod.mjs'), 'grpc', join(repo, 'examples', 'tasks-sql'), '--out', join(dir, 'tasks.proto')],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const proto = await readFile(join(dir, 'tasks.proto'), 'utf8');
    parseProto(proto);
    assert.ok(proto.includes('service TaskBoard {'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const unionSource = `module u @0.1.0 {
}
type OkBody = { ok: bool }
type ErrBody = { message: string }
type Result = OkBody | ErrBody

service S : http {
  contract {
    public op get(id: uuid) -> Result { route: "GET /v1/x/:id" }
    public op put(r: Result) -> Result { route: "POST /v1/x" }
  }
}
`;

test('grpc: a named union is one message with a oneof, reused by every operation', () => {
  const proto = grpcProto(parse(unionSource, 'main.arc'));
  parseProto(proto);
  const declarations = proto.match(/^message Result \{/gm) ?? [];
  assert.equal(declarations.length, 1, 'one Result message, not one per hint: ' + proto);
  assert.match(proto, /message Result \{\n  oneof value \{\n    OkBody okbody = 1;\n    ErrBody errbody = 2;\n  \}\n\}/);
  assert.match(proto, /Result result = 1;/);
  assert.match(proto, /Result r = 1;/);
  // The old hint-derived copies are gone.
  assert.equal(proto.includes('GetResponseResult'), false);
  assert.equal(proto.includes('PutRequestR'), false);
});

test('grpc: a union that is not all records falls back to Value honestly', () => {
  const source = `module u @0.1.0 {
}
type OkBody = { ok: bool }

service S : http {
  contract {
    public op get(id: uuid) -> OkBody | string { route: "GET /v1/x/:id" }
  }
}
`;
  const proto = grpcProto(parse(source, 'main.arc'));
  assert.match(proto, /google\.protobuf\.Value result = 1;/, proto);
  assert.equal(proto.includes('oneof value'), false);
});

test('grpc: an alias cycle and a dangling alias fall back to Value without hanging', () => {
  // check rejects both shapes, but grpcProto is also called on a module straight
  // from parse (tooling, CLI error paths). The alias resolver is bounded and an
  // unresolved chain must keep the proto compilable with the honest Value hole.
  const source = `module acycle @0.1.0 {
}
type A = B
type B = A
type Dangling = Missing

service S : http {
  contract {
    public op get() -> A { route: "GET /v1/a" }
    public op hole() -> Dangling { route: "GET /v1/b" }
  }
}
`;
  const proto = grpcProto(parse(source, 'acycle.arc'));
  assert.match(proto, /import "google\/protobuf\/struct\.proto";/, proto);
  assert.match(proto, /google\.protobuf\.Value result = 1;/, proto);
  assert.equal(proto.includes('message A'), false, 'an alias cycle is not a message');
  parseProto(proto);
});

test('grpc: a module with several services asks which one to emit', () => {
  const source = `module two @0.1.0 {}

service Alpha : http {
  contract { public op one() -> string { route: "GET /v1/one" } }
}
service Beta : http {
  contract { public op two() -> string { route: "GET /v1/two" } }
}
`;
  const mod = parse(source, 'two.arc');
  assert.throws(() => grpcProto(mod), /this module declares 2 services \(Alpha, Beta\); pass --service <name> to emit gRPC for one/);
  const beta = grpcProto(mod, { service: 'Beta' });
  assert.ok(beta.includes('service Beta {'));
  assert.equal(beta.includes('service Alpha {'), false);
  assert.throws(() => grpcProto(mod, { service: 'Nope' }), /no service named Nope to emit gRPC for/);
});

test('grpc: a non-scalar map and a bare list keep Value, jobs stay out of the wire', () => {
  const source = `module shapes @0.1.0 {}

type Item = { id: uuid, title: string }
type Mixed = map<uuid, Item>
type BareList = list
type Tags = list<string>

service S : http {
  contract {
    public op mixed() -> Mixed { route: "GET /v1/mixed" }
    public op bare() -> BareList { route: "GET /v1/bare" }
    public op tags() -> Tags { route: "GET /v1/tags" }
    job tick() { every: 30s }
  }
}
`;
  const proto = grpcProto(parse(source, 'shapes.arc'));
  assert.match(proto, /import "google\/protobuf\/struct\.proto";/, proto);
  assert.match(proto, /google\.protobuf\.Struct result = 1;/);
  assert.match(proto, /repeated google\.protobuf\.Value result = 1;/);
  assert.match(proto, /repeated string result = 1;/, 'a list alias keeps its element type');
  assert.equal(proto.includes('rpc Tick'), false, 'a job has no HTTP route and no rpc');
  parseProto(proto);
});

test('grpc: alias chains to optional, union and record, self-alias and union with a list', () => {
  // The parser also allows tooling to call grpcProto on shapes check rejects
  // (self alias, unrouteable op), so the emitter must not hang or crash.
  const source = `module edges @0.1.0 {}
type OkBody = { ok: bool }
type Mixed = list<string> | OkBody
type Inline = { a: string } | OkBody
type Loop = Loop
type Opt = string?
type AliasRec = OkBody
type AliasOpt = Opt
type AliasUnion = Mixed
type MaybeList = list<string>?

service S : http {
  contract {
    public op a(x: Mixed, l: MaybeList) -> AliasRec { route: "GET /v1/a" }
    public op b() -> Loop { route: "GET /v1/b" }
    public op c() -> AliasOpt { route: "GET /v1/c" }
    public op d() -> AliasUnion { route: "GET /v1/d" }
    public op e() { }
    public op f() -> Inline { route: "GET /v1/f" }
  }
}
`;
  const proto = grpcProto(parse(source, 'edges.arc'));
  assert.match(proto, /OkBody result = 1;/);
  assert.match(proto, /google\.protobuf\.Value result = 1;/);
  assert.match(proto, /optional string l = 2;/);
  assert.match(proto, /optional string result = 1;/);
  assert.equal(proto.includes('rpc E'), false, 'an op without a route stays out of the wire');
  assert.match(proto, /FResponse \{\n  google\.protobuf\.Value result = 1;\n\}/);
  parseProto(proto);
});

test('grpc: a module without a service reports that instead of emitting an empty proto', () => {
  const mod = parse('module empty @0.1.0 {}', 'empty.arc');
  assert.throws(() => grpcProto(mod), /no service to emit gRPC for/);
});
