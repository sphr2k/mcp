"""Exercise the resolver and the frame reader against a loopback fixture inside the runtime image."""
import base64
import importlib.util
import io
import json
import os
import re
import tempfile
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import av

from frames import to_jpeg

ORIGIN = "http://127.0.0.1:18081"
FPS = 10
# The build runs this with a read-only file system.
FILES = tempfile.mkdtemp(dir="/dev/shm")
requests = []


def write_video(name, **options):
    """10 seconds with a keyframe every 2 seconds. The brightness of a frame is its number plus 50."""
    with av.open(f"{FILES}/{name}", "w", options=options) as out:
        stream = out.add_stream("libx264", rate=FPS, options={"g": "20", "sc_threshold": "0", "bf": "2"})
        context = stream.codec_context
        context.width, context.height, context.pix_fmt = 320, 180, "yuv420p"
        for number in range(10 * FPS):
            frame = av.VideoFrame(320, 180, "gray")
            frame.planes[0].update(bytes([number + 50]) * frame.planes[0].buffer_size)
            frame.pts = number
            out.mux(stream.encode(frame.reformat(format="yuv420p", dst_color_range="MPEG")))
        out.mux(stream.encode(None))


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send(self, status, content_type, body, **headers):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in headers.items():
            self.send_header(key.replace("_", "-"), value)
        self.end_headers()
        if self.command == "GET":
            try:
                self.wfile.write(body)
            except ConnectionError:
                pass  # A seek closes the connection.

    def do_GET(self):
        requests.append(self.path)
        path = f"{FILES}{urlparse(self.path).path}"  # A proxy request has the whole URL.
        if self.path == "/page":
            return self.send(200, "text/html", f'<html><video src="{ORIGIN}/video.mp4"></video></html>'.encode())
        if not os.path.isfile(path):
            return self.send(403, "text/plain", b"")
        with open(path, "rb") as file:
            body = file.read()
        wanted = re.match(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        if not wanted:
            return self.send(200, "video/mp4", body, Accept_Ranges="bytes")
        start, end = int(wanted[1]), min(int(wanted[2] or len(body)), len(body) - 1)
        self.send(206, "video/mp4", body[start : end + 1], Content_Range=f"bytes {start}-{end}/{len(body)}")

    do_HEAD = do_GET


# High-resolution stills exercise the actual JPEG encoder and both dimension limits.
for source_width, source_height, limit, expected in (
    (3840, 2160, 2160, (3840, 2160)),
    (3840, 2160, 1080, (1920, 1080)),
    (3840, 2160, 720, (1280, 720)),
    (2160, 3840, 2160, (1214, 2160)),
    (320, 180, 2160, (320, 180)),
):
    frame = av.VideoFrame(source_width, source_height, "yuv420p")
    for plane in frame.planes:
        plane.update(bytes([128]) * plane.buffer_size)
    still = to_jpeg(frame, limit)
    assert (still["width"], still["height"]) == expected, still
    with av.open(io.BytesIO(base64.b64decode(still["jpeg"]))) as image:
        picture = next(image.decode(video=0))
        assert (picture.width, picture.height) == expected

write_video("video.mp4")
hls = {"hls_time": "2", "hls_playlist_type": "vod"}
write_video("ts.m3u8", **hls)
write_video("fmp4.m3u8", hls_segment_type="fmp4", **hls)
with open(f"{FILES}/ts.m3u8") as file:
    playlist = file.read()
for name, text in {
    "live.m3u8": playlist.replace("#EXT-X-ENDLIST", ""),
    "encrypted.m3u8": playlist.replace("#EXTINF", '#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF', 1),
    "local.m3u8": re.sub(r"ts\d+\.ts", "file:///etc/passwd", playlist),
    "partial.m3u8": playlist.replace("ts2.ts", "gone.ts"),
    "broken.mp4": "not a video",
}.items():
    with open(f"{FILES}/{name}", "w") as file:
        file.write(text)

fixture = ThreadingHTTPServer(("127.0.0.1", 18081), Fixture)
threading.Thread(target=fixture.serve_forever, daemon=True).start()
spec = importlib.util.spec_from_file_location("resolver", "/app/server.py")
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)
server = ThreadingHTTPServer(("127.0.0.1", 0), resolver.Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()


def post(path, body):
    request = urllib.request.Request(
        f"http://127.0.0.1:{server.server_port}{path}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        return json.load(error)


def frames(name, origin=ORIGIN, **selection):
    return post("/frames", {"url": f"{origin}/{name}", "hls": name.endswith("m3u8"), "maxHeight": 90, **selection})


def numbers(result):
    """Check each image against its timestamp and return the frame numbers."""
    found = []
    for frame in result["frames"]:
        with av.open(io.BytesIO(base64.b64decode(frame["jpeg"]))) as image:
            picture = next(image.decode(video=0))
        assert (picture.width, picture.height) == (frame["width"], frame["height"]) == (160, 90), frame
        level = bytes(picture.reformat(format="gray", dst_color_range="JPEG").planes[0])[80]
        number = round(frame["timestampSec"] * FPS)
        assert abs(level - 50 - number) <= 1, (level, frame["timestampSec"])
        found.append(number)
    return found


result = post("/resolve", {"url": f"{ORIGIN}/page"})
assert any(item["url"] == f"{ORIGIN}/video.mp4" for item in result["formats"]), result

for name in ("video.mp4", "ts.m3u8", "fmp4.m3u8"):
    # Unordered, with a duplicate, two times in one frame, a time between two frames, and both ends.
    result = frames(name, timestamps=[7.35, 0, 3.0, 3.0, 3.04, 10, 5.99])
    assert numbers(result) == [0, 30, 59, 73, 99], (name, result)
    assert abs(result["durationSec"] - 10) < 0.2, result["durationSec"]
    assert numbers(frames(name, count=5)) == [10, 30, 50, 70, 90], name
    assert numbers(frames(name, start=4, end=5, count=2)) == [42, 47], name
    assert "outside the video. It lasts 10" in frames(name, timestamps=[1, 60])["error"], name
    assert "outside the video" in frames(name, start=20, count=2)["error"], name

requests.clear()
frames("ts.m3u8", timestamps=[4.5, 5])
assert len(requests) == 2, requests  # The playlist and the one segment with both times.

# One segment is gone.
result = frames("partial.m3u8", timestamps=[1, 3, 4.5, 5, 7])
assert numbers(result) == [10, 30, 70] and result["missingSec"] == [4.5, 5], result

for name, message in {
    "live.m3u8": "Live streams",
    "encrypted.m3u8": "encrypted",
    "local.m3u8": "unsupported address",
    "missing.m3u8": "refused",
    "missing.mp4": "refused",
    "broken.mp4": "readable video",
}.items():
    error = frames(name, count=1)["error"]
    assert message in error and "127.0.0.1" not in error, (name, error)

# With the egress proxy, media goes through it as well.
os.environ["http_proxy"] = ORIGIN
for name in ("video.mp4", "ts.m3u8"):
    assert numbers(frames(name, origin="http://media.invalid", timestamps=[3])) == [30], name
print("yt-dlp resolver and frame smoke passed")
