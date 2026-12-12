"""Local standalone OAuth bootstrap experiment. Not a production entrypoint."""
from workers import WorkerEntrypoint, Response, asgi
import os
import traceback
from urllib.parse import urlsplit

_initialized = False

class Default(WorkerEntrypoint):
    async def fetch(self, request):
        global _initialized
        if urlsplit(request.url).hostname not in {'localhost', '127.0.0.1'}:
            return Response('Local experiment only', status=403)
        try:
            if not _initialized:
                os.environ.update({
                    'MCP_ENABLE_OAUTH21': 'true',
                    'WORKSPACE_MCP_STATELESS_MODE': 'true',
                    'WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND': 'memory',
                    'WORKSPACE_EXTERNAL_URL': 'http://127.0.0.1:8799',
                    'GOOGLE_OAUTH_CLIENT_ID': 'local-probe.apps.googleusercontent.com',
                    'GOOGLE_OAUTH_CLIENT_SECRET': 'fixture-only',
                })
                # Before any upstream import: no sockets under workerd, only fetch.
                import workers_transport
                workers_transport.install()
                from auth.scopes import set_enabled_tools
                set_enabled_tools(['gmail'])
                import gmail.gmail_tools
                from core.server import configure_server_for_http, set_transport_mode
                set_transport_mode('streamable-http')
                configure_server_for_http()
                _initialized = True
            from core.server import server
            return await asgi.fetch(server.http_app(stateless_http=True), request, self.env)
        except Exception:
            return Response(traceback.format_exc(), status=500)
