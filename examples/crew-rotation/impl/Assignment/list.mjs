// The query travels to the adapter whole: the body never sorts or slices.
export async function list(input, io) {
  const page = await io.find('Crew', { order: 'name asc', limit: 20 });
  return { result: page };
}
