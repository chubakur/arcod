module shelf @0.1.0 {
  meta {
    owner: "@arcod"
    status: "draft"
    since: "2026-12-01"
  }
}

use capability arcod.std.kv @1

type Sku = string

// One shelf row per sku. The default keeps a record written by an older body
// the same shape the current schema declares.
type Item = {
  id: string,
  sku: Sku,
  qty: int,
  note: string = ""
}

error Invalid
error Conflict

// The Python twin of the kv entity examples: bodies in Python over the
// generated arcodio facade. It is the demo for the entity family B185-B193 -
// put (insert/fetch), restock (updateWhere with an arithmetic step), page
// (find) and total (count) - and arcod test runs it on the in-process
// KV_DRIVER=memory store, so the demo needs no redis to prove itself.
service Shelf : http {
  language: python

  uses store: kv(ttl: 604800s)

  effects {
    allow store.insert, store.fetch, store.find, store.count, store.updateWhere
    deny net, fs, exec
  }

  rules {
    unique Item.sku
  }

  contract {
    public op put(id: string, sku: Sku, qty: int) -> Item {
      route: "POST /v1/items"
      status: 201
      effects: store.insert, store.fetch
      errors: Invalid, Conflict
      on error Invalid: id != null
      on error Conflict: sku != null
    }

    // One filter, one step, one count: no read-modify-write in the body.
    public op restock(sku: Sku, by: int) -> { updated: int, record: Item? } {
      route: "POST /v1/restock"
      effects: store.updateWhere
      errors: Invalid
      on error Invalid: sku != null
    }

    public op page(sku: Sku?, limit: int?) -> { items: list<Item>, next: string? } {
      route: "GET /v1/items"
      effects: store.find
    }

    public op total(sku: Sku?) -> int {
      route: "GET /v1/total"
      effects: store.count
      post: result >= 0
    }
  }

  examples {

    example put_then_restock {
      when {
        let item = put("i1", "tea", 2)
        let moved = restock("tea", 3)
      }
      then {
        item.qty == 2
        moved.updated == 1
        total("tea") == 1
      }
    }

    // A filter that matches nothing is zero rows moved, not an error.
    example restock_missing_sku_is_zero {
      when {
        let moved = restock("absent", 1)
      }
      then {
        moved.updated == 0
      }
    }

    // The same sku twice is the declared Conflict, not a second row.
    example duplicate_sku_is_conflict {
      when {
        let first = put("i2", "coffee", 1)
        let second = put("i3", "coffee", 1)
      }
      then {
        second is Conflict
      }
    }

    // The filter is part of the query, not the body.
    example page_filters_by_sku {
      when {
        let item = put("i4", "sugar", 5)
        let page = page("sugar", 10)
      }
      then {
        page.items[0].id == item.id
      }
    }
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  deploy docker
}
