# The query travels to the adapter whole: the body never sorts or slices.
def list(input, io):
    return io.find("Rotation", {"order": "startsAt desc", "limit": 20})
