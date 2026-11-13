"""Registry mapping retailers to unchanged FaserF coordinator classes.

No retailer-specific price parser is implemented here. All normalized offers
come from the corresponding FaserF coordinator, then FaserF GroceryDeals.
"""
from compat.ha import HomeAssistant, ConfigEntry


async def markets(retailer: str, postcode: str):
    if retailer == "edeka":
        from vendor.edeka.api import EdekaAPIClient
        rows = EdekaAPIClient().market_search(postcode)
        return [
            {"id": str(m["id"]), "name": m.get("name", "EDEKA"),
             "postalCode": m.get("zipCode_keyword", ""),
             "address": m.get("address_searchable", "")}
            for m in rows if m.get("id")
        ]

    if retailer == "lidl":
        from vendor.lidl.api import LidlAPIClient
        rows = LidlAPIClient("DE").search_stores(postcode)
        return [
            {"id": m.store_key, "name": m.title,
             "postalCode": m.postal_code or "", "address": m.label}
            for m in rows if m.store_key
        ]

    if retailer in ("aldi-sued", "aldi-nord"):
        # ALDI weekly brochures are region-scoped, not market-scoped.
        return [{"id": retailer, "name": retailer.upper().replace("-", " "),
                 "postalCode": postcode, "address": "Deutschlandweit / Region"}]

    if retailer == "rewe":
        from vendor.rewe.api import ReweAPIClient
        client = ReweAPIClient("", "")
        rows = client.market_search(postcode)
        return [
            {"id": str(m.get("id")), "name": m.get("name", "REWE"),
             "postalCode": str(m.get("zipCode", "")),
             "address": str(m.get("address", ""))}
            for m in rows if m.get("id")
        ]

    raise ValueError(f"Unknown retailer: {retailer}")


async def offers(retailer: str, market_id: str):
    hass = HomeAssistant()
    if retailer == "edeka":
        from vendor.edeka.coordinator import EdekaDataUpdateCoordinator
        config = {"market_id": market_id}
        coordinator_class = EdekaDataUpdateCoordinator
        domain = "edeka"
    elif retailer == "lidl":
        from vendor.lidl.coordinator import LidlDataUpdateCoordinator
        config = {"store_key": market_id, "country": "DE"}
        coordinator_class = LidlDataUpdateCoordinator
        domain = "lidl"
    elif retailer in ("aldi-sued", "aldi-nord"):
        from vendor.aldi.coordinator import AldiDataUpdateCoordinator
        if market_id != retailer:
            raise ValueError("Market must match ALDI region")
        config = {"region": retailer.removeprefix("aldi-"), "country": "de"}
        coordinator_class = AldiDataUpdateCoordinator
        domain = "aldi"
    elif retailer == "rewe":
        from vendor.rewe.coordinator import ReweDataUpdateCoordinator
        config = {"market_id": market_id, "product_filters": []}
        coordinator_class = ReweDataUpdateCoordinator
        domain = "rewe"
    else:
        raise ValueError(f"Unknown retailer: {retailer}")
    entry = ConfigEntry(config, entry_id=f"{domain}-{market_id}", title=f"{retailer} {market_id}")
    coordinator = coordinator_class(hass, entry)
    data = await coordinator._async_update_data()
    if not isinstance(data, dict):
        raise ValueError("Upstream returned unexpected data")

    # FaserF's existing shared normalizer, not a local rewrite.
    from vendor.grocery_deals.coordinator import GroceryDealsCoordinator
    aggregator_entry = ConfigEntry({"product_filters": []}, entry_id="grocery", title="Grocery")
    aggregator = GroceryDealsCoordinator(hass, aggregator_entry)
    raw = data.get("discounts") or data.get("offers") or []
    normalized = [
        aggregator._normalize_offer(row, domain, retailer, entry.title)
        for row in raw if isinstance(row, dict)
    ]
    if retailer == "aldi-nord" and not normalized:
        raise ValueError("No ALDI Nord offers extracted; upstream brochure parser requires investigation")
    return {"offers": normalized, "national": bool(data.get("national", False)),
            "total": len(normalized), "marketId": market_id, "retailer": retailer}
