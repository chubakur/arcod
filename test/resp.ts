// B235: the fake redis brokers in the Python tests all hand-rolled the same
// RESP request reader on a *string* buffer, while the bulk sizes on the wire
// are bytes. A multi-byte character split across two TCP chunks made the two
// counts disagree, so the next parse started mid-command and threw
// `fake redis: expected an array` (CI run 47575752210). This reader keeps the
// buffer as bytes and only decodes a bulk payload once its full length is in.
export interface RespCommand {
  args: string[];
  rest: Buffer;
}

const CRLF = Buffer.from('\r\n');
const ASTERISK = 0x2a;
const DOLLAR = 0x24;

// Reads one array-of-bulk-strings command from the head of `buffer`, or
// returns null when the bytes are not all there yet. A malformed frame is an
// error: the client under test would not send one.
export function readRespCommand(buffer: Buffer): RespCommand | null {
  if (buffer.length === 0) return null;
  if (buffer[0] !== ASTERISK) throw new Error('fake redis: expected an array');
  const end = buffer.indexOf(CRLF);
  if (end === -1) return null;
  const count = Number(buffer.subarray(1, end).toString('utf8'));
  if (!Number.isInteger(count) || count < 0) throw new Error('fake redis: bad array length');
  let offset = end + 2;
  const args: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (buffer.length < offset + 1) return null;
    if (buffer[offset] !== DOLLAR) throw new Error('fake redis: expected a bulk string');
    const head = buffer.indexOf(CRLF, offset);
    if (head === -1) return null;
    const size = Number(buffer.subarray(offset + 1, head).toString('utf8'));
    if (!Number.isInteger(size) || size < 0) throw new Error('fake redis: bad bulk length');
    const start = head + 2;
    // The bulk payload is bytes, so wait for payload + trailing CRLF in bytes.
    if (buffer.length < start + size + 2) return null;
    if (buffer[start + size] !== CRLF[0] || buffer[start + size + 1] !== CRLF[1]) {
      throw new Error('fake redis: bulk string is not CRLF terminated');
    }
    args.push(buffer.subarray(start, start + size).toString('utf8'));
    offset = start + size + 2;
  }
  return { args, rest: buffer.subarray(offset) };
}

// A stateful reader for a socket: feed raw chunks, get whole commands back.
export function respReader(): { feed: (chunk: Buffer | string) => string[][] } {
  let buffer: Buffer = Buffer.alloc(0);
  return {
    feed(chunk: Buffer | string): string[][] {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = buffer.length === 0 ? bytes : Buffer.concat([buffer, bytes]);
      const commands: string[][] = [];
      for (;;) {
        const read = readRespCommand(buffer);
        if (read === null) return commands;
        commands.push(read.args);
        buffer = read.rest;
      }
    },
  };
}

// The array-of-bulk-strings frame, for tests that drive a parser directly.
export function respCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from('*' + args.length + '\r\n', 'utf8')];
  for (const arg of args) {
    const bytes = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from('$' + bytes.length + '\r\n', 'utf8'), bytes, CRLF);
  }
  return Buffer.concat(parts);
}
