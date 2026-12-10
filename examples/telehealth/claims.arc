module telehealth @0.1.0 {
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
