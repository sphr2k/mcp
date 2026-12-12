"""Synchronous curl_cffi.requests interface using JSPI and Workers fetch."""
import asyncio
import json as jsonlib
import sys
import types
from urllib.parse import parse_qsl, urlencode, urlparse

from pyodide.ffi import run_sync
from workers import fetch


class Response:
    def __init__(self, status, body):
        self.status_code = status
        self.text = body
        self.content = body.encode("utf-8")
        self.cookies = {}

    def json(self):
        return jsonlib.loads(self.text)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


DEFAULT_TIMEOUT = 10
MAX_TIMEOUT = 30
METHODS = ("GET", "POST")
HOSTS = {
    "www.edeka.de",
    # EDEKA mobile API: anonymous client-credentials token, offers and markets.
    "b2b-login.api.edeka", "b2c-gw.api.edeka",
    "stores.lidlplus.com", "offers.lidlplus.com",
    "mobile-clients-api.rewe.de",
}
_CREDENTIAL_HEADERS = ("authorization", "cookie", "key", "token", "secret")
# Form or JSON fields that carry a credential (OAuth token requests and logins).
_CREDENTIAL_FIELDS = (
    "secret", "password", "token", "grant_type", "assertion", "credential", "key",
)


def _timeout(value):
    """Seconds to wait: default 10, at most 30 (curl_cffi accepts tuples too)."""
    if isinstance(value, (tuple, list)):
        value = sum(v for v in value if v) or None
    if not isinstance(value, (int, float)) or value <= 0:
        return DEFAULT_TIMEOUT
    return min(value, MAX_TIMEOUT)


def _credential_name(name):
    name = str(name).lower()
    return any(part in name for part in _CREDENTIAL_FIELDS)


def _body_fields(value):
    """Field names of a form or JSON body, nested ones included.

    None when the body is opaque (not a form, a JSON object or a JSON array).
    """
    if isinstance(value, bytes):
        try:
            value = value.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(value, str):
        try:
            value = jsonlib.loads(value)
        except ValueError:
            try:
                return [name for name, _ in parse_qsl(value, strict_parsing=True)]
            except ValueError:
                return None
    if isinstance(value, dict):
        items = list(value.items())
    elif isinstance(value, (list, tuple)):
        # Form pairs [("name", "value"), ...] or a JSON array.
        items = [
            tuple(item) if isinstance(item, (list, tuple)) and len(item) == 2
            and isinstance(item[0], str) else ("", item)
            for item in value
        ]
    else:
        return None
    names = []
    for name, item in items:
        names.append(str(name))
        if isinstance(item, (dict, list, tuple)):
            nested = _body_fields(item)
            if nested is None:
                return None
            names.extend(nested)
    return names


def _authenticated(headers, cookies, body=None):
    """A request is credentialed by its headers, its cookies or its body."""
    if cookies or any(
        any(part in name.lower() for part in _CREDENTIAL_HEADERS) for name in headers
    ):
        return True
    if body is None:
        return False
    fields = _body_fields(body)
    # A body we cannot inspect may carry a credential: treat it as one.
    return fields is None or any(_credential_name(name) for name in fields)


def _encode_body(headers, data, json):
    """Request body and Content-Type the way curl_cffi sends data= and json=."""
    names = {name.lower() for name in headers}
    if json is not None:
        if "content-type" not in names:
            headers["Content-Type"] = "application/json"
        return jsonlib.dumps(json)
    if isinstance(data, (dict, list, tuple)):
        if "content-type" not in names:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        return urlencode(data)
    if isinstance(data, (str, bytes)):
        return data
    raise TypeError("Unsupported request body")


async def _fetch(url, method="GET", headers=None, body=None,
                 timeout=DEFAULT_TIMEOUT, authenticated=False):
    # Redirects are followed only for public, unauthenticated requests (the
    # supermarket sites below redirect between public URLs). A request that
    # carries credentials, in its headers or its body, never follows one:
    # a 3xx is an error.
    options = {"redirect": "manual"} if authenticated else {}
    if method != "GET":
        options["method"] = method
    if body is not None:
        options["body"] = body

    async def exchange():
        response = await fetch(url, headers=headers or {}, **options)
        if authenticated and 300 <= response.status < 400:
            raise RuntimeError(f"Upstream redirect refused (HTTP {response.status})")
        return Response(response.status, await response.text())

    # One deadline for headers and body: a server that answers promptly but
    # stalls the body must not hold the request open. wait_for cancels it.
    return await asyncio.wait_for(exchange(), timeout)


def request(method, url, *, params=None, data=None, json=None, headers=None,
            cookies=None, timeout=None, **kwargs):
    method = method.upper()
    if method not in METHODS:
        raise NotImplementedError("Only GET and POST requests are supported")
    host = urlparse(url).hostname
    if urlparse(url).scheme != "https" or host not in HOSTS:
        raise ValueError("Upstream host not permitted")
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params)
    headers = {**(headers or {})}
    body = None
    if data is not None or json is not None:
        if method == "GET":
            raise ValueError("GET requests carry no body")
        body = _encode_body(headers, data, json)
    if host == "www.edeka.de":
        headers.update({"User-Agent": "curl/8.5.0", "Accept": "*/*"})
    authenticated = _authenticated(headers, cookies, data if json is None else json)
    return run_sync(
        _fetch(url, method, headers, body, _timeout(timeout), authenticated)
    )


def install():
    module = types.ModuleType("curl_cffi")
    requests = types.ModuleType("curl_cffi.requests")
    requests.request = request
    requests.get = lambda url, **kwargs: request("GET", url, **kwargs)
    requests.post = lambda url, **kwargs: request("POST", url, **kwargs)
    module.requests = requests
    sys.modules["curl_cffi"] = module
    sys.modules["curl_cffi.requests"] = requests
