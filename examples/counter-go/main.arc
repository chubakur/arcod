module countergo @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-01"
  }
}

use capability arcod.std.kv @1

type Key = string

service Counter : http {
  language: go

  uses store: kv

  effects {
    allow store.get, store.set, store.del
  }

  contract {
    public op set(key: Key, value: string) -> { ok: bool } {
      route: "POST /counters/:key"
      status: 201
    }

    public op read(key: Key) -> string {
      route: "GET /counters/:key"
    }

    public op bump(key: Key, by: number) -> number {
      route: "POST /counters/:key/bump"
      status: 201
    }
  }

  examples {

    example roundtrip {
      when {
        let written = set("plan:a", "100000")
        let value = read("plan:a")
        let first = bump("usage:a", 2)
        let second = bump("usage:a", 3)
      }
      then {
        written.ok == true
        value == "100000"
        first == 2
        second == 5
      }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
}
