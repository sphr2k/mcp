import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

MAX_BODY = 16384
RESOLVE_TIMEOUT_S = 35
FRAMES_TIMEOUT_S = 55
# The instance has memory for one decoder.
FRAMES_LOCK = threading.Lock()

ALLOWED_HEADERS = {
    "user-agent",
    "referer",
    "origin",
    "accept",
    "accept-language",
    "cookie",
}


def start_egress():
    """Tunnel yt-dlp and frames.py through the mTLS egress proxy. They cannot present a client certificate themselves.

    Both must use the same address, because YouTube refuses its media URLs to any other than the one that asked for them.
    """
    host = os.environ.get("YTDLP_EGRESS_HOST")
    if not host:
        return None
    work = tempfile.mkdtemp()
    pem, conf = f"{work}/client.pem", f"{work}/stunnel.conf"
    with open(os.open(pem, os.O_WRONLY | os.O_CREAT, 0o600), "wb") as file:
        file.write(base64.b64decode(os.environ.pop("YTDLP_EGRESS_CERT")))
    with open(conf, "w") as file:
        file.write(f"""foreground = yes
pid =
debug = warning
[egress]
client = yes
accept = 127.0.0.1:3128
connect = {host}:443
delay = yes
sni = {host}
checkHost = {host}
verifyChain = yes
CAfile = /etc/ssl/certs/ca-certificates.crt
cert = {pem}
""")
    os.environ["http_proxy"] = os.environ["https_proxy"] = "http://127.0.0.1:3128"
    return subprocess.Popen(["stunnel", conf])


def compact_headers(raw):
    if not isinstance(raw, dict):
        return {}
    out = {}
    for k, v in raw.items():
        if isinstance(k, str) and isinstance(v, str) and k.lower() in ALLOWED_HEADERS:
            out[k] = v
    return out


def extract_range(fmt, key):
    val = fmt.get(key)
    if isinstance(val, dict) and isinstance(val.get("start"), int) and isinstance(val.get("end"), int):
        return {"start": val["start"], "end": val["end"]}
    return None


def sanitize_format(fmt):
    url = fmt.get("url")
    if not isinstance(url, str) or not (url.startswith("https://") or url.startswith("http://")):
        return None
    out = {
        "format_id": fmt.get("format_id"),
        "ext": fmt.get("ext"),
        "protocol": fmt.get("protocol"),
        "vcodec": fmt.get("vcodec"),
        "acodec": fmt.get("acodec"),
        "width": fmt.get("width"),
        "height": fmt.get("height"),
        "fps": fmt.get("fps"),
        "tbr": fmt.get("tbr"),
        "filesize": fmt.get("filesize") or fmt.get("filesize_approx"),
        "url": url,
        "http_headers": compact_headers(fmt.get("http_headers")),
    }
    init_r = extract_range(fmt, "init_range")
    index_r = extract_range(fmt, "index_range")
    if init_r and index_r:
        out["init_range"] = init_r
        out["index_range"] = index_r
    return out


def caption_tracks(data):
    for field, kind in (("subtitles", "manual"), ("automatic_captions", "asr")):
        for lang, formats in (data.get(field) or {}).items():
            if lang == "live_chat":
                continue
            for ext in ("json3", "vtt", "srt"):
                fmt = next((f for f in formats if f.get("ext") == ext and f.get("url")), None)
                if fmt:
                    yield {"languageCode": lang, "kind": kind, "baseUrl": fmt["url"], "ext": ext}
                    break


def resolve_url(url: str):
    proc = subprocess.run(
        ["yt-dlp", "--no-playlist", "--no-warnings", "-J", "--socket-timeout", "15", "--", url],
        capture_output=True,
        text=True,
        timeout=RESOLVE_TIMEOUT_S,
        check=False,
    )
    if proc.returncode != 0:
        msg = (proc.stderr or "yt-dlp failed").strip().splitlines()[-1][:300]
        raise RuntimeError(msg)
    data = json.loads(proc.stdout)
    formats = []
    for fmt in data.get("formats") or []:
        if isinstance(fmt, dict):
            s = sanitize_format(fmt)
            if s is not None:
                formats.append(s)
    return {
        "id": data.get("id"),
        "title": data.get("title"),
        "extractor": data.get("extractor"),
        "duration": data.get("duration"),
        "author": data.get("uploader"),
        "viewCount": data.get("view_count"),
        "captionTracks": list(caption_tracks(data)),
        "formats": formats,
    }


def read_frames(request: dict):
    if not FRAMES_LOCK.acquire(timeout=FRAMES_TIMEOUT_S):
        raise RuntimeError("Another video is being read. Try again in a minute.")
    try:
        proc = subprocess.run(
            [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "frames.py")],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            timeout=FRAMES_TIMEOUT_S,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(
            f"Reading the frames took longer than {FRAMES_TIMEOUT_S} seconds. Use fewer frames or a lower max_height."
        ) from None
    finally:
        FRAMES_LOCK.release()
    if proc.returncode != 0:
        raise RuntimeError("Reading the frames failed. Use fewer frames or a lower max_height.")
    result = json.loads(proc.stdout)
    if "error" in result:
        raise RuntimeError(result["error"])
    return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def reply(self, status: int, body: dict):
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ok": True})
            return
        self.reply(404, {"error": "not_found"})

    def do_POST(self):
        if self.path not in ("/resolve", "/frames"):
            self.reply(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.reply(400, {"error": "invalid_content_length"})
            return
        if length <= 0 or length > MAX_BODY:
            self.reply(400, {"error": "invalid_body_size"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self.reply(400, {"error": "invalid_json"})
            return
        url = payload.get("url") if isinstance(payload, dict) else None
        if not isinstance(url, str) or len(url) > (2000 if self.path == "/resolve" else MAX_BODY):
            self.reply(400, {"error": "invalid_url"})
            return
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            self.reply(400, {"error": "invalid_url"})
            return
        try:
            self.reply(200, read_frames(payload) if self.path == "/frames" else resolve_url(url))
        except subprocess.TimeoutExpired:
            self.reply(504, {"error": "yt_dlp_timeout"})
        except Exception as err:
            self.reply(502, {"error": str(err)[:300]})


if __name__ == "__main__":
    start_egress()
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
