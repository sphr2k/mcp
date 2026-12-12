"""The workerd SSRF guard keeps FastMCP's URL checks but never resolves DNS."""

import asyncio
import socket

import pytest

import workers_ssrf


@pytest.fixture(autouse=True)
def no_dns(monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError("DNS resolution attempted")

    monkeypatch.setattr(socket, "getaddrinfo", fail)
    workers_ssrf.install()


def validate(url, require_path=True):
    import fastmcp.server.auth.ssrf as ssrf

    return asyncio.run(ssrf.validate_url(url, require_path=require_path))


def test_public_https_url_is_one_unpinned_target():
    import fastmcp.server.auth.ssrf as ssrf

    validated = validate("https://claude.ai/oauth/mcp-oauth-client-metadata")
    assert validated.resolved_ips == [] and validated.proxy_url is None
    [target] = ssrf._build_fetch_targets(validated)
    assert target.url == "https://claude.ai/oauth/mcp-oauth-client-metadata"
    assert target.host_header is None and target.proxy_url is None


@pytest.mark.parametrize(
    "url",
    [
        "http://claude.ai/oauth/mcp-oauth-client-metadata",
        "https://127.0.0.1/x",
        "https://10.0.0.1/x",
        "https://[::1]/x",
        "https://localhost/x",
        "https://metadata.internal/x",
        "https://claude.ai/",
    ],
)
def test_unsafe_urls_are_refused(url):
    import fastmcp.server.auth.ssrf as ssrf

    with pytest.raises(ssrf.SSRFError):
        validate(url)
