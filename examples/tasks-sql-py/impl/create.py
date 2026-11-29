# A task is born open: the schema default (done = false) is applied by the
# store on insert, so the body only sets values it actually decides.
def create(input, io):
    title = str(input.get("title") or "").strip()
    if not title:
        raise ArcError("Invalid")
    try:
        priority = int(input.get("priority"))
    except (TypeError, ValueError):
        priority = 0
    task = {
        "id": io.new(),
        "title": title,
        "status": "open",
        "priority": priority,
        "createdAt": now(),
        "dueAt": input.get("dueAt") or None,
        "doneAt": None,
    }
    # A duplicate title raises SqlConflict, which the runtime answers as the
    # declared Conflict; the stored row, defaults included, is the response.
    return io.insert("Task", task)
