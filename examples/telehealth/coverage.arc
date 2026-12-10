module telehealth @0.1.0 {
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
