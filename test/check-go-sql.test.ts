// W055 (B283): build writes a changelog to a Go service like any other sql
// service, but the Go kit has no migration runner — arcodio/pg.go speaks the
// kv facade and PG.Query, so the plan it carries is never applied. A module
// whose only sql writer is Go starts on an empty base and fails on the first
// insert; check says which tables the Go plan claims and on which alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const GO_SQL = `module gosql @0.1.0 {
}
use capability arcod.std.sql @1
use capability arcod.std.ids @1

type AuditId = uuid
type Audit = { id: AuditId, actor: string, at: datetime }

error Invalid

service Auditor : http {
  language: go

  uses store: sql
  uses uuid: ids

  effects {
    allow store.insert, uuid.new
  }

  contract {
    public op record(actor: string) -> Audit {
      route: "POST /v1/audit"
      effects: store.insert, uuid.new
      errors: Invalid
      post: result != null
      on error Invalid: actor != null
    }
  }
}

environment dev {
  bind store -> mysql(host: "db", port: 3306)
  bind uuid -> local
  deploy docker
}
`;

test('W055: a Go sql service is told its changelog has no runner', () => {
  const diags = check(parse(GO_SQL, 'main.arc'), { environment: 'dev' });
  const goSql = diags.filter((diag) => diag.code === 'W055');
  assert.equal(goSql.length, 1, 'one warning per Go sql service');
  const message = goSql[0]!.message;
  assert.match(message, /service Auditor/);
  assert.match(message, /audit/, 'the table the plan claims is named');
  assert.match(message, /database store/, 'the alias it never reaches is named');
  assert.match(goSql[0]!.hint ?? '', /Node or Python/, 'the hint names the service that can own the tables');
});

test('W055: the warning points at the sql use, not the whole service', () => {
  const diags = check(parse(GO_SQL, 'main.arc'), { environment: 'dev' });
  const goSql = diags.find((diag) => diag.code === 'W055')!;
  assert.equal(goSql.path, 'services.Auditor.uses.store');
});

test('W055: a Node sql service keeps the old silence', () => {
  const node = GO_SQL.replace('  language: go\n', '');
  const diags = check(parse(node, 'main.arc'), { environment: 'dev' });
  assert.equal(diags.filter((diag) => diag.code === 'W055').length, 0);
});

test('W055: a Go service on kv writes no changelog and is not warned', () => {
  const kv = `module gokv @0.1.0 {
}
use capability arcod.std.kv @1

type Note = { id: string, body: string }

service Notes : http {
  language: go

  uses store: kv

  contract {
    public op put(body: string) -> Note {
      route: "POST /v1/notes"
      effects: store.set
      post: result != null
    }
  }
}

environment dev {
  bind store -> redis
  deploy docker
}
`;
  const diags = check(parse(kv, 'main.arc'), { environment: 'dev' });
  assert.equal(diags.filter((diag) => diag.code === 'W055').length, 0);
});
