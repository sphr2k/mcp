# Splitwise adapter experiment

This is the tested, repository-specific prototype, retained as research material. It is not an integration or a production-ready adapter. See [the decision record](../../decisions/0001-python-mcp.md) for its limitations.

```python
"""Local compatibility probe for the pinned upstream Splitwise MCP server."""

from workers import asgi, Response, WorkerEntrypoint
from contextvars import ContextVar

_request_state = ContextVar("splitwise_request_state")


def _settings():
    return _request_state.get()[0]


def _client():
    return _request_state.get()[1]


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        import hmac

        token_value = getattr(self.env, "MCP_UPSTREAM_TOKEN", None)
        token = str(token_value) if token_value is not None else ""
        presented = request.headers.get("authorization") or ""
        if (
            len(token) < 32
            or not token.isascii()
            or not presented.isascii()
            or not hmac.compare_digest(presented, "Bearer " + token)
        ):
            return Response("Unauthorized", status=401)

        # The upstream modules register against a singleton when imported. Create
        # a fresh HTTP server per request using public tool metadata/functions.
        from splitwise_mcp import client as client_module, errors
        from splitwise_mcp.config import DEFAULT_API_URL, Settings
        from splitwise_mcp.server import mcp as upstream
        from splitwise_mcp.tools import (
            balances, comments, expenses, friends, groups, health, lookup,
            notifications, users,
        )

        source_modules = (
            balances, comments, expenses, friends, groups, health, lookup,
            notifications, users,
        )
        # Upstream caches both settings and a client globally. Route its public
        # dependency hooks through request-local context instead, including the
        # error redactor, so parallel requests never share credentials/client.
        client_module.get_settings = _settings
        errors.get_settings = _settings
        for module in source_modules:
            if hasattr(module, "get_settings"):
                module.get_settings = _settings
            if hasattr(module, "get_client"):
                module.get_client = _client
        api_key = getattr(self.env, "SPLITWISE_API_KEY", None)
        if not api_key:
            return Response("Splitwise API key is not configured", status=503)
        settings = Settings(
            _env_file=None,
            splitwise_api_key=str(api_key),
            splitwise_api_url=DEFAULT_API_URL,
            splitwise_mcp_bearer=token,
            splitwise_allow_writes=False,
        )
        if not settings.has_api_key:
            return Response("Splitwise API key is not configured", status=503)
        context = _request_state.set((settings, client_module.SplitwiseClient(settings)))
        try:
            return await self._handle(request, upstream, source_modules)
        finally:
            _request_state.reset(context)

    async def _handle(self, request, upstream, source_modules):
        from mcp.server.fastmcp import FastMCP

        tools = await upstream.list_tools()
        server = FastMCP("splitwise_mcp", stateless_http=True)
        for tool in tools:
            matches = [getattr(module, tool.name) for module in source_modules if hasattr(module, tool.name)]
            if len(matches) != 1:
                raise RuntimeError("Cannot uniquely resolve tool " + tool.name)
            server.add_tool(
                matches[0], name=tool.name, title=tool.title, description=tool.description,
                annotations=tool.annotations, icons=tool.icons, meta=tool.meta,
                structured_output=tool.outputSchema is not None,
            )
        original = [tool.model_dump(by_alias=True) for tool in tools]
        rebuilt = [tool.model_dump(by_alias=True) for tool in await server.list_tools()]
        if original != rebuilt:
            raise RuntimeError("Rebuilt Splitwise tool definitions differ from upstream")
        return await asgi.fetch(server.streamable_http_app(), request, self.env, self.ctx)
```
