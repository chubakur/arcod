def read(input, io):
    rotation = io.fetch("Rotation", str(input.get("id") or ""))
    if rotation is None:
        raise ArcError("NotFound")
    return rotation
