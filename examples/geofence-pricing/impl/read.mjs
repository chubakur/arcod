export async function read(input, io) {
  const zone = await io.fetch('Zone', String(input.id || ''));
  if (!zone) return { error: 'NotFound' };
  return { result: zone };
}
