"""EDEKA market search over EDEKA's mobile B2C API.

EDEKA removed www.edeka.de/api/marketsearch/markets, which FaserF's
EdekaAPIClient.market_search() still calls. The same unchanged client already
obtains the app's anonymous client-credentials token and reads
b2c-gw.api.edeka/v4/markets for a single market; this adapter only adds the
postcode (or locality) criteria query on that endpoint and reuses the client's
token handling and transport. The web search stays as a fallback.
"""
import json
import re
from datetime import date

from workers import fetch

MARKETS_URL = "https://b2c-gw.api.edeka/v4/markets"
PAGE_SIZE = 200


def _search(client, field, search_type, value):
    token = client._ensure_offers_token()
    data = client._request(
        "GET",
        MARKETS_URL,
        params={
            "scopes": "CONTACT",
            "size": PAGE_SIZE,
            "criteria": json.dumps(
                [{"fieldName": field, "searchType": search_type, "stringValue": value}]
            ),
        },
        headers={"Authorization": f"Bearer {token}"},
    )
    rows = data.get("markets") if isinstance(data, dict) else None
    return rows if isinstance(rows, list) else []


def _open(core):
    valid_to = core.get("validTo")
    if not valid_to:
        return True
    try:
        return date.fromisoformat(str(valid_to)[:10]) >= date.today()
    except ValueError:
        return True


def _market(row):
    if not isinstance(row, dict):
        return None
    core = row.get("coreData") if isinstance(row.get("coreData"), dict) else {}
    market_id = str(core.get("id") or "")
    if not market_id.isdigit() or not _open(core):
        return None
    contact = row.get("contact") if isinstance(row.get("contact"), dict) else {}
    address = contact.get("address") if isinstance(contact.get("address"), dict) else {}
    city = address.get("city") if isinstance(address.get("city"), dict) else {}
    postal_code = str(city.get("zipCode") or "")
    locality = " ".join(part for part in (postal_code, str(city.get("name") or "")) if part)
    street = str(address.get("street") or "")
    return {
        "id": market_id,
        "name": str(core.get("name") or "EDEKA"),
        "postalCode": postal_code,
        "address": ", ".join(part for part in (street, locality) if part),
    }


def _legacy(rows):
    """Rows of the former www.edeka.de market search."""
    return [
        {"id": str(m["id"]), "name": m.get("name", "EDEKA"),
         "postalCode": m.get("zipCode_keyword", ""),
         "address": m.get("address_searchable", "")}
        for m in rows if isinstance(m, dict) and m.get("id")
    ]


async def _locality(postcode):
    response = await fetch(
        "https://api.zippopotam.us/de/" + postcode,
        headers={"Accept": "application/json"},
    )
    if response.status != 200:
        return ""
    places = (await response.json()).get("places", [])
    return str(places[0].get("place name") or "") if places else ""


def _city(row):
    contact = row.get("contact") if isinstance(row, dict) else None
    address = contact.get("address") if isinstance(contact, dict) else None
    city = address.get("city") if isinstance(address, dict) else None
    return str(city.get("name") or "") if isinstance(city, dict) else ""


def _in_locality(locality):
    """The locality itself or one of its districts ("Bonn", "Bonn-Poppelsdorf",
    "Bonn - Bad Godesberg"), not another town starting with the same letters
    ("Bonndorf"): CITY STARTS_WITH matches both."""
    pattern = re.compile(r"^" + re.escape(locality.strip()) + r"(?:$|[\s/,-])", re.IGNORECASE)
    return lambda row: bool(pattern.match(_city(row).strip()))


def _distance(postcode):
    def key(market):
        try:
            return (market["postalCode"] != postcode,
                    abs(int(market["postalCode"]) - int(postcode)))
        except ValueError:
            return (True, 10**6)
    return key


async def markets(postcode):
    from vendor.edeka.api import EdekaAPIClient, EdekaAPIError

    client = EdekaAPIClient()
    try:
        rows = _search(client, "POSTAL_CODE", "EQUALS", postcode)
        if not rows:
            # No EDEKA in this postcode: list the markets of its locality.
            locality = await _locality(postcode)
            if locality:
                rows = list(
                    filter(_in_locality(locality), _search(client, "CITY", "STARTS_WITH", locality))
                )
    except EdekaAPIError:
        return _legacy(client.market_search(postcode))
    result = [market for market in map(_market, rows) if market]
    return sorted(result, key=_distance(postcode))
