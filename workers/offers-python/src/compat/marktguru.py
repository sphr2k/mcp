"""Regional REWE offer transport using Marktguru's public read-only web API.

Used only when Cloudflare egress receives 403 from REWE's own website.
Returns the original FaserF REWE coordinator's raw category schema;
FaserF still performs product/price normalization.

The source is *regional*, not a verified REWE single-store catalogue.
"""
import html
import re
from datetime import datetime, timezone
from urllib.parse import urlencode

from workers import fetch

HOME = "https://www.marktguru.de/"
SEARCH = "https://api.marktguru.de/api/v1/offers/search"
MAX_ITEMS = 1500


def _public_keys(page):
    page = html.unescape(page)
    keys = []
    for name in ("apiKey", "clientKey"):
        match = re.search(r'["\'](?:x_)?' + name + r'["\']\s*:\s*["\']([^"\']+)', page)
        if not match:
            raise RuntimeError("Public Marktguru API credentials not present")
        keys.append(match.group(1))
    return keys


def _is_current(offer, now):
    dates = offer.get("validityDates") or []
    for period in dates:
        try:
            start = datetime.fromisoformat(period["from"].replace("Z", "+00:00"))
            until = datetime.fromisoformat(period["to"].replace("Z", "+00:00"))
            if start <= now <= until:
                return period["to"]
        except (KeyError, ValueError, TypeError):
            continue
    return None


def _category(offer):
    rows = offer.get("categories") or []
    return str(rows[0].get("name") or "Wochenangebote") if rows else "Wochenangebote"


def _offer(offer, now):
    if not isinstance(offer, dict):
        return None
    # Retailer query also returns "nahkauf". Never misattribute it to REWE.
    advertisers = offer.get("advertisers") or []
    if not any(str(a.get("name", "")).casefold() == "rewe" for a in advertisers):
        return None
    if offer.get("requiresLoyalityMembership"):
        return None
    until = _is_current(offer, now)
    if not until:
        return None
    product = offer.get("product") or {}
    title = str(product.get("name") or "").strip()
    try:
        price = float(offer.get("price"))
    except (ValueError, TypeError):
        return None
    if not title or not 0 < price <= 10000:
        return None
    subtitle = str(offer.get("description") or "").strip()
    return _category(offer), {
        "title": title,
        "subtitle": subtitle,
        "priceData": {"price": f"{price:.2f} €".replace(".", ",")},
        "validUntil": until,
    }


async def discounts(postcode):
    if not re.fullmatch(r"\d{5}", postcode):
        raise ValueError("Expected German postcode")
    response = await fetch(HOME)
    if response.status != 200:
        raise RuntimeError(f"Marktguru website status {response.status}")
    api_key, client_key = _public_keys(await response.text())
    headers = {
        "Accept": "application/json",
        "x-apikey": api_key,
        "x-clientkey": client_key,
    }
    grouped = {}
    seen = set()
    offset = 0
    now = datetime.now(timezone.utc)
    while offset < MAX_ITEMS:
        params = urlencode({
            "as": "web", "limit": min(500, MAX_ITEMS - offset),
            "offset": offset, "q": "REWE", "zipCode": postcode,
        })
        result = await fetch(SEARCH + "?" + params, headers=headers)
        if result.status != 200:
            raise RuntimeError(f"Regional offer API status {result.status}")
        payload = await result.json()
        rows = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise RuntimeError("Regional offers returned unexpected schema")
        for raw in rows:
            key = raw.get("id") if isinstance(raw, dict) else None
            if not key or key in seen:
                continue
            seen.add(key)
            parsed = _offer(raw, now)
            if parsed:
                category, item = parsed
                grouped.setdefault(category, []).append(item)
        offset += len(rows)
        total = payload.get("totalResults")
        if not rows or (isinstance(total, int) and offset >= total):
            break
    if not grouped:
        raise RuntimeError("No current REWE regional offers found")
    return {"categories": [{"title": cat, "offers": products}
                           for cat, products in grouped.items()]}


def regional_market(postcode):
    return [{
        "id": "region-" + postcode,
        "name": "REWE – regionale Angebote (Marktguru)",
        "postalCode": postcode,
        "address": "Regionale Angebote; Verfügbarkeit in einzelner Filiale nicht bestätigt",
    }]
