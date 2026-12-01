// The hook's read side, narrowed to one step: examples of a service share its
// store, so "how many failures exist" is not an assertion a single example can
// make. The step is what the saga hands the hook, so it names one run.
export async function failuresOf(input, io) {
  const step = String(input.step || '').trim();
  const page = await io.find('Failure', { where: { step } });
  return { result: (page.items || []).length };
}
