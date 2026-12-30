import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';

// Builtin refinements are contract facts: a client has to see the same size
// limits and formats the service enforces. These cases were uncovered by the
// emit/openapi.ts branch report and are easy to regress silently.

const refined = `module refine @0.1.0 {}

error NotFound

type RawId = uuid
type Big = bytes(min: 1kb, max: 2gb)
type Small = bytes(max: 255)
type ByteExact = bytes(max: 5b)
type Contact = string(format: email)
type Landing = string(format: url)
type Money = decimal
type Stamp = datetime
type Payload = json

enum Visibility { public, private, unlisted }
type Ids = map<string, RawId>
type Tags = list<RawId>
type Maybe = Payload?
type Choice = string | int

service Refine : http {
  contract {
    public op peek(id: RawId) -> Maybe {
      route: "GET /v1/peek/:id"
      errors: NotFound
      on error NotFound: id != null
    }
  }
}
`;

function schemasOf(source: string): Record<string, any> {
  const mod = parse(source, 'main.arc');
  const diags = check(mod).filter((d) => d.severity === 'error');
  assert.deepEqual(diags, [], 'spec has no errors');
  const doc = emitOpenapi(mod);
  return (doc.components as Record<string, any>).schemas as Record<string, any>;
}

test('openapi: builtin refinements keep their limits and formats', () => {
  const schemas = schemasOf(refined);
  // Both are `bytes`: maxLength is the only length keyword JSON Schema has,
  // so the unit travels beside it instead of being read as characters.
  assert.deepEqual(schemas.Big, { type: 'string', minLength: 1024, maxLength: 2 * 1024 * 1024 * 1024, 'x-arcod-unit': 'bytes' });
  assert.deepEqual(schemas.Small, { type: 'string', maxLength: 255, 'x-arcod-unit': 'bytes' });
  assert.deepEqual(schemas.ByteExact, { type: 'string', maxLength: 5, 'x-arcod-unit': 'bytes' });
  assert.deepEqual(schemas.Contact, { type: 'string', format: 'email' });
  assert.deepEqual(schemas.Landing, { type: 'string', format: 'uri' });
  assert.deepEqual(schemas.Money, { type: 'number', format: 'decimal' });
  assert.deepEqual(schemas.Stamp, { type: 'string', format: 'date-time' });
  assert.deepEqual(schemas.Payload, {});
  assert.deepEqual(schemas.Visibility, { type: 'string', enum: ['public', 'private', 'unlisted'] });
});

test('openapi: containers and optionals point at named components', () => {
  const schemas = schemasOf(refined);
  const ref = '#/components/schemas/RawId';
  assert.deepEqual(schemas.Ids, { type: 'object', additionalProperties: { $ref: ref } });
  assert.deepEqual(schemas.Tags, { type: 'array', items: { $ref: ref } });
  assert.deepEqual(schemas.Maybe, { anyOf: [{ $ref: '#/components/schemas/Payload' }, { type: 'null' }] });
  assert.deepEqual(schemas.Choice, { anyOf: [{ type: 'string' }, { type: 'integer' }] });
});

