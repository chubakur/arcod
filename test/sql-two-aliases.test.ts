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
