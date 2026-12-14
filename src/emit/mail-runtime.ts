// The runtime a generated service carries for the mail capability (B96): a
// zero-dependency SMTP client. Node ships net and tls, so a letter needs no
// package — EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA. The body never
// sees a relay: SMTP_HOST/PORT/SECURE/USER/PASSWORD come from the binding.
export function mailRuntime(): string {
  return `// ---------- mail (zero-dependency SMTP) ----------

const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 25);
const SMTP_SECURE = process.env.SMTP_SECURE === '1';
const SMTP_STARTTLS = process.env.SMTP_STARTTLS !== '0';
// A dev relay may carry a self-signed certificate. Off by default: a letter
// must not travel to a host that failed to prove who it is.
const SMTP_TLS_INSECURE = process.env.SMTP_TLS_INSECURE === '1';
// RFC 6066 forbids a ServerName that is an IP literal; the dev binding is an
// address, so the name is only offered when it is actually a name.
const SMTP_SERVER_NAME = /^[0-9.]+$|:/.test(SMTP_HOST) ? undefined : SMTP_HOST;
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASSWORD = process.env.SMTP_PASSWORD || '';
const SMTP_FROM = process.env.SMTP_FROM || '';
const SMTP_TIMEOUT_MS = Number(process.env.SMTP_TIMEOUT_MS || 10000);
// An address, not a display name: "Ann <a@b.c>" is a header, and a header is
// how a newline gets into From.
const MAIL_ADDRESS = /^[^\\s@<>(),;:"]+@[^\\s@<>(),;:"]+\\.[^\\s@<>(),;:"]+$/;

function mailError(kind, message) {
  const error = new Error(message);
  error.error = kind;
  return error;
}

function mailAddress(value, field) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw mailError('Invalid', 'mail: ' + field + ' is required');
  if (text.length > 320 || !MAIL_ADDRESS.test(text)) throw mailError('Invalid', 'mail: ' + field + ' is not an address: ' + JSON.stringify(value));
  return text;
}

// A recipient is one address or a list; cc and bcc are lists. A list is
// never empty and one bad element refuses the whole letter before the relay
// sees a command, naming the address (B297).
function mailRecipients(value, field, required) {
  if (value === undefined || value === null) {
    if (required) throw mailError('Invalid', 'mail: ' + field + ' is required');
    return [];
  }
  if (!Array.isArray(value)) {
    if (!required) throw mailError('Invalid', 'mail: ' + field + ' must be a list of addresses');
    return [mailAddress(value, field)];
  }
  if (value.length === 0) throw mailError('Invalid', 'mail: ' + field + ' must not be empty');
  return value.map((item, index) => mailAddress(item, field + '[' + index + ']'));
}

// Header injection: a subject with a line break adds headers or a second
// letter, so the check is on the header text, not only on addresses.
function mailHeaderText(value, field) {
  const text = typeof value === 'string' ? value : null;
  if (text === null) throw mailError('Invalid', 'mail: ' + field + ' must be a string');
  if (/[\\r\\n]/.test(text)) throw mailError('Invalid', 'mail: ' + field + ' must not contain a line break');
  return text;
}

// Cyrillic survives as an RFC 2047 word. A raw UTF-8 Subject is left to the
// relay, and Mailpit then shows mojibake instead of the letter's own words.
function mailSubject(value) {
  const text = mailHeaderText(value, 'subject');
  const ascii = /^[\\x20-\\x7e]*$/.test(text);
  return ascii ? text : '=?UTF-8?B?' + Buffer.from(text, 'utf8').toString('base64') + '?=';
}

// The capabilities an EHLO answer advertises: names on the left, and the
// mechanisms of AUTH on its own line.
function mailCaps(answer) {
  const names = new Set();
  const auth = new Set();
  for (const line of answer.lines.slice(1)) {
    const parts = line.trim().split(/\\s+/);
    if (parts.length === 0 || !parts[0]) continue;
    const name = parts[0].toUpperCase();
    names.add(name);
    if (name === 'AUTH') for (const mech of parts.slice(1)) auth.add(mech.toUpperCase());
  }
  return { names: names, auth: auth };
}

function mailSession() {
  let socket = null;
  let buffer = '';
  let waiter = null;
  let dead = null;
  let finished = false;
  const tlsModule = process.getBuiltinModule('node:tls');
  const netModule = process.getBuiltinModule('node:net');
  // Everything the driver needs comes from the runtime itself, so the adapter
  // is testable without the rest of the generated service around it.
  const cryptoModule = process.getBuiltinModule('node:crypto');

  function fail(error) {
    if (!dead) dead = error;
    const waiting = waiter;
    waiter = null;
    if (waiting) waiting.reject(dead);
    if (socket && !finished) socket.destroy();
  }

  // One full reply: 250 answers are multi-line, and only the line with a space
  // after the code ends it. A partial answer leaves the buffer untouched.
  function take() {
    let rest = buffer;
    let code = null;
    const lines = [];
    for (;;) {
      const end = rest.indexOf('\\n');
      if (end < 0) return null;
      const line = rest.slice(0, end).replace(/\\r$/, '');
      rest = rest.slice(end + 1);
      const match = /^([0-9]{3})([ -])(.*)$/.exec(line);
      if (!match) return null;
      if (code === null) code = match[1];
      if (match[1] !== code) return null;
      lines.push(match[3]);
      if (match[2] === ' ') {
        buffer = rest;
        return { code: Number(code), lines: lines };
      }
    }
  }

  function reply() {
    if (dead) return Promise.reject(dead);
    const ready = take();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => { waiter = { resolve: resolve, reject: reject }; });
  }

  function drain() {
    if (!waiter) return;
    const ready = take();
    if (!ready) return;
    const waiting = waiter;
    waiter = null;
    waiting.resolve(ready);
  }

  function attach(target) {
    target.setTimeout(SMTP_TIMEOUT_MS);
    target.on('data', (chunk) => { buffer += chunk.toString('latin1'); drain(); });
    target.on('error', (error) => fail(mailError('Unavailable', 'mail: ' + (error && error.message ? error.message : String(error)))));
    target.on('timeout', () => fail(mailError('Unavailable', 'mail: no answer from ' + SMTP_HOST + ':' + SMTP_PORT + ' in ' + SMTP_TIMEOUT_MS + 'ms')));
    target.on('close', () => {
      if (socket === target && !finished) fail(mailError('Unavailable', 'mail: the connection closed before the letter was accepted'));
    });
  }

  async function expect(step, classes) {
    const answer = await reply();
    if (!classes.includes(Math.floor(answer.code / 100))) {
      throw mailError('Unavailable', 'mail: ' + step + ' was refused: ' + answer.code + ' ' + answer.lines.join(' '));
    }
    return answer;
  }

  function write(line) { socket.write(line + '\\r\\n'); }

  async function upgrade() {
    const plain = socket;
    // A null socket silences the plain socket's close handler; the TLS socket
    // takes the name before the promise settles so a late close cannot fail it.
    socket = null;
    buffer = '';
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('close');
    const secured = tlsModule.connect({ socket: plain, servername: SMTP_SERVER_NAME, rejectUnauthorized: !SMTP_TLS_INSECURE });
    socket = secured;
    attach(secured);
    await new Promise((resolve, reject) => {
      secured.once('secureConnect', resolve);
      secured.once('error', (error) => reject(mailError('Unavailable', 'mail: STARTTLS failed: ' + (error && error.message ? error.message : String(error)))));
    });
  }

  async function authenticate(caps) {
    if (!SMTP_USER) return;
    if (caps.auth.size === 0) throw mailError('Unavailable', 'mail: ' + SMTP_HOST + ' offers no AUTH but SMTP_USER is set');
    if (caps.auth.has('PLAIN')) {
      write('AUTH PLAIN ' + Buffer.from('\\0' + SMTP_USER + '\\0' + SMTP_PASSWORD, 'utf8').toString('base64'));
      await expect('AUTH PLAIN', [2]);
      return;
    }
    if (caps.auth.has('LOGIN')) {
      write('AUTH LOGIN');
      await expect('AUTH LOGIN', [3]);
      write(Buffer.from(SMTP_USER, 'utf8').toString('base64'));
      await expect('AUTH LOGIN user', [3]);
      write(Buffer.from(SMTP_PASSWORD, 'utf8').toString('base64'));
      await expect('AUTH LOGIN password', [2]);
      return;
    }
    throw mailError('Unavailable', 'mail: ' + SMTP_HOST + ' offers only ' + Array.from(caps.auth).join(', ') + '; PLAIN or LOGIN is required');
  }

  return {
    async open() {
      if (!SMTP_HOST) throw mailError('Unavailable', 'mail: SMTP_HOST is not set');
      await new Promise((resolve, reject) => {
        const options = { host: SMTP_HOST, port: SMTP_PORT };
        socket = SMTP_SECURE
          ? tlsModule.connect(Object.assign({ servername: SMTP_SERVER_NAME, rejectUnauthorized: !SMTP_TLS_INSECURE }, options))
          : netModule.connect(options);
        attach(socket);
        socket.once('error', (error) => reject(mailError('Unavailable', 'mail: ' + (error && error.message ? error.message : String(error)))));
        socket.once(SMTP_SECURE ? 'secureConnect' : 'connect', resolve);
      });
      await expect('greeting', [2]);
    },
    async hello() {
      write('EHLO arcod');
      let caps = mailCaps(await expect('EHLO', [2]));
      if (!SMTP_SECURE && SMTP_STARTTLS && caps.names.has('STARTTLS')) {
        write('STARTTLS');
        await expect('STARTTLS', [2]);
        await upgrade();
        write('EHLO arcod');
        caps = mailCaps(await expect('EHLO', [2]));
      }
      await authenticate(caps);
    },
    async deliver(from, to, cc, bcc, subject, text) {
      write('MAIL FROM:<' + from + '>');
      await expect('MAIL FROM', [2]);
      for (const recipient of to.concat(cc, bcc)) {
        write('RCPT TO:<' + recipient + '>');
        await expect('RCPT TO', [2, 3]);
      }
      write('DATA');
      await expect('DATA', [3]);
      // The body travels base64 so an eight-bit line, a lone dot and a very
      // long line all stop being the transport's problem.
      const body = Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\\r\\n');
      const head = [
        'Date: ' + new Date().toUTCString(),
        'From: ' + from,
        'To: ' + to.join(', '),
        'Subject: ' + subject,
        'Message-ID: <' + cryptoModule.randomUUID() + '@arcod>',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
      ];
      if (cc.length) head.splice(3, 0, 'Cc: ' + cc.join(', '));
      const joined = head.join('\\r\\n');
      socket.write(joined + '\\r\\n\\r\\n' + body + '\\r\\n.\\r\\n');
      await expect('the letter', [2]);
    },
    async quit() {
      finished = true;
      try { write('QUIT'); } catch (error) {}
      if (socket) socket.end();
    },
    close() {
      finished = true;
      if (socket) socket.destroy();
    },
  };
}

async function mailSend(message) {
  if (!message || typeof message !== 'object') throw mailError('Invalid', 'mail: the letter must be an object { from, to, cc, bcc, subject, text }');
  const from = mailAddress(message.from == null || message.from === '' ? SMTP_FROM : message.from, 'from');
  const to = mailRecipients(message.to, 'to', true);
  const cc = mailRecipients(message.cc, 'cc', false);
  const bcc = mailRecipients(message.bcc, 'bcc', false);
  const subject = mailSubject(message.subject == null ? '' : message.subject);
  const text = typeof message.text === 'string' ? message.text : null;
  if (text === null) throw mailError('Invalid', 'mail: text must be a string');
  const session = mailSession();
  try {
    await session.open();
    await session.hello();
    await session.deliver(from, to, cc, bcc, subject, text);
    await session.quit();
  } catch (error) {
    session.close();
    if (error && (error.error === 'Invalid' || error.error === 'Unavailable')) throw error;
    throw mailError('Unavailable', 'mail: ' + (error && error.message ? error.message : String(error)));
  }
}
`;
}
