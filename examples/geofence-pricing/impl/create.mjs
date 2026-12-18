export async function create(input, io) {
  const slug = String(input.slug || '').trim();
  const label = String(input.label || '').trim();
  if (!slug || !label) return { error: 'Invalid' };
  const stored = await io.insert('Zone', {
    id: io.new(),
    slug,
    label,
    priceCents: Number(input.priceCents) || 0,
  });
  return { result: stored };
}
