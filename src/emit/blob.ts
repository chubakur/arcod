// S3 with SigV4, hand-written: the generated service stays dependency-free.
export const BLOB_SOURCE = `// ---------- blob ----------

const S3_ENDPOINT = (process.env.S3_ENDPOINT || 'http://s3:9000').replace(/[/]+$/, '');
const S3_BUCKET = process.env.S3_BUCKET || 'files';
const S3_ACCESS = process.env.S3_ACCESS_KEY || 'minio';
const S3_SECRET = process.env.S3_SECRET_KEY || 'minio123';
const S3_REGION = process.env.S3_REGION || 'us-east-1';
const BLOB_MEMORY = process.env.BLOB_DRIVER === 'memory';
// B197: one key contract across runtimes. The body names the object it wants
// (attestations/b1.txt); a deployment can put every object under a namespace
// with BLOB_PREFIX, and the memory driver applies the same prefix so a test
// sees the key the bucket would see.
const BLOB_PREFIX = process.env.BLOB_PREFIX || '';
const blobMemory = new Map();
// Bytes and text are separate maps: a caller that asked for a string must not
// receive a Buffer, and a byte round-trip must not pass through UTF-8.
const blobMemoryBytes = new Map();
let bucketReady = false;

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest();
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function payloadBytes(body) {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.from(String(body), 'utf8');
}

function amzStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/[.][0-9]{3}/, '');
}

async function s3Request(method, key, body, type) {
  const url = new URL(S3_ENDPOINT);
  const path = '/' + S3_BUCKET + (key ? '/' + key : '');
  // SigV4 covers the bytes that travel: String(body) turned Uint8Array
  // [0x00, 0xFF] into '0,255' and signed that instead (B79).
  const payload = payloadBytes(body);
  const stamp = amzStamp();
  const date = stamp.slice(0, 8);
  const payloadHash = sha256(payload);
  const canonicalHeaders = 'host:' + url.host + '\\n'
    + 'x-amz-content-sha256:' + payloadHash + '\\n'
    + 'x-amz-date:' + stamp + '\\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = method + '\\n' + path + '\\n\\n' + canonicalHeaders + '\\n' + signedHeaders + '\\n' + payloadHash;
  const scope = date + '/' + S3_REGION + '/s3/aws4_request';
  const stringToSign = 'AWS4-HMAC-SHA256\\n' + stamp + '\\n' + scope + '\\n' + sha256(canonicalRequest);
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + S3_SECRET, date), S3_REGION), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': stamp,
    authorization: 'AWS4-HMAC-SHA256 Credential=' + S3_ACCESS + '/' + scope
      + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
  };
  if (type) headers['content-type'] = type;
  return fetch(S3_ENDPOINT + path, {
    method,
    headers,
    body: method === 'PUT' || method === 'POST' ? payload : undefined,
  });
}

async function ensureBucket() {
  if (bucketReady) return;
  const response = await s3Request('PUT', '', '', '');
  if (!response.ok && response.status !== 409) throw new Error('blob: bucket ' + response.status);
  bucketReady = true;
}

async function blobPut(key, value, type) {
  key = BLOB_PREFIX + String(key);
  if (BLOB_MEMORY) {
    blobMemory.set(key, { value: String(value), type: type || 'text/plain' });
    return;
  }
  await ensureBucket();
  const response = await s3Request('PUT', key, value, type || 'application/octet-stream');
  if (!response.ok) throw new Error('blob: put ' + response.status);
}

// bytes in, bytes out (B79): no String(), no .text().
async function blobPutBytes(key, value, type) {
  key = BLOB_PREFIX + String(key);
  const bytes = payloadBytes(value);
  if (BLOB_MEMORY) {
    blobMemoryBytes.set(key, { value: Buffer.from(bytes), type: type || 'application/octet-stream' });
    return;
  }
  await ensureBucket();
  const response = await s3Request('PUT', key, bytes, type || 'application/octet-stream');
  if (!response.ok) throw new Error('blob: put ' + response.status);
}

async function blobGet(key) {
  key = BLOB_PREFIX + String(key);
  if (BLOB_MEMORY) {
    const item = blobMemory.get(key);
    return item ? item.value : null;
  }
  const response = await s3Request('GET', key, null, '');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('blob: get ' + response.status);
  return response.text();
}

async function blobGetBytes(key) {
  key = BLOB_PREFIX + String(key);
  if (BLOB_MEMORY) {
    const item = blobMemoryBytes.get(key);
    return item ? Buffer.from(item.value) : null;
  }
  const response = await s3Request('GET', key, null, '');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('blob: get ' + response.status);
  return Buffer.from(await response.arrayBuffer());
}

async function blobDelete(key) {
  key = BLOB_PREFIX + String(key);
  if (BLOB_MEMORY) {
    blobMemory.delete(key);
    blobMemoryBytes.delete(key);
    return;
  }
  await s3Request('DELETE', key, null, '');
}
`;

