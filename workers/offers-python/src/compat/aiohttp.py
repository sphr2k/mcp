"""Minimal aiohttp.ClientSession interface backed by Workers fetch.

ALDI upstream is asynchronous but calls aiohttp rather than Workers fetch.
Keep the upstream import unchanged by installing this module as aiohttp.
"""
import sys
import types
from workers import fetch


class ClientError(Exception):
    pass


class ClientTimeout:
    def __init__(self, total=30):
        self.total = total


class _Request:
    def __init__(self, url, headers=None, **kwargs):
        self.url = url
        self.headers = headers or {}

    async def __aenter__(self):
        if not self.url.startswith("https://"):
            raise ClientError("Only HTTPS is supported")
        # ALDI Nord's digital prospectus embeds off-domain resources.
        # Guard network access to public fixed domains only.
        from urllib.parse import urlparse
        host = urlparse(self.url).hostname or ""
        allowed = (
            host.endswith(".aldi-nord.de")
            or host.endswith(".aldi-sued.de")
            or host.endswith(".publitas.com")
            or host.endswith(".publitas.nl")
            or host.endswith(".aldi.cx")
            or host in {"www.aldi-nord.de", "www.aldi-sued.de", "cdn.ipaper.io"}
        )
        if not allowed:
            raise ClientError(f"Upstream host not allowed: {host}")
        try:
            self.response = await fetch(self.url, headers=self.headers)
        except Exception as exc:
            raise ClientError("Upstream request failed") from exc
        self.status = self.response.status
        return self

    async def __aexit__(self, *args):
        return False

    async def text(self):
        return await self.response.text()

    async def json(self):
        return await self.response.json()


class ClientSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def get(self, url, **kwargs):
        return _Request(url, **kwargs)


def install():
    shim = types.ModuleType("aiohttp")
    shim.ClientSession = ClientSession
    shim.ClientTimeout = ClientTimeout
    shim.ClientError = ClientError
    sys.modules["aiohttp"] = shim
