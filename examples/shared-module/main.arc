module sharedmodule @0.1.0 {
}

use capability arcod.std.ids @1

// B396: the vendored module is pinned by arcod.lock and lives in
// arc_modules/. `arcod build` emits service Orders into
// .arcod/build/modules/shared.orders/1.0.0/service/index.mjs.
use module shared.orders @1.0.0

service Api : http {
  uses uuid: ids

  effects {
    allow uuid.new
  }

  contract {
    public op hello() -> string {
      route: "GET /v1/hello"
    }
  }

  examples {

    example hello_works {
      when {
        let out = hello()
      }
      then {
        out != ""
      }
    }
  }
}

environment dev {
  bind uuid -> local
  deploy docker
}
