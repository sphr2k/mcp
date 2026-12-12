"""EDEKA mobile API adapter tests without a network or full Home Assistant."""
import asyncio
import ast
import concurrent.futures
import json
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

src = Path(__file__).resolve().parents[2] / "workers/offers-python/src"
sys.path.insert(0, str(src))
workers = sys.modules.setdefault("workers", types.ModuleType("workers"))
if not hasattr(workers, "fetch"):
    workers.fetch = None
pyodide = sys.modules.setdefault("pyodide", types.ModuleType("pyodide"))
ffi = sys.modules.setdefault("pyodide.ffi", types.ModuleType("pyodide.ffi"))
if not hasattr(ffi, "run_sync"):
    ffi.run_sync = lambda coroutine: asyncio.run(coroutine)
pyodide.ffi = ffi

from compat import edeka_markets, http  # noqa: E402

vendor = src / "vendor"


def market(market_id, name, zip_code, street, city="Bonn", valid_to=None):
    return {
        "coreData": {"id": market_id, "name": name, "gln": "43" + market_id,
                     "validTo": valid_to},
        "contact": {"address": {"street": street,
                                "city": {"zipCode": zip_code, "name": city}}},
    }


MARKETS = {"markets": [
    market("12326", "EDEKA Kipping", "53225", "Clemensstr. 39-41"),
    market("8000850", "EDEKA Steilen", "53115", "Königstraße 79-81"),
    market("777", "EDEKA Closed", "53115", "Alte Straße 1", valid_to="2001-01-01"),
    market("10003340", "EDEKA Mohr", "53111", "Konrad-Adenauer-Platz 28"),
], "totalCount": 4}


class Geo:
    status = 200

    async def json(self):
        return {"places": [{"place name": "Bonn"}]}


class FakeEdekaAPIError(Exception):
    pass


def fake_vendor(client_class):
    module = types.ModuleType("vendor.edeka.api")
    module.EdekaAPIClient = client_class
    module.EdekaAPIError = FakeEdekaAPIError
    return patch.dict(sys.modules, {"vendor.edeka.api": module})


class EdekaMarketAdapterTests(unittest.IsolatedAsyncioTestCase):
    def client(self, pages):
        calls = []

        class Client:
            def _ensure_offers_token(self):
                return "token"

            def _request(self, method, url, params=None, headers=None, data=None):
                calls.append((method, url, params, headers))
                return pages.pop(0)

            def market_search(self, query):
                calls.append(("legacy", query))
                return [{"id": 5, "name": "EDEKA Web", "zipCode_keyword": "53111",
                         "address_searchable": "Web 1"}]

        return Client, calls

    async def test_postcode_search_uses_the_mobile_market_api(self):
        Client, calls = self.client([MARKETS])

        async def no_geo(url, **_):
            raise AssertionError("locality lookup is not needed")

        with fake_vendor(Client), patch.object(edeka_markets, "fetch", no_geo):
            result = await edeka_markets.markets("53111")
        method, url, params, headers = calls[0]
        self.assertEqual((method, url), ("GET", "https://b2c-gw.api.edeka/v4/markets"))
        self.assertEqual(headers, {"Authorization": "Bearer token"})
        self.assertEqual(params["scopes"], "CONTACT")
        self.assertEqual(json.loads(params["criteria"]), [
            {"fieldName": "POSTAL_CODE", "searchType": "EQUALS", "stringValue": "53111"},
        ])
        self.assertEqual([m["id"] for m in result], ["10003340", "8000850", "12326"])
        self.assertEqual(result[0], {
            "id": "10003340", "name": "EDEKA Mohr", "postalCode": "53111",
            "address": "Konrad-Adenauer-Platz 28, 53111 Bonn",
        })

    async def test_empty_postcode_falls_back_to_its_locality(self):
        Client, calls = self.client([{"markets": []}, MARKETS])
        looked_up = []

        async def geo(url, **_):
            looked_up.append(url)
            return Geo()

        with fake_vendor(Client), patch.object(edeka_markets, "fetch", geo):
            result = await edeka_markets.markets("53113")
        self.assertEqual(looked_up, ["https://api.zippopotam.us/de/53113"])
        self.assertEqual(json.loads(calls[1][2]["criteria"]), [
            {"fieldName": "CITY", "searchType": "STARTS_WITH", "stringValue": "Bonn"},
        ])
        self.assertEqual(len(result), 3)

    async def test_locality_fallback_keeps_districts_but_not_other_towns(self):
        page = {"markets": [
            market("1", "EDEKA Poppelsdorf", "53115", "A 1", city="Bonn-Poppelsdorf"),
            market("2", "EDEKA Godesberg", "53175", "B 2", city="Bonn - Bad Godesberg"),
            market("3", "EDEKA Bonn", "53111", "C 3", city="Bonn"),
            market("4", "Schmidts Markt", "79848", "D 4", city="Bonndorf"),
            market("5", "EDEKA Bonnland", "97500", "E 5", city="Bonnland"),
        ]}
        Client, _ = self.client([{"markets": []}, page])

        async def geo(url, **_):
            return Geo()

        with fake_vendor(Client), patch.object(edeka_markets, "fetch", geo):
            result = await edeka_markets.markets("53113")
        self.assertEqual(sorted(m["id"] for m in result), ["1", "2", "3"])

    async def test_mobile_api_failure_falls_back_to_the_web_search(self):
        class Client:
            def _ensure_offers_token(self):
                raise FakeEdekaAPIError("EDEKA API request failed: HTTP 503")

            def market_search(self, query):
                return [{"id": 5, "name": "EDEKA Web", "zipCode_keyword": "53111",
                         "address_searchable": "Web 1"}]

        with fake_vendor(Client):
            result = await edeka_markets.markets("53111")
        self.assertEqual(result, [{"id": "5", "name": "EDEKA Web",
                                   "postalCode": "53111", "address": "Web 1"}])


