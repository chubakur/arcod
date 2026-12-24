// A Go call in the docs has to compile: the emitter declares two values for
// io.QueuePublish, and the README showed the call as a statement, so a
// copy-paste died on "assignment mismatch: 1 variable but ... returns 2
// values" — inside a docker build, the slowest place to learn it. The check
// reads the signatures out of src/emit/arcodio.ts and every README call that
// assigns a result, so a renamed method or a changed arity fails here first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

async function readme(): Promise<string> {
  return readFile(new URL('README.md', root), 'utf8');
}

// func (io *IO) QueuePublish(topic string, message any) (bool, error) {
// The receiver name is not always `io` (io.Call is declared on `facade`), so
// the marker is the type, not the variable.
function parseSignature(line: string): { name: string; returns: number } | null {
  const marker = '*IO) ';
  const at = line.indexOf(marker);
  if (at < 0) return null;
  const rest = line.slice(at + marker.length);
  const open = rest.indexOf('(');
  if (open <= 0) return null;
  const name = rest.slice(0, open).trim();
  if (name.length === 0) return null;
  const close = rest.indexOf(')', open);
  if (close < 0) return null;
  const tail = rest.slice(close + 1, rest.indexOf('{', close) < 0 ? rest.length : rest.indexOf('{', close)).trim();
  if (tail.length === 0) return { name, returns: 0 };
  const inner = tail.startsWith('(') && tail.endsWith(')') ? tail.slice(1, -1) : tail;
  return { name, returns: inner.split(',').length };
}

async function ioSignatures(): Promise<Map<string, number>> {
  const source = await readFile(new URL('src/emit/arcodio.ts', root), 'utf8');
  const table = new Map<string, number>();
  for (const line of source.split(String.fromCharCode(10))) {
    const signature = parseSignature(line);
    if (signature) table.set(signature.name, signature.returns);
  }
  return table;
}

// A README call that takes results on the same line: ok, err := io.QueuePublish(...).
function assignedCalls(text: string): Array<{ name: string; targets: string[]; call: string }> {
  const calls: Array<{ name: string; targets: string[]; call: string }> = [];
  for (const line of text.split(String.fromCharCode(10))) {
    const assign = line.indexOf(':=');
    if (assign < 0) continue;
    const after = line.slice(assign + 2).trimStart();
    if (!after.startsWith('io.')) continue;
    const rest = after.slice(3);
    const name = rest.slice(0, rest.indexOf('(') < 0 ? 0 : rest.indexOf('('));
    if (name.length === 0 || name[0] !== name[0].toUpperCase()) continue;
    const targets = line.slice(0, assign).split(',').map((item) => item.trim()).filter((item) => item.length > 0);
    calls.push({ name, targets, call: line.trim() });
  }
  return calls;
}

test('every README call of a Go kit method assigns the values the emitter returns', async () => {
  const signatures = await ioSignatures();
  assert.equal(signatures.get('QueuePublish'), 2, 'the emitter declares (bool, error)');
  const calls = assignedCalls(await readme());
  for (const call of calls) {
    const returns = signatures.get(call.name);
    assert.ok(returns !== undefined, 'README calls io.' + call.name + ', which src/emit/arcodio.ts does not declare: ' + call.call);
    assert.equal(call.targets.length, returns, 'io.' + call.name + ' returns ' + returns + ' value(s) but README assigns ' + call.targets.length + ': ' + call.call);
  }
  for (const name of ['QueuePublish', 'QueueLater', 'QueueReceive', 'QueueRequeue', 'QueueDead', 'QueueDeadLetters', 'QueueDrop']) {
    assert.ok(calls.some((call) => call.name === name), 'README never shows the Go call io.' + name + ' with its results');
  }
});

test('every Go queue call in the README stands on the left of a :=', async () => {
  const text = await readme();
  for (const line of text.split(String.fromCharCode(10))) {
    const at = line.indexOf('io.Queue');
    if (at < 0) continue;
    assert.equal(line.slice(at + 3).split('(')[0], line.slice(at + 3).split('(')[0].replace(/\s/g, ''), 'a queue method name carries no space: ' + line.trim());
    assert.match(line.slice(0, at), /:=\s*$/, 'io.Queue... is shown without its results: ' + line.trim());
  }
});
