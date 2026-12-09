"""AI Suite access policy: which services and which shared data each person gets, by user, AI Hub group or AI Hub role. Stdlib only.

<state>/policy.json (mode 0600), edited on /hub/admin/access (or exported, edited and imported as a file):
  {"v": n, "profiles": {name: {"title", "signin": bool, "services": [service key], "data": {connection id | "*": layer name | "full"}}},
   "rules": [{"kind": "user" | "group" | "role", "name": "...", "profile": name}], "default": profile name}
A person gets the profile of the FIRST rule that matches them (the admin orders the rules), else the default profile. One change reaches everybody
at once: the front door checks every request against the policy (cached per policy version), nothing has to restart.
Admins (hub role admin, or SUITE_ADMINS) always sign in and keep every service, so nobody locks the admin out; their shared data follows their
profile like everybody's. A service that is off answers 403 at the front door (its page and its API) and leaves the menu.

People: <state>/people.json keeps what the hub said about everybody at their last sign-in (display name, role, groups), so the policy also applies
to work done while they are signed out (the works pool) and the admin can see who is in which group."""
import json
import os
import re
import time

SERVICES = [                                    # key, title, front-door path prefixes, menu entries of the page it hides
    ("chat", "AI chats", ("/api/chat", "/api/harness/"), ()),
    ("works", "Works (flows and schedules)", ("/api/works", "/api/nodes/"), ("works",)),
    ("data", "Data Studio & S3", ("/api/sql/", "/api/s3/"), ("sql", "s3")),
    ("notebooks", "Notebooks and Jupyter", ("/api/jupyter/", "/jupyter", "/nbframe/"), ("notebook",)),
    ("packages", "Packages, services and MCP", ("/api/install", "/api/uninstall", "/api/enable", "/api/disable", "/api/services", "/api/mcp", "/api/term/"),
     ("packages", "services", "mcp")),
    ("knowledge", "Knowledge", ("/api/knowledge",), ("knowledge",)),
    ("usage", "Usage", ("/api/usage",), ("usage",)),
]
KEYS = [s[0] for s in SERVICES]
TITLE = {s[0]: s[1] for s in SERVICES}
ALWAYS = ("/api/works/mentions", "/api/works/chatruns", "/api/works/active")       # read by the chat composer: never switched off with Works
PNAME = re.compile(r"^[A-Za-z0-9][\w.-]{0,40}$")
KINDS = ("user", "group", "role")
FULL = "full"


def _under(path, p):
    return path == p or path.startswith(p if p.endswith("/") else p + "/")


def service_of(path):
    """The service a front-door path belongs to, or None (always open: the page, boot, files, settings ...)."""
    if any(_under(path, a) for a in ALWAYS):
        return None
    for key, _, prefixes, _ in SERVICES:
        if any(_under(path, p) for p in prefixes):
            return key
    return None


def default_policy():
    return {"v": 1, "profiles": {"everyone": {"title": "Everyone", "signin": True, "services": list(KEYS), "data": {}}}, "rules": [], "default": "everyone"}


def clean(d):
    """A policy as stored, or ValueError saying what is wrong."""
    if not isinstance(d, dict):
        raise ValueError("a policy is a JSON object")
    profs = {}
    for name, p in (d.get("profiles") or {}).items():
        if not PNAME.match(str(name)):
            raise ValueError("%r cannot be a profile name (letters, digits, . _ -)" % name)
        p = p if isinstance(p, dict) else {}
        svc = [k for k in KEYS if k in (p.get("services") or [])]
        data = {}
        for cid, layer in (p.get("data") or {}).items():
            if str(cid) and str(layer).strip():
                data[str(cid)[:40]] = str(layer).strip()[:42]
        profs[str(name)] = {"title": str(p.get("title") or name).strip()[:80], "signin": p.get("signin") is not False, "services": svc, "data": data}
    if not profs:
        raise ValueError("keep at least one profile")
    rules = []
    for n, r in enumerate(d.get("rules") or [], 1):
        r = r if isinstance(r, dict) else {}
        kind, who, prof = str(r.get("kind") or ""), str(r.get("name") or "").strip(), str(r.get("profile") or "")
        if kind not in KINDS or not who:
            raise ValueError("rule %d: kind is user, group or role, with a name" % n)
        if prof not in profs:
            raise ValueError("rule %d: there is no profile %r" % (n, prof))
        rules.append({"kind": kind, "name": who[:120], "profile": prof})
    default = str(d.get("default") or "")
    if default not in profs:
        raise ValueError("the default profile %r does not exist" % default)
    return {"v": int(d.get("v") or 1), "profiles": profs, "rules": rules, "default": default}


