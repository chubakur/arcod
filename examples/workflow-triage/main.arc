module triage @0.1.0 {
  meta {
    owner: "@arcod"
    status: "draft"
    since: "2026-12-20"
  }
}

use capability arcod.std.kv @1
use capability arcod.std.ids @1

type Ticket = { id: uuid, subject: string }
type Summary = { ticket: uuid, words: int }
type Label = string
type Verdict = { ticket: uuid, label: Label, words: int }

service Tickets : http {
  uses store: kv
  uses uuid: ids

  effects {
    allow store.get, store.set, store.insert, store.find, uuid.new
  }

  contract {
    public op intake(subject: string) -> Ticket {
      route: "POST /v1/intake"
      effects: store.insert, uuid.new
    }

    public op summarize(ticket: Ticket) -> Summary {
      route: "POST /v1/summarize"
      effects: store.find
    }

    public op label(ticket: Ticket) -> Label {
      route: "POST /v1/label"
    }

    public op decide(ticket: Ticket, summary: Summary, label: Label) -> Verdict {
      route: "POST /v1/decide"
      effects: store.set
    }

    public op latest() -> string {
      route: "GET /v1/latest"
      effects: store.get
    }
  }

  examples {

    example intake_ticket {
      when {
        let ticket = intake("urgent invoice")
      }
      then {
        ticket.subject == "urgent invoice"
      }
    }

    example summarize_ticket {
      when {
        let ticket = intake("urgent invoice")
        let summary = summarize(ticket)
      }
      then {
        summary.words == 2
        summary.ticket == ticket.id
      }
    }

    example label_ticket {
      when {
        let ticket = intake("urgent invoice")
      }
      then {
        label(ticket) == "short"
      }
    }

    example latest_verdict {
      when {
        let ticket = intake("urgent invoice")
        let summary = summarize(ticket)
        let mark = label(ticket)
        let verdict = decide(ticket, summary, mark)
        let value = latest()
      }
      then {
        value == "short:2"
      }
    }

    example decide_ticket {
      when {
        let ticket = intake("urgent invoice")
        let summary = summarize(ticket)
        let mark = label(ticket)
        let verdict = decide(ticket, summary, mark)
      }
      then {
        verdict.label == "short"
        verdict.words == 2
        verdict.ticket == ticket.id
      }
    }
  }
}

workflow Triage {
  trigger after 500ms
  overlap: skip

  step open() -> Ticket {
    call: Tickets.intake
  }

  step digest(ticket: Ticket) -> Summary {
    call: Tickets.summarize
    needs: open
    retry: 1
  }

  step tag(ticket: Ticket) -> Label {
    call: Tickets.label
    needs: open
    onFail: continue
  }

  step close(ticket: Ticket, summary: Summary, label: Label) -> Verdict {
    call: Tickets.decide
    needs: open, digest, tag
  }
}

environment dev {
  bind store -> redis(host: "kv", port: 6379)
  bind uuid -> local
  deploy docker
}
