"""Local diagnostic probe: every HTTP client must reach Google through fetch."""
from workers import WorkerEntrypoint, Response
from urllib.parse import urlsplit
import json
import traceback

DISCOVERY = "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest"


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        if urlsplit(request.url).hostname not in {"localhost", "127.0.0.1"}:
            return Response("Local experiment only", status=403)
        import workers_transport

        workers_transport.install()
        results = {}

        def check(name, run):
            try:
                results[name] = run()
            except Exception:
                results[name] = traceback.format_exc()

        import httpx
        import requests
        import httplib2

        check("httpx_sync", lambda: httpx.Client().get(DISCOVERY).json()["name"])
        try:
            async with httpx.AsyncClient() as client:
                results["httpx_async"] = (await client.get(DISCOVERY)).json()["name"]
        except Exception:
            results["httpx_async"] = traceback.format_exc()
        check("requests", lambda: requests.get(DISCOVERY, timeout=10).json()["name"])
        check("httplib2", lambda: httplib2.Http(timeout=10).request(DISCOVERY)[0].status)

        def gmail_without_credentials():
            import google_auth_httplib2
            from google.oauth2.credentials import Credentials
            from googleapiclient.discovery import build
            from googleapiclient.errors import HttpError
            from google.auth.exceptions import RefreshError

            http = google_auth_httplib2.AuthorizedHttp(Credentials(token="invalid"), http=httplib2.Http(timeout=10))
            try:
                build("gmail", "v1", http=http).users().settings().filters().list(userId="me").execute()
            except HttpError as error:
                return error.resp.status
            except RefreshError:
                # Google answered 401 and AuthorizedHttp tried to refresh: the call went through fetch.
                return "401, refresh attempted"

        check("gmail_filters_unauthorized", gmail_without_credentials)

        def refresh_rejected():
            from google.auth.exceptions import RefreshError
            from google.auth.transport.requests import Request
            from google.oauth2.credentials import Credentials

            credentials = Credentials(
                token=None,
                refresh_token="invalid",
                token_uri="https://oauth2.googleapis.com/token",
                client_id="invalid",
                client_secret="invalid",
            )
            try:
                credentials.refresh(Request())
            except RefreshError as error:
                return type(error).__name__

        check("google_refresh_rejected", refresh_rejected)
        return Response(json.dumps(results, indent=1), headers={"Content-Type": "application/json"})
