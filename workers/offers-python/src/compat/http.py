"""Synchronous curl_cffi.requests interface using JSPI and Workers fetch."""
import asyncio
import json
import sys
import types
from urllib.parse import urlencode, urlparse

from pyodide.ffi import run_sync
from workers import fetch


class Response:
    def __init__(self, status, body):
        self.status_code = status
        self.text = body
        self.content = body.encode("utf-8")
        self.cookies = {}

    def json(self):
        return json.loads(self.text)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


DEFAULT_TIMEOUT = 10
MAX_TIMEOUT = 30
_CREDENTIAL_HEADERS = ("authorization", "cookie", "key", "token", "secret")


def _timeout(value):
    """Seconds to wait: default 10, at most 30 (curl_cffi accepts tuples too)."""
    if isinstance(value, (tuple, list)):
        value = sum(v for v in value if v) or None
    if not isinstance(value, (int, float)) or value <= 0:
        return DEFAULT_TIMEOUT
    return min(value, MAX_TIMEOUT)


def _authenticated(headers, cookies):
    return bool(cookies) or any(
        any(part in name.lower() for part in _CREDENTIAL_HEADERS) for name in headers
    )


async def _fetch(url, headers=None, timeout=DEFAULT_TIMEOUT, authenticated=False):
    # Redirects are followed only for public, unauthenticated requests (the
    # supermarket sites below redirect between public URLs). A request that
    # carries credentials never follows one: a 3xx is an error.
    options = {"redirect": "manual"} if authenticated else {}

    async def exchange():
        response = await fetch(url, headers=headers or {}, **options)
        if authenticated and 300 <= response.status < 400:
            raise RuntimeError(f"Upstream redirect refused (HTTP {response.status})")
        return Response(response.status, await response.text())

    # One deadline for headers and body: a server that answers promptly but
    # stalls the body must not hold the request open. wait_for cancels it.
    return await asyncio.wait_for(exchange(), timeout)


def request(method, url, *, params=None, headers=None, cookies=None, timeout=None, **kwargs):
    if method.upper() != "GET":
        raise NotImplementedError("Only public GET requests are supported")
    host = urlparse(url).hostname
    if host not in {
        "www.edeka.de",
        "stores.lidlplus.com", "offers.lidlplus.com",
        "mobile-clients-api.rewe.de",
    }:
        raise ValueError("Upstream host not permitted")
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params)
    headers = {**(headers or {})}
    if host == "www.edeka.de":
        headers.update({"User-Agent": "curl/8.5.0", "Accept": "*/*"})
    return run_sync(
        _fetch(url, headers, _timeout(timeout), _authenticated(headers, cookies))
    )


def install():
    module = types.ModuleType("curl_cffi")
    requests = types.ModuleType("curl_cffi.requests")
    requests.request = request
    requests.get = lambda url, **kwargs: request("GET", url, **kwargs)
    module.requests = requests
    sys.modules["curl_cffi"] = module
    sys.modules["curl_cffi.requests"] = requests
