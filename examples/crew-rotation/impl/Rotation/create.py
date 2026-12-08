def create(input, io):
    crew = str(input.get("crew") or "").strip()
    vessel = str(input.get("vessel") or "").strip()
    if not crew or not vessel:
        raise ArcError("Invalid")
    return io.insert("Rotation", {
        "id": io.new(),
        "crew": crew,
        "vessel": vessel,
        "startsAt": now(),
    })
