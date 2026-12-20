export async function intake(input, io) {
  const subject = String(input.subject || 'workflow demo');
  return { result: await io.insert('Ticket', { id: io.new(), subject }) };
}
