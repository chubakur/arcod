export async function peek(input, io) {
  const letter = await io.fetch('Letter', String(input.id || ''));
  if (!letter) return { error: 'NotFound' };
  return { result: letter };
}
