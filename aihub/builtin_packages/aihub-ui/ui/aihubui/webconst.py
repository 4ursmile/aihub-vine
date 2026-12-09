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

# Only web assets leave a static folder: a .py, .md, .env, .toml, source map or dotfile put there by mistake is never served (404), so
# nobody can read the service's own code or notes through a /static path. Vendored draw.io also needs its .xml stencils and .txt resources.
ASSET_EXT = frozenset({".js", ".mjs", ".css", ".html", ".json", ".svg", ".wasm", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
                       ".woff", ".woff2", ".ttf", ".otf"})
PUB_EXT = ASSET_EXT | {".xml", ".txt"}


def asset_ok(rel, public=False):
    """REL (a path below a static root, as requested) may be served: an asset type, no dotfile or dot folder, no backslash or NUL."""
    rel = str(rel or "")
    if "\\" in rel or "\x00" in rel:
        return False
    parts = [x for x in rel.split("/") if x]
    if not parts or any(x.startswith(".") for x in parts):
        return False
    return os.path.splitext(parts[-1])[1].lower() in (PUB_EXT if public else ASSET_EXT)
