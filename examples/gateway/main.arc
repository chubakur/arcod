module gateway @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-03"
  }
}

// B207: an API gateway reads the request itself. The route takes every method
// and the rest of the path, the body checks the caller, counts the request
// and hands it to the host the bind owns. Nothing here fetches a URL: the
// bind names the host, the body names the path it was asked for.
use capability arcod.std.endpoint @1

use capability arcod.std.kv @1

type Receipt = { status: int, body: string }

error Unauthorized status 401
error TooManyRequests status 429
error Unavailable status 503

service Gateway : http {
  uses store: kv
  uses upstream: endpoint

  effects {
    allow store.counter, upstream.call
  }

  contract {
    // One route, every method. `apiKey` is the fallback a caller without
    // headers has (the example runner sends no X-Api-Key); a real client
    // sends the header, and the header wins. `payload` is the text the
    // upstream gets; the answer is the upstream's own status and body.
    public op forward(apiKey: string?, payload: string?) -> Receipt {
      route: "ANY /gateway/*"
      effects: store.counter, upstream.call
      errors: Unauthorized, TooManyRequests, Unavailable
      // The caller sees the upstream's status, not a local 200: a 502 from
      // the host is a 502 here, and the receipt keeps the body verbatim.
      relay: status
    }
  }

  examples {

    // No key, no upstream call: the refusal is the declared 401.
    example missing_key {
      when {
        let answer = forward(null, "hello")
      }
      then {
        answer is Unauthorized
      }
    }

    // The demo binds no upstream, so a paid request answers the declared
    // 503; the third call for the same key is over the quota and never
    // leaves the service.
    example quota_stops_before_the_host {
      when {
        let first = forward("k-quota", "one")
        let second = forward("k-quota", "two")
        let third = forward("k-quota", "three")
      }
      then {
        first is Unavailable
        third is TooManyRequests
      }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind upstream -> endpoint(url: "https://api.example.com")
  deploy docker
}
