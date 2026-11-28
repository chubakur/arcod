export async function dead(input, io) {
  return { result: { items: await io.dead('letters') } };
}
