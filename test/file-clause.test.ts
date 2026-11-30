// B92.2: an operation that answers a file says so in the contract —
// `file: "text/csv", "report.csv"` — and the runtime sends the stored bytes with
// exactly that content type and download name. Without the clause the same
// operation keeps the JSON/text answer it had; a declared file never gains a
// JSON wrapper, and 1 MB of CSV with quotes and CRLF comes back byte for byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, ParseError } from '../src/parser.ts';
import { emitOpenapi } from '../src/emit/openapi.ts';
import { formatSource } from '../src/fmt.ts';
import { check } from '../src/check.ts';
import { buildPrompts } from '../src/prompts.ts';
import { startService } from './harness.ts';

const spec = [
  'module fileclause @0.1.0 {',
  '  meta {',
  '    owner: "@me"',
  '  }',
  '}',
  'use capability arcod.std.blob @1',
  'error NotFound',
  'error Invalid',
  'service Files : http {',
  '  uses files: blob',
  '  effects {',
  '    allow files.putBytes, files.getBytes',
  '    deny net, fs, exec',
  '  }',
  '  contract {',
  '    public op save(id: string) -> string {',
  '      route: "POST /v1/save"',
  '      errors: Invalid',
  '    }',
  '    public op report(id: string) -> bytes {',
  '      route: "GET /v1/report/:id"',
  '      file: "text/csv", "report.csv"',
  '      errors: NotFound',
  '    }',
  '    public op note(id: string) -> string {',
  '      route: "GET /v1/note/:id"',
  '      file: "text/plain", "note.txt"',
  '      errors: NotFound',
  '    }',
  '    public op plain(id: string) -> bytes {',
  '      route: "GET /v1/plain/:id"',
  '      errors: NotFound',
  '    }',
  '  }',
  '}',
  'environment dev {',
  '  bind files -> s3(host: "s3", port: 9000)',
  '  deploy docker',
  '}',
  '',
].join('\n');

// 1 MB of CSV: quoted commas, embedded quotes and CRLF line ends, the shape a
// JSON string had to escape and the client had to unescape.
const CSV = (() => {
  const lines = ['id,name,note'];
  for (let i = 0; lines.length < 20000; i += 1) lines.push(i + ',"name, ' + i + '","he said ""hi"" ' + i + '"');
  const text = lines.join('\r\n') + '\r\n';
  return Buffer.from(text, 'utf8');
})();

const bodies = {
  save: 'export async function save(input, io) {\n' +
    '  await io.blobPutBytes(String(input.id), Buffer.from(' + JSON.stringify(CSV.toString('base64')) + ', "base64"));\n' +
    '  return { result: String(input.id) };\n' +
    '}',
  report: 'export async function report(input, io) {\n' +
    '  const bytes = await io.blobGetBytes(String(input.id));\n' +
    '  if (bytes === null) return { error: "NotFound" };\n' +
    '  return { result: bytes };\n' +
    '}',
  note: 'export async function note(input, io) {\n' +
    '  if (String(input.id) !== "n") return { error: "NotFound" };\n' +
    '  return { result: "line one\\r\\nline two" };\n' +
    '}',
  plain: 'export async function plain(input, io) {\n' +
    '  const bytes = await io.blobGetBytes(String(input.id));\n' +
    '  if (bytes === null) return { error: "NotFound" };\n' +
    '  return { result: bytes };\n' +
    '}',
};

test('a file response is the stored bytes with the declared type and name', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const saved = await fetch(svc.base + '/v1/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'r' }),
    });
    assert.equal(saved.status, 201, await saved.text());

    const response = await fetch(svc.base + '/v1/report/r');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="report.csv"');
    const back = Buffer.from(await response.arrayBuffer());
    assert.equal(back.length, CSV.length, 'the whole file is sent');
    assert.deepEqual([...back.slice(0, 64)], [...CSV.subarray(0, 64)]);
    assert.ok(back.equals(CSV), '1 MB CSV comes back byte for byte');

    const missing = await fetch(svc.base + '/v1/report/nope');
    assert.equal(missing.status, 404, 'a declared error keeps its status and JSON body');
    assert.match(missing.headers.get('content-type') || '', /application\/json/);
  } finally {
    await svc.stop();
  }
});

