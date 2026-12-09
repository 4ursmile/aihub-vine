"""Notebook: a client for Jupyter servers (JupyterHub single-user servers, plain Jupyter Server / Lab, or one this UI installs and runs locally).

Servers live in ~/.aihub/ui/jupyter.json WITHOUT secrets; the API token sits in the encrypted box under `jupyter:<id>`. The browser never sees a token:
every call goes through this module (REST for files and sessions, a WebSocket per kernel / terminal that a thread keeps buffered and the page polls).
A server is {id, name, kind: server|hub|local, url, user, verify, kernel, env, root}.
SQL cells: a code cell whose metadata `aihub.sql` = {conn, var, limit} holds SQL; it runs through the Data Studio connection `conn` (so passwords stay here)
and, with `var`, the rows are sent into the kernel as a pandas DataFrame named `var`."""
import ast
import atexit
import base64
import html
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from . import nodeenv, sqlstudio, store, term
from .wsclient import WS

SECRET = "jupyter:"
IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
KINDS = ("server", "hub", "local")
DEFAULT_ENV = "jupyter"
LOCAL_PIPS = ["jupyter_server>=2", "ipykernel"]
MAX_FRAME_B64 = 8 * 1024 * 1024
_lock = threading.Lock()
LOCAL = {}                                         # server id -> {p, port, token}
CH = {}                                            # (server id, "k"|"t", kernel id / terminal name) -> Channel
# woken on every new item or close of any channel: one long poll waits on many channels (mpoll). Lock order: _ANY, then a channel's cv
_ANY = threading.Condition()


def _ping_any():
    with _ANY:
        _ANY.notify_all()
SETTINGS = {"suggest": {"on": True, "model": "haiku", "delay": 900}, "write": {"model": ""}, "fix": {"model": ""}, "chat": {"model": ""}}


class JError(Exception):
    def __init__(self, msg, status=502):
        Exception.__init__(self, msg)
        self.status = status


# ---------- address normalising

_UI_ROUTES = ("lab", "tree", "notebooks", "doc", "edit", "files", "terminals", "consoles", "api", "login", "logout", "voila", "rstudio", "nbclassic", "retro")


def normalize_url(raw, kind="server"):
    """Whatever the user pasted from the browser bar -> {url, token, user, hub, kind, notes}.
    `https://host/user/alice/lab/tree/x.ipynb?token=abc` -> url https://host/user/alice, token abc, user alice, hub https://host.
    A missing scheme gets https:// (http:// for localhost / IPs). Never raises: an unusable text comes back unchanged."""
    t = str(raw or "").strip().strip("<>\"'")
    out = {"url": t.rstrip("/"), "token": "", "user": "", "hub": "", "kind": kind, "notes": []}
    if not t:
        return out
    if not re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", t):
        local = re.match(r"^(localhost|127\.|0\.0\.0\.0|\[::1\]|\d+\.\d+\.\d+\.\d+)", t)
        t = ("http://" if local else "https://") + t.lstrip("/")
        out["notes"].append("Added " + t.split("//")[0] + "//")
    try:
        u = urllib.parse.urlsplit(t)
    except ValueError:
        return out
    if u.scheme not in ("http", "https") or not u.netloc:
        return out
    q = urllib.parse.parse_qs(u.query)
    tok = (q.get("token") or [""])[0].strip()
    if tok:
        out["token"] = tok
        out["notes"].append("Took the token from the address")
    parts = [x for x in u.path.split("/") if x]
    m = next((i for i, x in enumerate(parts) if x == "user" and i + 1 < len(parts)), -1)
    if m >= 0:                                                      # JupyterHub single-user server: .../user/<name>/...
        out["user"] = urllib.parse.unquote(parts[m + 1])
        out["hub"] = "%s://%s%s" % (u.scheme, u.netloc, "".join("/" + x for x in parts[:m]))
        keep = parts[:m + 2]
    else:
        h = next((i for i, x in enumerate(parts) if x == "hub"), -1)
        cut = next((i for i, x in enumerate(parts) if x in _UI_ROUTES), len(parts))
        keep = parts[:h] if h >= 0 else parts[:cut]
        if h >= 0:
            out["hub"] = "%s://%s%s" % (u.scheme, u.netloc, "".join("/" + x for x in keep))
    url = "%s://%s%s" % (u.scheme, u.netloc, "".join("/" + x for x in keep))
    if url != out["url"] and url + "/" != t:
        out["notes"].append("Using " + url)
    out["url"] = url
    if out["user"] and kind == "hub":
        out["url"] = out["hub"]
    return out


def login_hint(base):
    """Where the user makes an API token for the server at BASE (a JupyterHub token page when the address is a /user/<name>/ one)."""
    n = normalize_url(base)
    if n["hub"]:
        return n["hub"] + "/hub/token"
    return ""


# ---------- saved servers

def _path():
    return store.ui_dir("jupyter.json")


def _load():
    d = store._read(_path(), {})
    d = d if isinstance(d, dict) else {}
    if not isinstance(d.get("servers"), list):
        d["servers"] = []
    return d


def _public(r):
    o = {k: r.get(k, "") for k in ("id", "name", "kind", "url", "user", "kernel", "env", "root")}
    o["verify"] = r.get("verify", True) is not False
    o["has_secret"] = bool(r.get("has_secret"))
    o["managed"] = bool(r.get("managed"))                     # AI Suite's own entry: not editable, not removable
    if o["kind"] == "local":                                   # the folder on this machine its paths are relative to (Copy full path)
        try:
            o["abs_root"] = os.path.abspath(os.path.expanduser(r.get("root") or "") or store.ui_dir("notebooks"))
        except Exception:
            pass
    return o


SUITE_ID = "suite"


def _suite_rec():
    """Under AI Suite with Jupyter Server installed: the person's own Jupyter (started by the suite on first use, stopped when idle), listed first.
    Built from the environment on every call, never saved: the address and key change with each suite start."""
    url = os.environ.get("AIHUB_SUITE_JUPYTER_URL", "").strip()
    if not url or not os.environ.get("AIHUB_SUITE_JUPYTER_TOKEN"):
        return None
    return {"id": SUITE_ID, "name": "My Jupyter", "kind": "server", "url": url.rstrip("/"), "user": os.environ.get("AIHUB_SUITE_USER", ""),
            "kernel": "", "env": "", "root": "", "verify": True, "has_secret": True, "managed": True}


def _all():
    ss = [s for s in _load()["servers"] if s.get("id") != SUITE_ID]
    sr = _suite_rec()
    return ([sr] if sr else []) + ss


def servers():
    out = []
    for r in _all():
        o = _public(r)
        if r.get("kind") == "local":
            lc = LOCAL.get(r["id"])
            o["running"] = bool(lc and lc["p"].poll() is None)
        out.append(o)
    return out


def get(ref):
    """A saved server by id, exact name or unique name prefix. Raises ValueError listing what exists."""
    ss, ref = _all(), str(ref or "").strip()
    if not ref and len(ss) == 1:
        return ss[0]
    low = ref.lower()
    hit = [s for s in ss if s.get("id") == ref] or [s for s in ss if s.get("name", "").lower() == low] or ([s for s in ss if s.get("name", "").lower().startswith(low)] if low else [])
    if len(hit) == 1:
        return hit[0]
    raise ValueError(("Several servers match %r. " if len(hit) > 1 else "No Jupyter server %r. ") % ref + "Available: " + (", ".join("%s (%s)" % (s["name"], s["id"]) for s in ss) or "none saved yet"))


