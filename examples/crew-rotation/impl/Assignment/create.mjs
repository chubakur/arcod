// The rule is the schema's: the store refuses a second `nora` with Conflict,
// so the body only inserts.
export async function create(input, io) {
  const name = String(input.name || '').trim();
  const rank = String(input.rank || '').trim();
  if (!name || !rank) return { error: 'Invalid' };
  const stored = await io.insert('Crew', { id: io.new(), name, rank });
  return { result: stored };
}
