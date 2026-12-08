// The runtime a generated service carries for the vector capability (B276):
// embeddings live in Postgres with the pgvector extension, and the adapter
// owns the table, the distance operator and the ANN index. A body names a
// collection and asks for the nearest rows; it never sees SQL, a dimension
// limit or a vendor.
//
// The client is PgConnection from pg-store.ts — the same hand-written wire
// client the sql capability uses, so a vector-only service still ships with
// no dependencies. That class is spliced into the service by service.ts when
// this source is present.
export function vectorRuntime(): string {
  return `// ---------- vector (pgvector) ----------

const VECTOR_URL = process.env.VECTOR_URL || '';
const VECTOR_DIM = Number(process.env.VECTOR_DIM || 0);
const VECTOR_TIMEOUT_MS = Number(process.env.VECTOR_TIMEOUT_MS || 5000);
// arcod test and a laptop run have no pgvector container. VECTOR_DRIVER=memory
// keeps the same contract in process: same validation, same score and order,
// so an example or a test runs without a dependency and the body cannot tell
// the two apart.
const VECTOR_DRIVER = String(process.env.VECTOR_DRIVER || '');
const VECTOR_MEMORY = new Map();
let vectorReady = null;

function vectorMemoryStore(collection) {
  let rows = VECTOR_MEMORY.get(collection);
  if (!rows) {
    rows = new Map();
    VECTOR_MEMORY.set(collection, rows);
  }
  return rows;
}

function vectorCosine(left, right) {
  const size = Math.min(left.length, right.length);
  let dot = 0;
  let lnorm = 0;
  let rnorm = 0;
  for (let index = 0; index < size; index += 1) {
    dot += left[index] * right[index];
    lnorm += left[index] * left[index];
    rnorm += right[index] * right[index];
  }
  if (lnorm === 0 || rnorm === 0) return 0;
  return dot / (Math.sqrt(lnorm) * Math.sqrt(rnorm));
}

// A filter is a containment test, exactly as metadata @> filter on Postgres.
function vectorMatches(metadata, filter) {
  if (filter == null) return true;
  for (const [key, value] of Object.entries(filter)) {
    if (!metadata || metadata[key] !== value) return false;
  }
  return true;
}

// A vector literal is numbers and brackets only: it is spliced into SQL, so
// anything else (an object, NaN, Infinity) is refused as Invalid before the
// quote is built. A declared dim is a promise about every vector in the
// collection, and the check runs here as well as in the model (A139).
function vectorLiteral(embedding, what) {
  if (!Array.isArray(embedding)) {
    throw new ArcodError('Invalid', { message: 'vector ' + what + ': embedding must be a list of numbers' });
  }
  if (embedding.length === 0) {
    throw new ArcodError('Invalid', { message: 'vector ' + what + ': embedding is empty' });
  }
  if (VECTOR_DIM > 0 && embedding.length !== VECTOR_DIM) {
    throw new ArcodError('Invalid', {
      message: 'vector ' + what + ': embedding has ' + embedding.length + ' dimensions, the binding declares ' + VECTOR_DIM,
    });
  }
  const parts = [];
  for (const value of embedding) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ArcodError('Invalid', { message: 'vector ' + what + ': embedding holds a value that is not a number' });
    }
    parts.push(String(value));
  }
  return '[' + parts.join(',') + ']';
}

function vectorQuote(value) {
  return "'" + String(value).split("'").join("''") + "'";
}

function vectorCollectionName(name, what) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new ArcodError('Invalid', { message: 'vector ' + what + ': collection must be a non-empty string' });
  }
  return name;
}

function vectorMetadata(metadata, what) {
  if (metadata == null) return '{}';
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new ArcodError('Invalid', { message: 'vector ' + what + ': metadata must be an object' });
  }
  try {
    return JSON.stringify(metadata);
  } catch {
    throw new ArcodError('Invalid', { message: 'vector ' + what + ': metadata is not JSON' });
  }
}

async function vectorDb() {
  if (!VECTOR_URL) {
    throw new ArcodError('Unavailable', { message: 'vector: VECTOR_URL is not set: bind a pgvector provider to the service' });
  }
  if (!vectorReady) {
    vectorReady = (async () => {
      const db = new PgConnection(VECTOR_URL);
      await db.connect(VECTOR_TIMEOUT_MS);
      // The extension ships in the pgvector image. One table holds every
      // collection: the pair (collection, id) is the key, so a second upsert
      // replaces the vector and the metadata instead of appending a copy.
      await db.query('CREATE EXTENSION IF NOT EXISTS vector', VECTOR_TIMEOUT_MS);
      await db.query(
        'CREATE TABLE IF NOT EXISTS arcod_vectors (' +
          'collection text NOT NULL, id text NOT NULL, embedding vector NOT NULL, metadata jsonb NOT NULL, ' +
          'PRIMARY KEY (collection, id))',
        VECTOR_TIMEOUT_MS,
      );
      // HNSW is the ANN index: a search walks the graph in distance order
      // instead of comparing the query with every stored vector.
      await db.query(
        'CREATE INDEX IF NOT EXISTS arcod_vectors_embedding_idx ON arcod_vectors USING hnsw (embedding vector_cosine_ops)',
        VECTOR_TIMEOUT_MS,
      );
      return db;
    })().catch((error) => {
      // A failed setup must not leave a half-built promise behind: the next
      // call retries instead of rejecting with the first error forever.
      vectorReady = null;
      throw error;
    });
  }
  return await vectorReady;
}

async function vectorUpsert(collection, id, embedding, metadata) {
  const name = vectorCollectionName(collection, 'upsert');
  const key = vectorCollectionName(id, 'upsert id');
  const text = vectorLiteral(embedding, 'upsert');
  const meta = vectorMetadata(metadata, 'upsert');
  if (VECTOR_DRIVER === 'memory') {
    vectorMemoryStore(name).set(key, { embedding: embedding.slice(), metadata: metadata == null ? {} : Object.assign({}, metadata) });
    return;
  }
  const db = await vectorDb();
  await db.query(
    'INSERT INTO arcod_vectors (collection, id, embedding, metadata) VALUES (' +
      vectorQuote(name) + ', ' + vectorQuote(key) + ', ' + vectorQuote(text) + '::vector, ' + vectorQuote(meta) + '::jsonb) ' +
      'ON CONFLICT (collection, id) DO UPDATE SET embedding = EXCLUDED.embedding, metadata = EXCLUDED.metadata',
    VECTOR_TIMEOUT_MS,
  );
}

async function vectorSearch(collection, embedding, options) {
  const name = vectorCollectionName(collection, 'search');
  const text = vectorLiteral(embedding, 'search');
  const opts = options && typeof options === 'object' ? options : {};
  const topK = opts.topK == null ? 10 : Number(opts.topK);
  if (!Number.isInteger(topK) || topK < 1 || topK > 1000) {
    throw new ArcodError('Invalid', { message: 'vector search: topK must be an integer between 1 and 1000' });
  }
  // A filter is a containment test on the metadata document: { tenant: 'a' }
  // keeps the rows whose metadata holds that pair. It narrows the set before
  // the distance test, so a filtered search still answers topK rows.
  let where = 'collection = ' + vectorQuote(name);
  if (opts.filter != null) {
    if (typeof opts.filter !== 'object' || Array.isArray(opts.filter)) {
      throw new ArcodError('Invalid', { message: 'vector search: filter must be an object' });
    }
    where += ' AND metadata @> ' + vectorQuote(JSON.stringify(opts.filter)) + '::jsonb';
  }
  if (VECTOR_DRIVER === 'memory') {
    const answer = [];
    for (const [id, row] of vectorMemoryStore(name)) {
      if (!vectorMatches(row.metadata, opts.filter)) continue;
      answer.push({ id, score: vectorCosine(embedding, row.embedding), metadata: row.metadata });
    }
    answer.sort((left, right) => right.score - left.score);
    return answer.slice(0, topK);
  }
  const db = await vectorDb();
  const answer = await db.query(
    'SELECT id, metadata::text, 1 - (embedding <=> ' + vectorQuote(text) + '::vector) AS score ' +
      'FROM arcod_vectors WHERE ' + where + ' ' +
      'ORDER BY embedding <=> ' + vectorQuote(text) + '::vector LIMIT ' + topK,
    VECTOR_TIMEOUT_MS,
  );
  return answer.rows.map((row) => {
    let metadata = {};
    try {
      metadata = row[1] == null ? {} : JSON.parse(String(row[1]));
    } catch {
      metadata = {};
    }
    return { id: String(row[0]), score: Number(row[2]), metadata };
  });
}

// Assigned, not declared: the template owns the name and calls it only when
// this adapter is present, so a /healthz of any other service is unchanged.
vectorProbe = async function () {
  if (VECTOR_DRIVER === 'memory') return;
  const db = await vectorDb();
  await db.query('SELECT 1', VECTOR_TIMEOUT_MS);
};
`;
}
