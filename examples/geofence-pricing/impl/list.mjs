export async function list(input, io) {
  const where = input.label ? { label: String(input.label) } : {};
  const page = await io.find('Zone', { where, order: 'slug asc', limit: 50 });
  return { result: page };
}
