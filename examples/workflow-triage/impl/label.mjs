export async function label(input, io) {
  return { result: String(input.ticket.subject).length > 20 ? 'long' : 'short' };
}
