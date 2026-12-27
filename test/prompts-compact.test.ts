// The compact prompt is what `arcod prompts` and `arcod impl` hand the local
// model. A call into somebody else's service has no capability signature, so
// the io line used to drop `Ledger.record` and the model wrote a body that
// never made the call the contract declares. The full format already spelled
// it out; both must name the same call, or the two generators drift.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompts } from '../src/prompts.ts';
import { parse } from '../src/parser.ts';

const spec = [
  'module pay @0.1.0 {}',
  'use capability arcod.std.kv @1',
  'use capability arcod.std.ids @1',
  'type Amount = int',
  'type Receipt = { id: string, accepted: bool }',
  'error Invalid',
  'external service Ledger : http {',
  '  contract {',
  '    op record(amount: Amount) -> Receipt {',
  '      route: "POST /v1/entries"',
  '    }',
  '  }',
  '}',
  'service Orders : http {',
  '  uses store: kv(ttl: 86400s)',
  '  uses uuid: ids',
  '  effects { allow store.set, uuid.new, Ledger.record }',
  '  contract {',
  '    public op charge(amount: Amount) -> Receipt {',
  '      route: "POST /v1/orders"',
  '      effects: store.set, uuid.new, Ledger.record',
  '      errors: Invalid',
  '      post: result != null',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind store -> redis(host: "kv", port: 6379)',
  '  bind uuid -> local',
  '}',
  '',
].join('\n');

const mod = parse(spec, 'pay.arc');
const promptOf = (format: 'compact' | 'full') => {
  const set = buildPrompts(mod, { format });
  const task = set.tasks.find((item) => item.op === 'charge');
  assert.ok(task, 'charge has a prompt');
  return task.prompt;
};

const remote = 'remote("Ledger", "record", input) -> { status, body }';

test('an external call is named in the io line of the compact prompt', () => {
  const prompt = promptOf('compact');
  assert.ok(prompt.includes(remote), 'the body is told how to call Ledger: ' + prompt);
  assert.ok(prompt.includes('save(id, {b,h})'), 'the store signature is still there');
});

test('both prompt formats name the same external call', () => {
  assert.ok(promptOf('full').includes('io.' + remote), 'the full format spells io.remote');
});

test('compact prompt spells out bounded parameters in the units the check uses', () => {
  const source = `module bounds @0.1.0 {}

service Files : http {
  contract {
    public op upload(text: string(min: 1, max: 12), blob: bytes(max: 2kb), huge: bytes(max: 1mb), tiny: bytes(max: 5b), tick: int(max: 5s)) -> string {
      route: "POST /v1/upload"
    }
  }
}
environment dev { deploy docker }
`;
  const task = buildPrompts(parse(source, 'bounds.arc'), { format: 'compact' }).tasks.find((item) => item.op === 'upload');
  assert.ok(task, 'upload has a prompt');
  assert.match(task!.prompt, /in: \{ text: string \/\* 1\.\.12 chars \*\/, blob: string \/\* 2048 bytes \*\/, huge: string \/\* 1048576 bytes \*\/, tiny: string \/\* 5 bytes \*\/, tick: [^ ]+ \/\* 5000 chars \*\/ \}/);
});

// A union or a record has no single builtin to read a bound from; the io line
// names the type without inventing a limit comment. A bound that cannot be
// resolved to a number prints no comment at all instead of "/*  chars */".
test('compact prompt leaves union and record parameters without a limit and never prints an empty one', () => {
  const source = `module mixed @0.1.0 {}

type Filter = { q: string }

service Mixed : http {
  contract {
    public op take(pick: string | int, rec: Filter, limit: string(max: Bound)) -> string {
      route: "POST /v1/take"
    }
  }
}
environment dev { deploy docker }
`;
  const task = buildPrompts(parse(source, 'mixed.arc'), { format: 'compact' }).tasks.find((item) => item.op === 'take');
  assert.ok(task, 'take has a prompt');
  const line = task!.prompt.split('\n').find((text) => text.includes('in:'));
  assert.equal(line, 'in: { pick: string | string, rec: { q: string }, limit: string }');
});
