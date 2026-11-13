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
        from workers import fetch
        from math import asin, cos, radians, sin, sqrt
        client = LidlAPIClient("DE")
        rows = client.search_stores(postcode)
        if not rows:
            # The postcode may have no Lidl branch (e.g. 53113).
            # Resolve its locality and return nearby branches instead of failing.
            response = await fetch("https://api.zippopotam.us/de/" + postcode)
            if response.status == 200:
                places = (await response.json()).get("places", [])
                if places:
                    locality = places[0].get("place name", "")
                    fallback = client.search_stores(locality) if locality else []
                    fallback = [
                        m for m in fallback
                        if (m.locality or "").casefold() == locality.casefold()
                    ]
                    try:
                        latitude = float(places[0]["latitude"])
                        longitude = float(places[0]["longitude"])
                        if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                            raise ValueError("Invalid coordinates")
                        def distance(store):
                            try:
                                lat = float(store.location.latitude)
                                lon = float(store.location.longitude)
                                a = sin(radians(lat-latitude)/2)**2 + cos(radians(latitude))*cos(radians(lat))*sin(radians(lon-longitude)/2)**2
                                return 6371 * 2 * asin(min(1, sqrt(max(0, a))))
                            except (AttributeError, ValueError, TypeError):
                                return 1e6
                        fallback.sort(key=distance)
                    except (KeyError, ValueError, TypeError):
                        pass
                    rows = fallback
        return [
            {"id": m.store_key, "name": m.title,
             "postalCode": m.postal_code or "", "address": m.label}
            for m in rows if m.store_key
        ]

    if retailer == "aldi-sued":
        # ALDI weekly brochures are region-scoped, not market-scoped.
        return [{"id": retailer, "name": "ALDI SÜD",
                 "postalCode": postcode, "address": "Deutschlandweit / Region"}]

    if retailer == "rewe":
        from compat.rewe_web import markets as rewe_markets
        return await rewe_markets(postcode)

    raise ValueError(f"Unknown retailer: {retailer}")


async def offers(retailer: str, market_id: str, market_url: str = ""):
    hass = HomeAssistant()
    if retailer == "rewe":
        from vendor.rewe.coordinator import ReweDataUpdateCoordinator
        from compat.rewe_web import discounts as rewe_discounts
        entry = ConfigEntry({"market_id": market_id}, entry_id=f"rewe-{market_id}",
                            title=f"REWE {market_id}")
        coordinator = ReweDataUpdateCoordinator(hass, entry)
        data = coordinator._parse_discounts(await rewe_discounts(market_id, market_url))
        domain = "rewe"
    elif retailer == "edeka":
        from vendor.edeka.coordinator import EdekaDataUpdateCoordinator
        config = {"market_id": market_id}
        coordinator_class = EdekaDataUpdateCoordinator
        domain = "edeka"
    elif retailer == "lidl":
        from vendor.lidl.coordinator import LidlDataUpdateCoordinator
        config = {"store_key": market_id, "country": "DE"}
        coordinator_class = LidlDataUpdateCoordinator
        domain = "lidl"
    elif retailer == "aldi-sued":
        from vendor.aldi.coordinator import AldiDataUpdateCoordinator
        if market_id != retailer:
            raise ValueError("Market must match ALDI region")
        config = {"region": "sued", "country": "de"}
        coordinator_class = AldiDataUpdateCoordinator
        domain = "aldi"
    else:
        raise ValueError(f"Unknown retailer: {retailer}")
    if retailer != "rewe":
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
    return {"offers": normalized, "national": bool(data.get("national", False)),
            "total": len(normalized), "marketId": market_id, "retailer": retailer}
