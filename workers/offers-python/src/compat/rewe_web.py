"""REWE public-website transport for unchanged FaserF REWE offer normalizer.

The FaserF mobile API requires a client certificate unavailable in Pyodide.
This adapter supplies the same *raw category shape* expected by FaserF's
ReweDataUpdateCoordinator._parse_discounts(), not a second normalizer.
"""
import html
import json
import re
import unicodedata
from urllib.parse import urljoin, urlparse

from workers import fetch

ROOT = "https://www.rewe.de"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
GET_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept-Language": "de-DE,de;q=0.9",
}


async def _page(url):
    if urlparse(url).hostname != "www.rewe.de":
        raise ValueError("Invalid REWE public page host")
    response = await fetch(url, headers=GET_HEADERS)
    if response.status != 200:
        raise RuntimeError(f"REWE website status {response.status}")
    return await response.text()


def _slug(text):
    text = text.translate(str.maketrans({"ä":"ae", "ö":"oe", "ü":"ue", "ß":"ss",
                                         "Ä":"Ae", "Ö":"Oe", "Ü":"Ue"}))
    normalized = unicodedata.normalize("NFKD", text)
    normalized = "".join(char for char in normalized if not unicodedata.combining(char))
    return re.sub(r"[^a-z0-9]+", "-", normalized.lower()).strip("-")


async def markets(postal_code):
    # ZIP lookup avoids hardcoding Bonn or requiring a city argument.
    geo = await fetch(
        "https://api.zippopotam.us/de/" + postal_code,
        headers={"Accept": "application/json", "User-Agent": "supermarket-offers-mcp/0.2"},
    )
    if geo.status != 200:
        raise ValueError("Unable to resolve postcode into city")
    places = (await geo.json()).get("places", [])
    if not places:
        return []
    city = places[0]["place name"]
    try:
        body = await _page(f"{ROOT}/marktsuche/{_slug(city)}/")
    except RuntimeError as exc:
        if "status 403" not in str(exc):
            raise
        from compat.marktguru import regional_market
        return regional_market(postal_code)
    # The public city route contains a hidden index with the canonical links
    # and human-readable store labels.
    listings = re.findall(
        r'<a\s+href="(/angebote/[^"]+)"[^>]*>\s*Angebote zu (REWE[^<]+)</a>',
        body,
        re.IGNORECASE,
    )
    result = []
    seen = set()
    for path, label in listings:
        path = html.unescape(path)
        parts = path.strip("/").split("/")
        if len(parts) != 4 or parts[0] != "angebote" or not parts[2].isdigit():
            continue
        market_id = parts[2]
        if market_id in seen:
            continue
        seen.add(market_id)
        label = html.unescape(label)
        match = re.search(r"\b(\d{5})\b", label)
        actual_postcode = match.group(1) if match else ""
        result.append({
            "id": market_id,
            "name": label,
            "postalCode": actual_postcode,
            "address": label,
            "url": urljoin(ROOT, path),
        })
    return sorted(result, key=lambda market: market["postalCode"] != postal_code)


def _decode_card(fragment):
    title_match = re.search(r'data-offer-title="([^"]+)"', fragment)
    if not title_match:
        title_match = re.search(r'\balt="([^"]+)"', fragment)
    price_match = re.search(r'cor-offer-price__tag-price">([^<]+)<', fragment)
    if not title_match or not price_match:
        return None
    title = html.unescape(title_match.group(1)).strip()
    price = html.unescape(price_match.group(1)).strip()
    if not title or not re.search(r"\d", price):
        return None
    # Feed the exact offer item schema that FaserF's REWE parser already handles.
    return {
        "title": title,
        "priceData": {"price": price},
    }


async def discounts(market_id, market_url):
    match = re.fullmatch(r"region-(\d{5})", market_id)
    if match:
        from compat.marktguru import discounts as regional_discounts
        return await regional_discounts(match.group(1))
    market = urlparse(market_url)
    if market.scheme != "https" or market.hostname != "www.rewe.de":
        raise ValueError("Invalid REWE market URL")
    if not re.fullmatch(r"/angebote/[^/]+/" + re.escape(market_id) + r"/[^/]+/", market.path):
        raise ValueError("Market URL does not match ID")
    body = await _page(market_url)
    nans = list(dict.fromkeys(re.findall(r'data-offer-nan="(\d+)"', body)))
    market_identifier = re.search(r'data-offer-wwident="(\d+)"', body)
    if not market_identifier or market_identifier.group(1) != market_id:
        raise RuntimeError("REWE page did not confirm requested market ID")
    if not nans:
        raise RuntimeError("No REWE offer identifiers in market page")
    offers = []
    for offset in range(0, min(len(nans), 200), 30):
        batch = nans[offset : offset + 30]
        payload = [
            {
                "id": str(offset + index),
                "namespace": "cor",
                "name": "offer-tile-by-nan",
                "params": {"nan": nan},
                "query": {
                    "wwIdent": market_id, "showDuration": "auto",
                    "showFootnotes": "", "enableDetailDeeplink": "true",
                    "enablePerformanceMark": "", "heroStyles": "false",
                },
            }
            for index, nan in enumerate(batch)
        ]
        response = await fetch(
            ROOT + "/api/frontend-includes",
            method="POST",
            headers={
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Rd-Client-Href": market_url,
                "Origin": ROOT,
                "Referer": market_url,
            },
            body=json.dumps(payload),
        )
        if response.status != 200:
            raise RuntimeError(f"REWE offer cards status {response.status}")
        cards = await response.json()
        if not isinstance(cards, list):
            raise RuntimeError("Unexpected REWE offer card schema")
        for card in cards:
            decoded = _decode_card(card.get("content", ""))
            if decoded:
                offers.append(decoded)
    if not offers:
        raise RuntimeError("No priced REWE offers found")
    return {"categories": [{"title": "Wochenangebote", "offers": offers}]}
