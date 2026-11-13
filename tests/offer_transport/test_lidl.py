"""Lidl postcode fallback tests without a network or full Home Assistant."""
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

src = Path(__file__).resolve().parents[2] / "workers/offers-python/src"
sys.path.insert(0, str(src))
workers = sys.modules.setdefault("workers", types.ModuleType("workers"))
if not hasattr(workers, "fetch"):
    workers.fetch = None

from compat import registry  # noqa: E402


class Store:
    def __init__(self, key, name, zip_code, city, lat=50.73, lon=7.10):
        self.store_key = key
        self.title = name
        self.postal_code = zip_code
        self.locality = city
        self.label = name
        self.location = types.SimpleNamespace(latitude=lat, longitude=lon)


class Response:
    status = 200

    async def json(self):
        return {"places": [{
            "place name": "Bonn", "latitude": "50.735", "longitude": "7.102",
        }]}


class LidlMarketTests(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_postcode_falls_back_to_nearest_same_city(self):
        class FakeLidl:
            queries = []

            def __init__(self, country):
                self.country = country

            def search_stores(self, query):
                self.queries.append(query)
                if query == "53113":
                    return []
                return [
                    Store("DE_far", "Lidl Bonn Far", "53111", "Bonn", lat=50.99),
                    Store("DE_near", "Lidl Bonn Hbf", "53111", "Bonn", lat=50.735),
                    Store("DE_elsewhere", "Lidl Köln", "50735", "Köln"),
                ]

        module = types.ModuleType("vendor.lidl.api")
        module.LidlAPIClient = FakeLidl

        async def fetch(url):
            self.assertEqual(url, "https://api.zippopotam.us/de/53113")
            return Response()

        with patch.dict(sys.modules, {"vendor.lidl.api": module}), patch.object(workers, "fetch", fetch):
            result = await registry.markets("lidl", "53113")
        self.assertEqual([m["id"] for m in result], ["DE_near", "DE_far"])
        self.assertEqual(FakeLidl.queries, ["53113", "Bonn"])

    async def test_exact_postcode_avoids_geo_lookup(self):
        class FakeLidl:
            def __init__(self, country):
                pass
            def search_stores(self, query):
                return [Store("DE_exact", "Local Lidl", "53111", "Bonn")]
        module = types.ModuleType("vendor.lidl.api")
        module.LidlAPIClient = FakeLidl
        async def failed_fetch(url):
            raise AssertionError("ZIP lookup should not happen")
        with patch.dict(sys.modules, {"vendor.lidl.api": module}), patch.object(workers, "fetch", failed_fetch):
            result = await registry.markets("lidl", "53111")
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["id"], "DE_exact")
