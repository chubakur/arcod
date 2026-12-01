// How many compensated runs left a failure row: the read side of the hook.
export async function failures(input, io) {
  const page = await io.find('Failure', {});
  return { result: (page.items || []).length };
}
