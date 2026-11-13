"""Private, read-only FaserF upstream RPC (no public API)."""
from workers import WorkerEntrypoint, Response

from compat.http import install
install()  # Imports unchanged FaserF modules only after installing transport shims.

from vendor.edeka.api import EdekaAPIClient


class Default(WorkerEntrypoint):
    async def markets(self, retailer: str, postal_code: str):
        if retailer != "edeka":
            raise ValueError("Retailer not yet supported")
        if not (postal_code.isascii() and postal_code.isdigit() and len(postal_code) == 5):
            raise ValueError("Expected 5-digit postcode")
        return EdekaAPIClient().market_search(postal_code)

    async def offers(self, retailer: str, market_id: str):
        if retailer != "edeka":
            raise ValueError("Retailer not yet supported")
        if not (market_id.isascii() and market_id.isdigit() and len(market_id) <= 16):
            raise ValueError("Invalid market ID")
        return EdekaAPIClient().get_offers(market_id)

    async def fetch(self, request):
        return Response("Not found", status=404)
