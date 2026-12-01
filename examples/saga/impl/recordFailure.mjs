// The saga's failure hook (on failure: recordFailure). The runtime calls it
// once, after the completed steps were compensated, with the step that failed
// and its error -- so a compensated run leaves a row behind instead of only a
// log line.
export async function recordFailure(input, io) {
  const step = String(input.step || '').trim();
  if (!step) return { error: 'Invalid' };
  const row = await io.insert('Failure', { id: io.new(), step, error: String(input.error || '') });
  return { result: row };
}
