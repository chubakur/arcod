export async function decide(input, io) {
  const verdict = { ticket: input.ticket.id, label: input.label, words: input.summary.words };
  await io.set('verdict', String(input.label) + ':' + String(input.summary.words));
  return { result: verdict };
}
