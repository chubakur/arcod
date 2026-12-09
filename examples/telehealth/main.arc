module telehealth @0.1.0 {
}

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

service Coverage : http {
  uses store: kv

  effects {
    allow store.set, Insurer.quote
  }

  contract {
    public op price(plan: string) -> Quote {
      route: "POST /v1/price"
      effects: store.set, Insurer.quote
      errors: Invalid, Unavailable
      post: result != null
      on error Invalid: plan != null
      on error Unavailable: plan != null
    }
  }

  examples {

    // A missing plan is refused before the vendor is called.
    example rejects_empty {
      when {
        let out = price("")
      }
      then {
        out is Invalid
      }
    }
  }
}

service Claims : http {
  language: python

  uses store: kv

  effects {
    allow store.set, Insurer.quote
  }

  contract {
    public op file(plan: string) -> Quote {
      route: "POST /v1/claim"
      effects: store.set, Insurer.quote
      errors: Invalid, Unavailable
      post: result != null
      on error Invalid: plan != null
      on error Unavailable: plan != null
    }
  }

  examples {

    // The Python twin: no plan, no remote call, the declared refusal.
    example rejects_empty {
      when {
        let out = file("")
      }
      then {
        out is Invalid
      }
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