def _write(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


class Policy:
    def __init__(self, path):
        self.path = path
        self.d = default_policy()
        try:
            with open(path, encoding="utf-8") as f:
                self.d = clean(json.load(f))
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as e:                       # a broken file must not open everything: keep the defaults, say so
            self.error = "policy.json could not be read (%s): the built-in defaults are used" % e
        self._cache = {}

    error = ""

    @property
    def v(self):
        return self.d["v"]

    def save(self, d, by=""):
        new = clean(d)
        new["v"] = self.d["v"] + 1
        new["by"], new["at"] = by, int(time.time())
        _write(self.path, json.dumps(new, indent=1).encode("utf-8"))
        self.d, self._cache, self.error = new, {}, ""
        return new

    def copy(self):
        return json.loads(json.dumps(self.d))

    def match(self, name, role, groups):
        """-> (profile name, why)."""
        low = {str(g).lower() for g in groups or []}
        for n, r in enumerate(self.d["rules"], 1):
            k, who = r["kind"], r["name"].lower()
            if (k == "user" and who == str(name).lower()) or (k == "group" and who in low) or (k == "role" and who == str(role or "").lower()):
                return r["profile"], "rule %d: %s %s" % (n, k, r["name"])
        return self.d["default"], "default"

    def effective(self, name, role="", groups=(), admin=False):
        """-> {profile, why, signin, services (set), data {conn id: layer}, off [service keys], off_nav [page menu keys], admin}."""
        key = (self.d["v"], name, role, tuple(sorted(str(g).lower() for g in groups or ())), bool(admin))
        hit = self._cache.get(key)
        if hit is not None:
            return hit
        pname, why = self.match(name, role, groups)
        p = self.d["profiles"][pname]
        svc = set(KEYS) if admin else set(p["services"])
        off = [k for k in KEYS if k not in svc]
        eff = {"profile": pname, "title": p["title"], "why": why, "signin": bool(admin or p["signin"]), "services": svc, "off": off,
               "off_nav": [m for k, _, _, menu in SERVICES if k in off for m in menu], "data": dict(p["data"]), "admin": bool(admin)}
        if len(self._cache) > 5000:
            self._cache.clear()
        self._cache[key] = eff
        return eff


def layer_for(eff, cid):
    """The layer name a person reads shared connection CID with, or '' (no access)."""
    d = eff.get("data") or {}
    return d.get(cid) or d.get("*") or ""


class People:
    """{name: {d: display, r: role, g: [groups], at: last sign-in}} as the hub said at sign-in / recheck."""

    def __init__(self, path):
        self.path = path
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
            self.d = {k: v for k, v in d.items() if isinstance(v, dict)} if isinstance(d, dict) else {}
        except (OSError, ValueError):
            self.d = {}

    def get(self, name):
        return self.d.get(name) or {}

    def update(self, name, display, role, groups):
        rec = {"d": str(display or name)[:60], "r": str(role or "user"), "g": sorted({str(g) for g in groups or [] if str(g).strip()})[:200], "at": int(time.time())}
        old = self.d.get(name) or {}
        self.d[name] = rec
        if {k: old.get(k) for k in ("d", "r", "g")} != {k: rec[k] for k in ("d", "r", "g")} or time.time() - old.get("at", 0) > 3600:
            try:
                _write(self.path, json.dumps(self.d).encode("utf-8"))
            except OSError:
                pass

    def groups(self):
        """{group: [names]} of everybody known."""
        out = {}
        for n, rec in self.d.items():
            for g in rec.get("g") or []:
                out.setdefault(g, []).append(n)
        return {g: sorted(v) for g, v in sorted(out.items(), key=lambda kv: kv[0].lower())}
