export async function price(input, io) {
  const plan = String(input.plan || '');
  if (!plan) return { error: 'Invalid' };

  let quote;
  try {
    const out = await io.remote('Insurer', 'quote', { plan });
    quote = out.body;
  } catch (error) {
    return { error: 'Unavailable' };
  }

  await io.set('quote:' + plan, JSON.stringify(quote));
  return { result: quote };
}
