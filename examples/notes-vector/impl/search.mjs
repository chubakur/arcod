export async function search(input, io) {
  const q = String(input.q || '').trim();
  if (!q) return { error: 'Invalid' };
  const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 10;

  const vectors = await io.embed([q]);
  const query = vectors && vectors[0];
  if (!query || query.length === 0) return { error: 'Invalid' };

  // The store answers nearest first; the body only maps the rows it asked for.
  const hits = await io.vectorSearch('notes', query, { topK: limit });
  const items = (Array.isArray(hits) ? hits : []).map((hit) => ({
    id: hit.id,
    text: hit.metadata && typeof hit.metadata.text === 'string' ? hit.metadata.text : '',
    score: hit.score,
  }));
  return { result: { items } };
}
