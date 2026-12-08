// One text in, one vector out. The adapter stores both, so a later search
// returns the text without a second fetch.
export async function add(input, io) {
  const text = String(input.text || '').trim();
  if (!text) return { error: 'Invalid' };

  const vectors = await io.embed([text]);
  const vector = vectors && vectors[0];
  if (!vector || vector.length === 0) return { error: 'Invalid' };

  const id = await io.new();
  await io.vectorUpsert('notes', id, vector, { text });
  return { result: { id, dim: vector.length } };
}
