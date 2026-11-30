module shop @0.1.0 {}

// The AWS half of the terraform CI job: one topology, two clouds. The yandex
// half is examples/orders; this fixture exists so `terraform validate` sees the
// aws plan without an example that claims AWS is ready to deploy to.

use capability arcod.std.sql @1
use capability arcod.std.kv @1
use capability arcod.std.blob @1

type Item = { id: uuid, name: string }

service Shop : http {
  uses db: sql(ttl: 1h)
  uses store: kv
  uses files: blob

  contract {
    public op get(id: uuid) -> Item { route: "GET /v1/items/:id" }
  }
}

environment prod {
  bind db -> postgres(host: "pg", port: 5432)
  bind store -> redis(host: "kv", port: 6379)
  bind files -> s3()
  deploy aws(region: "eu-west-1", service: "shop")
}
