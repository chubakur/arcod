// The job owns the retry: a relay that refuses the recipient or drops the
// connection throws Unavailable, the runtime requeues it, and the last
// attempt lands in the dead letter list. The row keeps the attempt count so
// a reader can tell queued from retrying from dead.
export async function deliver(input, io) {
  const id = String(input.id || '');
  const letter = await io.fetch('Letter', id);
  // Gone is not a failure: the caller removed it, so the message is acked.
  if (!letter) return;
  const attempts = Number(letter.attempts || 0) + 1;
  try {
    await io.mailSend({
      from: 'noreply@arcod.test',
      to: letter.to,
      subject: letter.subject,
      text: letter.text,
    });
  } catch (error) {
    await io.update('Letter', id, { status: 'retrying', attempts });
    throw error;
  }
  await io.update('Letter', id, { status: 'sent', attempts });
}