test('a text body under a file clause is the file too, and a plain bytes op is unchanged', async () => {
  const svc = await startService(spec, { impl: bodies });
  try {
    const note = await fetch(svc.base + '/v1/note/n');
    assert.equal(note.status, 200);
    assert.equal(note.headers.get('content-type'), 'text/plain');
    assert.equal(note.headers.get('content-disposition'), 'attachment; filename="note.txt"');
    assert.equal(await note.text(), 'line one\r\nline two');

    const saved = await fetch(svc.base + '/v1/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p' }),
    });
    assert.equal(saved.status, 201, await saved.text());
    const plain = await fetch(svc.base + '/v1/plain/p');
    assert.equal(plain.status, 200);
    assert.match(plain.headers.get('content-type') || '', /application\/octet-stream/);
    assert.equal(plain.headers.get('content-disposition'), null, 'no file clause, no download name');
    const back = Buffer.from(await plain.arrayBuffer());
    assert.ok(back.equals(CSV));
  } finally {
    await svc.stop();
  }
});

test('OpenAPI publishes the declared media type and the download name', () => {
  const mod = parse(spec, 'main.arc');
  const doc = emitOpenapi(mod) as unknown as {
    paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }>; headers?: Record<string, unknown> }> }>>;
  };
  const get = doc.paths['/v1/report/{id}'].get;
  const ok = get.responses['200'];
  assert.ok(ok.content && ok.content['text/csv'], 'the declared type is the schema key');
  assert.equal(ok.content!['text/csv']!.schema!.format, 'binary');
  assert.ok(ok.headers && ok.headers['content-disposition'], 'the download name is documented');
  const plainGet = doc.paths['/v1/plain/{id}'].get;
  const plainOk = plainGet.responses['200'];
  assert.ok(plainOk.content && plainOk.content['application/octet-stream'] === undefined, 'a bytes op without the clause keeps its old schema');
});

test('the file clause needs a media type and a name', () => {
  const base = spec.split('\n');
  const withoutName = base.map((line) => (line.trim() === 'file: "text/csv", "report.csv"' ? '      file: "text/csv"' : line)).join('\n');
  assert.throws(() => parse(withoutName, 'main.arc'), (error: unknown) => error instanceof ParseError && /names the download file/.test(error.message));
  const badType = base.map((line) => (line.trim() === 'file: "text/csv", "report.csv"' ? '      file: "csv", "report.csv"' : line)).join('\n');
  assert.throws(() => parse(badType, 'main.arc'), (error: unknown) => error instanceof ParseError && /media type must look like/.test(error.message));
  const badParameter = base.map((line) => (line.trim() === 'file: "text/csv", "report.csv"' ? '      file: "text/csv; charset", "report.csv"' : line)).join('\n');
  assert.throws(() => parse(badParameter, 'main.arc'), (error: unknown) => error instanceof ParseError && /media type must look like/.test(error.message));
});

// B148: a media type may carry parameters (RFC 9110), and the whole string is
// the Content-Type the client sees -- truncating at ';' would answer
// 'text/plain' for a document that promised its charset.
test('a media type with parameters is the whole Content-Type', async () => {
  const withCharset = spec.replace('file: "text/plain", "note.txt"', 'file: "text/plain; charset=utf-8", "note.txt"');
  const svc = await startService(withCharset, { impl: bodies });
  try {
    const note = await fetch(svc.base + '/v1/note/n');
    assert.equal(note.status, 200);
    assert.equal(note.headers.get('content-type'), 'text/plain; charset=utf-8');
  } finally {
    await svc.stop();
  }
});

test('a token parameter value is kept verbatim', () => {
  const withParameter = spec.replace('file: "text/csv", "report.csv"', 'file: "text/csv; header=present", "report.csv"');
  const mod = parse(withParameter, 'main.arc');
  const op = mod.services[0]!.contract.find((item) => item.name === 'report')!;
  const clause = op.clauses.find((item) => item.kind === 'file') as { contentType: string };
  assert.equal(clause.contentType, 'text/csv; header=present');
});

// B163: an escaped newline in a quoted media type is a real newline in the
// value. Node refuses it in writeHead with ERR_INVALID_CHAR, so a spec that
// passed check answered 500 on every call. OWS around `;` is SP and HTAB
// only; the gate must refuse the characters the header cannot hold.
test('B163: a media type cannot carry a newline the header would reject', () => {
  for (const gap of ['\\n', '\\r']) {
    const bad = spec.replace('file: "text/csv", "report.csv"', 'file: "text/csv;' + gap + 'charset=utf-8", "report.csv"');
    assert.throws(() => parse(bad, 'main.arc'), (error: unknown) => error instanceof ParseError && /media type must look like/.test(error.message));
  }
});

