"""Route every HTTP client the upstream uses through the Workers fetch API.

workerd has no sockets for Python, so standard HTTPX, requests and httplib2
connections fail. httpx2 (FastMCP's OAuth proxy) already selects a fetch
transport under Pyodide; this module covers the rest:

- httpx: default sync and async transports of ``httpx.Client``/``AsyncClient``
- requests: every ``requests.Session`` (google-auth token refresh, oauthlib)
- httplib2: ``httplib2.Http`` (googleapiclient, google-auth-httplib2)

Call ``install()`` once, before importing upstream modules. ``fetch_sync`` and
``fetch_async`` are module attributes so tests can replace them.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

DEFAULT_TIMEOUT = 30.0


@dataclass
class FetchResult:
    status: int
    reason: str
    headers: list[tuple[str, str]]
    body: bytes
    url: str


@dataclass
class FetchRequest:
    method: str
    url: str
    headers: list[tuple[str, str]] = field(default_factory=list)
    body: Optional[bytes] = None
    timeout: Optional[float] = None


def _to_bytes(body) -> Optional[bytes]:
    if body is None:
        return None
    if isinstance(body, str):
        return body.encode("utf-8")
    if isinstance(body, (bytes, bytearray, memoryview)):
        return bytes(body)
    # Iterables of chunks (requests and httplib2 accept them).
    return b"".join(chunk.encode("utf-8") if isinstance(chunk, str) else bytes(chunk) for chunk in body)


def _js_options(request: FetchRequest):
    import js
    from pyodide.ffi import to_js

    headers = js.Headers.new()
    for name, value in request.headers:
        headers.append(name, value)
    options = {"method": request.method.upper(), "headers": headers, "redirect": "follow"}
    if request.body is not None and request.method.upper() not in ("GET", "HEAD"):
        options["body"] = js.Uint8Array.new(to_js(request.body))
    timeout = request.timeout if request.timeout and request.timeout > 0 else DEFAULT_TIMEOUT
    options["signal"] = js.AbortSignal.timeout(int(timeout * 1000))
    return to_js(options, dict_converter=js.Object.fromEntries)


def _js_result(response, body: bytes) -> FetchResult:
    headers = [(str(pair[0]), str(pair[1])) for pair in response.headers.entries()]
    return FetchResult(
        status=int(response.status),
        reason=str(response.statusText),
        headers=headers,
        body=body,
        url=str(response.url),
    )


def _js_fetch_sync(request: FetchRequest) -> FetchResult:
    import js
    from pyodide.ffi import run_sync

    # Requires JSPI, which workerd provides for Python Workers.
    response = run_sync(js.fetch(request.url, _js_options(request)))
    body = run_sync(response.arrayBuffer()).to_bytes()
    return _js_result(response, body)


async def _js_fetch_async(request: FetchRequest) -> FetchResult:
    import js

    response = await js.fetch(request.url, _js_options(request))
    body = (await response.arrayBuffer()).to_bytes()
    return _js_result(response, body)


fetch_sync = _js_fetch_sync
fetch_async = _js_fetch_async


def _sync(request: FetchRequest) -> FetchResult:
    return globals()["fetch_sync"](request)


async def _async(request: FetchRequest) -> FetchResult:
    return await globals()["fetch_async"](request)


# --- httpx -----------------------------------------------------------------


def _httpx_timeout(request) -> Optional[float]:
    timeout = request.extensions.get("timeout") or {}
    values = [value for value in timeout.values() if value]
    return max(values) if values else None


def _httpx_transports():
    import httpx

    def to_fetch(request: "httpx.Request", body: bytes) -> FetchRequest:
        return FetchRequest(
            method=request.method,
            url=str(request.url),
            headers=[(k, v) for k, v in request.headers.multi_items() if k.lower() != "host"],
            body=body or None,
            timeout=_httpx_timeout(request),
        )

    def to_httpx(result: FetchResult, request: "httpx.Request") -> "httpx.Response":
        # fetch already decoded the body; drop encodings so httpx doesn't decode twice.
        headers = [
            (k, v) for k, v in result.headers if k.lower() not in ("content-encoding", "content-length")
        ]
        return httpx.Response(result.status, headers=headers, content=result.body, request=request)

    class FetchTransport(httpx.BaseTransport):
        def handle_request(self, request):
            return to_httpx(_sync(to_fetch(request, request.read())), request)

    class AsyncFetchTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request):
            return to_httpx(await _async(to_fetch(request, await request.aread())), request)

    return httpx, FetchTransport, AsyncFetchTransport


def _install_httpx() -> None:
    httpx, FetchTransport, AsyncFetchTransport = _httpx_transports()
    if getattr(httpx.Client, "_workers_fetch", False):
        return
    client_init, async_init = httpx.Client.__init__, httpx.AsyncClient.__init__

    def init(self, *args, **kwargs):
        if kwargs.get("transport") is None:
            kwargs["transport"] = FetchTransport()
        client_init(self, *args, **kwargs)

    def ainit(self, *args, **kwargs):
        if kwargs.get("transport") is None:
            kwargs["transport"] = AsyncFetchTransport()
        async_init(self, *args, **kwargs)

    httpx.Client.__init__ = init
    httpx.AsyncClient.__init__ = ainit
    httpx.Client._workers_fetch = True


# --- requests --------------------------------------------------------------


def _requests_adapter():
    import requests
    from requests.adapters import BaseAdapter
    from requests.structures import CaseInsensitiveDict
    from requests.utils import get_encoding_from_headers

    class FetchAdapter(BaseAdapter):
        def send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):
            if isinstance(timeout, tuple):
                timeout = max(value for value in timeout if value) if any(timeout) else None
            result = _sync(
                FetchRequest(
                    method=request.method,
                    url=request.url,
                    headers=list(request.headers.items()),
                    body=_to_bytes(request.body),
                    timeout=timeout,
                )
            )
            response = requests.Response()
            response.status_code = result.status
            response.reason = result.reason
            response.headers = CaseInsensitiveDict(
                (k, v) for k, v in result.headers if k.lower() != "content-encoding"
            )
            response._content = result.body
            response.encoding = get_encoding_from_headers(response.headers)
            response.url = result.url or request.url
            response.request = request
            response.connection = self
            return response

        def close(self):
            pass

    return requests, FetchAdapter


def _install_requests() -> None:
    requests, FetchAdapter = _requests_adapter()
    if getattr(requests.Session, "_workers_fetch", False):
        return
    session_init = requests.Session.__init__

    def init(self, *args, **kwargs):
        session_init(self, *args, **kwargs)
        adapter = FetchAdapter()
        self.mount("https://", adapter)
        self.mount("http://", adapter)

    requests.Session.__init__ = init
    requests.Session._workers_fetch = True


# --- httplib2 --------------------------------------------------------------


def _httplib2_class():
    import httplib2

    class FetchHttp(httplib2.Http):
        """httplib2.Http whose requests go through fetch; it holds no sockets."""

        def request(self, uri, method="GET", body=None, headers=None, redirections=5, connection_type=None):
            result = _sync(
                FetchRequest(
                    method=method,
                    url=uri,
                    headers=list((headers or {}).items()),
                    body=_to_bytes(body),
                    timeout=self.timeout,
                )
            )
            info = {k.lower(): v for k, v in result.headers if k.lower() != "content-encoding"}
            info["status"] = str(result.status)
            response = httplib2.Response(info)
            response.reason = result.reason
            return response, result.body

    return httplib2, FetchHttp


def _install_httplib2() -> None:
    httplib2, FetchHttp = _httplib2_class()
    if getattr(httplib2.Http, "_workers_fetch", False):
        return
    FetchHttp._workers_fetch = True
    httplib2.Http = FetchHttp


def install() -> None:
    """Patch httpx, requests and httplib2 to use fetch. Idempotent."""
    _install_httpx()
    _install_requests()
    _install_httplib2()
