// Vendored module body: shipped inside the module and spliced into the
// bundle the consuming build emits, never copied into the app's own impl/.
export async function ping() {
  return { result: 'pong from shared.orders' };
}
