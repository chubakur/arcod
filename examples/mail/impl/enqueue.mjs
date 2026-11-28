// Validate before writing: a malformed address would only fail inside the
// job, after the caller already got a 202 for a letter that can never send.
export async function enqueue(input, io) {
  const to = String(input.to || '').trim();
  const subject = String(input.subject || '');
  const text = String(input.text || '');
  if (!/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(to)) return { error: 'Invalid' };
  if (/[\r\n]/.test(subject)) return { error: 'Invalid' };
  const letter = { id: io.new(), to, subject, text, status: 'queued', attempts: 0 };
  await io.insert('Letter', letter);
  await io.queuePublish('letters', { id: letter.id });
  return { result: letter };
}
