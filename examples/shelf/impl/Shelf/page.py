# The query travels to the adapter: filter, order and limit are arguments,
# not a loop over every row in the body.
def page(input, io):
    where = {}
    sku = input.get("sku")
    if sku:
        where["sku"] = sku
    try:
        limit = int(input.get("limit") or 20)
    except (TypeError, ValueError):
        limit = 20
    return io.find("Item", {"where": where, "order": "sku", "limit": limit})
