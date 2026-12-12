"""Minimal aiohttp.ClientSession interface backed by Workers fetch.

ALDI upstream is asynchronous but calls aiohttp rather than Workers fetch.
Keep the upstream import unchanged by installing this module as aiohttp.
"""
import asyncio
import sys
import types
from workers import fetch


class ClientError(Exception):
    pass


class ClientTimeout:
    def __init__(self, total=30):
        self.total = total


class _Request:
    def __init__(self, url, headers=None, timeout=None, **kwargs):
        self.url = url
        self.timeout = timeout
        self.headers = headers or {}

    async def __aenter__(self):
        if not self.url.startswith("https://"):
            raise ClientError("Only HTTPS is supported")
        # ALDI Nord's digital prospectus embeds off-domain resources.
        # Guard network access to public fixed domains only.
        from urllib.parse import urlparse
        host = urlparse(self.url).hostname or ""
        allowed = (
            host.endswith(".aldi-sued.de")
            or host.endswith(".publitas.com")
            or host.endswith(".publitas.nl")
            or host.endswith(".aldi.cx")
            or host in {"www.aldi-sued.de"}
        )
        if not allowed:
            raise ClientError(f"Upstream host not allowed: {host}")
        try:
            # Public, unauthenticated catalogue pages: redirects are followed
            # (the default); the wait is bounded (default 10 s, at most 30 s).
            total = getattr(self.timeout, "total", None)
            seconds = min(total, 30) if isinstance(total, (int, float)) and total > 0 else 10
            # One deadline for headers and body (text()/json() use the rest).
            self.deadline = asyncio.get_running_loop().time() + seconds
            self.response = await asyncio.wait_for(
                fetch(self.url, headers=self.headers), seconds
            )
        except Exception as exc:
            raise ClientError("Upstream request failed") from exc
        self.status = self.response.status
        return self

    async def __aexit__(self, *args):
        return False

    def _remaining(self):
        return max(0.0, self.deadline - asyncio.get_running_loop().time())

    async def text(self):
        try:
            return await asyncio.wait_for(self.response.text(), self._remaining())
        except asyncio.TimeoutError as exc:
            raise ClientError("Upstream request failed") from exc

    async def json(self):
        try:
            return await asyncio.wait_for(self.response.json(), self._remaining())
        except asyncio.TimeoutError as exc:
            raise ClientError("Upstream request failed") from exc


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
