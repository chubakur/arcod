export async function summarize(input, io) {
  const stored = await io.fetch('Ticket', input.ticket.id);
  if (!stored) return { error: 'Internal' };
  const words = String(stored.subject).split(/\s+/).filter(Boolean).length;
  return { result: { ticket: stored.id, words } };
}
