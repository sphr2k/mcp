"""Standalone Workspace MCP Worker: upstream google_workspace_mcp (Gmail tools)
behind FastMCP's OAuth proxy with Google user OAuth.

Bindings: OAUTH_KV (KV namespace). Secrets: GOOGLE_OAUTH_CLIENT_ID,
GOOGLE_OAUTH_CLIENT_SECRET, OAUTH_JWT_SIGNING_KEY (signs the proxy's own
tokens and derives the storage encryption key; rotating it signs everyone out).
"""

import os
import sys
import traceback
from urllib.parse import urlsplit

# The release packs pure-Python packages into python_modules.zip (bundle.json);
# Cloudflare accepts only about 1000 files per upload. Absent in local dev.
_ZIP = os.path.join(os.path.dirname(__file__), "python_modules.zip")
if os.path.exists(_ZIP) and _ZIP not in sys.path:
    sys.path.insert(0, _ZIP)

from workers import DurableObject, Response, WorkerEntrypoint, asgi

# No heavy imports at global scope: rich (via httpx and FastMCP) creates a
# Random() on import, and workerd forbids randomness while a Worker starts.

_app = None
_origin = None


def _configure(env, origin: str):
    import workers_ssrf
    import workers_transport
    from app import build_app
    from kv_store import JsKV

    workers_transport.install()
    # CIMD client documents (claude.ai) are fetched through Workers fetch.
    workers_ssrf.install()
    return build_app(
        origin=origin,
        client_id=str(env.GOOGLE_OAUTH_CLIENT_ID),
        client_secret=str(env.GOOGLE_OAUTH_CLIENT_SECRET),
        jwt_signing_key=str(env.OAUTH_JWT_SIGNING_KEY),
        kv=JsKV(env.OAUTH_KV),
    )


class WorkspaceApp(DurableObject):
    """Holds the configured upstream app across requests (one instance for all users).

    Durable Object invocations get their own CPU budget and keep module state
    warm, so the upstream is configured once per instance, not per request.
    """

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


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        # A wrangler binding in local dev, the Worker's own export in production.
        namespace = getattr(self.env, "WORKSPACE_APP", None) or self.ctx.exports.WorkspaceApp
        stub = namespace.get(namespace.idFromName("singleton"))
        return await stub.fetch(request.js_object)
