module tasks_sql @0.1.0 {
  meta {
    owner: "@andrey"
    status: "draft"
    since: "2026-11-12"
  }
}

use capability arcod.std.sql @1
use capability arcod.std.ids @1

type TaskId = uuid
type Status = string
type Priority = int

type Task = {
  id: TaskId,
  title: string,
  status: Status,
  // A task is born open. The default lives in the schema, so the DDL, the
  // runtime insert and the OpenAPI schema all agree without repeating it.
  done: bool = false,
  priority: Priority,
  createdAt: datetime,
  dueAt: datetime?,
  doneAt: datetime?
}

error Invalid
error NotFound
error Conflict

service TaskBoard : http {
  uses store: sql(ttl: 604800s)
  uses uuid: ids

  effects {
    allow store.insert, store.find, store.update, uuid.new
  }

  rules {
    // A title is the human key of a task: two open tasks may not share one.
    unique Task.title
    // The board reads by due date; the index is part of the data model, not
    // something the DBA adds later.
    index Task.dueAt
  }

  contract {
    public op create(title: string, priority: Priority, dueAt: datetime?) -> Task {
      route: "POST /v1/tasks"
      effects: store.insert, uuid.new
      errors: Invalid, Conflict
      post: result != null
      on error Invalid: title != null
      on error Conflict: title != null
    }

    // Filter, order and keyset pagination live in the query, not in the body.
    public op list(status: Status?, sort: string?, limit: int?, cursor: string?) -> { items: list<Task>, next: string? } {
      route: "GET /v1/tasks"
      effects: store.find
      errors: Invalid
      post: result.items != null
      on error Invalid: limit != null
    }

    public op move(id: TaskId, status: Status) -> Task {
      route: "POST /v1/tasks/:id/move"
      effects: store.update
      errors: NotFound, Invalid
      post: result != null
      on error NotFound: id != null
      on error Invalid: id != null
    }
  }

  examples {

    example create_then_move {
      when {
        let task = create("write the docs", 2, null)
      }
      then {
        move(task.id, "done").status == "done"
      }
    }

    // The same title twice is a declared Conflict, not an accidental overwrite.
    example duplicate_title_is_conflict {
      when {
        let first = create("unique title", 1, null)
        let second = create("unique title", 2, null)
      }
      then {
        second is Conflict
      }
    }

    // The same query on SQL: filter, order and limit become one statement, and
    // the highest-priority task heads the page.
    example list_after_create {
      when {
        let task = create("read the page", 99, null)
        let page = list(null, null, 10, null)
      }
      then {
        page.items[0].id == task.id
      }
    }

    // The status filter is part of the query: only done tasks come back, and
    // the highest priority one heads the page.
    example list_filters_by_status {
      when {
        let task = create("filtered by status", 100, null)
        let moved = move(task.id, "done")
        let page = list("done", "priority desc", 10, null)
      }
      then {
        moved.status == "done"
        page.items[0].id == task.id
        page.items[0].status == "done"
      }
    }

    // Moving an id that was never stored is a declared NotFound, not a 500.
    example move_missing_is_notfound {
      when {
        let e = move("00000000-0000-0000-0000-000000000000", "done")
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

// The same contract in a cloud, with one honest gap: terraform provisions no
// mysql resource, so `arcod check` reports W046 for this bind and the plan
// names it under "No managed equivalent rendered for". This environment keeps
// mysql to show the diagnostic rather than hide it.
environment prod {
  bind store -> mysql
  bind uuid -> local
  deploy yandex(region: "ru-central1", folder: "arcod-prod", service: "tasks-sql", image: "cr.yandex/arcod/tasks-sql:0.1.0")
}

// The managed equivalent the live CI run uses (B122): the dialect follows the
// bind, so the same examples run against a real postgres, not a second emitter.
environment ci_pg {
  bind store -> postgres
  bind uuid -> local
  deploy yandex(region: "ru-central1", folder: "arcod-prod", service: "tasks-sql", image: "cr.yandex/arcod/tasks-sql:0.1.0")
}
