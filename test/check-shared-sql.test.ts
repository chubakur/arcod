// A141: a sql alias is one database for the whole module. Two sql services
// that both declare `uses store: sql` reach the same base, each with its own
// plan numbered from 0001, and every table is CREATE TABLE IF NOT EXISTS. When
// both claim a table but disagree on its shape, the second service boots and
// its rules (the unique key) never reach the database. check names the table
// and both owners; agreeing plans and separate aliases stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../src/parser.ts';
import { check } from '../src/check.ts';

const spec = "module shared @0.1.0 {}\n\nuse capability arcod.std.sql @1\nuse capability arcod.std.ids @1\n\ntype Assignment = { id: uuid, slot: string, at: datetime }\n\nservice Alpha : http {\n  uses store: sql\n  uses uuid: ids\n  rules {\n    unique Assignment.slot\n  }\n  effects {\n    allow store.insert, store.find, uuid.new\n  }\n  contract {\n    public op put(slot: string) -> Assignment {\n      route: \"POST /v1/alpha\"\n      effects: store.insert, uuid.new\n    }\n  }\n}\n\nservice Beta : http {\n  uses store: sql\n  uses uuid: ids\n  effects {\n    allow store.insert, uuid.new\n  }\n  contract {\n    public op put(slot: string) -> Assignment {\n      route: \"POST /v1/beta\"\n      effects: store.insert, uuid.new\n    }\n  }\n}\n\nenvironment dev {\n  bind store -> mysql\n  bind uuid -> local\n  deploy docker\n}\n";

function codes(source: string): string[] {
  return check(parse(source, 'main.arc'), { environment: 'dev' }).map((diag) => diag.code);
}

test('two sql services claiming one table with different DDL are named (A141)', () => {
  const diags = check(parse(spec, 'main.arc'), { environment: 'dev' }).filter((diag) => diag.code === 'A141');
  assert.equal(diags.length, 1);
  const first = diags[0];
  assert.ok(first);
  assert.match(first.message, /table assignment/);
  assert.match(first.message, /Alpha and Beta/);
  assert.match(first.path ?? '', /services\.Beta\.uses\.store/);
  assert.match(first.hint ?? '', /separate sql alias/);
});

test('identical plans on the shared base stay clean', () => {
  const same = spec.replace('  rules {\n    unique Assignment.slot\n  }\n', '');
  assert.equal(codes(same).includes('A141'), false);
});

test('two services on separate sql aliases stay clean', () => {
  const apart = spec
    .replace('service Alpha : http {\n  uses store: sql', 'service Alpha : http {\n  uses store_a: sql')
    .replace('service Beta : http {\n  uses store: sql', 'service Beta : http {\n  uses store_b: sql')
    .replace('  bind store -> mysql', '  bind store_a -> mysql\n  bind store_b -> mysql');
  assert.equal(codes(apart).includes('A141'), false);
});
