# A shelf row is written by id; the schema default fills note, so the body
# only names the values it decides. A taken id or sku raises ArcError, which
# the runtime answers as the declared Conflict.
def put(input, io):
    ident = str(input.get("id") or "").strip()
    sku = str(input.get("sku") or "").strip()
    try:
        qty = int(input.get("qty"))
    except (TypeError, ValueError):
        raise ArcError("Invalid")
    if not ident or not sku or qty < 0:
        raise ArcError("Invalid")
    return io.insert("Item", {"id": ident, "sku": sku, "qty": qty})
