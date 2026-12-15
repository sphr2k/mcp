"""Private, read-only FaserF upstream RPC (no public API)."""
from workers import WorkerEntrypoint, Response
from compat.http import install as install_requests
from compat.aiohttp import install as install_aiohttp

install_requests()
install_aiohttp()

from compat.registry import markets, offers

SUPPORTED = ("edeka", "lidl", "aldi-sued", "rewe")


class Default(WorkerEntrypoint):
    async def markets(self, retailer: str, postal_code: str):
        if retailer not in SUPPORTED:
            raise ValueError("Unknown retailer")
        if not (postal_code.isascii() and postal_code.isdigit() and len(postal_code) == 5):
            raise ValueError("Expected 5-digit postal code")
        return await markets(retailer, postal_code)

    async def offers(self, retailer: str, market_id: str, market_url: str = ""):
        if retailer not in SUPPORTED:
            raise ValueError("Unknown retailer")
        if not market_id or len(market_id) > 30 or not all(c.isascii() and (c.isalnum() or c=="-") for c in market_id):
            raise ValueError("Invalid market ID")
        return await offers(retailer, market_id, market_url)

    async def fetch(self, request):
        return Response("Not Found", status=404)