def save(box, b):
    if str(b.get("id") or "") == SUITE_ID and _suite_rec():
        raise ValueError("This Jupyter server belongs to AI Suite and cannot be changed.")
    name = str(b.get("name") or "").strip()[:60]
    if not name:
        raise ValueError("Give the server a name.")
    kind = str(b.get("kind") or "server")
    if kind not in KINDS:
        raise ValueError("Unknown server type.")
    url = str(b.get("url") or "").strip().rstrip("/")
    user = str(b.get("user") or "").strip()[:80]
    pasted_token = ""
    if kind != "local":
        n = normalize_url(url, kind)
        url, pasted_token = n["url"], n["token"]
        user = user or n["user"]
        if not re.match(r"^https?://[^\s/]+", url):
            raise ValueError("The address must start with http:// or https://")
        if kind == "hub" and not user:
            raise ValueError("JupyterHub needs your user name.")
    env = str(b.get("env") or DEFAULT_ENV).strip()
    if kind == "local":
        url = ""
        if not nodeenv.ENV_NAME.match(env) and not os.path.isabs(os.path.expanduser(env)):
            raise ValueError("Use a short lowercase environment name (letters, digits, - _).")
    sid = str(b.get("id") or "")
    with _lock:
        d = _load()
        cur = next((s for s in d["servers"] if s.get("id") == sid), None) if sid else None
        if sid and not cur:
            raise ValueError("That server no longer exists.")
        if not cur:
            cur = {"id": uuid.uuid4().hex[:8]}
            d["servers"].append(cur)
        cur.update(name=name, kind=kind, url=url, user=user, env=env, verify=b.get("verify", True) is not False,
                   kernel=str(b.get("kernel") or "").strip()[:80], root=str(b.get("root") or "").strip()[:500])
        tok = str(b.get("token") or "").strip() or pasted_token
        if tok:
            box.put(SECRET + cur["id"], tok)
        elif b.get("clear_token"):
            box.remove(SECRET + cur["id"])
        cur["has_secret"] = bool(box.get_all().get(SECRET + cur["id"]))
        store._write(_path(), d)
        return _public(cur)


def delete(box, sid):
    if sid == SUITE_ID and _suite_rec():
        raise ValueError("This Jupyter server belongs to AI Suite and cannot be removed.")
    with _lock:
        d = _load()
        n = len(d["servers"])
        d["servers"] = [s for s in d["servers"] if s.get("id") != sid]
        if len(d["servers"]) == n:
            return False
        store._write(_path(), d)
    box.remove(SECRET + sid)
    local_stop(sid)
    return True


def settings():
    s = _load().get("settings")
    out = json.loads(json.dumps(SETTINGS))
    if isinstance(s, dict):
        for k in out:
            if isinstance(s.get(k), dict):
                out[k].update({a: s[k][a] for a in out[k] if a in s[k]})
    return out


def save_settings(b):
    cur, ok = settings(), re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/\[\]@+=,-]{0,150}$")
    for k in cur:
        src = b.get(k) if isinstance(b.get(k), dict) else {}
        if "model" in src and (src["model"] == "" or ok.match(str(src["model"]))):
            cur[k]["model"] = str(src["model"])
        if k == "suggest":
            if "on" in src:
                cur[k]["on"] = bool(src["on"])
            if "delay" in src:
                try:
                    cur[k]["delay"] = max(400, min(5000, int(src["delay"])))
                except (TypeError, ValueError):
                    pass
    with _lock:
        d = _load()
        d["settings"] = cur
        store._write(_path(), d)
    return cur


# ---------- connection

class Conn:
    def __init__(self, rec, base, token, verify):
        self.id, self.rec, self.base, self.token, self.verify = rec["id"], rec, base, token, verify
        self.ready_at = 0.0

    def ctx(self):
        if not self.base.startswith("https"):
            return None
        c = ssl.create_default_context()
        if not self.verify:
            c.check_hostname, c.verify_mode = False, ssl.CERT_NONE
        return c

    def headers(self):
        return {"Authorization": "token " + self.token} if self.token else {}

    def ws_url(self, path):
        u = self.base.replace("https://", "wss://", 1).replace("http://", "ws://", 1) + path
        return u + ("&" if "?" in u else "?") + ("token=" + urllib.parse.quote(self.token) if self.token else "")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def http(c, method, path, body=None, timeout=30, absolute=False):
    url = path if absolute else c.base + "api/" + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    h = dict(c.headers(), Accept="application/json")
    if data is not None:
        h["Content-Type"] = "application/json"
    rq = urllib.request.Request(url, data=data, headers=h, method=method)
    hs = [_NoRedirect, urllib.request.HTTPSHandler(context=c.ctx())]
    if (urllib.parse.urlparse(url).hostname or "") in ("127.0.0.1", "localhost", "::1"):
        hs.append(urllib.request.ProxyHandler({}))   # a system / corporate proxy (Windows registry, HTTP_PROXY) cannot reach our loopback server
    op = urllib.request.build_opener(*hs)
    try:
        with op.open(rq, timeout=timeout) as r:
            raw = r.read()
            ctype = r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        raw = e.read() or b""
        if 300 <= e.code < 400:
            tp = login_hint(c.base)
            raise JError("The server asked for a login instead of answering (%s): the token is missing or wrong.%s" % (
                (e.headers.get("Location") or "redirect")[:120], (" Make one at %s (Request new API token) and paste it in Token." % tp) if tp else " Paste the token from the URL Jupyter printed (?token=...)."), 401)
        msg = ""
        try:
            j = json.loads(raw.decode("utf-8", "replace"))
            msg = str(j.get("message") or j.get("reason") or "")
        except ValueError:
            pass
        hint = {401: "token rejected", 403: "token rejected or not allowed", 404: "not found", 405: "not allowed", 409: "conflict"}.get(e.code, "")
        raise JError("Jupyter answered %d%s%s" % (e.code, (" (%s)" % hint) if hint else "", (": " + msg[:300]) if msg else ""), e.code if e.code in (404, 409) else 502)
    except (urllib.error.URLError, OSError) as e:
        raise JError("Cannot reach %s: %s" % (urllib.parse.urlparse(url).netloc, getattr(e, "reason", e)))
    if not raw.strip():
        return {}
    if "json" not in ctype:
        raise JError("The address did not answer like a Jupyter server (check the URL and the token).")
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise JError("Jupyter sent an answer that is not JSON.")


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def local_status(rec):
    """-> {env, python, exists, mods: {name: version|None}, running, port, log}."""
    py, name = nodeenv.resolve(rec.get("env") or DEFAULT_ENV)
    out = {"env": rec.get("env") or DEFAULT_ENV, "python": py, "exists": os.path.isfile(py), "mods": {}, "running": False}
    if out["exists"]:
        pr = nodeenv.probe(py, [{"module": m, "pip": p} for m, p in (("jupyter_server", "jupyter_server"), ("ipykernel", "ipykernel"), ("pandas", "pandas"), ("matplotlib", "matplotlib"), ("numpy", "numpy"))], fresh=True)
        out["mods"] = pr.get("mods") or {}
        out["error"] = pr.get("error") or ""
    lc = LOCAL.get(rec["id"])
    out["running"] = bool(lc and lc["p"].poll() is None)
    out["port"] = lc["port"] if out["running"] else 0
    return out


