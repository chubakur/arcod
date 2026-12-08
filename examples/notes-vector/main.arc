module notesvector @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-12-08"
  }
}

use capability arcod.std.vector @1
use capability arcod.std.ids @1
use capability arcod.std.llm @1

type NoteId = uuid
type Text = bytes(min: 1, max: 8kb)

// The hit carries the text back: a nearest neighbour is useless to a reader
// if the answer is only an id and a score.
type Hit = { id: NoteId, text: Text, score: float }

error Invalid
error Unavailable

// A note is embedded once and kept in the vector store; the table, the index
// and the distance operator belong to the adapter, not to this module.
service Notes : http {
  uses vectors: vector
  uses uuid: ids
  uses model: llm

  effects {
    allow vectors.upsert, vectors.search, uuid.new, model.embed
  }

  contract {
    public op add(text: Text) -> { id: NoteId, dim: int } {
      route: "POST /v1/notes"
      errors: Invalid, Unavailable
      post: result != null
      on error Invalid: text != null
      on error Unavailable: text != null
    }

    // search embeds the query and asks for the nearest notes; score is cosine
    // similarity, so the first item is the closest one.
    public op search(q: Text, limit: int?) -> { items: list<Hit> } {
      route: "POST /v1/search"
      effects: vectors.search, model.embed
      errors: Invalid, Unavailable
      post: result != null
      on error Invalid: q != null
      on error Unavailable: q != null
    }
  }

  examples {

    example add_then_search {
      when {
        let note = add("the quick brown fox")
        let found = search("quick", 3)
      }
      then {
        note.dim == 768
        found.items[0].id == note.id
      }
    }
  }
}

environment dev {
  bind vectors -> pgvector(dim: 768)
  bind uuid -> local
  bind model -> ollama(host: "host.docker.internal", port: 11434, model: "nomic-embed-text", dim: 768)
  deploy docker
}
