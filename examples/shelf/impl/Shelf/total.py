# count answers the same filter as an integer without building the page.
def total(input, io):
    where = {}
    sku = input.get("sku")
    if sku:
        where["sku"] = sku
    return io.count("Item", {"where": where})
