"""CPython tests for the fetch transports; a fake replaces the JS fetch and sockets are blocked."""

import asyncio
import json
import socket

import pytest

import workers_transport as wt

FILTERS_URL = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters"


@pytest.fixture(autouse=True)
def fake_fetch(monkeypatch):
    def no_sockets(*args, **kwargs):
        raise AssertionError("a client bypassed fetch and opened a socket")

    monkeypatch.setattr(socket.socket, "connect", no_sockets)
    monkeypatch.setattr(socket, "create_connection", no_sockets)
    seen: list[wt.FetchRequest] = []

    def respond(request: wt.FetchRequest) -> wt.FetchResult:
        seen.append(request)
        if request.url == "https://oauth2.googleapis.com/token":
            body = json.dumps({"access_token": "fresh-access", "expires_in": 3599, "token_type": "Bearer"})
            return wt.FetchResult(200, "OK", [("content-type", "application/json")], body.encode(), request.url)
        if request.url.startswith(FILTERS_URL):
            body = json.dumps({"filter": [{"id": "f1"}]})
            # fetch has already decoded the body; the header must not make clients decode again.
            headers = [("content-type", "application/json"), ("content-encoding", "gzip")]
            return wt.FetchResult(200, "OK", headers, body.encode(), request.url)
        return wt.FetchResult(404, "Not Found", [("content-type", "text/plain")], b"missing", request.url)

    async def respond_async(request):
        return respond(request)

    monkeypatch.setattr(wt, "fetch_sync", respond)
    monkeypatch.setattr(wt, "fetch_async", respond_async)
    wt.install()
    return seen


def test_httpx_sync_and_async_use_fetch(fake_fetch):
    import httpx

    with httpx.Client(timeout=7) as client:
        response = client.post(FILTERS_URL, json={"a": 1}, headers={"x-test": "1"})
    assert response.json() == {"filter": [{"id": "f1"}]}
    assert fake_fetch[-1].method == "POST"
    assert json.loads(fake_fetch[-1].body) == {"a": 1}
    assert ("x-test", "1") in fake_fetch[-1].headers
    assert fake_fetch[-1].timeout == 7

    async def run():
        async with httpx.AsyncClient() as client:
            return await client.get(FILTERS_URL)

    assert asyncio.run(run()).status_code == 200


def test_explicit_httpx_transport_is_kept(fake_fetch):
    import httpx

    transport = httpx.MockTransport(lambda request: httpx.Response(204))
    with httpx.Client(transport=transport) as client:
        assert client.get(FILTERS_URL).status_code == 204
    assert fake_fetch == []


def test_requests_sessions_use_fetch(fake_fetch):
    import requests

    response = requests.get(FILTERS_URL, timeout=(3, 9))
    assert response.json()["filter"][0]["id"] == "f1"
    assert fake_fetch[-1].timeout == 9
    missing = requests.Session().post("https://example.invalid/x", data="body")
    assert missing.status_code == 404
    assert fake_fetch[-1].body == b"body"


def test_google_credentials_refresh_through_requests(fake_fetch):
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials

    credentials = Credentials(
        token=None,
        refresh_token="refresh",
        token_uri="https://oauth2.googleapis.com/token",
        client_id="client",
        client_secret="secret",
    )
    credentials.refresh(Request())
    assert credentials.token == "fresh-access"
    assert b"grant_type=refresh_token" in fake_fetch[-1].body


def test_googleapiclient_uses_fetch_and_local_discovery(fake_fetch):
    import google_auth_httplib2
    import httplib2
    from google.oauth2.credentials import Credentials
    from googleapiclient.discovery import build

    http = google_auth_httplib2.AuthorizedHttp(Credentials(token="user-access"), http=httplib2.Http(timeout=5))
    service = build("gmail", "v1", http=http)
    result = service.users().settings().filters().list(userId="me").execute()
    assert result == {"filter": [{"id": "f1"}]}
    # Only the API call went out: discovery came from the bundled document.
    assert [request.url.split("?")[0] for request in fake_fetch] == [FILTERS_URL]
    assert ("authorization", "Bearer user-access") in [(k.lower(), v) for k, v in fake_fetch[0].headers]
    assert fake_fetch[0].timeout == 5


def test_install_is_idempotent(fake_fetch):
    import httplib2
    import httpx
    import requests

    wt.install()
    wt.install()
    assert httplib2.Http._workers_fetch
    with httpx.Client() as client:
        client.get(FILTERS_URL)
    requests.get(FILTERS_URL)
    assert len(fake_fetch) == 2
