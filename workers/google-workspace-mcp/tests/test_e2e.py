"""Authenticated end-to-end test: every phase runs in a fresh process sharing only the KV file.

Heavy (imports the full upstream); run it in a sandbox, see README.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

FLOW = Path(__file__).with_name("e2e_flow.py")
SRC = Path(__file__).resolve().parents[1] / "src"

pytestmark = pytest.mark.skipif(
    not (SRC / "core" / "server.py").exists(), reason="run prepare.sh first: upstream sources missing"
)


def phase(name: str, kv: Path, state: Path) -> dict:
    result = subprocess.run(
        [sys.executable, str(FLOW), name, str(kv), str(state)],
        env={**os.environ, "PYTHONPATH": str(SRC)},
        capture_output=True,
        text=True,
        timeout=300,
    )
    assert result.returncode == 0, result.stderr[-3000:]
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_sign_in_call_restart_and_refresh(tmp_path):
    kv, state = tmp_path / "kv.json", tmp_path / "state.json"
    first = phase("authorize", kv, state)
    assert first["anonymous_status"] == 401
    assert first["tools_status"] == 200
    assert {"list_gmail_filters", "search_gmail_messages"} <= set(first["tools"])
    assert "e2e-filter" in first["call"]
    assert '"isError": false' in first["call"]

    stored = kv.read_text()
    assert "oauth-proxy:mcp-upstream-tokens" in stored
    # Google's tokens are encrypted at rest.
    assert "fake-upstream" not in stored

    # A new process (a new isolate) refreshes through Google from the persisted state.
    second = phase("refresh", kv, state)
    assert second["refresh_status"] == 200
    assert "e2e-filter" in second["call"]
    assert ["POST", "https://oauth2.googleapis.com/token"] == second["google_calls"][0]


def test_revoked_google_grant_forces_sign_in(tmp_path):
    kv, state = tmp_path / "kv.json", tmp_path / "state.json"
    phase("authorize", kv, state)
    revoked = phase("revoked", kv, state)
    assert revoked["refresh_status"] in (400, 401)
    assert revoked["refresh_error"] == "invalid_grant"
