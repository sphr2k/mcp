"""Standalone Workspace MCP Worker: upstream google_workspace_mcp (Gmail tools)
behind FastMCP's OAuth proxy with Google user OAuth.

Bindings: OAUTH_KV (KV namespace). Secrets: GOOGLE_OAUTH_CLIENT_ID,
GOOGLE_OAUTH_CLIENT_SECRET, OAUTH_JWT_SIGNING_KEY (signs the proxy's own
tokens and derives the storage encryption key; rotating it signs everyone out).
"""

import traceback
from urllib.parse import urlsplit

from workers import Response, WorkerEntrypoint, asgi

_app = None
_origin = None


def _configure(env, origin: str):
    import workers_transport
    from app import build_app
    from kv_store import JsKV

    workers_transport.install()
    return build_app(
        origin=origin,
        client_id=str(env.GOOGLE_OAUTH_CLIENT_ID),
        client_secret=str(env.GOOGLE_OAUTH_CLIENT_SECRET),
        jwt_signing_key=str(env.OAUTH_JWT_SIGNING_KEY),
        kv=JsKV(env.OAUTH_KV),
    )


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        global _app, _origin
        parts = urlsplit(request.url)
        origin = f"{parts.scheme}://{parts.netloc}"
        try:
            if _app is None:
                _app = _configure(self.env, origin)
                _origin = origin
            elif origin != _origin:
                # OAuth metadata and redirect URIs are bound to the first origin.
                return Response("Unknown host", status=421)
            return await asgi.fetch(_app, request, self.env)
        except Exception as error:
            # Never return details: they may contain request data. Log only the type and location.
            frame = traceback.extract_tb(error.__traceback__)[-1:]
            where = f"{frame[0].filename}:{frame[0].lineno}" if frame else "?"
            print(f"workspace-mcp error {type(error).__name__} at {where}")
            return Response("Internal error", status=500)
