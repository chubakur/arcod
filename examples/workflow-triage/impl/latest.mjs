export async function latest(input, io) {
  return { result: String((await io.get('verdict')) || '') };
}
