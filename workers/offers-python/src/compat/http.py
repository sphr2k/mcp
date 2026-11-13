"""Minimal synchronous curl_cffi API over async Workers fetch using JSPI.

Transport details are deliberately separate from unmodified vendor source.
Only the read-only GET paths used by current EDEKA upstream are implemented.
"""
import json
import sys
import types
from urllib.parse import urlencode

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


def request(method, url, *, params=None, headers=None, cookies=None, timeout=None, **_kwargs):
    if method.upper() != "GET":
        raise NotImplementedError("Prototype supports GET requests only")
    if not url.startswith("https://www.edeka.de/"):
        raise ValueError("Unexpected upstream host")
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params)
    # CDN currently rejects browser UAs, but accepts curl's profile.
    headers = {**(headers or {}), "User-Agent": "curl/8.5.0", "Accept": "*/*"}
    return run_sync(_fetch(url, headers))


def install():
    module = types.ModuleType("curl_cffi")
    requests = types.ModuleType("curl_cffi.requests")
    requests.request = request
    requests.get = lambda url, **kwargs: request("GET", url, **kwargs)
    module.requests = requests
    sys.modules["curl_cffi"] = module
    sys.modules["curl_cffi.requests"] = requests
