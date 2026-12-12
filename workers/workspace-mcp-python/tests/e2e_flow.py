"""End-to-end OAuth and MCP flow against a fake Google, run in phases.

Each phase runs in a fresh process (see test_e2e.py) and shares only a JSON
file standing in for Workers KV, so persisted OAuth state is tested across
isolate restarts. Usage: python e2e_flow.py <phase> <kv.json> <state.json>
"""

import asyncio
import base64
import hashlib
import json
import re
import secrets
import socket
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

ORIGIN = "https://workspace.example.workers.dev"
CLIENT_REDIRECT = "https://client.example/callback"
GOOGLE_CLIENT_ID = "e2e-client.apps.googleusercontent.com"
USER = "owner@example.com"
# Values only the fake Google knows; they must never appear in plaintext in KV.
UPSTREAM_ACCESS = "ya29.fake-upstream-access"
UPSTREAM_REFRESH = "1//fake-upstream-refresh"


class FileKV:
    """kv_store.KV over a JSON file, standing in for Workers KV."""

    def __init__(self, path: Path):
        self.path = path

    def _load(self) -> dict:
        return json.loads(self.path.read_text()) if self.path.exists() else {}

    async def get(self, key):
        return self._load().get(key)

    async def put(self, key, value, ttl):
        data = self._load()
        data[key] = value
        self.path.write_text(json.dumps(data))

    async def delete(self, key):
        data = self._load()
        data.pop(key, None)
        self.path.write_text(json.dumps(data))


def fake_google(revoked: bool, seen: list):
    import workers_transport as wt

    def respond(request: "wt.FetchRequest") -> "wt.FetchResult":
        url = request.url.split("?")[0]
        seen.append((request.method, url))

        def reply(status, payload):
            body = json.dumps(payload).encode()
            return wt.FetchResult(status, "", [("content-type", "application/json")], body, request.url)

        if url == "https://oauth2.googleapis.com/token":
            form = parse_qs((request.body or b"").decode())
            headers = dict((k.lower(), v) for k, v in request.headers)
            basic = headers.get("authorization", "")
            if basic.startswith("Basic "):
                client = base64.b64decode(basic[6:]).decode().split(":", 1)[0]
            else:
                client = form.get("client_id", [""])[0]
            assert client == GOOGLE_CLIENT_ID, "token request without our client"
            grant = form.get("grant_type", [""])[0]
            if grant == "refresh_token" and revoked:
                return reply(400, {"error": "invalid_grant", "error_description": "Token has been revoked."})
            token = {
                "access_token": UPSTREAM_ACCESS,
                "expires_in": 3599,
                "token_type": "Bearer",
                "scope": "openid https://www.googleapis.com/auth/userinfo.email "
                "https://www.googleapis.com/auth/gmail.settings.basic "
                "https://www.googleapis.com/auth/gmail.readonly",
            }
            if grant == "authorization_code":
                token["refresh_token"] = UPSTREAM_REFRESH
            return reply(200, token)
        if url == "https://oauth2.googleapis.com/tokeninfo":
            return reply(
                200,
                {
                    "aud": GOOGLE_CLIENT_ID,
                    "azp": GOOGLE_CLIENT_ID,
                    "sub": "1234567890",
                    "email": USER,
                    "email_verified": "true",
                    "expires_in": "3500",
                    "scope": "openid https://www.googleapis.com/auth/userinfo.email "
                    "https://www.googleapis.com/auth/gmail.settings.basic "
                    "https://www.googleapis.com/auth/gmail.readonly",
                },
            )
        if url in ("https://www.googleapis.com/oauth2/v2/userinfo", "https://openidconnect.googleapis.com/v1/userinfo"):
            return reply(200, {"id": "1234567890", "sub": "1234567890", "email": USER, "verified_email": True})
        if url == "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters":
            auth = dict((k.lower(), v) for k, v in request.headers).get("authorization")
            if auth != "Bearer " + UPSTREAM_ACCESS:
                return reply(401, {"error": {"code": 401}})
            return reply(200, {"filter": [{"id": "e2e-filter", "criteria": {"from": "a@example.com"}, "action": {"addLabelIds": ["STARRED"]}}]})
        return reply(404, {"error": "unexpected " + url})

    return respond


def install_fakes(revoked: bool, seen: list):
    """Every HTTP client goes to the fake Google; real sockets fail the run."""
    import httpx2
    import workers_transport as wt

    def no_sockets(*args, **kwargs):
        raise AssertionError("a client bypassed the fake and opened a socket")

    socket.socket.connect = no_sockets
    socket.create_connection = no_sockets
    respond = fake_google(revoked, seen)

    async def respond_async(request):
        return respond(request)

    wt.fetch_sync = respond
    wt.fetch_async = respond_async
    wt.install()

    # httpx2 selects its own fetch transport under Pyodide; route it to the fake in CPython.
    def handler(request):
        result = respond(
            wt.FetchRequest(request.method, str(request.url), list(request.headers.multi_items()), request.content or None)
        )
        return httpx2.Response(result.status, headers=result.headers, content=result.body)

    original = httpx2.AsyncClient.__init__

    def init(self, *args, **kwargs):
        kwargs["transport"] = httpx2.MockTransport(handler)
        original(self, *args, **kwargs)

    httpx2.AsyncClient.__init__ = init


