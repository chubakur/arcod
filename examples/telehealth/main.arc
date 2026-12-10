module telehealth @0.1.0 {
}

// A module can be several files: the entry keeps the shared types, errors and
// the vendor, and each service lives next to its own kit (B278). The line
// numbers below stay the ones of the file that wrote them, so a diagnostic
// points at coverage.arc, not at this wrapper.
include "./coverage.arc"
include "./claims.arc"

use capability arcod.std.kv @1

type Quote = { plan: string, cents: int }

error Invalid
error Unavailable status 502

// The vendor. Two internal services call it, and both need its address: the
// environment binds it once, every caller reads INSURER_URL (B280).
external service Insurer : http {
  contract {
    op quote(plan: string) -> Quote {
      route: "POST /v1/quote"
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  // One address for the vendor; the rewrite to host.docker.internal makes it
  // reachable from every container.
  bind Insurer -> endpoint(url: "http://localhost:9100")
  deploy docker
}
