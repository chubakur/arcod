module maildemo @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-11-28"
  }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1
use capability arcod.std.queue @1

type LetterId = uuid

// One row per requested letter. `text` is stored so a retried delivery sends
// the same words, not a second copy the body rewrote on each attempt.
type Letter = { id: LetterId, to: string, subject: string, text: string, status: string, attempts: int }

error Invalid
error NotFound

service Mailbox : http {
  uses store: kv
  uses uuid: ids
  uses events: queue
  uses mail: mail

  effects {
    // The job, not the request, calls mail.send: a dead relay retries and
    // dead-letters without a caller waiting on a socket.
    allow store.insert, store.fetch, store.update, uuid.new, events.publish, events.dead, mail.send
  }

  contract {
    public op enqueue(to: string, subject: string, text: string) -> Letter {
      route: "POST /v1/letters"
      effects: store.insert, uuid.new, events.publish
      errors: Invalid
      status: 202
      post: result.status == "queued"
      on error Invalid: to != null
    }

    public op peek(id: LetterId) -> Letter {
      route: "GET /v1/letters/:id"
      effects: store.fetch
      errors: NotFound
      on error NotFound: id != null
    }

    // The dead-letter list is the observable half of a relay outage: the
    // payload carries the letter id, so a caller can see which one failed.
    public op dead() -> { items: list<{ payload: json, attempts: int, lastError: string }> } {
      route: "GET /v1/dead"
      effects: events.dead
    }

    // retry: 2 means three attempts (250ms, then 500ms apart) and then the
    // dead letter. Short enough for a CI step to wait for.
    job deliver(id: LetterId) {
      on: events.letters
      retry: 2
    }
  }

  examples {

    // The request only records and publishes: the status is queued before
    // any socket opens, and the row is readable by the id the caller got.
    example enqueue_then_peek {
      when {
        let letter = enqueue("user@example.com", "hello", "body")
        let stored = peek(letter.id)
      }
      then {
        letter.status == "queued"
        stored.id == letter.id
        stored.to == "user@example.com"
      }
    }

    // A fresh service has an empty dead-letter list; the live CI run fills it
    // by stopping the relay, so this asserts the shape, not emptiness forever.
    example dead_starts_empty {
      when {
        let list = dead()
      }
      then {
        list.items != null
      }
    }

    // An address the SMTP client would reject is caught before the letter is
    // stored or published, so no job is created for it.
    example bad_address_is_invalid {
      when {
        let e = enqueue("not an address", "hello", "body")
      }
      then {
        e is Invalid
      }
    }
  }
}

environment dev {
  bind store -> redis
  bind uuid -> local
  bind events -> redis
  bind mail -> mailpit
  deploy docker
}