def local_setup(rec, extras=None):
    """Create the environment and install Jupyter Server + ipykernel (+ extras). -> the install job (poll with nodeenv.job_view)."""
    pips = LOCAL_PIPS + [p for p in (extras or []) if re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", str(p))]
    return nodeenv.install(rec.get("env") or DEFAULT_ENV, pips)


def local_start(rec):
    cur = LOCAL.get(rec["id"])
    if cur and cur["p"].poll() is None:
        return cur
    py, _ = nodeenv.resolve(rec.get("env") or DEFAULT_ENV)
    if not os.path.isfile(py):
        raise JError("The Jupyter environment is not set up yet: press Set up.", 400)
    st = local_status(rec)
    if st["mods"].get("jupyter_server") is None or st["mods"].get("ipykernel") is None:
        raise JError("Jupyter Server or ipykernel is missing in environment %r: press Set up." % st["env"], 400)
    port, token = _free_port(), secrets.token_urlsafe(24)
    root = os.path.expanduser(rec.get("root") or "") or store.ui_dir("notebooks")
    os.makedirs(root, exist_ok=True)
    log = store.ui_dir("jupyter-%s.log" % rec["id"])
    argv = [py, "-m", "jupyter_server", "--no-browser", "--ip=127.0.0.1", "--port=%d" % port, "--port-retries=0", "--ServerApp.token=" + token,
            "--IdentityProvider.token=" + token, "--ServerApp.root_dir=" + root, "--ServerApp.disable_check_xsrf=True"]
    # the env's own kernelspecs first: a user-wide ~/Library/Jupyter/kernels/python3 (often pointing at a deleted venv) would shadow it
    share = os.path.join(os.path.dirname(os.path.dirname(py)), "share", "jupyter")
    env = dict(os.environ, JUPYTER_PREFER_ENV_PATH="1", JUPYTER_PATH=os.pathsep.join([share] + [x for x in os.environ.get("JUPYTER_PATH", "").split(os.pathsep) if x]))
    if os.name != "nt":
        env["SHELL"] = term.pick_shell()
    with open(log, "wb") as lf:
        p = subprocess.Popen(argv, stdout=lf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=root, env=env, start_new_session=True)
    lc = {"p": p, "port": port, "token": token}
    _pidfile_write(rec["id"], p.pid, token)
    c = Conn(rec, "http://127.0.0.1:%d/" % port, token, True)
    end, last = time.time() + 60, ""
    while time.time() < end:
        if p.poll() is not None:
            break
        try:
            http(c, "GET", "status", timeout=3)
            LOCAL[rec["id"]] = lc
            return lc
        except JError as e:
            last = str(e)
            time.sleep(0.5)
    why = ("It exited (code %s). " % p.returncode) if p.poll() is not None else \
        ("It runs but did not answer on port %d within 60 s (%s), so it was stopped. " % (port, last[:200] or "no answer"))
    try:
        p.terminate()
    except OSError:
        pass
    try:
        tail = open(log, encoding="utf-8", errors="replace").read()[-600:]
    except OSError:
        tail = ""
    raise JError("The local Jupyter server did not start. " + why + "Log: " + tail)


def local_stop(sid):
    lc = LOCAL.pop(sid, None)
    _pidfile_drop(sid)
    if lc and lc["p"].poll() is None:
        try:
            lc["p"].terminate()                  # Jupyter Server shuts its kernels down on SIGTERM
        except OSError:
            pass
        return True
    return False


def local_stop_all():
    for k in list(LOCAL):
        local_stop(k)


atexit.register(local_stop_all)


# A local server runs in its own session, so nothing ends it with the UI. The pid file lets the next start stop one a crash or SIGKILL left behind
# (each leftover is a Jupyter Server plus its kernels, kept running for nobody).
def _pidfile(sid):
    return store.ui_dir("jupyter-%s.pid" % re.sub(r"[^A-Za-z0-9_.-]", "_", str(sid))[:80])


def _pidfile_write(sid, pid, token):
    try:
        with open(_pidfile(sid), "w", encoding="utf-8") as f:
            f.write("%d %s\n" % (pid, token))
    except OSError:
        pass


def _pidfile_drop(sid):
    try:
        os.remove(_pidfile(sid))
    except OSError:
        pass


def reap_stale():
    """Stop local Jupyter servers an earlier run of this UI left running. Only a process whose command line still holds the token we wrote
    is touched (a reused pid is left alone). -> how many were stopped."""
    if os.name == "nt":
        return 0
    n, d = 0, store.ui_dir()
    try:
        names = [f for f in os.listdir(d) if f.startswith("jupyter-") and f.endswith(".pid")]
    except OSError:
        return 0
    for f in names:
        path = os.path.join(d, f)
        try:
            with open(path, encoding="utf-8") as fh:
                pid, token = fh.read().split()[:2]
            pid = int(pid)
        except (OSError, ValueError):
            pid, token = 0, ""
        mine = any(lc["p"].pid == pid for lc in LOCAL.values())
        if pid > 1 and token and not mine:
            try:
                cmd = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout
            except (OSError, subprocess.SubprocessError):
                cmd = ""
            if "jupyter_server" in cmd and token in cmd:
                try:
                    os.kill(pid, 15)
                    n += 1
                except OSError:
                    pass
        if not mine:
            try:
                os.remove(path)
            except OSError:
                pass
    return n


def conn(box, ref):
    """-> a ready Conn for the saved server REF (JupyterHub: the user's server is started when it is not running; local: started on demand)."""
    rec = get(ref)
    kind, tok = rec.get("kind"), box.get_all().get(SECRET + rec["id"], "") if box else ""
    if rec.get("managed"):
        tok = os.environ.get("AIHUB_SUITE_JUPYTER_TOKEN", "")
    verify = rec.get("verify", True) is not False
    if kind == "local":
        lc = local_start(rec)
        return Conn(rec, "http://127.0.0.1:%d/" % lc["port"], lc["token"], True)
    if kind == "hub":
        hub = rec["url"].rstrip("/")
        c = Conn(rec, hub + "/user/%s/" % urllib.parse.quote(rec["user"]), tok, verify)
        key = ("hub", rec["id"])
        if time.time() - _READY.get(key, 0) > 90:
            hub_ready(c, hub)
            _READY[key] = time.time()
        return c
    return Conn(rec, rec["url"].rstrip("/") + "/", tok, verify)


_READY = {}


def hub_ready(c, hub, wait=150):
    user = urllib.parse.quote(c.rec["user"])
    end, started = time.time() + wait, False
    while True:
        d = http(c, "GET", "%s/hub/api/users/%s" % (hub, user), absolute=True)
        srv = (d.get("servers") or {}).get("")
        if srv and srv.get("ready"):
            return
        if not srv and not started:
            http(c, "POST", "%s/hub/api/users/%s/server" % (hub, user), {}, absolute=True)
            started = True
        if time.time() > end:
            raise JError("Your JupyterHub server did not become ready within %d s." % wait)
        time.sleep(2)


def about(c):
    """Connection test: -> {version, kernelspecs: [...], default}."""
    v = http(c, "GET", c.base + "api", absolute=True)                 # /api -> {"version": ...} (Jupyter Server 2.x redirects /api/ to /api)
    return dict(version=v.get("version", ""), **kernelspecs(c))


def kernelspecs(c):
    d = http(c, "GET", "kernelspecs")
    specs = [{"name": k, "display": (v.get("spec") or {}).get("display_name") or k, "language": (v.get("spec") or {}).get("language") or ""} for k, v in (d.get("kernelspecs") or {}).items()]
    return {"kernelspecs": specs, "default": d.get("default") or (specs[0]["name"] if specs else "")}


# ---------- files

def _q(p):
    return urllib.parse.quote(str(p or "").strip("/"), safe="/")


def ls(c, path=""):
    d = http(c, "GET", "contents/%s?content=1" % _q(path))
    if d.get("type") != "directory":
        raise JError("%s is not a folder" % (path or "/"), 400)
    items = [{"name": x.get("name"), "path": x.get("path"), "type": x.get("type"), "size": x.get("size"), "modified": x.get("last_modified")} for x in d.get("content") or []]
    items.sort(key=lambda x: (x["type"] != "directory", str(x["name"]).lower()))
    return {"path": d.get("path") or "", "items": items}


def read_file(c, path):
    d = http(c, "GET", "contents/%s?content=1" % _q(path), timeout=60)
    return {"type": d.get("type"), "format": d.get("format"), "content": d.get("content"), "modified": d.get("last_modified"), "size": d.get("size"), "mimetype": d.get("mimetype"), "name": d.get("name")}


def write_file(c, path, kind, content, fmt="text", chunk=0):
    """PUT a file / notebook / folder. CHUNK (1, 2, ... then -1 for the last) uploads a big file in parts: Jupyter appends each base64 part."""
    body = {"type": kind}
    if kind != "directory":
        body.update(content=content, format=("json" if kind == "notebook" else fmt))
    if chunk and kind == "file":
        body["chunk"] = int(chunk)
    d = http(c, "PUT", "contents/%s" % _q(path), body, timeout=120)
    return {"path": d.get("path"), "modified": d.get("last_modified"), "size": d.get("size")}


def rename(c, path, new):
    d = http(c, "PATCH", "contents/%s" % _q(path), {"path": new.strip("/")})
    return {"path": d.get("path")}


def copy(c, path, folder=""):
    """Copy a file or notebook into FOLDER (Jupyter names it "name-Copy1.ext" when the name is taken there). Folders cannot be copied."""
    d = http(c, "POST", "contents/%s" % _q(folder), {"copy_from": str(path or "").strip("/")}, timeout=120)
    return {"path": d.get("path"), "name": d.get("name")}


def remove(c, path):
    http(c, "DELETE", "contents/%s" % _q(path))
    return {"ok": True}


EMPTY_NB = {"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}


def new_item(c, folder, kind, name):
    name = (name or {"notebook": "Untitled.ipynb", "file": "untitled.txt", "directory": "New folder"}[kind]).strip().strip("/")
    path = (folder.strip("/") + "/" if folder.strip("/") else "") + name
    if kind == "notebook":
        return write_file(c, path if path.endswith(".ipynb") else path + ".ipynb", "notebook", dict(EMPTY_NB))
    return write_file(c, path, kind, "" if kind == "file" else None)


# ---------- websocket channels (kernel and terminal)

KEEP = {"stream", "display_data", "update_display_data", "execute_result", "error", "clear_output", "execute_input", "execute_reply", "status", "input_request", "complete_reply", "inspect_reply",
        "comm_open", "comm_msg", "comm_close"}                 # comm = ipywidgets (tqdm.notebook progress bars ...)
MAX_BUF = 24 * 1024 * 1024


def _kernel_event(text):
    try:
        m = json.loads(text)
    except ValueError:
        return None
    t = (m.get("header") or {}).get("msg_type")
    if t not in KEEP:
        return None
    return {"p": (m.get("parent_header") or {}).get("msg_id", ""), "t": t, "c": m.get("content") or {}}


class Channel:
    """A websocket kept open by a reader thread; messages get a sequence number and wait in a bounded buffer until the page polls them."""

    def __init__(self, url, headers, ctx, transform=None):
        self.ws = WS(url, headers, ctx)
        self.items, self.seq, self.size, self.closed = [], 0, 0, False
        self.cv, self.transform, self.last = threading.Condition(), transform, time.time()
        self.session = uuid.uuid4().hex
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        try:
            while True:
                t = self.ws.recv()
                if t is None:
                    break
                v = self.transform(t) if self.transform else t
                if v is None:
                    continue
                with self.cv:
                    self.seq += 1
                    self.items.append((self.seq, v, len(t)))
                    self.size += len(t)
                    while self.size > MAX_BUF and len(self.items) > 1:
                        self.size -= self.items.pop(0)[2]
                    self.cv.notify_all()
                _ping_any()                                         # after the cv is released (lock order)
        except (OSError, ValueError):
            pass
        with self.cv:
            self.closed = True
            self.cv.notify_all()
        _ping_any()

    def send(self, text):
        self.ws.send(text)

    def read(self, after, wait=0.0):
        """-> (items newer than AFTER as [(seq, value)], last seq, closed)."""
        self.last = time.time()
        end = time.time() + wait
        with self.cv:
            while not self.closed and not (self.items and self.items[-1][0] > after):
                left = end - time.time()
                if left <= 0:
                    break
                self.cv.wait(left)
            return [(s, v) for s, v, _ in self.items if s > after], self.seq, self.closed

    def ready(self, after):
        with self.cv:
            return self.closed or bool(self.items and self.items[-1][0] > after)

    def close(self):
        self.ws.close()


def channel(c, kind, ident):
    now = time.time()
    with _lock:
        for k, ch in list(CH.items()):
            if ch.closed or now - ch.last > 1200:
                CH.pop(k, None)
                ch.close()
        ch = CH.get((c.id, kind, ident))
        if ch:
            return ch
    if kind == "k":
        url, tr = c.ws_url("api/kernels/%s/channels?session_id=%s" % (urllib.parse.quote(ident), uuid.uuid4().hex)), _kernel_event
    else:
        url, tr = c.ws_url("terminals/websocket/%s" % urllib.parse.quote(ident)), None
    try:
        ch = Channel(url, c.headers(), c.ctx(), tr)
    except OSError as e:
        raise JError("Cannot open the %s connection: %s" % ("kernel" if kind == "k" else "terminal", e))
    with _lock:
        CH[(c.id, kind, ident)] = ch
    return ch


def drop_channel(c, kind, ident):
    with _lock:
        ch = CH.pop((c.id, kind, ident), None)
    if ch:
        ch.close()


# ---------- kernels

def session(c, path, kernel=""):
    """The notebook's session (reused when the file already has one, so a reload keeps the kernel and its variables). -> {id, kernel: {id, name}}."""
    for s in http(c, "GET", "sessions") or []:
        if s.get("path") == path:
            return {"id": s["id"], "kernel": s.get("kernel") or {}, "reused": True}
    body = {"path": path, "name": os.path.basename(path), "type": "notebook"}
    if kernel:                                                          # no "kernel": null: Jupyter Server 2.x answers 500 to it; leaving it out = the default kernel
        body["kernel"] = {"name": kernel}
    s = http(c, "POST", "sessions", body)
    return {"id": s["id"], "kernel": s.get("kernel") or {}, "reused": False}


def switch_kernel(c, sid, kernel):
    s = http(c, "PATCH", "sessions/" + urllib.parse.quote(sid), {"kernel": {"name": kernel}})
    return {"id": s["id"], "kernel": s.get("kernel") or {}}


def end_session(c, sid):
    http(c, "DELETE", "sessions/" + urllib.parse.quote(sid))
    return {"ok": True}


def running(c):
    """What runs on the server, like JupyterLab's Running panel: kernels (with the notebook of their session), sessions, terminals."""
    ks = http(c, "GET", "kernels") or []
    ss = http(c, "GET", "sessions") or []
    try:
        ts = http(c, "GET", "terminals") or []
    except JError:                                                       # terminals switched off on the server
        ts = None
    by = {}
    for s in ss if isinstance(ss, list) else []:
        k = s.get("kernel") or {}
        if k.get("id"):
            by.setdefault(k["id"], []).append({"id": s.get("id"), "path": s.get("path") or "", "name": s.get("name") or "", "type": s.get("type") or ""})
    kernels = [{"id": k.get("id"), "name": k.get("name") or "", "state": k.get("execution_state") or "", "connections": k.get("connections") or 0,
                "activity": k.get("last_activity") or "", "sessions": by.get(k.get("id"), [])} for k in ks if isinstance(k, dict) and k.get("id")]
    terms = None if ts is None else [{"name": str(t.get("name")), "activity": t.get("last_activity") or ""} for t in ts if isinstance(t, dict) and t.get("name") is not None]
    return {"kernels": kernels, "terminals": terms}


def kernel_shutdown(c, kid):
    """Shut a kernel down: through its sessions (so they go too), then the kernel itself when it is still there."""
    for s in http(c, "GET", "sessions") or []:
        if (s.get("kernel") or {}).get("id") == kid:
            try:
                http(c, "DELETE", "sessions/" + urllib.parse.quote(s["id"]))
            except JError:
                pass
    drop_channel(c, "k", kid)
    _ns_cache.pop(kid, None)
    try:
        http(c, "DELETE", "kernels/" + urllib.parse.quote(kid))
    except JError as e:
        if e.status != 404:
            raise
    return {"ok": True}


def kernel_op(c, kid, op):
    """Interrupt or restart. A restart answers only once the new kernel is up, which a remote or loaded server can take well over 30 s for:
    timing out then reported a failure for a restart that went through. The variables cache belongs to the old process."""
    if op in ("interrupt", "restart"):
        http(c, "POST", "kernels/%s/%s" % (urllib.parse.quote(kid), op), timeout=150 if op == "restart" else 30)
        if op == "restart":
            _ns_cache.pop(kid, None)
    return {"ok": True}


def _msg(session_id, mtype, content, mid=None):
    mid = mid or uuid.uuid4().hex
    return mid, json.dumps({"header": {"msg_id": mid, "username": "aihub", "session": session_id, "msg_type": mtype, "version": "5.3",
                                       "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, "parent_header": {}, "metadata": {}, "content": content,
                            "buffers": [], "channel": "stdin" if mtype == "input_reply" else "shell"})


FRAMES = {}                                        # id -> html of a rich output (plotly, bokeh ...), served sandboxed at /nbframe/<id>


# appended to a rich output: the frame tells the page its content height, so the page sizes it and the cell's output panel is the
# only scroll (a fixed-height frame scrolled inside the panel). Sandboxed without same-origin, so a message is the only way out.
# Content that sizes itself to the frame (height:100%) would grow it a few px per round: a small growth right after the frame took the
# size reported last is ignored.
FIT = ("<script>(function(){var l=-1;function s(){var b=document.body;if(!b)return;var m=parseFloat(getComputedStyle(b).marginBottom)||0,"
       "h=Math.ceil(Math.max(b.scrollHeight,b.getBoundingClientRect().bottom+m));if(h===l||(l>0&&h>l&&h-l<24&&Math.abs(innerHeight-l)<3))return;"
       "l=h;parent.postMessage({nbframe:1,h:h},'*')}addEventListener('load',s);try{new ResizeObserver(s).observe(document.body)}catch(e){}"
       "setTimeout(s,300);setTimeout(s,1500);setTimeout(s,4000)})()</script>")


def frame_put(html):
    fid = uuid.uuid4().hex
    with _lock:
        FRAMES[fid] = html[:8_000_000] + FIT
        while len(FRAMES) > 60:
            FRAMES.pop(next(iter(FRAMES)))
    return fid


def execute(c, kid, code, stdin=True, expr=None, silent=False, mid=None):
    """Send code to the kernel. -> the message id its output events carry as `p` (MID = chosen by the page so it can listen before sending)."""
    ch = channel(c, "k", kid)
    mid, raw = _msg(ch.session, "execute_request", {"code": code, "silent": silent, "store_history": not silent, "user_expressions": expr or {}, "allow_stdin": stdin, "stop_on_error": True}, mid)
    ch.send(raw)
    return mid


def complete(c, kid, code, pos, wait=2.5):
    """Ask the kernel for completions at POS (it knows the live objects: DataFrame columns, module members ...). Costs no model tokens."""
    ch = channel(c, "k", kid)
    _, base, _ = ch.read(1 << 60, 0)
    mid, raw = _msg(ch.session, "complete_request", {"code": code, "cursor_pos": max(0, min(int(pos), len(code)))})
    ch.send(raw)
    end, after = time.time() + wait, base
    while time.time() < end:
        items, after, closed = ch.read(after, min(0.4, max(0.05, end - time.time())))
        for _, e in items:
            if isinstance(e, dict) and e.get("t") == "complete_reply" and e.get("p") == mid:
                r = e["c"]
                types = ((r.get("metadata") or {}).get("_jupyter_types_experimental")) or []
                kinds = {t.get("text"): t.get("type") for t in types if isinstance(t, dict)}
                ms = [m for m in (r.get("matches") or []) if isinstance(m, str)][:60]
                return {"matches": [{"t": m, "k": kinds.get(m, "")} for m in ms], "start": r.get("cursor_start", pos), "end": r.get("cursor_end", pos)}
        if closed:
            break
    return {"matches": [], "start": pos, "end": pos}


_NS_EXPR = ("'\\n'.join(k + ': ' + type(v).__name__ + (' cols=' + ', '.join(str(a) + ':' + str(t) for a, t in list(v.dtypes.items())[:14]) + ' rows=' + str(len(v)) "
            "if hasattr(v, 'dtypes') and hasattr(v, 'columns') else ' shape=' + str(v.shape) if hasattr(v, 'shape') else ' len=' + str(len(v)) "
            "if isinstance(v, (list, dict, set, tuple)) else ' = ' + repr(v)[:40] if isinstance(v, (int, float, bool, str)) else '') "
            "for k, v in list(globals().items())[-60:] if not k.startswith('_') and not callable(v) and type(v).__name__ != 'module')[:1500]")
_ns_cache = {}


def namespace(c, kid, wait=0.9, ttl=20):
    """A few lines about the live variables of the kernel (DataFrame columns and dtypes, shapes, small values): what makes a suggestion fit the real data.
    Silent, never interrupts, skipped (cached text or nothing) when the kernel is busy. Costs no model tokens."""
    hit = _ns_cache.get(kid)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    try:
        ch = channel(c, "k", kid)
        _, base, _ = ch.read(1 << 60, 0)
        mid = execute(c, kid, "", stdin=False, expr={"ns": _NS_EXPR}, silent=True)
        end, after, text = time.time() + wait, base, ""
        while time.time() < end:
            items, after, closed = ch.read(after, min(0.3, max(0.05, end - time.time())))
            done = False
            for _, e in items:
                if isinstance(e, dict) and e.get("t") == "execute_reply" and e.get("p") == mid:
                    d = ((e.get("c") or {}).get("user_expressions") or {}).get("ns") or {}
                    if d.get("status") == "ok":
                        text = str((d.get("data") or {}).get("text/plain") or "").strip("'\"").replace("\\n", "\n")
                    done = True
            if done or closed:
                break
        if text or time.time() < end:
            _ns_cache[kid] = (time.time(), text)
            if len(_ns_cache) > 40:
                _ns_cache.pop(next(iter(_ns_cache)))
        return text
    except Exception:
        return ""


_PEEK_DEF = r"""
def _aihub_peek(src, cap=3500):
    import ast, contextlib, io, traceback
    buf, g = io.StringIO(), globals()
    try:
        tree = ast.parse(src)
        last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            exec(compile(tree, "<peek>", "exec"), g)
            v = eval(compile(ast.Expression(last.value), "<peek>", "eval"), g) if last is not None else None
        if v is not None:
            try:
                import pandas as pd
                if isinstance(v, (pd.DataFrame, pd.Series)):
                    with pd.option_context("display.max_rows", 40, "display.max_columns", 30, "display.width", 200):
                        v = v.to_string(max_rows=40)
            except Exception:
                pass
            buf.write(v if isinstance(v, str) else repr(v))
    except BaseException:
        buf.write(traceback.format_exc(limit=4))
    return buf.getvalue()[-cap:] if len(buf.getvalue()) > cap else buf.getvalue()
"""


def peek(c, kid, code, wait=40):
    """Run Python in the live kernel without a cell (the notebook chat's `peek` lookup): no history, no output in the notebook.
    -> (text, ok). Waits behind a running cell up to WAIT seconds."""
    import ast as _ast
    ch = channel(c, "k", kid)
    _, base, _ = ch.read(1 << 60, 0)
    mid = execute(c, kid, _PEEK_DEF, stdin=False, expr={"out": "_aihub_peek(%r)" % str(code)}, silent=True)
    end, after = time.time() + wait, base
    while time.time() < end:
        items, after, closed = ch.read(after, min(0.5, max(0.05, end - time.time())))
        for _, e in items:
            if isinstance(e, dict) and e.get("t") == "execute_reply" and e.get("p") == mid:
                r = e.get("c") or {}
                if r.get("status") != "ok":
                    return "%s: %s" % (r.get("ename") or "error", r.get("evalue") or ""), False
                d = (r.get("user_expressions") or {}).get("out") or {}
                if d.get("status") != "ok":
                    return "%s: %s" % (d.get("ename") or "error", d.get("evalue") or ""), False
                raw = str((d.get("data") or {}).get("text/plain") or "")
                try:
                    text = _ast.literal_eval(raw)
                except (ValueError, SyntaxError):
                    text = raw
                text = str(text)
                return text or "(no output)", "Traceback (most recent call last)" not in text
        if closed:
            break
    return "the kernel did not answer within %d s (a cell may still be running)" % wait, False


_SIGKEY = re.compile(r"^(?:Init signature|Signature|Call signature):\s*(.*)$")


def parse_inspect(text):
    """IPython's inspect text -> {sig, doc}: the signature line(s) and the first paragraph of the docstring."""
    text = ANSI.sub("", text or "")
    lines, sig, doc, mode = text.splitlines(), [], [], ""
    for ln in lines:
        m = _SIGKEY.match(ln)
        if m and not sig:
            sig.append(m.group(1)); mode = "sig"; continue
        if re.match(r"^(Docstring|Init docstring|Class docstring):", ln):
            mode = "doc"; rest = ln.split(":", 1)[1].strip()
            if rest and not doc:
                doc.append(rest)
            continue
        if re.match(r"^(Type|File|String form|Source|Call docstring|Subclasses|Length|Namespace|Signature|Init signature):", ln) and mode != "sig":
            mode = ""; continue
        if mode == "sig" and ln.startswith((" ", "\t", ")", "]")):
            sig.append(ln.strip())
        elif mode == "sig":
            mode = ""
        elif mode == "doc":
            if not ln.strip() and doc:
                mode = "done"
            elif ln.strip():
                doc.append(ln.strip())
    if not sig and lines:                              # a plain value or module: the first line is the best summary
        doc = [lines[0]] if not doc else doc
    return {"sig": " ".join(sig)[:400], "doc": " ".join(doc)[:260]}


def inspect(c, kid, code, pos, wait=2.5):
    """Signature help at POS from the live kernel."""
    ch = channel(c, "k", kid)
    _, base, _ = ch.read(1 << 60, 0)
    mid, raw = _msg(ch.session, "inspect_request", {"code": code, "cursor_pos": max(0, min(int(pos), len(code))), "detail_level": 0})
    ch.send(raw)
    end, after = time.time() + wait, base
    while time.time() < end:
        items, after, closed = ch.read(after, min(0.4, max(0.05, end - time.time())))
        for _, e in items:
            if isinstance(e, dict) and e.get("t") == "inspect_reply" and e.get("p") == mid:
                r = e["c"]
                if not r.get("found"):
                    return {"sig": "", "doc": ""}
                return parse_inspect((r.get("data") or {}).get("text/plain", ""))
        if closed:
            break
    return {"sig": "", "doc": ""}


def reply_input(c, kid, value):
    ch = channel(c, "k", kid)
    ch.send(_msg(ch.session, "input_reply", {"value": value})[1])


def _batch(ch, items, last, closed):
    # "ch" names this connection so the page restarts its cursor on a new one. Not id(ch): CPython reuses the address of a
    # dropped channel, the page then keeps its old `after` and skips every event of the new connection (all output lost).
    return {"events": [dict(v, n=s) if isinstance(v, dict) else {"n": s, "d": v} for s, v in items], "next": last, "closed": closed, "ch": ch.session}


def poll(c, kind, ident, after, wait):
    ch = channel(c, kind, ident)
    return _batch(ch, *ch.read(after, wait))


MPOLL_MAX = 64


def mpoll(subs, wait):
    """Many channels in one long poll. SUBS = [(conn or an error text, kind, ident, after)] -> one poll() answer per sub ({"error"} for a
    channel that cannot open), as soon as any of them has news or WAIT seconds passed. A page with several notebooks and terminals then
    holds one connection: browsers open at most 6 to a host, and a long poll each starved every other request (saves, runs, the chat)."""
    chans = []
    for c, kind, ident, after in subs[:MPOLL_MAX]:
        if isinstance(c, str):
            chans.append((None, after, c))
            continue
        try:
            chans.append((channel(c, kind, ident), after, ""))
        except JError as e:
            chans.append((None, after, str(e)))
    end = time.time() + max(0.0, wait)
    with _ANY:
        while not any(err or ch.ready(after) for ch, after, err in chans):
            left = end - time.time()
            if left <= 0:
                break
            _ANY.wait(left)
    return [{"error": err} if err else _batch(ch, *ch.read(after, 0)) for ch, after, err in chans]


def term_new(c, cwd=""):
    """A new terminal; CWD (relative to the server's top folder) starts it there (jupyter_server 2: `cwd` in the body; older servers ignore it)."""
    cwd = str(cwd or "").strip().strip("/")
    if cwd and (".." in cwd.split("/") or len(cwd) > 1000):
        raise ValueError("bad folder")
    return http(c, "POST", "terminals", {"cwd": cwd} if cwd else {})


_root_cache = {}                                   # server id -> (time, absolute top folder)


def root_dir(c, wait=2.5):
    """The absolute folder the server's paths are relative to (Copy absolute path). A local server knows it; otherwise it is read from a live kernel:
    its working folder is the top folder + the folder of its notebook. Silent (no history, no output). "" when no kernel can tell."""
    rec = c.rec or {}
    if rec.get("kind") == "local":
        return _public(rec).get("abs_root", "")
    hit = _root_cache.get(c.id)
    if hit and time.time() - hit[0] < 600:
        return hit[1]
    try:
        ss = http(c, "GET", "sessions") or []
    except JError:
        return ""
    for s in ss[:4]:
        kid, path = ((s.get("kernel") or {}).get("id") or ""), str(s.get("path") or "")
        if not kid or ((s.get("kernel") or {}).get("execution_state") == "busy"):
            continue
        try:
            ch = channel(c, "k", kid)
            _, after, _ = ch.read(1 << 60, 0)
            mid = execute(c, kid, "", stdin=False, expr={"cwd": "__import__('os').getcwd()"}, silent=True)
            end, cwd = time.time() + wait, ""
            while time.time() < end and not cwd:
                items, after, closed = ch.read(after, min(0.3, max(0.05, end - time.time())))
                for _, e in items:
                    if isinstance(e, dict) and e.get("t") == "execute_reply" and e.get("p") == mid:
                        d = ((e.get("c") or {}).get("user_expressions") or {}).get("cwd") or {}
                        cwd = str((d.get("data") or {}).get("text/plain") or "").strip().strip("'\"").replace("\\\\", "\\") if d.get("status") == "ok" else "-"
                if closed:
                    break
        except Exception:
            continue
        if not cwd or cwd == "-":
            continue
        sep = "\\" if "\\" in cwd and "/" not in cwd else "/"
        rel = path.rsplit("/", 1)[0] if "/" in path else ""
        cut = cwd.rstrip(sep)
        if rel:
            tail = sep + rel.replace("/", sep)
            if not cut.endswith(tail):
                continue                                                  # the kernel moved (os.chdir): it cannot tell
            cut = cut[: -len(tail)]
        _root_cache[c.id] = (time.time(), cut or sep)
        return cut or sep
    return ""


def term_write(c, name, data=None, rows=None, cols=None):
    ch = channel(c, "t", name)
    if data:
        ch.send(json.dumps(["stdin", data]))
    if rows and cols:
        ch.send(json.dumps(["set_size", int(rows), int(cols)]))


def term_close(c, name):
    drop_channel(c, "t", name)
    try:
        http(c, "DELETE", "terminals/" + urllib.parse.quote(name))
    except JError:
        pass


# ---------- outputs as nbformat, SQL into a DataFrame, running a whole notebook

def fix_cr(s):
    """A terminal's carriage return: text after \r writes over the start of its line (tqdm, pip). A trailing \r stays so the next chunk overwrites."""
    if not isinstance(s, str) or "\r" not in s:
        return s
    out = []
    for line in re.sub(r"\r+\n", "\n", s).split("\n"):
        if "\r" in line:
            parts, cur = line.split("\r"), ""
            for p in parts:
                cur = p + cur[len(p):]
            line = cur + ("\r" if parts[-1] == "" else "")
        out.append(line)
    return "\n".join(out)


W_MIME = "application/vnd.jupyter.widget-view+json"


class Fold:
    """Kernel output events -> nbformat `outputs`. ipywidgets models (comm messages) are kept so `snap()` can write what a widget shows as text."""

    def __init__(self):
        self.outputs, self.display, self.models = [], {}, {}

    def _wtext(self, mid, depth=0):
        m = self.models.get(mid)
        if not m or depth > 8 or m.get("_closed"):
            return ""
        lay = self.models.get(str(m.get("layout") or "")[10:]) or {}
        if lay.get("display") == "none" or lay.get("visibility") == "hidden":
            return ""
        kind, desc = str(m.get("_model_name") or "")[:-5], (str(m["description"]) + " ") if m.get("description") else ""
        if kind.endswith("Box"):
            return ("\n" if kind in ("VBox", "GridBox") else "").join(self._wtext(str(c)[10:], depth + 1) for c in m.get("children") or [])
        if kind.endswith("Progress"):
            try:
                lo, hi, v = float(m.get("min") or 0), float(m.get("max") or 0), float(m.get("value") or 0)
            except (TypeError, ValueError):
                lo = hi = v = 0
            n = round(max(0.0, min(1.0, (v - lo) / (hi - lo))) * 10) if hi > lo else 0
            return desc + "|" + "\u2588" * n + " " * (10 - n) + "|"
        if kind.startswith("HTML"):
            return desc + html.unescape(re.sub(r"<[^>]*>", "", str(m.get("value") or ""))).replace("\u00a0", " ")
        v = m.get("value")
        return desc + str(v) if v is not None and not isinstance(v, (dict, list)) else desc.strip()

    def snap(self):
        """The outputs, each live widget's text/plain set to what it shows now (a tqdm bar reads 100%|██████████| 10/10 ...)."""
        for o in self.outputs:
            v = (o.get("data") or {}).get(W_MIME)
            if isinstance(v, dict) and v.get("model_id") in self.models:
                t = self._wtext(v["model_id"])
                if t:
                    o["data"]["text/plain"] = t
        return self.outputs

    def add(self, e):
        t, c = e["t"], e["c"]
        o = self.outputs
        if t.startswith("comm_"):
            cid, d = c.get("comm_id"), c.get("data") or {}
            if t == "comm_open" and str(c.get("target_name") or "").endswith("jupyter.widget"):
                self.models[cid] = dict(d.get("state") or {})
            elif t == "comm_msg" and cid in self.models and d.get("method") in ("update", "echo_update"):
                self.models[cid].update(d.get("state") or {})
            elif t == "comm_close" and cid in self.models:
                self.models[cid]["_closed"] = True
            return
        if t == "stream":
            if o and o[-1].get("output_type") == "stream" and o[-1].get("name") == c.get("name"):
                o[-1]["text"] = fix_cr(o[-1]["text"] + c.get("text", ""))
            else:
                o.append({"output_type": "stream", "name": c.get("name", "stdout"), "text": fix_cr(c.get("text", ""))})
        elif t in ("display_data", "execute_result", "update_display_data"):
            did = (c.get("transient") or {}).get("display_id")
            if t == "update_display_data" and did in self.display:
                self.display[did].update(data=c.get("data", {}), metadata=c.get("metadata", {}))
                return
            x = {"output_type": "display_data" if t == "update_display_data" else t, "data": c.get("data", {}), "metadata": c.get("metadata", {})}
            if t == "execute_result":
                x["execution_count"] = c.get("execution_count")
            if did:
                self.display[did] = x
            o.append(x)
        elif t == "error":
            o.append({"output_type": "error", "ename": c.get("ename", ""), "evalue": c.get("evalue", ""), "traceback": c.get("traceback") or []})
        elif t == "clear_output":
            del o[:]


ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def outputs_text(outs, limit=4000):
    L = []
    for o in outs:
        t, d = o.get("output_type"), o.get("data") or {}
        if t == "stream":
            L.append(fix_cr(str(o.get("text", ""))).replace("\r", ""))
        elif t == "error":
            L.append(ANSI.sub("", "\n".join(o.get("traceback") or [])) or "%s: %s" % (o.get("ename"), o.get("evalue")))
        elif "text/plain" in d:
            v = d["text/plain"]
            L.append("".join(v) if isinstance(v, list) else str(v))
        elif d:
            L.append("[%s]" % ", ".join(d))
    s = "\n".join(x.rstrip("\n") for x in L).strip()
    return s if len(s) <= limit else s[:limit] + "\n…[cut]"


def frame_code(var, columns, rows):
    """Python for the kernel that builds DataFrame VAR (a list of dicts when pandas is missing). Raises ValueError."""
    if not IDENT.match(var or "") or var.startswith("__"):
        raise ValueError("%r is not a valid Python variable name." % var)
    payload = base64.b64encode(json.dumps({"columns": columns, "data": rows}, default=str).encode("utf-8")).decode()
    if len(payload) > MAX_FRAME_B64:
        raise ValueError("Too many rows to send into the kernel: lower the row limit.")
    return ("import base64 as _b, json as _j\n_d = _j.loads(_b.b64decode('%s'))\ntry:\n    import pandas as _pd\n    %s = _pd.DataFrame(_d['data'], columns=_d['columns'])\n"
            "except ImportError:\n    %s = [dict(zip(_d['columns'], _r)) for _r in _d['data']]\ndel _b, _j, _d\n") % (payload, var, var)


def sql_meta(cell):
    m = ((cell.get("metadata") or {}).get("aihub") or {}).get("sql")
    return m if isinstance(m, dict) else None


def run_sql(box, ref, sql, var="", limit=10000, c=None, kid="", deadline=None):
    """Run SQL on Data Studio connection REF. With VAR and a kernel (C, KID) the rows become a pandas DataFrame there.
    -> {ok, columns, rows, truncated, ms, assigned: {ok, var, error?}}. Raises ValueError for setup problems."""
    cn = sqlstudio.resolve(ref)
    limit = max(1, min(int(limit or 10000), 200000))
    if var and not IDENT.match(var):
        raise ValueError("%r is not a valid Python variable name." % var)
    r = sqlstudio.call(box, cn["id"], {"action": "query", "sql": sql, "limit": limit}, 300)
    if not r.get("ok") or not var:
        return r
    r["assigned"] = {"var": var, "ok": False}
    if not r.get("columns"):
        r["assigned"]["error"] = "The statement returned no rows to assign."
        return r
    if c is None or not kid:
        r["assigned"]["error"] = "Start a kernel to assign the result to a variable."
        return r
    try:
        reply, outs = exec_wait(c, kid, frame_code(var, r["columns"], r["rows"]), deadline or time.time() + 120, silent=True)
        err = next((o for o in outs if o.get("output_type") == "error"), None)
        r["assigned"].update(ok=reply.get("status") == "ok" and not err, error=("%s: %s" % (err["ename"], err["evalue"])) if err else "")
    except (JError, ValueError) as e:
        r["assigned"]["error"] = str(e)
    return r


def exec_wait(c, kid, code, deadline, expr=None, silent=False, stop=None):
    """Run CODE and wait for it. -> (execute_reply content, nbformat outputs). Raises JError (timeout, kernel gone, stopped)."""
    ch = channel(c, "k", kid)
    pos = ch.seq
    mid = execute(c, kid, code, stdin=False, expr=expr, silent=silent)
    fold, reply, idle, grace = Fold(), None, False, None
    while not (reply is not None and idle):
        if stop and stop():
            kernel_op(c, kid, "interrupt")
            raise JError("Stopped.", 400)
        left = deadline - time.time()
        if left <= 0:
            kernel_op(c, kid, "interrupt")
            raise JError("Timed out: the cell was interrupted.", 400)
        if grace and time.time() > grace:
            break
        items, pos, closed = ch.read(pos, min(left, 1.5))
        for _, e in items:
            if e["p"] != mid:
                continue
            if e["t"] == "execute_reply":
                reply, grace = e["c"], time.time() + 3
            elif e["t"] == "status":
                idle = idle or e["c"].get("execution_state") == "idle"
            else:
                fold.add(e)
        if closed and reply is None:
            raise JError("The kernel connection closed (did the kernel die?).")
    return reply or {}, fold.snap()


def param_code(params):
    L = []
    for k, v in (params or {}).items():
        if not IDENT.match(str(k)):
            raise ValueError("Parameter name %r is not a Python identifier." % k)
        L.append("%s = %s" % (k, repr(v)))
    return "\n".join(L) + "\n"


def detect_params(nb):
    """Parameters of a notebook (papermill style): `name = literal` lines of the cell tagged `parameters`, else of the first code cell. -> [{name, default, type}]."""
    cells = [x for x in nb.get("cells") or [] if x.get("cell_type") == "code"]
    tagged = [x for x in cells if "parameters" in ((x.get("metadata") or {}).get("tags") or [])]
    cell = (tagged or cells[:1] or [None])[0]
    out = []
    for ln in "".join((cell or {}).get("source") if isinstance((cell or {}).get("source"), list) else [(cell or {}).get("source") or ""]).splitlines():
        m = re.match(r"^([A-Za-z_]\w*)\s*=\s*(.+?)\s*(?:#.*)?$", ln)
        if m:
            try:
                v = ast.literal_eval(m.group(2))
            except (ValueError, SyntaxError):
                continue
            out.append({"name": m.group(1), "default": v, "type": "number" if isinstance(v, (int, float)) and not isinstance(v, bool) else "checkbox" if isinstance(v, bool) else "text"})
    return out[:30]


def _src(cell):
    s = cell.get("source")
    return "".join(s) if isinstance(s, list) else str(s or "")


def run_notebook(box, ref, path, params=None, kernel="", timeout=600, keep_going=False, save_as="", result_var="result", progress=None, stop=None):
    """Run every code cell of a notebook on a fresh kernel of the server. -> {ok, cells: [{i, kind, ok, text}], text, result, saved, seconds, error}."""
    t0, deadline = time.time(), time.time() + max(5, int(timeout))
    c = conn(box, ref)
    f = http(c, "GET", "contents/%s?content=1&type=notebook" % _q(path), timeout=60)
    nb = f.get("content")
    if not isinstance(nb, dict):
        raise JError("%s is not a notebook." % path, 400)
    cells = nb.get("cells") or []
    spec = kernel or ((nb.get("metadata") or {}).get("kernelspec") or {}).get("name") or get(ref).get("kernel") or ""
    k = http(c, "POST", "kernels", {"name": spec} if spec else {})
    kid, report, ok, err, count = k["id"], [], True, "", 0
    inject = param_code(params) if params else ""
    tagged = any("parameters" in ((x.get("metadata") or {}).get("tags") or []) for x in cells)
    try:
        if inject and not tagged:
            exec_wait(c, kid, inject, deadline, silent=True, stop=stop)
            inject = ""
        todo = [i for i, x in enumerate(cells) if x.get("cell_type") == "code" and _src(x).strip()]
        for n, i in enumerate(todo):
            cell, sm = cells[i], sql_meta(cells[i])
            if progress:
                progress("cell %d/%d" % (n + 1, len(todo)))
            if stop and stop():
                raise JError("Stopped.", 400)
            count += 1
            row = {"i": i, "kind": "sql" if sm else "code", "ok": True, "text": ""}
            try:
                if sm:
                    r = run_sql(box, sm.get("conn") or "", _src(cell), sm.get("var") or "", sm.get("limit") or 10000, c, kid, deadline)
                    if not r.get("ok"):
                        raise JError(str(r.get("error") or "SQL failed"), 400)
                    a = r.get("assigned") or {}
                    if a and not a.get("ok"):
                        raise JError("Assigning %s failed: %s" % (a.get("var"), a.get("error")), 400)
                    cols, rows = r.get("columns") or [], r.get("rows") or []
                    row["text"] = " | ".join(cols) + "\n" + "\n".join(" | ".join("NULL" if v is None else str(v)[:60] for v in x) for x in rows[:20]) + ("\n(%d rows%s)" % (len(rows), ", assigned to " + a["var"] if a else ""))
                    cell["outputs"] = [{"output_type": "display_data", "data": {"text/plain": row["text"]}, "metadata": {}}]
                else:
                    reply, outs = exec_wait(c, kid, _src(cell), deadline, stop=stop)
                    cell["outputs"], cell["execution_count"] = outs, reply.get("execution_count")
                    row["text"] = outputs_text(outs)
                    if reply.get("status") == "error" or any(o.get("output_type") == "error" for o in outs):
                        row["ok"] = False
            except JError as e:
                row.update(ok=False, text=str(e))
            if "parameters" in ((cell.get("metadata") or {}).get("tags") or []) and inject:
                exec_wait(c, kid, inject, deadline, silent=True, stop=stop)
                inject = ""
            report.append(row)
            if not row["ok"]:
                ok, err = False, err or "cell %d failed: %s" % (i + 1, row["text"].splitlines()[-1][:300] if row["text"] else "error")
                if not keep_going:
                    break
        result = None
        if ok and result_var and IDENT.match(result_var):
            reply, _ = exec_wait(c, kid, "", deadline, expr={"r": "__import__('json').dumps(%s, default=str)" % result_var}, silent=True)
            ur = ((reply.get("user_expressions") or {}).get("r") or {})
            if ur.get("status") == "ok":
                try:
                    result = json.loads(ast.literal_eval((ur.get("data") or {}).get("text/plain", "''")))
                except (ValueError, SyntaxError):
                    result = None
        saved = ""
        if save_as:
            nb2 = dict(nb)
            nb2["cells"] = cells
            write_file(c, save_as, "notebook", nb2)
            saved = save_as
    finally:
        try:
            drop_channel(c, "k", kid)
            http(c, "DELETE", "kernels/" + urllib.parse.quote(kid))
        except JError:
            pass
    text = "\n\n".join("[cell %d%s] %s" % (r["i"] + 1, "" if r["ok"] else " FAILED", r["text"]) for r in report if r["text"])
    return {"ok": ok, "error": err, "cells": report, "text": text, "last": next((r["text"] for r in reversed(report) if r["text"]), ""), "result": result,
            "saved": saved, "seconds": round(time.time() - t0, 1), "ran": count}


# ---------- background runs (the node, chat and CLI start one and poll it)

JOBS = {}


def run_start(box, **kw):
    jid = uuid.uuid4().hex[:10]
    job = {"id": jid, "state": "running", "lines": [], "result": None, "error": "", "started": time.time(), "stop": False}
    with _lock:
        for k in [k for k, j in JOBS.items() if j["state"] != "running" and time.time() - j["started"] > 3600]:
            JOBS.pop(k, None)
        JOBS[jid] = job

    def go():
        try:
            job["result"] = run_notebook(box, progress=lambda s: job["lines"].append(s), stop=lambda: job["stop"], **kw)
            job["state"] = "done"
        except (JError, ValueError) as e:
            job["error"], job["state"] = str(e), "error"
        except Exception as e:
            job["error"], job["state"] = "%s: %s" % (type(e).__name__, e), "error"
    threading.Thread(target=go, daemon=True).start()
    return jid


def run_view(jid, after=0):
    j = JOBS.get(jid)
    if not j:
        return None
    return {"id": jid, "state": j["state"], "lines": j["lines"][int(after or 0):], "next": len(j["lines"]), "result": j["result"], "error": j["error"]}


def run_stop(jid):
    j = JOBS.get(jid)
    if j and j["state"] == "running":
        j["stop"] = True
        return True
    return False


# ---------- a notebook as a Works node

def expose(box, ref, path, title=""):
    """Save a work (switched off): Start manual (one input per notebook parameter) -> Jupyter notebook node. -> {id, params}."""
    rec = get(ref)
    c = conn(box, rec["id"])
    nb = read_file(c, path).get("content")
    params = detect_params(nb if isinstance(nb, dict) else {})
    lines, body = [], []
    for p in params:
        d = p["default"]
        d = str(d).lower() if isinstance(d, bool) else ("" if d is None else str(d)).replace("|", "/").replace("\n", " ")[:80]
        lines.append("%s|%s|%s|%s" % (p["name"], p["name"].replace("_", " ").capitalize(), p["type"], d))
        body.append('"%s": %s' % (p["name"], "{{data.%s}}" % p["name"] if p["type"] in ("number", "checkbox") else '"{{data.%s}}"' % p["name"]))
    name = title or os.path.basename(path).rsplit(".", 1)[0]
    w = {"title": name[:80], "description": "Runs the notebook %s on Jupyter server %s." % (path, rec["name"]), "enabled": False,
         "nodes": [{"id": "a", "type": "start.manual", "x": 40, "y": 120, "label": "Start", "config": {"inputs": "\n".join(lines)}},
                   {"id": "b", "type": "code.notebook", "x": 300, "y": 120, "label": name[:40],
                    "config": {"server": rec["name"], "path": path, "params": "{%s}" % ", ".join(body) if body else "", "kernel": "", "result_var": "result", "save_as": "", "continue": False, "timeout": 600}}],
         "edges": [{"from": "a", "to": "b"}]}
    w = store.save_work(store.clean_work(w))
    return {"id": w["id"], "params": params}
