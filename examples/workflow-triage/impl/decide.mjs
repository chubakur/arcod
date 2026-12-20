export async function decide(input, io) {
  const verdict = { ticket: input.ticket.id, label: input.label, words: input.summary.words };
  await io.set('verdict', JSON.stringify(verdict));
  return { result: verdict };
}
