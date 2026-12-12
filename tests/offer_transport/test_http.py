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
        self.assertNotIn("method", self.calls[0][1])
        self.assertNotIn("body", self.calls[0][1])

    def test_post_sends_a_form_body_without_following_redirects(self):
        http.request(
            "POST", "https://b2b-login.api.edeka/token",
            data={"grant_type": "client_credentials", "client_id": "app",
                  "client_secret": "s3cret"},
        )
        url, options = self.calls[0]
        self.assertEqual(url, "https://b2b-login.api.edeka/token")
        self.assertEqual(options["method"], "POST")
        self.assertEqual(
            options["body"],
            "grant_type=client_credentials&client_id=app&client_secret=s3cret",
        )
        self.assertEqual(
            options["headers"]["Content-Type"], "application/x-www-form-urlencoded"
        )
        self.assertEqual(options["redirect"], "manual")

    def test_post_sends_a_json_body(self):
        http.request("POST", "https://b2c-gw.api.edeka/x", json={"query": "milk"})
        options = self.calls[0][1]
        self.assertEqual(options["body"], '{"query": "milk"}')
        self.assertEqual(options["headers"]["Content-Type"], "application/json")
        self.assertNotIn("redirect", options)

    def test_body_credentials_refuse_a_redirect(self):
        self.status = 302
        with self.assertRaises(RuntimeError) as raised:
            http.request(
                "POST", "https://b2b-login.api.edeka/token",
                data={"grant_type": "password", "password": "s3cret"},
            )
        self.assertNotIn("s3cret", str(raised.exception))
        self.assertEqual(self.calls[0][1]["redirect"], "manual")

    def test_body_credential_detection(self):
        credentialed = [
            {"client_secret": "x"},
            {"grant_type": "client_credentials"},
            {"user": {"password": "x"}},
            [("refresh_token", "x")],
            '{"login": {"Password": "x"}}',
            "username=a&password=b",
            b"client_secret=x",
            b"\xff\xfe",  # opaque: may carry anything
            "not a form",
        ]
        for body in credentialed:
            with self.subTest(body=body):
                self.assertTrue(http._authenticated({}, None, body))
        public = [None, {"query": "milk", "page": 1}, '{"items": [1, 2]}', "q=milk"]
        for body in public:
            with self.subTest(body=body):
                self.assertFalse(http._authenticated({}, None, body))

    def test_get_with_a_body_is_refused(self):
        with self.assertRaises(ValueError):
            http.request("GET", "https://b2c-gw.api.edeka/x", data={"a": "b"})
        self.assertEqual(self.calls, [])

    def test_only_get_and_post_are_supported(self):
        for method in ("PUT", "DELETE", "PATCH"):
            with self.subTest(method=method), self.assertRaises(NotImplementedError):
                http.request(method, "https://b2c-gw.api.edeka/x")
        self.assertEqual(self.calls, [])

    def test_allowed_hosts(self):
        for url in (
            "https://www.edeka.de/x",
            "https://b2b-login.api.edeka/x",
            "https://b2c-gw.api.edeka/x",
            "https://stores.lidlplus.com/x",
            "https://offers.lidlplus.com/x",
            "https://mobile-clients-api.rewe.de/x",
        ):
            with self.subTest(url=url):
                self.assertEqual(http.request("GET", url).status_code, 200)

    def test_other_hosts_are_refused(self):
        for url in (
            "https://api.edeka/x",
            "https://evil.api.edeka/x",
            "https://b2c-gw.api.edeka.example.com/x",
            "https://accounts.lidl.com/x",
            "http://b2c-gw.api.edeka/x",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                http.request("POST", url, data={"client_secret": "x"})
        self.assertEqual(self.calls, [])

    def test_installed_module_offers_get_and_post(self):
        http.install()
        from curl_cffi import requests

        requests.post("https://b2c-gw.api.edeka/x", data={"q": "1"})
        requests.get("https://b2c-gw.api.edeka/y")
        methods = [options.get("method", "GET") for _, options in self.calls]
        self.assertEqual(methods, ["POST", "GET"])


if __name__ == "__main__":
    unittest.main()
