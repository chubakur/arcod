def file(input, io):
    plan = str(input.get("plan") or "")
    if not plan:
        raise ArcError("Invalid")

    try:
        quote = io.remote("Insurer", "quote", {"plan": plan})
    except Exception:
        raise ArcError("Unavailable")

    io.set("claim:" + plan, json.dumps(quote))
    return quote
