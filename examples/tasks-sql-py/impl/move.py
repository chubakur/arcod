def move(input, io):
    id = str(input.get("id") or "")
    status = str(input.get("status") or "")
    if not id or not status:
        raise ArcError("Invalid")
    patch = {"status": status}
    if status == "done":
        patch["doneAt"] = now()
    # A missing row raises SqlNotFound, which the runtime answers as the
    # declared NotFound.
    return io.update("Task", id, patch)