test('B163: a tab is still OWS around a parameter', () => {
  const withTab = spec.replace('file: "text/csv", "report.csv"', 'file: "text/csv;\theader=present", "report.csv"');
  const mod = parse(withTab, 'main.arc');
  const op = mod.services[0]!.contract.find((item) => item.name === 'report')!;
  const clause = op.clauses.find((item) => item.kind === 'file') as { contentType: string };
  assert.equal(clause.contentType, 'text/csv;\theader=present');
});

// B164: the ASCII fallback replaced every letter of another alphabet, so a
// CSV named in Russian arrived as `_____.csv`. RFC 6266 `filename*` carries
// the exact name; a client that understands it prefers it over the fallback.
test('B164: a non-ASCII download name survives as filename*', async () => {
  const russian = spec.replace('file: "text/plain", "note.txt"', 'file: "text/plain", "отчёт.txt"');
  const svc = await startService(russian, { impl: bodies });
  try {
    const report = await fetch(svc.base + '/v1/note/n');
    const disposition = report.headers.get('content-disposition') || '';
    assert.match(disposition, /^attachment; filename="[^"]*\.txt"/);
    assert.ok(disposition.includes("filename*=UTF-8''" + encodeURIComponent('отчёт.txt')), disposition);
  } finally {
    await svc.stop();
  }
});

// B164: the header is built from a name the spec controls, so a quote or a
// newline in it must not split content-disposition. The fallback replaces the
// characters, and filename* carries them percent-encoded on one line.
test('B164: a quote or newline in the name cannot split the header', async () => {
  const bs = String.fromCharCode(92);
  const hostile = spec.replace('file: "text/plain", "note.txt"', 'file: "text/plain", "a' + bs + '"b' + bs + 'nc.csv"');
  const svc = await startService(hostile, { impl: bodies });
  try {
    const note = await fetch(svc.base + '/v1/note/n');
    const disposition = note.headers.get('content-disposition') || '';
    assert.equal(note.status, 200);
    assert.ok(!disposition.includes('\n') && !disposition.includes('\r'), 'one header line');
    assert.ok(disposition.includes('filename="a_b_c.csv"'), disposition);
    assert.ok(disposition.includes("filename*=UTF-8''a%22b%0Ac.csv"), disposition);
  } finally {
    await svc.stop();
  }
});

test('fmt prints the file clause back and stays idempotent', () => {
  const once = formatSource(spec, 'main.arc');
  assert.match(once, /file: "text\/csv", "report\.csv"/);
  assert.equal(formatSource(once, 'main.arc'), once);
});

test('A108: a file clause on a record answer or on a job is an error', () => {
  const head = [
    'module fileclause2 @0.1.0 {}',
    'use capability arcod.std.queue @1',
    'type Row = { id: string }',
    'service S : http {',
    '  uses events: queue',
    '  contract {',
  ];
  const recordAnswer = head.concat([
    '    public op dl(id: string) -> Row {',
    '      route: "GET /v1/dl/:id"',
    '      file: "text/csv", "a.csv"',
    '    }',
    '  }',
    '}',
  ]).join('\n');
  const recordDiags = check(parse(recordAnswer, 'main.arc')).filter((item) => item.code === 'A108');
  assert.equal(recordDiags.length, 1, 'a record answer cannot be a file');
  assert.match(recordDiags[0]!.message, /does not return string or bytes/);

  const jobAnswer = head.concat([
    '    job audit(entry: string) {',
    '      on: events.jobs',
    '      file: "text/csv", "a.csv"',
    '    }',
    '  }',
    '}',
  ]).join('\n');
  const jobDiags = check(parse(jobAnswer, 'main.arc')).filter((item) => item.code === 'A108');
  assert.equal(jobDiags.length, 1, 'a job answers no http call');
  assert.match(jobDiags[0]!.message, /answers no HTTP call/);
});

test('the implementation prompt says the body is the download', () => {
  const mod = parse(spec, 'main.arc');
  const set = buildPrompts(mod);
  const report = set.tasks.find((task) => task.op === 'report');
  assert.ok(report);
  assert.match(report.prompt, /file: the body is the download, served as text\/csv with filename "report\.csv"/);
  const plain = set.tasks.find((task) => task.op === 'plain');
  assert.ok(plain);
  assert.doesNotMatch(plain.prompt, /the body is the download/);
});
