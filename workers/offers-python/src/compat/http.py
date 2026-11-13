"""Synchronous curl_cffi.requests interface using JSPI and Workers fetch."""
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


async def _fetch(url, headers=None):
    response = await fetch(url, headers=headers or {})
    return Response(response.status, await response.text())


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
    return run_sync(_fetch(url, headers))


def install():
    module = types.ModuleType("curl_cffi")
    requests = types.ModuleType("curl_cffi.requests")
    requests.request = request
    requests.get = lambda url, **kwargs: request("GET", url, **kwargs)
    module.requests = requests
    sys.modules["curl_cffi"] = module
    sys.modules["curl_cffi.requests"] = requests
