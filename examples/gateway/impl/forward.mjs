// A gateway is read-only about its own contract: it checks the caller, counts
// the request and hands the method, the path it was asked for and the payload
// to the host the bind named. It never learns a URL, so it cannot reach a host
// the environment did not declare.
export async function forward(input, io) {
  const r = request();
  const key = String(r.headers["x-api-key"] || input.apiKey || "").trim();
  if (key === "") throw Object.assign(new Error("missing api key"), { error: "Unauthorized" });
  // One counter per key: the third request in the window is refused before
  // the upstream sees it. The counter is a bare integer at the raw key, the
  // same primitive every kit moves (B174).
  const used = await io.counter("quota:" + key, 1);
  if (used > 2) throw Object.assign(new Error("quota exceeded for " + key), { error: "TooManyRequests" });
  const payload = input.payload == null ? null : String(input.payload);
  const receipt = await io.call("upstream", r.method, r.suffix, payload, { "content-type": "application/json" });
  return { result: receipt };
}
