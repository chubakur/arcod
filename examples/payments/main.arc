module payments @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-11-11"
  }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type OrderId = uuid
type Amount = int
type Entry = { order: OrderId, amount: Amount }
type Receipt = { id: string, accepted: bool }

error Invalid
error Unavailable status 502

// Somebody else's service. We describe only what we call: routes and types.
// No container, no bodies, no tests are generated for it.
external service Ledger : http {
  contract {
    op record(entry: Entry) -> Receipt {
      route: "POST /v1/entries"
    }
  }
}

service Orders : http {
  uses store: kv(ttl: 86400s)
  uses uuid: ids

  effects {
    allow store.set, uuid.new, Ledger.record
  }

  contract {
    public op charge(amount: Amount) -> Receipt {
      route: "POST /v1/orders"
      effects: store.set, uuid.new, Ledger.record
      errors: Invalid, Unavailable
      post: result != null
      on error Invalid: amount != null
      on error Unavailable: amount != null
    }
  }

  examples {

    // The amount is checked before the foreign service is called, so a bad
    // charge is a declared Invalid and leaves no pending record behind.
    example rejects_zero {
      when {
        let out = charge(0)
      }
      then {
        out is Invalid
      }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind uuid -> local
  // The address of the foreign service. localhost is rewritten to
  // host.docker.internal, so the container reaches the developer machine.
  bind Ledger -> endpoint(url: "http://localhost:9009")
  deploy docker
}

environment prod {
  // The service asks for kv with a ttl, so prod keeps a kv provider: a sql
  // binding here would only be discovered at deploy time.
  bind store -> redis
  bind uuid -> local
  bind Ledger -> endpoint(url: "https://ledger.internal.example.com", network: "shared")
  deploy yandex(region: "ru-central1", folder: "arcod-prod", service: "orders", image: "cr.yandex/arcod/orders:0.1.0")
}