class FetchResponse:
    def __init__(self, status, body):
        self.status = status
        self.body = body

    async def text(self):
        return self.body


OFFERS = {"offers": [{
    "id": 1, "title": "Salate", "price": {"value": "1.49", "rawValue": 1.49},
    "descriptions": ["je 150 g Becher"], "category": {"id": 4, "name": "Obst & Gemüse"},
    "validTill": "2099-12-31", "image": {"imageUrl": "https://offer-images.api.edeka/x.jpg"},
}], "totalCount": 1, "national": False}


def thread_run_sync(coroutine):
    # Pyodide's run_sync suspends the running coroutine; CPython needs a thread.
    with concurrent.futures.ThreadPoolExecutor(1) as pool:
        return pool.submit(asyncio.run, coroutine).result()


@unittest.skipUnless((vendor / "edeka/api.py").exists(), "upstreams not synced")
class VendoredEdekaClientTests(unittest.IsolatedAsyncioTestCase):
    """The unchanged FaserF client through compat.http against API fixtures."""

    def setUp(self):
        self.calls = []

        async def fake_fetch(url, **options):
            self.calls.append((url, options))
            parsed = urlparse(url)
            if parsed.hostname == "b2b-login.api.edeka":
                return FetchResponse(200, json.dumps(
                    {"access_token": "anon-token", "expires_in": 300}))
            if parsed.path == "/v4/markets":
                return FetchResponse(200, json.dumps(MARKETS))
            if parsed.path == "/v2/offers/mobile":
                return FetchResponse(200, json.dumps(OFFERS))
            return FetchResponse(404, "")

        patches = [
            patch.object(http, "fetch", fake_fetch),
            patch.object(http, "run_sync", thread_run_sync),
            patch.dict(sys.modules),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        http.install()

    async def asyncSetUp(self):
        # The synchronous upstream client blocks the loop on purpose (JSPI).
        asyncio.get_running_loop().slow_callback_duration = 10

    def assert_token_request(self):
        url, options = self.calls[0]
        self.assertEqual(
            url, "https://b2b-login.api.edeka/auth/realms/b2b/protocol/openid-connect/token")
        self.assertEqual(options["method"], "POST")
        self.assertEqual(options["redirect"], "manual")
        form = parse_qs(options["body"])
        self.assertEqual(form["grant_type"], ["client_credentials"])
        self.assertIn("client_secret", form)

    async def test_market_search(self):
        result = await edeka_markets.markets("53111")
        self.assert_token_request()
        url, options = self.calls[1]
        self.assertTrue(url.startswith("https://b2c-gw.api.edeka/v4/markets?"))
        self.assertEqual(options["headers"]["Authorization"], "Bearer anon-token")
        self.assertEqual(options["redirect"], "manual")
        self.assertEqual(result[0]["id"], "10003340")

    @unittest.skipUnless((vendor / "grocery_deals/coordinator.py").exists(), "not synced")
    async def test_offers_through_the_coordinator(self):
        from compat import registry

        result = await registry.offers("edeka", "10003340")
        self.assert_token_request()
        offer_calls = [(u, o) for u, o in self.calls if "/v2/offers/mobile" in u]
        self.assertEqual(len(offer_calls), 1)
        url, options = offer_calls[0]
        self.assertEqual(parse_qs(urlparse(url).query)["marketId"], ["10003340"])
        self.assertEqual(options["headers"]["Authorization"], "Bearer anon-token")
        self.assertEqual(result["total"], 1)
        offer = result["offers"][0]
        self.assertEqual(offer["title"], "Salate")
        self.assertEqual(offer["price_numeric"], 1.49)
        self.assertEqual(offer["category"], "Obst & Gemüse")


@unittest.skipUnless(vendor.exists(), "upstreams not synced")
class StagedUpstreamTests(unittest.TestCase):
    def test_relative_imports_are_staged(self):
        """Every sibling module an upstream imports is copied into src/vendor."""
        for package in sorted(p for p in vendor.iterdir() if p.is_dir()):
            for module in package.glob("*.py"):
                tree = ast.parse(module.read_text(encoding="utf-8"))
                for node in ast.walk(tree):
                    if isinstance(node, ast.ImportFrom) and node.level == 1:
                        with self.subTest(module=f"{package.name}/{module.name}",
                                          imports=node.module):
                            self.assertTrue((package / f"{node.module}.py").exists())


if __name__ == "__main__":
    unittest.main()
