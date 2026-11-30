"""Web constants shared by the one-person server (server.py) and the AI Suite front door (suite.py), so both serve the page the same way.
Stdlib only and import-light: suite.py loads this without the rest of the UI."""
import os

STATIC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")
CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "          # every library is vendored: no CDN for the UI itself
       "img-src 'self' data: blob: https://tile.openstreetmap.org https://cdn.simpleicons.org; font-src 'self'; connect-src 'self'; frame-src 'self'; "
       "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
PUB_PREFIX = "/pub/"
PUB_DIR = os.path.join(STATIC, "vendor", "lazy", "drawio")                # draw.io viewer (Apache-2.0): see VERSIONS.json
GZIP_EXT = {".js", ".mjs", ".css", ".html", ".json", ".svg"}
STATIC_TYPES = {".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
                ".html": "text/html; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".wasm": "application/wasm"}
