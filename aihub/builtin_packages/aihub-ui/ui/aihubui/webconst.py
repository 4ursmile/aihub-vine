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


# ---- versioned assets: a page reload no longer revalidates ~20 files one by one
# index.html is served with every module and stylesheet under STATIC as NAME?v=VERSION (an import map for `import` / `import()`, rewritten
# href/src for its own tags), and a request whose v= is the file's current version may be cached for a year (`immutable`). A file that
# changes gets a new version, so a new page load fetches it; an unversioned request is revalidated as before (browsers without import maps).
import base64 as _b64  # noqa: E402
import hashlib as _hl  # noqa: E402
import json as _json  # noqa: E402
import re as _re  # noqa: E402
import threading as _th  # noqa: E402
import time as _time  # noqa: E402
import zlib as _zlib  # noqa: E402

VERSIONED_EXT = (".js", ".mjs", ".css")
IMMUTABLE = "public, max-age=31536000, immutable"
_INDEX = {"at": 0.0, "key": None, "out": None}
_ixl = _th.Lock()
INDEX_TTL = 1.0                                       # the asset walk (~50 stat calls) is shared by page loads within this time


def version_of(st):
    """Short version of a file from its stat (mtime + size): what ?v= must say for a long cache."""
    return "%08x" % _zlib.crc32(b"%d-%d" % (st.st_mtime_ns, st.st_size))


def cache_control(query, st):
    """Cache-Control for a static file asked with QUERY: a year when its v= is the file's current version, else revalidate."""
    v = ""
    for part in (query or "").split("&"):
        if part.startswith("v="):
            v = part[2:]
    return IMMUTABLE if v and v == version_of(st) else "no-cache"


def _assets(static):
    out = {}
    for d, dirs, fs in os.walk(static):
        dirs[:] = sorted(x for x in dirs if not x.startswith(".") and not (d == static and x == "suite"))     # suite/ is the front door's own
        rel_d = os.path.relpath(d, static).replace(os.sep, "/")
        for f in sorted(fs):
            if f.startswith(".") or not f.endswith(VERSIONED_EXT):
                continue
            try:
                st = os.stat(os.path.join(d, f))
            except OSError:
                continue
            out[f if rel_d == "." else rel_d + "/" + f] = version_of(st)
    return out


def index_page(raw, static=STATIC, csp=CSP):
    """-> (index.html bytes with versioned asset URLs and an import map, its CSP: CSP plus the import map's sha256)."""
    with _ixl:
        hit = _INDEX["out"]
        if hit and _INDEX["key"] == (raw, static, csp) and _time.monotonic() - _INDEX["at"] < INDEX_TTL:
            return hit
    vers = _assets(static)
    imap = _json.dumps({"imports": {"./" + k: "./%s?v=%s" % (k, v) for k, v in vers.items() if not k.endswith(".css")}}, separators=(",", ":"), sort_keys=True)
    tag = '<script type="importmap">%s</script>\n' % imap

    def sub(m):
        v = vers.get(m.group(2))
        return m.group(0) if not v else '%s="%s?v=%s"' % (m.group(1), m.group(2), v)
    html = _re.sub(r'\b(href|src)="([A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:m?js|css))"', sub, raw.decode("utf-8"))
    at = html.find("<link")
    at = at if at >= 0 else html.find("</head>")
    if at >= 0:
        html = html[:at] + tag + html[at:]
    sha = "'sha256-%s'" % _b64.b64encode(_hl.sha256(imap.encode("utf-8")).digest()).decode()
    out = (html.encode("utf-8"), csp.replace("script-src 'self'", "script-src 'self' " + sha, 1))
    with _ixl:
        _INDEX.update(at=_time.monotonic(), key=(raw, static, csp), out=out)
    return out
