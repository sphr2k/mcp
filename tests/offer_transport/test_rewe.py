"""Deterministic REWE transport tests: no network, Home Assistant or Pyodide needed."""

import asyncio
import sys
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

src = Path(__file__).resolve().parents[2] / "workers/offers-python/src"
sys.path.insert(0, str(src))

# The transport modules depend on Worker.fetch, which is mocked here.
workers = types.ModuleType("workers")
workers.fetch = None
sys.modules.setdefault("workers", workers)

from compat import marktguru, rewe_web  # noqa: E402


class Response:
    def __init__(self, status=200, *, text="", data=None):
        self.status = status
        self._text = text
        self._data = data

    async def text(self):
        return self._text

    async def json(self):
        return self._data


class Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 11, 13, 12, tzinfo=tz or timezone.utc)


class ReweTransportTests(unittest.TestCase):
    def test_rewe_card_parsing(self):
        card = '<div data-offer-title="Milka Schokolade"><span class="cor-offer-price__tag-price">0,99 €</span></div>'
        parsed = rewe_web._decode_card(card)
        self.assertEqual(parsed["title"], "Milka Schokolade")
        self.assertEqual(parsed["priceData"]["price"], "0,99 €")
        self.assertIsNone(rewe_web._decode_card("<div>Not an offer</div>"))

    def test_api_keys_are_found_in_public_page_without_literal_values(self):
        self.assertEqual(marktguru._public_keys('{"apiKey":"pub-a","clientKey":"pub-b"}'), ["pub-a", "pub-b"])
        with self.assertRaises(RuntimeError):
            marktguru._public_keys('{"unexpected":"data"}')

    def test_regional_filter_excludes_wrong_retailer_membership_and_expired_prices(self):
        now = datetime(2026, 11, 13, 12, tzinfo=timezone.utc)
        base = {
            "product": {"name": "Tafelschokolade"},
            "price": 0.99,
            "description": "100 g",
            "advertisers": [{"name": "REWE"}],
            "categories": [{"name": "Süßwaren"}],
            "validityDates": [{"from": "2026-11-08T23:00:00Z", "to": "2026-11-14T23:00:00Z"}],
            "requiresLoyalityMembership": False,
        }
        category, item = marktguru._offer(base, now)
        self.assertEqual(category, "Süßwaren")
        self.assertEqual(item["priceData"]["price"], "0,99 €")
        self.assertEqual(item["validUntil"], "2026-11-14T23:00:00Z")
        self.assertIsNone(marktguru._offer({**base, "advertisers": [{"name": "nahkauf"}]}, now))
        self.assertIsNone(marktguru._offer({**base, "requiresLoyalityMembership": True}, now))
        self.assertIsNone(marktguru._offer({**base, "validityDates": [{"from":"2026-10-01T00:00:00Z","to":"2026-10-03T23:59:59Z"}]}, now))
        self.assertIsNone(marktguru._offer({**base, "price": None}, now))


class ReweAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_postcode_resolves_actual_rewe_store_and_filters_nahkauf(self):
        body = (
            '<nav><a href="/angebote/bonn-zentrum/1940072/rewe-koelnstr-154/">'
            'Angebote zu REWE - Kölnstr. 154, 53111 Bonn</a>'
            '<a href="/angebote/bonn/1466352/nahkauf-paulusplatz-4/">'
            'Angebote zu Nahkauf - Paulusplatz 4, 53119 Bonn</a></nav>'
        )

        async def fake_fetch(url, **_kwargs):
            if "zippopotam" in url:
                return Response(data={"places": [{"place name": "Bonn"}]})
            return Response(text=body)

        with patch.object(rewe_web, "fetch", fake_fetch):
            markets = await rewe_web.markets("53111")
        self.assertEqual(len(markets), 1)
        self.assertEqual(markets[0]["id"], "1940072")
        self.assertEqual(markets[0]["postalCode"], "53111")

    async def test_blocked_rewe_returns_explicit_regional_fallback(self):
        async def fake_fetch(url, **_kwargs):
            if "zippopotam" in url:
                return Response(data={"places": [{"place name": "Bonn"}]})
            return Response(status=403)

        with patch.object(rewe_web, "fetch", fake_fetch):
            markets = await rewe_web.markets("53111")
        self.assertEqual(markets[0]["id"], "region-53111")
        self.assertIn("nicht bestätigt", markets[0]["address"])

    async def test_regional_api_uses_public_credentials_and_faserf_input_schema(self):
        offers = [
            {
                "id": 1,
                "product": {"name": "Milka Schokolade"},
                "price": 0.99,
                "advertisers": [{"name": "REWE"}],
                "validityDates": [{"from": "2026-11-08T23:00:00Z", "to": "2026-11-14T23:00:00Z"}],
            },
            {
                "id": 2,
                "product": {"name": "Nahkauf Brot"},
                "price": 1.49,
                "advertisers": [{"name": "nahkauf"}],
                "validityDates": [{"from": "2026-11-08T23:00:00Z", "to": "2026-11-14T23:00:00Z"}],
            },
        ]
        requests = []

        async def fake_fetch(url, **kwargs):
            requests.append((url, kwargs))
            if url == marktguru.HOME:
                return Response(text='{"apiKey":"browser-key","clientKey":"browser-client"}')
            return Response(data={"totalResults": 2, "results": offers})

        with patch.object(marktguru, "fetch", fake_fetch), patch.object(marktguru, "datetime", Clock):
            categories = await marktguru.discounts("53111")

        products = [offer for cat in categories["categories"] for offer in cat["offers"]]
        self.assertEqual(len(products), 1)
        self.assertEqual(products[0]["title"], "Milka Schokolade")
        self.assertEqual(products[0]["priceData"]["price"], "0,99 €")
        self.assertEqual(requests[1][1]["headers"]["x-apikey"], "browser-key")
        self.assertIn("zipCode=53111", requests[1][0])

    async def test_regional_market_id_routes_to_fallback_only(self):
        async def fake_discounts(zipcode):
            self.assertEqual(zipcode, "53111")
            return {"categories": [{"title": "Test", "offers": []}]}

        with patch.object(marktguru, "discounts", fake_discounts):
            result = await rewe_web.discounts("region-53111", "")
        self.assertEqual(result["categories"][0]["title"], "Test")
        with self.assertRaises(ValueError):
            await rewe_web.discounts("1940072", "https://untrusted.example.com/")


if __name__ == "__main__":
    unittest.main()
