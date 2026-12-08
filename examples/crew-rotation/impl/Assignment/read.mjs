export async function read(input, io) {
  const id = String(input.id || '');
  if (!id) return { error: 'Invalid' };
  const row = await io.fetch('Crew', id);
  if (!row) return { error: 'NotFound' };
  return { result: row };
}