def pkce():
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


async def mcp(client, token, method, params=None):
    response = await client.post(
        "/mcp",
        headers={
            "authorization": "Bearer " + token,
            "accept": "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18",
        },
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
    )
    text = response.text
    if text.startswith("event:") or "\ndata:" in text or text.startswith("data:"):
        text = next(line[5:].strip() for line in text.splitlines() if line.startswith("data:"))
    return response.status_code, (json.loads(text) if text.strip().startswith("{") else text)


async def authorize(client):
    registration = await client.post(
        "/register",
        json={
            "client_name": "E2E client",
            "redirect_uris": [CLIENT_REDIRECT],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        },
    )
    assert registration.status_code in (200, 201), registration.text
    client_id = registration.json()["client_id"]
    verifier, challenge = pkce()
    query = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": CLIENT_REDIRECT,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": "client-state",
        "resource": ORIGIN + "/mcp",
    }
    response = await client.get("/authorize?" + urlencode(query))
    for _ in range(8):
        location = response.headers.get("location")
        if response.status_code in (302, 303, 307) and location:
            target = urlsplit(location)
            if target.netloc == "accounts.google.com":
                params = parse_qs(target.query)
                assert params["client_id"] == [GOOGLE_CLIENT_ID]
                assert "offline" in params.get("access_type", [""]), "no refresh token would be issued"
                callback = urlsplit(params["redirect_uri"][0])
                assert params["redirect_uri"] == [ORIGIN + "/callback"], params["redirect_uri"]
                response = await client.get(callback.path + "?" + urlencode({"code": "google-code", "state": params["state"][0]}))
                continue
            if location.startswith(CLIENT_REDIRECT):
                back = parse_qs(target.query)
                assert back["state"] == ["client-state"]
                tokens = await client.post(
                    "/token",
                    data={
                        "grant_type": "authorization_code",
                        "code": back["code"][0],
                        "redirect_uri": CLIENT_REDIRECT,
                        "client_id": client_id,
                        "code_verifier": verifier,
                        "resource": ORIGIN + "/mcp",
                    },
                )
                assert tokens.status_code == 200, tokens.text
                return client_id, tokens.json()
            response = await client.get(target.path + ("?" + target.query if target.query else ""))
            continue
        if response.status_code == 200 and "<form" in response.text:
            # The proxy's consent page: approve with the form's hidden fields and cookies.
            form = re.search(r"<form[^>]*>(.*?)</form>", response.text, re.S).group(0)
            action = re.search(r'action="([^"]*)"', form)
            fields = dict(re.findall(r'<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"', form))
            buttons = re.findall(r'<button[^>]*name="([^"]+)"[^>]*value="([^"]*)"', form)
            fields.update({name: value for name, value in buttons if "approve" in value.lower() or "allow" in value.lower()})
            response = await client.post(action.group(1) if action and action.group(1) else "/consent", data=fields)
            continue
        raise AssertionError(f"unexpected authorize step {response.status_code}: {response.text[:300]}")
    raise AssertionError("authorize did not finish")


async def run(phase: str, kv_path: Path, state_path: Path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
    seen: list = []
    install_fakes(revoked=phase == "revoked", seen=seen)
    import httpx
    from app import build_app

    app = build_app(
        origin=ORIGIN,
        client_id=GOOGLE_CLIENT_ID,
        client_secret="e2e-secret",
        jwt_signing_key="e2e-signing-key-0123456789abcdef0123456789",
        kv=FileKV(kv_path),
    )
    result: dict = {}
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url=ORIGIN) as client:
            if phase == "authorize":
                status, _ = await mcp(client, "invalid", "tools/list")
                result["anonymous_status"] = status
                client_id, tokens = await authorize(client)
                state_path.write_text(json.dumps({"client_id": client_id, **tokens}))
            state = json.loads(state_path.read_text())
            if phase in ("refresh", "revoked"):
                refreshed = await client.post(
                    "/token",
                    data={"grant_type": "refresh_token", "refresh_token": state["refresh_token"], "client_id": state["client_id"]},
                )
                result["refresh_status"] = refreshed.status_code
                result["refresh_error"] = refreshed.json().get("error") if refreshed.status_code != 200 else None
                if refreshed.status_code != 200:
                    print(json.dumps(result))
                    return
                state = {**state, **refreshed.json()}
                state_path.write_text(json.dumps(state))
            status, listing = await mcp(client, state["access_token"], "tools/list")
            result["tools_status"] = status
            result["tools"] = sorted(tool["name"] for tool in listing["result"]["tools"]) if isinstance(listing, dict) and "result" in listing else listing
            status, call = await mcp(
                client, state["access_token"], "tools/call", {"name": "list_gmail_filters", "arguments": {}}
            )
            result["call_status"] = status
            result["call"] = json.dumps(call)[:2000]
    result["google_calls"] = seen
    print(json.dumps(result))


if __name__ == "__main__":
    asyncio.run(run(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])))
