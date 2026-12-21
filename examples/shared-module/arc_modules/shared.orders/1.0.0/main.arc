module shared.orders @1.0.0 {}

type Item = { id: string, title: string }

service Orders : http {
  contract {
    public op ping() -> string {
      route: "GET /v1/ping"
    }
  }
}
