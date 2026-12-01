# updateWhere carries the filter and the arithmetic step in one call, so two
# restocks of one sku cannot lose a step. updated is the number of rows moved.
def restock(input, io):
    sku = str(input.get("sku") or "").strip()
    try:
        by = int(input.get("by"))
    except (TypeError, ValueError):
        raise ArcError("Invalid")
    if not sku:
        raise ArcError("Invalid")
    return io.updateWhere("Item", {"sku": sku}, {"qty": {"inc": by}})
