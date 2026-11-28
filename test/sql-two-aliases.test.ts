// B100: two sql aliases in one service compiled into one DATABASE_URL and one
// SqlStore, so the second bind was silently dead. Until each alias gets its own
// client, check refuses the shape by A110 instead of running every query
// against the first base; two services with one store each stay legal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../src/check.ts';
import { parse } from '../src/parser.ts';

const HEAD = `module multi @0.1.0 {}

use capability arcod.std.sql @1

type Doc = { id: string, body: string }
`;

const OP = `
  contract {
    public op read(id: string) -> Doc {
      route: "GET /v1/docs/:id"
      effects: main.find
    }
  }
`;

function codes(source: string): string[] {
  return check(parse(source, 'main.arc')).map((item) => item.code);
}

test('A110: two sql stores in one service are refused, with both aliases named', () => {
  const source = HEAD + `
service Archive : http {
  uses main: sql
  uses archive: sql

  effects {
    allow main.find, archive.find
  }
` + OP + `}

environment dev {
  bind main -> mysql
  bind archive -> mysql
}
`;
  const diags = check(parse(source, 'main.arc'));
  const found = diags.filter((item) => item.code === 'A110');
  assert.equal(found.length, 1, JSON.stringify(diags));
  assert.match(found[0]?.message ?? '', /main, archive/);
  assert.match(found[0]?.hint ?? '', /B100/);
  // B100.2a: the message names the env variable the build actually reads.
  assert.match(found[0]?.message ?? '', /DATABASE_URL_MAIN/);
});

// B100.2a: a base is addressed by the alias that opens it. compose writes
// DATABASE_URL_<ALIAS> for every sql bind, and the generated service reads its
// own alias first with the plain DATABASE_URL as the fallback.
import { composeModel } from '../src/emit/compose.ts';
import { emitService } from '../src/emit/service.ts';

const SPAN = HEAD + `
service Archive : http {
  uses main: sql
  uses archive: sql

  effects {
    allow main.find, archive.find
  }
` + OP + `}

environment dev {
  bind main -> mysql
  bind archive -> postgres
}
`;

test('B100.2a: compose names every sql base after its alias', () => {
  const model = composeModel(parse(SPAN, 'main.arc'), 3000, false);
  assert.match(model.appEnv.DATABASE_URL_MAIN ?? '', /^mysql:\/\//);
  assert.match(model.appEnv.DATABASE_URL_ARCHIVE ?? '', /^postgres:\/\//);
  // The plain name survives for a single-store build and an older env file.
  assert.match(model.appEnv.DATABASE_URL ?? '', /^mysql:\/\//);
});

test('B100.2a: a one-store build reads DATABASE_URL_<ALIAS> before the plain name', () => {
  const single = HEAD + `
service Archive : http {
  uses main: sql

  effects {
    allow main.find
  }
` + OP + `}

environment dev {
  bind main -> mysql
}
`;
  const code = emitService(parse(single, 'main.arc'));
  assert.match(code, /new SqlStore\(assertDialectUrl\(process\.env\.DATABASE_URL_MAIN \|\| process\.env\.DATABASE_URL/);
  assert.match(code, /mysql:\/\/arcod:arcod@mysql:3306\/arcod/);
});

test('one sql store per service stays legal', () => {
  const source = HEAD + `
service First : http {
  uses main: sql

  effects {
    allow main.find
  }
` + OP + `}

service Second : http {
  uses main: sql

  effects {
    allow main.find
  }
` + OP + `}

environment dev {
  bind main -> mysql
}
`;
  assert.equal(codes(source).filter((code) => code === 'A110').length, 0);
});
