module geofence_pricing @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-18"
  }
}

use capability arcod.std.sql @1
use capability arcod.std.ids @1

type ZoneId = uuid
type Slug = string(max: 40)
type PriceCents = int
type Zone = { id: ZoneId, slug: Slug, label: string, priceCents: PriceCents }

error Invalid
error NotFound
error Conflict

service GeofencePricing : http {
  uses store: sql(ttl: 31536000s)
  uses uuid: ids

  effects {
    allow store.insert, store.find, uuid.new
  }

  rules {
    // A slug is the human key of a zone: it is a unique key, so MySQL keeps
    // it VARCHAR(40) from the declared bound, not TEXT.
    unique Zone.slug
    // The list op filters by label; a plain index on a string is a key too,
    // so MySQL bounds it to VARCHAR(191) instead of TEXT + KEY (issue #151).
    index Zone.label
  }

  contract {
    public op create(slug: Slug, label: string, priceCents: PriceCents) -> Zone {
      route: "POST /v1/zones"
      effects: store.insert, uuid.new
      errors: Invalid, Conflict
      post: result != null
      on error Invalid: slug != null
      on error Conflict: slug != null
    }

    public op read(id: ZoneId) -> Zone {
      route: "GET /v1/zones/:id"
      effects: store.find
      errors: NotFound
      post: result != null
      on error NotFound: id != null
    }

    public op list(label: string?) -> { items: list<Zone> } {
      route: "GET /v1/zones"
      effects: store.find
      post: result.items != null
    }
  }

  examples {

    example create_then_read {
      when {
        let zone = create("downtown", "center", 1200)
      }
      then {
        read(zone.id).slug == "downtown"
        read(zone.id).priceCents == 1200
      }
    }

    example duplicate_slug_is_conflict {
      when {
        let first = create("harbor", "port", 1500)
        let second = create("harbor", "port", 1500)
      }
      then {
        second is Conflict
      }
    }

    example list_filters_by_indexed_label {
      when {
        let zone = create("midtown", "core", 900)
        let page = list("core")
      }
      then {
        page.items[0].id == zone.id
        page.items[0].slug == "midtown"
      }
    }

    example read_missing_is_notfound {
      when {
        let e = read("00000000-0000-0000-0000-000000000000")
      }
      then {
        e is NotFound
      }
    }
  }
}

environment dev {
  bind store -> mysql
  bind uuid -> local
  deploy docker
}
