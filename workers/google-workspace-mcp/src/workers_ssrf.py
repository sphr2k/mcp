"""FastMCP's SSRF guard without its own DNS resolution, for workerd.

FastMCP fetches client metadata documents (CIMD, used by claude.ai) through
``ssrf_safe_fetch_response``: it resolves the host with ``socket.getaddrinfo``
and dials the IP with pinned Host and SNI. workerd offers neither DNS nor IP
dialing to Python. FastMCP's proxy-trust mode exists for exactly this shape:
an egress the server trusts owns DNS and refuses internal targets. Here that
egress is Workers fetch with the ``global_fetch_strictly_public``
compatibility flag, which only reaches public Internet addresses.

The URL checks (HTTPS, host, port, path) stay; IP literals must be public.
"""

import ipaddress
from urllib.parse import urlparse


def install() -> None:
    import fastmcp.server.auth.ssrf as ssrf

    if getattr(ssrf.validate_url, "_workers_fetch", False):
        return

    async def validate_url(url: str, require_path: bool = False):
        try:
            parsed = urlparse(url)
            port = parsed.port
        except (ValueError, AttributeError) as error:
            raise ssrf.SSRFError(f"Invalid URL: {error}") from error
        if port is None:
            port = 443
        elif port == 0:
            raise ssrf.SSRFError("Invalid URL: port 0 is not valid")
        if parsed.scheme != "https":
            raise ssrf.SSRFError(f"URL must use HTTPS, got: {parsed.scheme}")
        if not parsed.netloc or not parsed.hostname:
            raise ssrf.SSRFError("URL must have a host")
        if require_path and parsed.path in ("", "/"):
            raise ssrf.SSRFError("URL must have a non-root path")
        hostname = parsed.hostname
        try:
            literal = ipaddress.ip_address(hostname)
        except ValueError:
            literal = None
        if literal is not None and not ssrf.is_ip_allowed(str(literal)):
            raise ssrf.SSRFError(f"URL resolves to blocked IP address(es): {[str(literal)]}")
        if hostname == "localhost" or hostname.endswith((".localhost", ".internal", ".local")):
            raise ssrf.SSRFError(f"URL host is not public: {hostname}")
        # Empty resolved_ips: one unpinned request to the original URL (proxy mode),
        # without a proxy_url, so httpx2 uses its fetch transport.
        return ssrf.ValidatedURL(
            original_url=url,
            hostname=hostname,
            port=port,
            path=parsed.path + ("?" + parsed.query if parsed.query else ""),
            resolved_ips=[],
            proxy_url=None,
        )

    validate_url._workers_fetch = True
    ssrf.validate_url = validate_url
