"""Builds the upstream ASGI app; shared by the Worker and the CPython tests."""

import os


def build_app(*, origin: str, client_id: str, client_secret: str, jwt_signing_key: str, kv):
    """Configure the upstream once per process, before importing its modules.

    ``kv`` implements kv_store.KV. The caller installs the HTTP transport first.
    """
    os.environ.update(
        {
            "MCP_ENABLE_OAUTH21": "true",
            "WORKSPACE_MCP_STATELESS_MODE": "true",
            # The upstream encrypts its disk store; kv_store replaces the disk.
            "WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND": "disk",
            "WORKSPACE_EXTERNAL_URL": origin,
            # Registered in the Google OAuth client; the upstream default is /oauth2callback.
            "GOOGLE_OAUTH_REDIRECT_URI": origin + "/callback",
            "GOOGLE_OAUTH_CLIENT_ID": client_id,
            "GOOGLE_OAUTH_CLIENT_SECRET": client_secret,
            "FASTMCP_SERVER_AUTH_GOOGLE_JWT_SIGNING_KEY": jwt_signing_key,
        }
    )
    import core.storage
    from kv_store import WorkersKVStore

    store = WorkersKVStore(kv)
    core.storage.make_sanitized_file_store = lambda _directory: store

    from auth.scopes import set_enabled_tools

    set_enabled_tools(["gmail"])
    import gmail.gmail_tools  # noqa: F401  registers the tools
    from core.server import configure_server_for_http, server, set_transport_mode

    set_transport_mode("streamable-http")
    configure_server_for_http()
    return server.http_app(stateless_http=True)