// B205: reading a tree of objects needs a listing, not one hard-coded name at a
// time. Everything lives beside BLOB_SOURCE because the generated service puts
// both constants in one file and function declarations hoist.
export const BLOB_SURFACE_SOURCE = `// ---------- blob surface (B205) ----------

// Entities are replaced in the reverse order of escaping: amp last, or a key
// that really spells lt (escaped once more) would decode to a bracket and
// name an object that is not there. No backticks here: this text lives in a
// template literal.
function decodeXml(value) {
  return value.split('&lt;').join('<').split('&gt;').join('>').split('&amp;').join('&');
}

// A listing document is small and fixed; indexOf parsing keeps the generated
// service free of a regex the reader has to decode.
function xmlBlocks(text, tag) {
  const out = [];
  const open = '<' + tag + '>';
  const close = '</' + tag + '>';
  let at = 0;
  for (;;) {
    const start = text.indexOf(open, at);
    if (start < 0) break;
    const end = text.indexOf(close, start);
    if (end < 0) break;
    out.push(text.slice(start + open.length, end));
    at = end + close.length;
  }
  return out;
}

function xmlValue(text, tag) {
  const blocks = xmlBlocks(text, tag);
  return blocks.length > 0 ? blocks[0] : null;
}

function blobQuery(pairs) {
  return pairs
    .map((pair) => [encodeURIComponent(pair[0]), encodeURIComponent(pair[1])])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map((pair) => pair[0] + '=' + pair[1])
    .join('&');
}

function blobSigningKey(date) {
  return hmac(hmac(hmac(hmac('AWS4' + S3_SECRET, date), S3_REGION), 's3'), 'aws4_request');
}

async function s3ListRequest(prefix, limit, cursor) {
  const url = new URL(S3_ENDPOINT);
  const path = '/' + S3_BUCKET;
  const pairs = [['list-type', '2'], ['max-keys', String(limit)]];
  if (prefix) pairs.push(['prefix', prefix]);
  if (cursor) pairs.push(['continuation-token', cursor]);
  const query = blobQuery(pairs);
  const payloadHash = sha256('');
  const stamp = amzStamp();
  const date = stamp.slice(0, 8);
  const canonicalHeaders = 'host:' + url.host + '\\n'
    + 'x-amz-content-sha256:' + payloadHash + '\\n'
    + 'x-amz-date:' + stamp + '\\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = 'GET\\n' + path + '\\n' + query + '\\n' + canonicalHeaders + '\\n' + signedHeaders + '\\n' + payloadHash;
  const scope = date + '/' + S3_REGION + '/s3/aws4_request';
  const stringToSign = 'AWS4-HMAC-SHA256\\n' + stamp + '\\n' + scope + '\\n' + sha256(canonicalRequest);
  const signature = createHmac('sha256', blobSigningKey(date)).update(stringToSign).digest('hex');
  return fetch(S3_ENDPOINT + path + '?' + query, {
    method: 'GET',
    headers: {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': stamp,
      authorization: 'AWS4-HMAC-SHA256 Credential=' + S3_ACCESS + '/' + scope
        + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    },
  });
}

// One page at a time: a bucket can hold more keys than a body may hold in one
// response, so the caller gets next and asks again. The memory driver mirrors
// the shape with the last key as its cursor, so a test never needs S3.
async function blobList(prefix, limit, cursor) {
  const wanted = BLOB_PREFIX + String(prefix == null ? '' : prefix);
  const max = Math.max(1, Math.min(1000, Number(limit) || 100));
  if (BLOB_MEMORY) {
    const items = new Map();
    for (const entry of blobMemory) items.set(entry[0], { size: Buffer.byteLength(entry[1].value), type: entry[1].type });
    for (const entry of blobMemoryBytes) items.set(entry[0], { size: entry[1].value.length, type: entry[1].type });
    const after = cursor ? String(cursor) : '';
    const keys = Array.from(items.keys()).filter((key) => key.startsWith(wanted) && key > after).sort();
    const page = keys.slice(0, max);
    return {
      items: page.map((key) => ({ key: key.slice(BLOB_PREFIX.length), size: items.get(key).size, type: items.get(key).type })),
      next: keys.length > page.length ? page[page.length - 1] : null,
    };
  }
  await ensureBucket();
  const response = await s3ListRequest(wanted, max, cursor ? String(cursor) : '');
  if (!response.ok) throw new Error('blob: list ' + response.status);
  const text = await response.text();
  const items = xmlBlocks(text, 'Contents').map((block) => {
    const key = decodeXml(xmlValue(block, 'Key') || '');
    return { key: key.slice(BLOB_PREFIX.length), size: Number(xmlValue(block, 'Size') || 0), type: null };
  });
  const more = (xmlValue(text, 'IsTruncated') || '') === 'true';
  return { items: items, next: more ? xmlValue(text, 'NextContinuationToken') : null };
}

// HEAD, not GET: the size and type are metadata, and a caller that wanted the
// bytes would have asked for them (B205).
async function blobStat(key) {
  key = BLOB_PREFIX + String(key);
  if (BLOB_MEMORY) {
    const bytes = blobMemoryBytes.get(key);
    if (bytes) return { size: bytes.value.length, type: bytes.type };
    const text = blobMemory.get(key);
    if (text) return { size: Buffer.byteLength(text.value), type: text.type };
    return null;
  }
  const response = await s3Request('HEAD', key, null, '');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('blob: stat ' + response.status);
  return {
    size: Number(response.headers.get('content-length') || 0),
    type: response.headers.get('content-type'),
  };
}

// The body never sees the bucket or the credentials: it names the object and
// the method, and gets a URL that is valid for ttlSeconds (default 15 min).
// A memory driver cannot presign anything, and saying so beats a URL that
// points at a map.
function blobSign(key, method, ttlSeconds) {
  if (BLOB_MEMORY) {
    throw new Error('blobSign needs an S3 bucket; BLOB_DRIVER=memory cannot presign');
  }
  const verb = String(method || 'GET').toUpperCase();
  const ttl = Math.max(1, Math.min(604800, Number(ttlSeconds) || 900));
  const url = new URL(S3_ENDPOINT);
  const path = '/' + S3_BUCKET + '/' + BLOB_PREFIX + String(key);
  const stamp = amzStamp();
  const date = stamp.slice(0, 8);
  const scope = date + '/' + S3_REGION + '/s3/aws4_request';
  const query = blobQuery([
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', S3_ACCESS + '/' + scope],
    ['X-Amz-Date', stamp],
    ['X-Amz-Expires', String(ttl)],
    ['X-Amz-SignedHeaders', 'host'],
  ]);
  const canonicalRequest = verb + '\\n' + path + '\\n' + query + '\\n'
    + 'host:' + url.host + '\\n' + '\\n' + 'host' + '\\n' + 'UNSIGNED-PAYLOAD';
  const stringToSign = 'AWS4-HMAC-SHA256\\n' + stamp + '\\n' + scope + '\\n' + sha256(canonicalRequest);
  const signature = createHmac('sha256', blobSigningKey(date)).update(stringToSign).digest('hex');
  return S3_ENDPOINT + path + '?' + query + '&X-Amz-Signature=' + signature;
}
`;
