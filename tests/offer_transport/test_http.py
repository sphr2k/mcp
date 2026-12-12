"""Transport tests for compat.http: timeout and credentialed redirects."""
import asyncio
import sys
import types
import unittest
from pathlib import Path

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

from compat import http  # noqa: E402


class FakeResponse:
    def __init__(self, status, body_delay=0):
        self.status = status
        self.body_delay = body_delay

    async def text(self):
        await asyncio.sleep(self.body_delay)
        return "body"

    async def json(self):
        await asyncio.sleep(self.body_delay)
        return {}


class HttpTransportTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.status = 200
        self.delay = 0
        self.body_delay = 0

        async def fake_fetch(url, **options):
            self.calls.append((url, options))
            await asyncio.sleep(self.delay)
            return FakeResponse(self.status, self.body_delay)

        http.fetch = fake_fetch

    def test_timeout_aborts_the_fetch(self):
        self.delay = 5
        with self.assertRaises(asyncio.TimeoutError):
            http.request("GET", "https://www.edeka.de/x", timeout=0.05)

    def test_timeout_covers_a_stalled_body(self):
        self.body_delay = 5
        with self.assertRaises(asyncio.TimeoutError):
            http.request("GET", "https://www.edeka.de/x", timeout=0.05)

    def test_aiohttp_body_read_shares_the_deadline(self):
        from compat import aiohttp

        self.body_delay = 5
        aiohttp.fetch = http.fetch

        async def read():
            async with aiohttp.ClientSession() as session:
                async with session.get(
                    "https://www.aldi-sued.de/x", timeout=aiohttp.ClientTimeout(total=0.05)
                ) as response:
                    return await response.text()

        with self.assertRaises(aiohttp.ClientError):
            asyncio.run(read())

    def test_timeout_is_capped_and_defaulted(self):
        self.assertEqual(http._timeout(None), 10)
        self.assertEqual(http._timeout(120), 30)
        self.assertEqual(http._timeout((3, 7)), 10)

    def test_authenticated_redirect_is_not_followed(self):
        self.status = 302
        with self.assertRaises(RuntimeError):
            http.request(
                "GET", "https://mobile-clients-api.rewe.de/x",
                headers={"Authorization": "Bearer x"},
            )
        self.assertEqual(self.calls[0][1]["redirect"], "manual")

    def test_public_request_keeps_default_redirects(self):
        response = http.request("GET", "https://stores.lidlplus.com/x")
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("redirect", self.calls[0][1])


if __name__ == "__main__":
    unittest.main()
