"""Exercise the resolver against a loopback fixture inside the runtime image."""
import importlib.util
import json
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        body = b'<html><video src="http://127.0.0.1:18081/video.mp4"></video></html>'
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", "16")
        self.end_headers()


fixture = ThreadingHTTPServer(("127.0.0.1", 18081), Fixture)
threading.Thread(target=fixture.serve_forever, daemon=True).start()
spec = importlib.util.spec_from_file_location("resolver", "/app/server.py")
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)
server = ThreadingHTTPServer(("127.0.0.1", 0), resolver.Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
request = urllib.request.Request(
    f"http://127.0.0.1:{server.server_port}/resolve",
    data=json.dumps({"url": "http://127.0.0.1:18081/page"}).encode(),
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(request, timeout=40) as response:
    result = json.load(response)
assert any(item["url"] == "http://127.0.0.1:18081/video.mp4" for item in result["formats"]), result
print("yt-dlp resolver smoke passed")
