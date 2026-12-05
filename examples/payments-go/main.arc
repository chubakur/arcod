module paymentsgo @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-05"
  }
}

use capability arcod.std.kv @1

type OrderId = string
type Amount = int
type Entry = { order: OrderId, amount: Amount }
type Receipt = { id: string, accepted: bool }

error Invalid
error Unavailable status 502
error Declined status 409

// Somebody else's service. The Go twin of examples/payments: the same contract
// reached through arcodio.Call instead of io.remote.
external service Ledger : http {
  contract {
    op record(entry: Entry) -> Receipt {
      route: "POST /v1/entries"
    }
  }
}

service Orders : http {
  language: go

  uses store: kv

  effects {
    allow store.set, Ledger.record
  }

  contract {
    public op charge(order: OrderId, amount: Amount) -> Receipt {
      route: "POST /v1/orders"
      status: 201
      effects: store.set, Ledger.record
      errors: Invalid, Unavailable, Declined
      post: result != null
      on error Invalid: amount > 0
      on error Unavailable: amount > 0
      on error Declined: amount > 0
    }
  }

  examples {

    // The amount is checked before the ledger is called, so a bad charge is a
    // declared Invalid and no remote call happens.
    example rejects_zero {
      when {
        let out = charge("order-1", 0)
      }
      then {
        out is Invalid
      }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind Ledger -> endpoint(url: "http://localhost:9009")
}