test('openapi: two errors on one status become oneOf', () => {
  const source = `module pw @0.1.0 {}

error Forbidden
error WrongPassword

type Password = string(min: 8, max: 128)

service Passwords : http {
  uses auth: identity

  contract {
    auth op change(pw: Password) -> void {
      route: "POST /v1/password"
      errors: Forbidden, WrongPassword
      on error Forbidden: pw != null
      on error WrongPassword: pw != null
    }
  }
}

environment dev {
  bind auth -> keycloak(host: "idp", port: 8080)
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod);
  const op = (doc.paths as Record<string, any>)['/v1/password'].post;
  assert.equal(op.responses['403'].description, 'Forbidden, WrongPassword');
  assert.equal(op.responses['403'].content['application/json'].schema.oneOf.length, 2);
});

test('openapi: a request body is required only when a field is', () => {
  const source = `module bodies @0.1.0 {}

service Notes : http {
  contract {
    public op add(text: string, tag: string?) -> uuid {
      route: "POST /v1/notes"
    }

    public op touch(id: uuid, note: string?) -> void {
      route: "PATCH /v1/notes/:id"
    }
  }
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const paths = emitOpenapi(mod).paths as Record<string, any>;

  const add = paths['/v1/notes'].post;
  assert.equal(add.requestBody.required, true);
  assert.deepEqual(add.requestBody.content['application/json'].schema.required, ['text']);

  // Nothing in the body is mandatory here, so a client may send no body at all.
  const touch = paths['/v1/notes/{id}'].patch;
  assert.equal(touch.requestBody.required, false);
  assert.equal(touch.requestBody.content['application/json'].schema.required, undefined);
});

test('openapi: a token-verifying service publishes a bearer scheme', () => {
  const source = `module guarded @0.1.0 {}

service Vault : http {
  uses auth: identity

  contract {
    public op status() -> string {
      route: "GET /v1/status"
    }

    auth op peek(id: uuid) -> string {
      route: "GET /v1/secret/:id"
    }
  }
}

environment dev {
  bind auth -> keycloak(host: "idp", port: 8080)
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod) as Record<string, any>;

  assert.deepEqual(doc.security, [{ bearerAuth: [] }]);
  const scheme = doc.components.securitySchemes.bearerAuth;
  assert.equal(scheme.type, 'http');
  assert.equal(scheme.scheme, 'bearer');
  assert.equal(scheme.bearerFormat, 'JWT');

  // A public operation opts out of the document default explicitly.
  assert.deepEqual(doc.paths['/v1/status'].get.security, []);
  assert.equal(doc.paths['/v1/secret/{id}'].get.security, undefined);
});

test('openapi: a service without identity has no security at all', () => {
  const doc = emitOpenapi(parse(refined, 'main.arc')) as Record<string, any>;
  assert.equal('security' in doc, false);
  assert.equal('securitySchemes' in doc.components, false);
});

test('openapi: access clauses reach the client as a description', () => {
  const source = `module access @0.1.0 {}

service Shelf : http {
  uses auth: identity
  roles: admin, member

  contract {
    auth op purge(id: uuid) -> void {
      route: "DELETE /v1/shelf/:id"
      roles: admin
    }

    auth op edit(id: uuid, title: string) -> void {
      route: "PATCH /v1/shelf/:id"
      owner: id
    }

    auth op open(id: uuid) -> string {
      route: "GET /v1/shelf/:id"
    }

    public op home() -> string {
      route: "GET /v1/home"
    }
  }
}

environment dev {
  bind auth -> keycloak
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const paths = emitOpenapi(mod).paths as Record<string, any>;

  assert.equal(paths['/v1/shelf/{id}'].delete.description, 'Requires one of the roles: admin.');
  assert.equal(paths['/v1/shelf/{id}'].patch.description, 'The record must belong to the caller.');
  assert.equal(paths['/v1/shelf/{id}'].get.description, 'Requires an authenticated actor.');
  assert.equal(paths['/v1/home'].get.description, undefined);
});

test('openapi: a path is canonical, the way the router matches it', () => {
  const source = `module canon @0.1.0 {}

service Canon : http {
  contract {
    public op items() -> list<string> {
      route: "GET /v1//items/"
    }
  }
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const paths = emitOpenapi(mod).paths as Record<string, any>;
  assert.deepEqual(Object.keys(paths), ['/v1/items']);
});

test('openapi: identity without a guarded operation does not advertise a token', () => {
  const source = `module publiconly @0.1.0 {}

service Front : http {
  uses auth: identity

  contract {
    public op home() -> string {
      route: "GET /v1/home"
    }
  }
}

environment dev {
  bind auth -> keycloak
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod) as Record<string, any>;
  assert.equal('security' in doc, false);
  assert.equal('securitySchemes' in doc.components, false);
  assert.equal(doc.paths['/v1/home'].get.security, undefined);
});

test('openapi: a named union of records is an anyOf component reused by routes', () => {
  const source = `module u @0.1.0 {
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
  const doc = emitOpenapi(parse(source, 'main.arc')) as any;
  assert.deepEqual(doc.components.schemas.Result, {
    anyOf: [
      { $ref: '#/components/schemas/OkBody' },
      { $ref: '#/components/schemas/ErrBody' },
    ],
  });
  // Both the response and the body point at the declared name, not at an
  // inline copy: a client generates one type and uses it everywhere.
  assert.deepEqual(doc.paths['/v1/x/{id}'].get.responses['200'].content['application/json'].schema,
    { $ref: '#/components/schemas/Result' });
  assert.deepEqual(doc.paths['/v1/x'].post.requestBody.content['application/json'].schema.properties.r,
    { $ref: '#/components/schemas/Result' });
});

test('openapi: a datetime default is published in the stored spelling', () => {
  // The client sees the value the server would insert/return, not the offset
  // spelling of the spec: 02:00+02:00 is midnight UTC in the row.
  const source = `module stamps @0.1.0 {}

type Stamp = {
  id: uuid,
  at: datetime = "2026-01-01T00:00:00Z",
  local: datetime = "2026-01-01T02:00:00+02:00",
  note: string = "hello"
}

service Stamps : http {
  contract {
    public op make(at: datetime?) -> Stamp { route: "POST /v1/stamps" }
  }
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const schemas = (emitOpenapi(mod) as Record<string, any>).components.schemas;
  assert.equal(schemas.Stamp.properties.at.default, '2026-01-01T00:00:00Z');
  assert.equal(schemas.Stamp.properties.local.default, '2026-01-01T00:00:00Z', 'the offset is converted, not dropped');
  assert.equal(schemas.Stamp.properties.note.default, 'hello', 'a non-datetime default is published as written');
});

test('openapi: the void and null builtins both publish JSON null', () => {
  const source = `module empty @0.1.0 {}

type Nothing = null
type Empty = void

service EmptyApi : http {
  contract {
    public op reset() -> Empty { route: "POST /v1/reset" }
    public op clear() -> Nothing { route: "POST /v1/clear" }
  }
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod) as Record<string, any>;
  assert.deepEqual(doc.components.schemas.Nothing, { type: 'null' });
  assert.deepEqual(doc.components.schemas.Empty, { type: 'null' });
});

test('openapi: several services put the token on each guarded operation, not the document', () => {
  const source = `module multi @0.1.0 {}

service Vault : http {
  uses auth: identity

  contract {
    public op status() -> string { route: "GET /v1/status" }
    auth op peek() -> string { route: "GET /v1/secret" }
  }
}

service Open : http {
  contract {
    public op health() -> string { route: "GET /health" }
  }
}

environment dev {
  bind auth -> keycloak(host: "idp", port: 8080)
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod) as Record<string, any>;
  assert.equal(doc.security, undefined, 'one default cannot speak for the unguarded service');
  assert.ok(doc.components.securitySchemes.bearerAuth);
  assert.deepEqual(doc.paths['/v1/secret'].get.security, [{ bearerAuth: [] }]);
  assert.deepEqual(doc.paths['/v1/status'].get.security, [], 'a public op still opts out explicitly');
  assert.equal(doc.paths['/health'].get.security, undefined, 'the unguarded service inherits nothing');
});

test('openapi: a list type without an item argument publishes an unconstrained array', () => {
  const source = `module bare @0.1.0 {}

type Bare = list

service Api : http {
  contract {
    public op all() -> Bare { route: "GET /v1/all" }
  }
}
`;
  const mod = parse(source, 'main.arc');
  assert.deepEqual(check(mod).filter((d) => d.severity === 'error'), []);
  const doc = emitOpenapi(mod) as Record<string, any>;
  assert.deepEqual(doc.components.schemas.Bare, { type: 'array', items: {} });
});
