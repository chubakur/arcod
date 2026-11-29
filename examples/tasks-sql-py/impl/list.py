# The query travels to the adapter whole: the body never sorts or slices.
def list(input, io):
    try:
        limit = 20 if input.get("limit") is None else int(input.get("limit"))
    except (TypeError, ValueError):
        raise ArcError("Invalid")
    if limit < 1:
        raise ArcError("Invalid")
    where = {}
    if input.get("status"):
        where["status"] = str(input.get("status"))
    return io.find("Task", {
        "where": where,
        "order": input.get("sort") or "priority desc, createdAt asc",
        "limit": limit,
        "cursor": input.get("cursor") or None,
    })
