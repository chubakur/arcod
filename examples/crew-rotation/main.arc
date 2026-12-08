module crew_rotation @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-08"
  }
}

use capability arcod.std.sql @1
use capability arcod.std.ids @1

type CrewId = uuid
type Crew = { id: CrewId, name: string, rank: string }
type RotationId = uuid
type Rotation = { id: RotationId, crew: string, vessel: string, startsAt: datetime }

error Invalid
error NotFound
error Conflict

// Two services, one database. Both declare `uses store: sql` and the
// environment binds that one alias to the same mysql, so the two plans land in
// one `arcod_migrations` table. Each plan numbers its own migrations from 0001
// — that is why the ledger is keyed (service, version): without the key the
// second service to start would read the first one's 0001 and refuse it as a
// checksum mismatch. The rules are declared in both services because the plan
// belongs to the database, not to the service: A141 refuses two plans that
// claim one table with different shapes.
service Assignment : http {
  uses store: sql(ttl: 31536000s)
  uses uuid: ids

  effects {
    allow store.insert, store.find, uuid.new
  }

  rules {
    unique Crew.name
    index Rotation.startsAt
  }

  contract {
    public op create(name: string, rank: string) -> Crew {
      route: "POST /v1/crew"
      effects: store.insert, uuid.new
      errors: Invalid, Conflict
      post: result != null
      on error Invalid: name != null
      on error Conflict: name != null
    }

    public op read(id: CrewId) -> Crew {
      route: "GET /v1/crew/:id"
      effects: store.find
      errors: NotFound
      post: result != null
      on error NotFound: id != null
    }

    public op list() -> { items: list<Crew> } {
      route: "GET /v1/crew"
      effects: store.find
      post: result.items != null
    }
  }

  examples {

    example sign_then_read {
      when {
        let member = create("nora", "master")
      }
      then {
        read(member.id).name == "nora"
        list().items != null
      }
    }

    // The unique rule is the database's, so a second holder of the name is a
    // declared Conflict even though the body only inserts.
    example duplicate_name_is_conflict {
      when {
        let first = create("ilya", "mate")
        let second = create("ilya", "cook")
      }
      then {
        second is Conflict
      }
    }
  }
}

service Rotation : http {
  language: python

  uses store: sql(ttl: 31536000s)
  uses uuid: ids

  effects {
    allow store.insert, store.find, uuid.new
  }

  rules {
    unique Crew.name
    index Rotation.startsAt
  }

  contract {
    public op create(crew: string, vessel: string) -> Rotation {
      route: "POST /v1/rotations"
      effects: store.insert, uuid.new
      errors: Invalid, Conflict
      post: result != null
      on error Invalid: vessel != null
      on error Conflict: vessel != null
    }

    public op read(id: RotationId) -> Rotation {
      route: "GET /v1/rotations/:id"
      effects: store.find
      errors: NotFound
      post: result != null
      on error NotFound: id != null
    }

    public op list() -> { items: list<Rotation> } {
      route: "GET /v1/rotations"
      effects: store.find
      post: result.items != null
    }
  }

  examples {

    example plan_a_rotation {
      when {
        let rotation = create("nora", "Aurora")
      }
      then {
        read(rotation.id).vessel == "Aurora"
        list().items != null
      }
    }
  }
}

environment dev {
  bind store -> mysql(host: "db", port: 3306)
  bind uuid -> local
  deploy docker
}
