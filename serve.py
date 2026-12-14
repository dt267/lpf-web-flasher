#!/usr/bin/env python3
"""Local test server: serves the flasher page and proxies release assets.

/fw/<tag>/<name> fetches the asset from the GitHub release on every request and
streams it back, so each install still counts as a release download. This is the
local stand-in for the Cloudflare Worker that will do the same in production.
"""
import http.server
import re
import shutil
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO = "dt267/MeshCore-Low-Power-Firmware"
# No leading dot: "." and ".." would walk the GitHub URL up out of the release download path.
SAFE = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*$")
ROOT = Path(__file__).resolve().parent


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        parts = self.path.split("?")[0].split("/")
        if len(parts) == 4 and parts[1] == "fw":
            return self.proxy(parts[2], parts[3])
        return super().do_GET()

    def proxy(self, tag, name):
        # Only plain names: nothing here may steer the request to another URL.
        if not (SAFE.match(tag) and SAFE.match(name)):
            return self.send_error(400, "bad asset name")
        url = f"https://github.com/{REPO}/releases/download/{tag}/{name}"
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                length = r.headers.get("Content-Length")
                if length:
                    self.send_header("Content-Length", length)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                shutil.copyfileobj(r, self.wfile)
        except urllib.error.HTTPError as e:
            self.send_error(e.code, f"GitHub: {e.reason}")
        except urllib.error.URLError as e:
            self.send_error(502, f"GitHub unreachable: {e.reason}")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8267
    print(f"Flasher on http://localhost:{port}/  (Ctrl+C to stop)")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
