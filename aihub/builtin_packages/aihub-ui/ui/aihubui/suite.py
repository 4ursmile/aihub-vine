"""AI Suite: aihub-ui for many people on one machine, the way JupyterHub runs Jupyter. Stdlib only, one asyncio process.

  browser --> suite (this file, SUITE_HOST:SUITE_PORT) --+-- static UI files: served here, the same bytes for everyone (cached, gzipped, ETag)
                                                         +-- /api/ /w/ /nbframe/   -> that person's own aihub-ui (server.py), 127.0.0.1 only
                                                         +-- /jupyter/             -> that person's own Jupyter Server (when one is installed)
                                                         +-- /u/<name>/hook/...    -> webhooks of works (no sign-in; the hook token is the key)
                                                         +-- /hub/...              -> sign-in, control panel, admin

Accounts are the AI Hub server's: /hub/login checks the password with POST <hub>/api/v1/auth/login, so whoever can sign in to the hub can sign in
here (SUITE_ALLOW narrows it). The hub session also signs the person's `aihub` CLI in, inside their own home.

Each person gets a home folder <SUITE_ROOT>/<name> (HOME for their server, their chats, ~/.aihub, ~/.claude). Running as root with
SUITE_SYSTEM_USERS=auto|on, a person with an OS account of the same name (uid >= SUITE_MIN_UID) runs as that account in its own home, like
JupyterHub's LocalProcessSpawner. Their server starts on the first request (the suite binds the socket first and hands it over, so nothing waits
for a port to appear) and stops after SUITE_IDLE_MINUTES without requests, open connections or running chats/works. Hundreds of sign-ins cost
nothing until people use them; only active people hold a process.

Light by design: one preloaded copy of the UI (aihubui/preload.py, SUITE_PRELOAD) forks every person's processes, so they share its code and cost
~10 MB each. Scheduled works do not keep anybody's server up: the WORKS POOL here reads each person's schedule.json (written by their works engine)
and, when something is due while their server is stopped, runs a one-shot `--works tick` for them (at most SUITE_WORK_SLOTS at a time); a person
with package triggers (listeners that must stay up) gets a small `--works serve` instead. The works Lease makes sure only one of them fires.

Access (aihubui/access.py, /hub/admin/access): profiles say which services a person gets (Data Studio, Works, Notebooks ...) and which shared data;
ordered rules give profiles to users, AI Hub groups and roles. Shared data (aihubui/suitedata.py, /hub/admin/data): connections kept in the suite,
read through a data layer per audience (catalog / schema / table / column permissions, column masks, row filters; aihubui/datalayer.py), with a
metadata and result cache shared by everybody, and an audit log. The catalog of a connection exports as a sheet, edited and imported back.

The person's server keeps its own checks (cookie key, X-AIHub-UI header, Host/Origin): the suite rewrites Host, Origin and the cookie to that
server's private values after it checked the sign-in, Origin and Sec-Fetch-Site itself."""
import asyncio
import gzip
import hashlib
import html
import json
import mimetypes
import os
import re
import secrets
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections import OrderedDict

from . import access, preload, suitedata
from .webconst import CSP, GZIP_EXT, PUB_DIR, PUB_PREFIX, STATIC, STATIC_TYPES, asset_ok, cache_control, index_page

UI_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER_PY = os.path.join(UI_DIR, "server.py")
SUITE_STATIC = os.path.join(STATIC, "suite")
COOKIE = "aisuite"
NAME = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,63}$")
LIMIT = 64 * 1024                                     # largest request / response head
CHUNK = 256 * 1024
HOP = {"connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "upgrade", "expect"}
BACKEND_PATHS = ("/api/", "/w/", "/nbframe/")
PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
SENSITIVE = re.compile(r"(TOKEN|SECRET|PASSW|CREDENTIAL|PRIVATE|(^|_)KEY$|API_?KEY)", re.I)
DROP_ENV = {"HOME", "USER", "LOGNAME", "USERNAME", "USERPROFILE", "MAIL", "PWD", "OLDPWD", "AIHUB_HOME", "SSH_AUTH_SOCK", "XDG_RUNTIME_DIR",
            "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "JUPYTER_CONFIG_DIR", "JUPYTER_DATA_DIR", "JUPYTER_RUNTIME_DIR",
            "IPYTHONDIR", "CLAUDE_CONFIG_DIR", "VIRTUAL_ENV", "PYTHONPATH", "PYTHONHOME"}
DROP_PREFIX = ("UI_", "SUITE_", "AIHUB_RUN", "AIHUB_SUITE_", "AIHUB_SERVICE", "AIHUB_BOT", "__CF", "TMUX")


_RESOLVED = {}                                        # (root, rel) -> (monotonic time, real path inside root or None)
RESOLVE_TTL = 5.0


def _resolve(root, rel):
    """The real path of ROOT/REL when it stays inside ROOT, else None. Kept RESOLVE_TTL s: realpath lstat()s every path component, and a
    page load asks for ~20 files (it was the suite's largest CPU cost per static request); the file itself is still stat()ed every time."""
    k = (root, rel)
    now = time.monotonic()
    hit = _RESOLVED.get(k)
    if hit and now - hit[0] < RESOLVE_TTL:
        return hit[1]
    rootr = os.path.realpath(root)
    p = os.path.realpath(os.path.join(rootr, rel))
    p = p if p == rootr or p.startswith(rootr + os.sep) else None
    if len(_RESOLVED) > 4096:
        _RESOLVED.clear()
    _RESOLVED[k] = (now, p)
    return p


def log(*a):
    print("[aisuite]", *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- settings

def _env(name, default=""):
    return (os.environ.get(name) or "").strip() or default


def _num(name, default, kind=float):
    try:
        return kind(_env(name, str(default)))
    except ValueError:
        return default


def _cli_hub():
    """The hub the service account's `aihub` CLI uses (aihub/cli/paths.py: AIHUB_HOME or ~/.aihub, then AIHUB_URL)."""
    home = os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
    try:
        with open(os.path.join(home, "config.json"), encoding="utf-8") as f:
            hub = (json.load(f) or {}).get("hub")
        if isinstance(hub, str) and hub.strip():
            return hub.strip()
    except (OSError, ValueError, AttributeError):
        pass
    return os.environ.get("AIHUB_URL") or "http://localhost:8000"


def _find_cli():
    """-> (aihub.pyz path, python that runs it) of the service account, or ("", ""). The ~/.aihub/bin/aihub shim runs "$HOME/.aihub/bin/aihub.pyz",
    so every person's home gets a link to this one copy (made by their own server, see server.py _suite_seed): one update reaches everyone."""
    home = os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
    pyz = os.path.join(home, "bin", "aihub.pyz")
    if not os.path.isfile(pyz):
        return "", ""
    py = sys.executable
    for shim in (os.path.join(home, "bin", "aihub"), shutil.which("aihub") or ""):
        try:
            with open(shim, encoding="utf-8", errors="replace") as f:
                m = re.search(r'exec\s+(\S+)\s+"?\$HOME/\.aihub/bin/aihub\.pyz', f.read(4096))
            if m and os.path.isfile(m.group(1)):
                py = m.group(1)
                break
        except OSError:
            pass
    return os.path.realpath(pyz), py


def _names(raw):
    return {x.strip().lower() for x in raw.split(",") if x.strip()}


class Cfg:
    def __init__(self):
        self.host = _env("SUITE_HOST", "0.0.0.0")
        self.port = _num("SUITE_PORT", 8770, int)
        self.hub = _env("SUITE_HUB", _cli_hub()).rstrip("/")
        self.state = os.path.abspath(os.path.expanduser(_env("SUITE_STATE", "~/.aihub/suite")))
        self.root = os.path.abspath(os.path.expanduser(_env("SUITE_ROOT", os.path.join(self.state, "home"))))
        self.system = _env("SUITE_SYSTEM_USERS", "auto").lower()        # auto | on | off
        self.min_uid = _num("SUITE_MIN_UID", 500 if sys.platform == "darwin" else 1000, int)
        self.idle = max(0.0, _num("SUITE_IDLE_MINUTES", 60)) * 60       # 0 = never stop
        self.max = max(1, _num("SUITE_MAX_SERVERS", 300, int))
        self.admins = _names(_env("SUITE_ADMINS"))
        allow = _names(_env("SUITE_ALLOW", "*"))
        self.allow = None if "*" in allow or not allow else allow
        self.jupyter = _env("SUITE_JUPYTER", "auto")                     # auto | off | path of a python with jupyter_server
        self.cert, self.key = _env("SUITE_CERT"), _env("SUITE_KEY")
        self.public = _env("SUITE_PUBLIC_URL").rstrip("/")
        self.pass_env = set(x.strip() for x in _env("SUITE_PASS_ENV").split(",") if x.strip())
        self.session_days = max(0.05, _num("SUITE_SESSION_DAYS", 14))
        self.recheck = max(60.0, _num("SUITE_RECHECK_MINUTES", 10) * 60)
        self.title = _env("SUITE_TITLE", "AI Suite")
        self.tls = bool(self.cert and self.key)
        self.preload = _env("SUITE_PRELOAD", "auto").lower()            # auto | on | off: fork people's processes from one preloaded copy (POSIX)
        self.works = _env("SUITE_WORKS", "on").lower() != "off"          # run people's scheduled works while their server is stopped
        self.work_slots = max(1, _num("SUITE_WORK_SLOTS", min(8, max(2, (os.cpu_count() or 2) // 2)), int))      # one-shot runs at a time
        self.data_cache_mb = max(0.0, _num("SUITE_DATA_CACHE_MB", 64))          # shared query results (per connection TTL), all people together
        self.data_meta_minutes = max(0.0, _num("SUITE_DATA_META_MINUTES", 10))  # shared schema listings

    def public_base(self):
        if self.public:
            return self.public
        host = self.host if self.host not in ("0.0.0.0", "::", "") else socket.getfqdn()
        return "%s://%s:%d" % ("https" if self.tls else "http", host, self.port)


# ---------------------------------------------------------------- sessions (cookie -> hub account)

def _write_private(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _h(raw):
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class Sessions:
    """{sha256(cookie): {u, d, r, a, t, exp, chk}}: name, display name, hub role, admin, hub token, expiry, last hub check. Mode 0600."""

    def __init__(self, path):
        self.path = path
        try:
            with open(path, encoding="utf-8") as f:
                d = json.load(f)
            self.d = {k: v for k, v in d.items() if isinstance(v, dict) and v.get("exp", 0) > time.time()} if isinstance(d, dict) else {}
        except (OSError, ValueError):
            self.d = {}
        self.dirty = False

    def get(self, raw):
        s = self.d.get(_h(raw)) if raw else None
        if s and s["exp"] < time.time():
            self.d.pop(_h(raw), None)
            self.dirty = True
            return None
        return s

    def add(self, rec, days):
        raw = secrets.token_urlsafe(32)
        rec.update(exp=time.time() + days * 86400, chk=time.time())
        self.d[_h(raw)] = rec
        self.flush()
        return raw

    def drop(self, raw):
        if self.d.pop(_h(raw), None):
            self.flush()

    def drop_user(self, name):
        n = len(self.d)
        self.d = {k: v for k, v in self.d.items() if v.get("u") != name}
        if len(self.d) != n:
            self.flush()

    def token_of(self, name):
        best = max((v for v in self.d.values() if v.get("u") == name), key=lambda v: v.get("chk", 0), default=None)
        return best.get("t", "") if best else ""

    def flush(self):
        self.dirty = False
        try:
            _write_private(self.path, json.dumps(self.d).encode("utf-8"))
        except OSError as e:
            log("could not save sessions:", e)


# ---------------------------------------------------------------- hub calls (blocking: run in a thread)

def hub_call(cfg, method, path, body=None, token=""):
    """-> (status, json). Network errors -> (0, {"error": ...})."""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(cfg.hub + "/api/v1" + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "aisuite"})
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            d = json.loads(e.read() or b"{}")
        except ValueError:
            d = {}
        return e.code, d if isinstance(d, dict) else {}
    except (OSError, ValueError) as e:
        return 0, {"error": str(e)}


# ---------------------------------------------------------------- one person's processes

class Account:
    def __init__(self, home, uid=None, gid=None, groups=None, shell=""):
        self.home, self.uid, self.gid, self.groups, self.shell = home, uid, gid, groups, shell

    def popen_kw(self):
        if self.uid is None:
            return {}
        return {"user": self.uid, "group": self.gid, "extra_groups": self.groups or [self.gid]}


class Spawn:
    def __init__(self, name):
        self.name = name
        self.proc = None
        self.port = 0
        self.token = ""
        self.started = 0.0
        self.last = time.time()
        self.conns = 0
        self.lock = asyncio.Lock()
        self.jproc = None
        self.jport = 0
        self.jtoken = secrets.token_urlsafe(24)
        self.jlast = 0.0
        self.jconns = 0
        self.jlock = asyncio.Lock()
        self.error = ""
        self.wproc = None                   # works pool: a one-shot "tick" or a staying "serve" (package triggers)
        self.wkind = ""
        self.wstarted = 0.0
        self.wdue = None                    # the due time the running tick was started for
        self.wblock = 0.0                   # a tick that did not move the due time: wait before the next one
        self.dtoken = secrets.token_urlsafe(24)     # the person's server -> suite /data/ (shared connections)

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def jalive(self):
        return self.jproc is not None and self.jproc.poll() is None

    def walive(self):
        return self.wproc is not None and self.wproc.poll() is None


def _kill(p, wait=6.0):
    """TERM the process group, KILL it when it does not leave within WAIT seconds. Blocking: call in a thread."""
    if p is None or p.poll() is not None:
        return
    try:
        if os.name == "nt":
            p.terminate()
        else:
            os.killpg(p.pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        p.wait(wait)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL) if os.name != "nt" else p.kill()
        except OSError:
            pass
        try:
            p.wait(3)
        except subprocess.TimeoutExpired:
            pass


def _find_jupyter(setting):
    """-> {"python": path, "lab": bool, "version": str} or None. Probes the configured python, this one, then the python behind `jupyter`."""
    if setting.lower() == "off":
        return None
    cands = [setting] if setting.lower() != "auto" else []
    cands.append(sys.executable)
    for exe in ("jupyter-server", "jupyter-lab", "jupyter"):
        w = shutil.which(exe)
        if not w:
            continue
        try:
            with open(w, "rb") as f:
                first = f.readline(300).decode("utf-8", "replace")
            if first.startswith("#!"):
                cands.append(first[2:].strip().split()[0])
        except OSError:
            pass
        cands.append(os.path.join(os.path.dirname(os.path.realpath(w)), "python3"))
    code = "import importlib.util as u,jupyter_server as j;print(j.__version__);print(bool(u.find_spec('jupyterlab')))"
    seen = set()
    for py in cands:
        if not py or py in seen or not os.path.isfile(py):
            continue
        seen.add(py)
        try:
            r = subprocess.run([py, "-c", code], capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError):
            continue
        if r.returncode == 0:
            ver, lab = (r.stdout.split() + ["", "False"])[:2]
            return {"python": py, "lab": lab == "True", "version": ver}
    return None


class Suite:
    def __init__(self, cfg):
        self.cfg = cfg
        os.makedirs(cfg.state, mode=0o700, exist_ok=True)
        os.makedirs(os.path.join(cfg.state, "logs"), mode=0o700, exist_ok=True)
        self.sessions = Sessions(os.path.join(cfg.state, "sessions.json"))
        self.spawns = {}
        self.wmap = OrderedDict()                   # "/w/<chat>/<sig>" -> name: sandboxed pages fetch their files without the cookie
        self.jtok = {}                              # jupyter token -> name (calls from a person's own server)
        self.static = {}
        self.fails = {}
        self.checking = set()
        self.jupyter = None
        self.internal = ""
        self.cli = _find_cli()
        self.root_ok = os.name != "nt" and hasattr(os, "geteuid") and os.geteuid() == 0
        if cfg.system == "on" and not self.root_ok:
            raise SystemExit("SUITE_SYSTEM_USERS=on needs the suite to run as root")
        self.kill_stale()
        self.users = self._load_users()             # name -> home of everybody who ever had a server here (the works pool looks at them)
        self.sched = {}                             # name -> (mtime, schedule.json)
        self.policy = access.Policy(os.path.join(cfg.state, "policy.json"))
        if self.policy.error:
            log(self.policy.error)
        self.people = access.People(os.path.join(cfg.state, "people.json"))
        self.data = suitedata.DataHub(cfg.state, cfg.data_cache_mb, cfg.data_meta_minutes, log)
        self.dtok = {}                              # data token -> name (calls from a person's own server)
        self.zygote = None
        if os.name != "nt" and cfg.preload != "off":
            self.zygote = preload.Client([sys.executable, SERVER_PY], self._zygote_env(), os.path.join(cfg.state, "logs", "preload.log"), cfg.state)

    # ---- bookkeeping of child pids (a crashed suite leaves Jupyter servers behind; aihub-ui servers leave by themselves)
    def _pidfile(self):
        return os.path.join(self.cfg.state, "pids.json")

    def save_pids(self):
        d = {n: [p for p in (s.proc.pid if s.alive() else 0, s.jproc.pid if s.jalive() else 0, s.wproc.pid if s.walive() else 0) if p]
             for n, s in self.spawns.items()}
        if self.zygote is not None and self.zygote.proc is not None and self.zygote.proc.poll() is None:
            d[".preload"] = [self.zygote.proc.pid]
        try:
            _write_private(self._pidfile(), json.dumps({k: v for k, v in d.items() if v}).encode("utf-8"))
        except OSError:
            pass

    def kill_stale(self):
        try:
            with open(self._pidfile(), encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            return
        for pids in (d.values() if isinstance(d, dict) else []):
            for pid in pids if isinstance(pids, list) else []:
                try:
                    out = subprocess.run(["ps", "-o", "command=", "-p", str(int(pid))], capture_output=True, text=True, timeout=5).stdout
                    if "server.py" in out or "jupyter" in out:
                        os.killpg(int(pid), signal.SIGTERM)
                except (OSError, ValueError, subprocess.SubprocessError):
                    pass

    # ---- who had a server here (kept over restarts: the works pool runs their schedules)
    def _users_path(self):
        return os.path.join(self.cfg.state, "users.json")

    def _load_users(self):
        try:
            with open(self._users_path(), encoding="utf-8") as f:
                d = json.load(f)
            return {k: v for k, v in d.items() if NAME.match(k) and isinstance(v, str)} if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def remember(self, name, home):
        if self.users.get(name) != home:
            self.users[name] = home
            try:
                _write_private(self._users_path(), json.dumps(self.users).encode("utf-8"))
            except OSError as e:
                log("could not save users:", e)

    # ---- the access policy
    def is_admin(self, name, role):
        return role == "admin" or name in self.cfg.admins

    def eff(self, name, role=None, groups=None):
        """NAME's effective access (access.Policy.effective), from what the hub said at their last sign-in unless given."""
        p = self.people.get(name)
        role = p.get("r", "user") if role is None else role
        groups = p.get("g", []) if groups is None else groups
        return self.policy.effective(name, role, groups, self.is_admin(name, role))

    def eff_of(self, sess):
        return self.eff(sess["u"], sess.get("r", "user"), sess["g"] if "g" in sess else None)

    def snapshot(self):
        """What a running process of each person was started with (sign-in, works): compared after a policy change."""
        return {n: (e["signin"], "works" in e["services"]) for n in self.spawns for e in [self.eff(n)]}

    async def apply_policy(self, before):
        """After a policy change: stop the processes of people who lost sign-in or whose Works switched (they start again with the new setting)."""
        loop = asyncio.get_running_loop()
        for n, s in list(self.spawns.items()):
            e = self.eff(n)
            if before.get(n) == (e["signin"], "works" in e["services"]):
                continue
            if not e["signin"]:
                self.sessions.drop_user(n)
            if s.alive() or s.jalive():
                await self.stop(n)
            if s.walive():
                await loop.run_in_executor(None, _kill, s.wproc)
            log("policy: restarted the processes of %s (%s)" % (n, "no sign-in" if not e["signin"] else "works " + ("on" if "works" in e["services"] else "off")))

    # ---- who is who
    def account(self, name):
        if self.root_ok and self.cfg.system in ("auto", "on"):
            import pwd
            try:
                pw = pwd.getpwnam(name)
            except KeyError:
                pw = None
            if pw is not None:
                if pw.pw_uid == 0 or pw.pw_uid < self.cfg.min_uid:
                    raise PermissionError("the OS account %r is a system account (uid %d): it cannot be used here" % (name, pw.pw_uid))
                if not os.path.isdir(pw.pw_dir):
                    raise PermissionError("the home folder %s of %r does not exist" % (pw.pw_dir, name))
                return Account(pw.pw_dir, pw.pw_uid, pw.pw_gid, os.getgrouplist(name, pw.pw_gid), pw.pw_shell)
            if self.cfg.system == "on":
                raise PermissionError("there is no OS account named %r on this machine" % name)
        home = os.path.join(self.cfg.root, name)
        os.makedirs(home, mode=0o700, exist_ok=True)
        return Account(home)

    def spawn_of(self, name):
        s = self.spawns.get(name)
        if s is None:
            s = self.spawns[name] = Spawn(name)
        return s

    def child_env(self, acct, name):
        env = {k: v for k, v in os.environ.items()
               if k in self.cfg.pass_env or not (k in DROP_ENV or k.startswith(DROP_PREFIX) or SENSITIVE.search(k))}
        env.update(HOME=acct.home, USER=name, LOGNAME=name, AIHUB_SUITE_USER=name, PYTHONUNBUFFERED="1")
        env["PATH"] = os.pathsep.join([os.path.join(acct.home, ".aihub", "bin"), env.get("PATH") or os.defpath])     # the person's own `aihub` first
        if acct.shell:
            env["SHELL"] = acct.shell
        if os.name == "nt":
            env["USERPROFILE"] = acct.home
        return env

    def _zygote_env(self):
        env = self.child_env(Account(self.cfg.state), "aisuite")
        env.update(UI_MODE="preload", UI_SUITE="1")
        if sys.platform == "darwin":
            env["OBJC_DISABLE_INITIALIZE_FORK_SAFETY"] = "YES"         # macOS: forking (without exec) after system frameworks were loaded
        return env

    def launch(self, name, acct, env, argv, log_name, listen=False):
        """Start one of NAME's processes (server.py ARGV): forked from the preloaded spawner when there is one, else a fresh python.
        LISTEN: on a socket bound for it first (UI_LISTEN_FD). -> (process, port). Blocking: call in a thread."""
        log_path = os.path.join(self.cfg.state, "logs", log_name)
        if self.zygote is not None:
            try:
                return self.zygote.spawn(argv, env, acct.home, log_path, acct.uid, acct.gid, acct.groups, listen=listen)
            except RuntimeError as e:
                if self.cfg.preload == "on":
                    raise
                log("preload: %s; starting %s's process the plain way" % (e, name))
        env, lsock, pass_fds, port = dict(env), None, (), 0
        if listen and os.name != "nt":
            lsock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            lsock.bind(("127.0.0.1", 0))
            lsock.listen(128)
            lsock.set_inheritable(True)
            port = lsock.getsockname()[1]
            env["UI_LISTEN_FD"] = str(lsock.fileno())
            pass_fds = (lsock.fileno(),)
        elif listen:
            with socket.socket() as t:
                t.bind(("127.0.0.1", 0))
                port = t.getsockname()[1]
            env["UI_PORT"] = str(port)
        logf = open(log_path, "ab")
        try:
            p = subprocess.Popen([sys.executable, SERVER_PY] + list(argv), cwd=acct.home, env=env, stdin=subprocess.DEVNULL, stdout=logf,
                                 stderr=subprocess.STDOUT, start_new_session=True, pass_fds=pass_fds, **acct.popen_kw())
        finally:
            logf.close()
            if lsock is not None:
                lsock.close()                   # the child holds it now: when the child dies, connects fail fast instead of queueing forever
        return p, port

    # ---- the person's aihub-ui
    async def ensure_ui(self, name):
        s = self.spawn_of(name)
        if s.alive():
            return s
        async with s.lock:
            if s.alive():
                return s
            running = [x for x in self.spawns.values() if x.alive()]
            if len(running) >= self.cfg.max:
                idle = sorted((x for x in running if x.conns == 0), key=lambda x: x.last)
                if not idle:
                    raise OverflowError("AI Suite is full (%d servers running): try again in a few minutes" % len(running))
                await self.stop(idle[0].name)
            await asyncio.get_running_loop().run_in_executor(None, self._start_ui, s)
            self.save_pids()
            return s

    def person_env(self, acct, s):
        """The environment of every process of S (server, works tick / serve)."""
        env = self.child_env(acct, s.name)
        env.update(UI_SUITE="1", UI_OPEN="0", UI_PUBLIC_URL="%s/u/%s" % (self.cfg.public_base(), s.name))
        env["AIHUB_SUITE_OFF"] = ",".join(self.eff(s.name)["off"])         # services the admin turned off (the server leaves their work undone)
        if self.internal:
            env.update(AIHUB_SUITE_DATA_URL=self.internal + "/data/", AIHUB_SUITE_DATA_TOKEN=s.dtoken)
            self.dtok[s.dtoken] = s.name
        if self.jupyter and self.internal:
            env.update(AIHUB_SUITE_JUPYTER_URL=self.internal + "/jupyter/", AIHUB_SUITE_JUPYTER_TOKEN=s.jtoken)
            self.jtok[s.jtoken] = s.name
        return env

    def _start_ui(self, s):
        acct = self.account(s.name)
        env = self.person_env(acct, s)
        s.token = secrets.token_urlsafe(32)
        env["UI_TOKEN"] = s.token
        tok = self.sessions.token_of(s.name)
        cred = {"token": tok, "username": s.name, "hub": self.cfg.hub} if tok else {"hub": self.cfg.hub}
        if self.cli[0]:
            cred.update(cli=self.cli[0], cli_python=self.cli[1])
        env["AIHUB_SUITE_CRED"] = json.dumps(cred)
        s.proc, s.port = self.launch(s.name, acct, env, [], s.name + ".log", listen=True)
        s.started = s.last = time.time()
        s.error = ""
        self.remember(s.name, acct.home)
        log("started aihub-ui for %s (pid %d, port %d%s)" % (s.name, s.proc.pid, s.port, ", preloaded" if isinstance(s.proc, preload.Proc) else ""))
        if os.name == "nt":
            end = time.time() + 60
            while time.time() < end and s.alive():
                try:
                    socket.create_connection(("127.0.0.1", s.port), 0.5).close()
                    break
                except OSError:
                    time.sleep(0.15)

    # ---- the person's Jupyter
    async def ensure_jupyter(self, name):
        if not self.jupyter:
            raise LookupError("no Jupyter Server is installed for AI Suite")
        s = self.spawn_of(name)
        if s.jalive():
            return s
        async with s.jlock:
            if s.jalive():
                return s
            await asyncio.get_running_loop().run_in_executor(None, self._start_jupyter, s)
            self.save_pids()
            return s

    def _start_jupyter(self, s):
        acct = self.account(s.name)
        env = self.child_env(acct, s.name)
        env["JUPYTER_PREFER_ENV_PATH"] = "1"
        with socket.socket() as t:
            t.bind(("127.0.0.1", 0))
            s.jport = t.getsockname()[1]
        self.jtok[s.jtoken] = s.name
        argv = [self.jupyter["python"], "-m", "jupyter_server", "--no-browser", "--ip=127.0.0.1", "--port=%d" % s.jport, "--port-retries=0",
                "--ServerApp.base_url=/jupyter/", "--IdentityProvider.token=" + s.jtoken, "--ServerApp.root_dir=" + acct.home,
                "--ServerApp.disable_check_xsrf=True", "--ServerApp.trust_xheaders=True"]   # the suite checks Origin / Sec-Fetch-Site itself
        logf = open(os.path.join(self.cfg.state, "logs", s.name + ".jupyter.log"), "ab")
        try:
            s.jproc = subprocess.Popen(argv, cwd=acct.home, env=env, stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT,
                                       start_new_session=True, **acct.popen_kw())
        finally:
            logf.close()
        s.jlast = time.time()
        end = time.time() + 90
        while time.time() < end:
            if s.jproc.poll() is not None:
                raise RuntimeError("Jupyter Server exited (code %s): see %s" % (s.jproc.returncode, logf.name))
            try:
                socket.create_connection(("127.0.0.1", s.jport), 0.5).close()
                log("started jupyter for %s (pid %d, port %d)" % (s.name, s.jproc.pid, s.jport))
                return
            except OSError:
                time.sleep(0.2)
        _kill(s.jproc)
        raise RuntimeError("Jupyter Server did not answer within 90 s")

    async def stop(self, name, jupyter_only=False):
        s = self.spawns.get(name)
        if not s:
            return
        loop = asyncio.get_running_loop()
        if s.jalive():
            await loop.run_in_executor(None, _kill, s.jproc)
            log("stopped jupyter for", name)
        if not jupyter_only and s.alive():
            await loop.run_in_executor(None, _kill, s.proc)
            log("stopped aihub-ui for", name)
        self.save_pids()

    # ---- idle culling
    async def cull_loop(self):
        while True:
            await asyncio.sleep(min(60.0, max(5.0, self.cfg.idle / 4)) if self.cfg.idle else 60.0)
            try:
                await self.cull()
            except Exception as e:                       # never let one bad round end the loop
                log("cull:", e)
            if self.sessions.dirty:
                self.sessions.flush()

    async def cull(self):
        if not self.cfg.idle:
            return
        now, loop = time.time(), asyncio.get_running_loop()
        for s in list(self.spawns.values()):
            if s.jalive() and s.jconns == 0 and now - s.jlast > self.cfg.idle:
                if not await loop.run_in_executor(None, self._jupyter_busy, s):
                    await self.stop(s.name, jupyter_only=True)
            if s.alive() and s.conns == 0 and now - s.last > self.cfg.idle:
                if not await loop.run_in_executor(None, self._ui_busy, s):
                    await self.stop(s.name)

    def _ui_busy(self, s):
        req = urllib.request.Request("http://127.0.0.1:%d/api/suite/busy" % s.port,
                                     headers={"Host": "127.0.0.1:%d" % s.port, "Cookie": "aihub_ui=" + s.token})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return bool(json.loads(r.read() or b"{}").get("busy"))
        except (OSError, ValueError):
            return False                                  # not answering: nothing to keep alive

    def _jupyter_busy(self, s):
        req = urllib.request.Request("http://127.0.0.1:%d/jupyter/api/kernels" % s.jport, headers={"Authorization": "token " + s.jtoken})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                ks = json.loads(r.read() or b"[]")
            return any(k.get("execution_state") == "busy" or k.get("connections") for k in ks if isinstance(k, dict))
        except (OSError, ValueError):
            return False

    # ---- works pool: people's scheduled works while their server is stopped
    def _read_sched(self, name, home):
        p = os.path.join(home, ".aihub", "ui", "schedule.json")
        try:
            mt = os.stat(p).st_mtime_ns
        except OSError:
            self.sched.pop(name, None)
            return {}
        cur = self.sched.get(name)
        if cur and cur[0] == mt:
            return cur[1]
        try:
            with open(p, encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            d = {}
        d = d if isinstance(d, dict) else {}
        self.sched[name] = (mt, d)
        return d

    def _read_scheds(self):
        return {n: self._read_sched(n, h) for n, h in list(self.users.items())}

    async def works_loop(self):
        while True:
            wait = 20.0
            try:
                wait = await self.works_round()
            except Exception as e:                       # never let one bad round end the loop
                log("works pool:", e)
            await asyncio.sleep(max(1.0, min(20.0, wait)))

    async def works_round(self):
        """Start / stop pool processes. -> seconds until the next due time (the loop wakes then)."""
        if not self.cfg.works:
            return 60.0
        loop = asyncio.get_running_loop()
        docs = await loop.run_in_executor(None, self._read_scheds)
        now, soon = time.time(), 20.0
        ticks = sum(1 for x in self.spawns.values() if x.walive() and x.wkind == "tick")
        for name, d in docs.items():
            s = self.spawn_of(name)
            e = self.eff(name)
            if not e["signin"] or "works" not in e["services"]:              # the admin turned Works off for them: nothing runs
                if s.walive():
                    await loop.run_in_executor(None, _kill, s.wproc)
                continue
            if s.wkind == "tick" and not s.walive() and s.wdue is not None:      # a tick ended: it should have moved the due time
                if d.get("due") == s.wdue:
                    s.wblock = now + 300
                    log("works pool: the run of %s did not move its next due time; next try in 5 min (see %s.works.log)" % (name, name))
                s.wdue = None
            if d.get("triggers"):
                if not s.walive() and not s.alive() and now >= s.wblock:          # listeners that must stay up: a small serve process
                    await self._start_works(s, "serve")
                continue
            if s.walive() and s.wkind == "serve":                              # no package trigger left: the serve process is not needed
                await loop.run_in_executor(None, _kill, s.wproc)
                log("works pool: stopped the trigger listener of", name)
                continue
            due = d.get("due")
            if not isinstance(due, (int, float)) or s.alive() or s.walive():   # a running server schedules by itself
                continue
            if due > now:
                soon = min(soon, due - now + 0.5)
                continue
            if now < s.wblock or ticks >= self.cfg.work_slots:
                continue
            ticks += 1
            s.wdue = due
            await self._start_works(s, "tick")
        return soon

    async def _start_works(self, s, kind):
        def go():
            acct = self.account(s.name)
            env = self.person_env(acct, s)
            s.wproc, _ = self.launch(s.name, acct, env, ["--works", kind], s.name + ".works.log")
            s.wkind, s.wstarted = kind, time.time()
            log("works pool: %s for %s (pid %d)" % ("ran due works" if kind == "tick" else "trigger listener", s.name, s.wproc.pid))
        try:
            await asyncio.get_running_loop().run_in_executor(None, go)
            self.save_pids()
        except Exception as e:
            s.wblock = time.time() + 300
            log("works pool: could not start %s for %s: %s" % (kind, s.name, e))

    async def shutdown(self):
        await asyncio.gather(*(self.stop(n) for n in list(self.spawns)), return_exceptions=True)
        loop = asyncio.get_running_loop()
        await asyncio.gather(*(loop.run_in_executor(None, _kill, s.wproc) for s in self.spawns.values() if s.walive()), return_exceptions=True)
        if self.zygote is not None:
            await loop.run_in_executor(None, self.zygote.close)

    # ---- sign-in
    async def login(self, ip, username, password):
        key = ip
        n, first = self.fails.get(key, (0, time.time()))
        if time.time() - first > 300:
            n, first = 0, time.time()
        if n >= 20:
            return None, "Too many failed sign-ins from this address. Try again in a few minutes."
        st, d = await asyncio.get_running_loop().run_in_executor(None, lambda: hub_call(self.cfg, "POST", "/auth/login", {"username": username, "password": password, "remember": True}))
        if st != 200 or not d.get("token"):
            if st in (401, 403, 429):
                self.fails[key] = (n + 1, first)
            msg = d.get("detail") or d.get("error") or ""
            return None, {401: "Wrong user name or password.", 0: "The AI Hub server cannot be reached (%s)." % msg[:200]}.get(st, msg or "Sign-in failed (%s)." % st)
        self.fails.pop(key, None)
        name = str(d.get("username") or username).strip().lower()
        if not NAME.match(name):
            return None, "The account name %r cannot be used as a folder name here." % name
        if self.cfg.allow is not None and name not in self.cfg.allow:
            return None, "Your account is not allowed on this AI Suite. Ask its admin."
        _, me = await asyncio.get_running_loop().run_in_executor(None, lambda: hub_call(self.cfg, "GET", "/auth/me", token=d["token"]))
        role = str(d.get("role") or me.get("role") or "user")
        groups = [str(g) for g in me.get("groups") or [] if isinstance(g, str)][:200] if isinstance(me.get("groups"), list) else []
        self.people.update(name, me.get("display_name") or name, role, groups)
        if not self.eff(name, role, groups)["signin"]:
            return None, "Your account has no access to this %s. Ask its admin." % self.cfg.title
        rec = {"u": name, "d": str(me.get("display_name") or name)[:60], "r": role, "a": self.is_admin(name, role), "t": d["token"], "g": groups}
        return self.sessions.add(rec, self.cfg.session_days), ""

    def recheck(self, raw, sess):
        """Every SUITE_RECHECK_MINUTES of use, ask the hub in the background that the account still exists and is active."""
        if time.time() - sess.get("chk", 0) < self.cfg.recheck or raw in self.checking:
            return
        self.checking.add(raw)

        async def go():
            try:
                st, me = await asyncio.get_running_loop().run_in_executor(None, lambda: hub_call(self.cfg, "GET", "/auth/me", token=sess.get("t", "")))
                if st in (401, 403):
                    self.sessions.drop(raw)
                    log("signed out %s: the hub refused the session" % sess.get("u"))
                elif st == 200:
                    sess["chk"] = time.time()
                    sess["r"] = str(me.get("role") or sess.get("r"))
                    sess["a"] = self.is_admin(sess["u"], sess["r"])
                    if isinstance(me.get("groups"), list):
                        sess["g"] = [str(g) for g in me["groups"] if isinstance(g, str)][:200]
                    self.people.update(sess["u"], sess.get("d"), sess["r"], sess.get("g") or [])
                    self.sessions.dirty = True
            finally:
                self.checking.discard(raw)
        asyncio.ensure_future(go())


# ---------------------------------------------------------------- HTTP plumbing

class Req:
    __slots__ = ("method", "target", "path", "query", "version", "headers", "h", "ip", "body")

    def header(self, k, default=""):
        return self.h.get(k, default)


class BadRequest(Exception):
    pass


async def read_req(reader, ip):
    try:
        raw = await reader.readuntil(b"\r\n\r\n")
    except asyncio.IncompleteReadError:
        return None
    except asyncio.LimitOverrunError:
        raise BadRequest("431")
    lines = raw[:-4].decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    if len(parts) != 3 or not parts[2].startswith("HTTP/1."):
        raise BadRequest("400")
    r = Req()
    r.method, r.target, r.version = parts
    r.ip, r.body = ip, b""
    r.headers, r.h = [], {}
    for ln in lines[1:]:
        k, sep, v = ln.partition(":")
        if not sep or not k or k != k.strip() or ln[:1] in (" ", "\t"):
            raise BadRequest("400")
        v = v.strip()
        r.headers.append((k, v))
        lk = k.lower()
        r.h[lk] = (r.h[lk] + ("; " if lk == "cookie" else ", ") + v) if lk in r.h else v
    u = urllib.parse.urlsplit(r.target)
    r.path, r.query = u.path or "/", u.query
    if not r.target.startswith("/") or r.target.startswith("//"):     # origin-form only: no absolute URLs (no open proxy)
        raise BadRequest("400")
    te, cl = r.h.get("transfer-encoding", "").lower(), r.h.get("content-length")
    if (te and cl is not None) or (te and te != "chunked") or (cl is not None and not cl.strip().isdigit()):
        raise BadRequest("400")                          # no request smuggling through the proxy
    return r


def head_bytes(code, headers):
    reason = {200: "OK", 204: "No Content", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 400: "Bad Request",
              401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large", 429: "Too Many Requests",
              431: "Request Header Fields Too Large", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable"}.get(code, "OK")
    out = ["HTTP/1.1 %d %s" % (code, reason)] + ["%s: %s" % kv for kv in headers]
    return ("\r\n".join(out) + "\r\n\r\n").encode("latin-1")


async def copy_n(src, dst, n):
    while n > 0:
        b = await src.read(min(n, CHUNK))
        if not b:
            raise ConnectionError("short body")
        dst.write(b)
        n -= len(b)
        await dst.drain()


async def copy_chunked(src, dst):
    while True:
        line = await src.readline()
        if not line:
            raise ConnectionError("short chunked body")
        dst.write(line)
        try:
            size = int(line.split(b";")[0].strip(), 16)
        except ValueError:
            raise ConnectionError("bad chunk")
        if size == 0:
            while True:
                t = await src.readline()
                dst.write(t)
                if t in (b"\r\n", b"\n", b""):
                    break
            await dst.drain()
            return
        await copy_n(src, dst, size + 2)


async def copy_eof(src, dst):
    while True:
        b = await src.read(CHUNK)
        if not b:
            return
        dst.write(b)
        await dst.drain()


async def pipe_both(cr, cw, br, bw):
    async def one(r, w):
        try:
            await copy_eof(r, w)
        except (ConnectionError, OSError):
            pass
        try:
            w.write_eof() if w.can_write_eof() else None
        except (OSError, RuntimeError):
            pass
    t1, t2 = asyncio.ensure_future(one(cr, bw)), asyncio.ensure_future(one(br, cw))
    await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
    await asyncio.sleep(0.05)
    for t in (t1, t2):
        t.cancel()
    bw.close()


def _cookies(raw):
    out = []
    for part in raw.split(";"):
        k, sep, v = part.strip().partition("=")
        if k:
            out.append((k, v))
    return out


def _form(req, body):
    """A POST body -> ({field: [values]}, {field: (filename, bytes)}): urlencoded or multipart/form-data (file uploads of the admin pages)."""
    ct = req.h.get("content-type", "")
    if not ct.lower().startswith("multipart/form-data"):
        return urllib.parse.parse_qs(body.decode("utf-8", "replace"), keep_blank_values=True), {}
    m = re.search(r'boundary="?([^";]+)"?', ct)
    form, files = {}, {}
    if not m:
        return form, files
    for part in body.split(("--" + m.group(1)).encode("latin-1"))[1:]:
        if part.startswith(b"--"):
            break
        head, _, data = part.partition(b"\r\n\r\n")
        if data.endswith(b"\r\n"):
            data = data[:-2]
        hd = head.decode("utf-8", "replace")
        nm, fn = re.search(r'\bname="([^"]*)"', hd), re.search(r'\bfilename="([^"]*)"', hd)
        if not nm:
            continue
        if fn:
            files[nm.group(1)] = (fn.group(1), data)
        else:
            form.setdefault(nm.group(1), []).append(data.decode("utf-8", "replace"))
    return form, files


# ---------------------------------------------------------------- the front door

class App:
    def __init__(self, suite):
        self.s = suite
        self.cfg = suite.cfg

    # ---- connection loop
    async def client(self, reader, writer, internal=False):
        peer = writer.get_extra_info("peername")
        ip = peer[0] if isinstance(peer, tuple) and peer else "?"
        try:
            while True:
                try:
                    req = await asyncio.wait_for(read_req(reader, ip), 75 if not internal else 600)
                except asyncio.TimeoutError:
                    break
                except BadRequest as e:
                    code = int(str(e))
                    writer.write(head_bytes(code, [("Content-Length", "0"), ("Connection", "close")]))
                    break
                if req is None:
                    break
                keep = await self.dispatch(req, reader, writer, internal)
                await writer.drain()
                if not keep or req.h.get("connection", "").lower() == "close" or req.version == "HTTP/1.0":
                    break
        except (ConnectionError, OSError, asyncio.IncompleteReadError):
            pass
        except Exception as e:                                  # a bug must not take the suite down
            log("request failed:", repr(e))
        finally:
            try:
                writer.close()
            except Exception:
                pass

    # ---- local answers
    def send(self, w, req, code, body=b"", ctype="text/html; charset=utf-8", extra=None, csp=PAGE_CSP):
        hs = [("Content-Type", ctype), ("Content-Length", str(len(body))), ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "same-origin")]
        if csp:
            hs.append(("Content-Security-Policy", csp))
        if csp == PAGE_CSP:
            hs.append(("X-Frame-Options", "DENY"))
        extra = list(extra or [])
        if not any(k.lower() == "cache-control" for k, _ in extra):
            hs.append(("Cache-Control", "no-store"))
        w.write(head_bytes(code, hs + extra) + (b"" if req.method == "HEAD" else body))
        return True

    def json(self, w, req, obj, code=200):
        return self.send(w, req, code, json.dumps(obj).encode("utf-8"), "application/json", csp=None)

    def redirect(self, w, req, to, extra=None):
        return self.send(w, req, 303, b"", "text/plain", [("Location", to)] + list(extra or []), csp=None)

    async def read_body(self, req, reader, w, limit=64 * 1024):
        """A small form/JSON body for the suite's own pages. -> bytes, or None after answering 413 (and closing)."""
        n = int(req.h.get("content-length") or 0)
        if req.h.get("transfer-encoding") or n > limit:
            self.send(w, req, 413, b"too large", "text/plain", [("Connection", "close")])
            return None
        return await reader.readexactly(n) if n else b""

    # ---- who is asking
    def scheme(self, req):
        return "https" if self.cfg.tls or req.h.get("x-forwarded-proto", "").lower() == "https" else "http"

    def origin_ok(self, req):
        """A state-changing or API request must come from this site: Sec-Fetch-Site same-origin/none, or an Origin equal to ours."""
        if req.h.get("sec-fetch-site", "") == "cross-site":
            return False
        o = req.h.get("origin")
        if not o or req.method in ("GET", "HEAD", "OPTIONS") and req.h.get("upgrade", "").lower() != "websocket":
            return True
        host = req.h.get("x-forwarded-host") or req.h.get("host", "")
        return o == "%s://%s" % (self.scheme(req), host)

    def session(self, req):
        raw = dict(_cookies(req.h.get("cookie", ""))).get(COOKIE, "")
        sess = self.s.sessions.get(raw)
        if sess:
            if not self.s.eff_of(sess)["signin"]:               # the admin took the access away: the session ends now
                self.s.sessions.drop(raw)
                return raw, None
            self.s.recheck(raw, sess)
        return raw, sess

    def set_cookie(self, req, raw, max_age):
        sec = "; Secure" if self.scheme(req) == "https" else ""
        return ("Set-Cookie", "%s=%s; HttpOnly; SameSite=Lax; Path=/; Max-Age=%d%s" % (COOKIE, raw, max_age, sec))

    # ---- routing
    async def dispatch(self, req, reader, w, internal):
        p = req.path
        if internal:                                           # the loopback door: a person's own server calling its Jupyter / shared data
            if p.startswith("/data/"):
                name = self.s.dtok.get(self._jtoken(req))
                if name:
                    return await self.data_door(req, reader, w, name)
            if p.startswith("/jupyter/"):
                name = self.s.jtok.get(self._jtoken(req))
                if name:
                    return await self.to_jupyter(req, reader, w, name)
            return self.send(w, req, 403, b"forbidden", "text/plain")
        if p == "/hub/health":
            return self.send(w, req, 200, b"ok", "text/plain")
        if p.startswith("/hub/static/"):
            return self.serve_file(req, w, SUITE_STATIC, p[len("/hub/static/"):], public=True)
        if p.startswith(PUB_PREFIX) and req.method in ("GET", "HEAD"):
            return self.serve_file(req, w, PUB_DIR, p[len(PUB_PREFIX):], public=True)
        if p.startswith("/u/"):
            return await self.hook(req, reader, w)
        if p.startswith("/hub/"):
            return await self.hub_page(req, reader, w)
        raw, sess = self.session(req)
        if p.startswith(("/w/", "/d/", "/m/")):                  # a chat's files / a dashboard / a mini app: signed paths, routed to the person's server
            key = "/".join(p.split("/", 4)[:4])
            name = sess["u"] if sess else self.s.wmap.get(key)
            if not name:
                return self.send(w, req, 404, b"not found", "text/plain")
            if sess:
                self.s.wmap[key] = name
                self.s.wmap.move_to_end(key)
                while len(self.s.wmap) > 20000:
                    self.s.wmap.popitem(last=False)
            return await self.to_ui(req, reader, w, name)
        if p.startswith("/jupyter/") or p == "/jupyter":
            if not sess:                                       # tokens only on the loopback door: from outside, Jupyter is behind the sign-in
                return self.login_redirect(req, w)
            name = sess["u"]
            if not self.origin_ok(req):
                return self.send(w, req, 403, b"cross-site request refused", "text/plain")
            if "notebooks" not in self.s.eff_of(sess)["services"]:
                return self.send(w, req, 403, html_page(self.cfg.title, "Notebooks are off", "<p>The %s admin turned Notebooks and Jupyter off for your account.</p>"
                                                        "<p><a href='/hub/home'>Back</a></p>" % html.escape(self.cfg.title)))
            if p == "/jupyter":
                return self.redirect(w, req, "/jupyter/lab" if self.s.jupyter and self.s.jupyter["lab"] else "/jupyter/api/status")
            return await self.to_jupyter(req, reader, w, name)
        if not sess:
            if p.startswith("/api/"):
                return self.json(w, req, {"error": "Your %s sign-in ended: sign in again." % self.cfg.title, "login": "/hub/login"}, 401)
            return self.login_redirect(req, w)
        if p.startswith(("/api/", "/nbframe/")):
            if not self.origin_ok(req):
                return self.json(w, req, {"error": "cross-site request refused"}, 403)
            svc = access.service_of(p)
            if svc and svc not in self.s.eff_of(sess)["services"]:
                return self.json(w, req, {"error": "%s is turned off for your account by the %s admin." % (access.TITLE[svc], self.cfg.title), "off": svc}, 403)
            return await self.to_ui(req, reader, w, sess["u"])
        if p.startswith("/hook/"):
            return self.send(w, req, 404, ("Webhooks live under /u/%s/hook/..." % sess["u"]).encode(), "text/plain")
        if req.method not in ("GET", "HEAD"):
            return self.send(w, req, 405, b"", "text/plain", [("Connection", "close")])
        if p == "/" and "t=" in req.query:
            return self.redirect(w, req, "/")
        if p in ("/", "/index.html"):
            asyncio.ensure_future(self._warm(sess["u"]))     # start the person's server while the browser loads the page
        return self.serve_file(req, w, STATIC, "index.html" if p in ("/", "") else p.lstrip("/"))

    async def _warm(self, name):
        try:
            await self.s.ensure_ui(name)
        except Exception as e:
            self.s.spawn_of(name).error = str(e)

    def _jtoken(self, req):
        a = req.h.get("authorization", "")
        if a.lower().startswith("token "):
            return a[6:].strip()
        q = urllib.parse.parse_qs(req.query).get("token")
        return q[0] if q else ""

    def login_redirect(self, req, w):
        if req.method in ("GET", "HEAD") and "text/html" in req.h.get("accept", "text/html"):
            nxt = req.target if req.target.startswith("/") and not req.target.startswith("//") else "/"
            return self.redirect(w, req, "/hub/login?next=" + urllib.parse.quote(nxt, safe=""))
        return self.send(w, req, 401, b"sign in first", "text/plain")

    # ---- static files (the same for everyone: never touches a person's server)
    def serve_file(self, req, w, root, rel, public=False):
        if req.method not in ("GET", "HEAD"):
            return self.send(w, req, 405, b"", "text/plain")
        rel = urllib.parse.unquote(rel)
        if not asset_ok(rel, public=public):                   # web assets only: never the service's code, notes or dotfiles
            return self.send(w, req, 404, b"not found", "text/plain", csp=None)
        p = _resolve(root, rel)
        try:
            st = os.stat(p) if p else None
        except OSError:
            st = None
        if st is None or not stat.S_ISREG(st.st_mode):
            return self.send(w, req, 404, b"not found", "text/plain", csp=None)
        ext = os.path.splitext(p)[1].lower()
        ctype = STATIC_TYPES.get(ext) or mimetypes.guess_type(p)[0] or "application/octet-stream"
        gz = ext in GZIP_EXT and "gzip" in req.h.get("accept-encoding", "") and st.st_size > 1024
        index = not public and p == _resolve(STATIC, "index.html")
        tag = '"%x-%x%s%s"' % (st.st_mtime_ns, st.st_size, "-g" if gz else "", "-s" if index else "")
        cc = "no-cache" if index or root != STATIC else cache_control(req.query, st)   # NAME?v=VERSION (from index.html): a year
        csp, page = CSP, None
        if index:                                              # versioned asset URLs + import map: the ETag follows the assets too
            with open(p, "rb") as f:
                page = f.read()
            page = page.replace(b"<title>AI Suite</title>", b"<title>" + html.escape(self.cfg.title).encode() + b"</title>")   # the suite's account menu
            page = page.replace(b"</body>", b'<script src="hub/static/bar.js" defer></script>\n</body>')            # (sign out, control panel, Jupyter)
            page, csp = index_page(page, STATIC, CSP)
            tag = '"s%08x%s"' % (zlib.crc32(page), "-g" if gz else "")
        head = [("ETag", tag), ("Vary", "Accept-Encoding"), ("Cache-Control", cc), ("Cross-Origin-Resource-Policy", "same-origin")]
        if req.h.get("if-none-match") == tag:
            return self.send(w, req, 304, b"", ctype, head, csp=csp)
        key = (p, tag)
        data = self.s.static.get(key)
        if data is None:
            if page is not None:
                data = page
            else:
                with open(p, "rb") as f:
                    data = f.read()
            if gz:
                data = gzip.compress(data, 6, mtime=0)
            if len(self.s.static) > 256:
                self.s.static.clear()
            self.s.static[key] = data
        if gz:
            head.append(("Content-Encoding", "gzip"))
        return self.send(w, req, 200, data, ctype, head, csp=csp)

    # ---- proxying
    async def to_ui(self, req, reader, w, name):
        try:
            s = await self.s.ensure_ui(name)
        except OverflowError as e:
            return self.json(w, req, {"error": str(e)}, 503)
        except Exception as e:
            log("could not start %s: %s" % (name, e))
            return self.json(w, req, {"error": "Your server could not start: %s" % e}, 503)
        s.last = time.time()
        s.conns += 1
        try:
            return await self.forward(req, reader, w, s.port, cookie=s.token)
        finally:
            s.conns -= 1
            s.last = time.time()

    # ---- shared data: a person's own server asks for its shared connections (loopback door, data token)
    async def data_door(self, req, reader, w, name):
        eff = self.s.eff(name)
        if not eff["signin"]:
            return self.json(w, req, {"ok": False, "error": "no access"}, 403)
        if req.path == "/data/connections":
            return self.json(w, req, {"connections": self.s.data.visible(eff)})
        if req.method != "POST":
            return self.json(w, req, {"error": "POST"}, 405)
        body = await self.read_body(req, reader, w, 8 * 1048576)
        if body is None:
            return False
        try:
            d = json.loads(body or b"{}")
        except ValueError:
            return self.json(w, req, {"ok": False, "error": "bad request"}, 400)
        rid = str(d.get("rid") or "")[:60]
        if req.path == "/data/cancel":
            return self.json(w, req, {"ok": self.s.data.cancel(name + ":" + rid) if rid else False})
        if req.path != "/data/call" or not isinstance(d.get("req"), dict):
            return self.json(w, req, {"error": "not found"}, 404)
        try:
            timeout = max(5, min(int(d.get("timeout") or 120), 600))
        except (TypeError, ValueError):
            timeout = 120
        who = {"user": name, "groups": self.s.people.get(name).get("g", [])}
        r = await self.s.data.call(who, eff, str(d.get("id") or ""), d["req"], timeout, name + ":" + rid if rid else None)
        return self.json(w, req, r)

    async def to_jupyter(self, req, reader, w, name):
        try:
            s = await self.s.ensure_jupyter(name)
        except LookupError as e:
            return self.send(w, req, 404, html_page(self.cfg.title, "Jupyter is not available",
                                                    "<p>%s. The admin can install it for everyone with <code>pip install jupyterlab</code> "
                                                    "in the suite's Python (or set SUITE_JUPYTER).</p><p><a href='/hub/home'>Back</a></p>" % html.escape(str(e))))
        except Exception as e:
            log("jupyter for %s: %s" % (name, e))
            return self.send(w, req, 503, ("Jupyter could not start: %s" % e).encode(), "text/plain")
        s.jlast = time.time()
        s.jconns += 1
        try:
            return await self.forward(req, reader, w, s.jport, auth=s.jtoken)
        finally:
            s.jconns -= 1
            s.jlast = time.time()

    async def forward(self, req, cr, cw, port, cookie=None, auth=None, target=None):
        """Stream one request to 127.0.0.1:PORT and its answer back (bodies by length / chunked / until close; WebSocket upgrades as a pipe)."""
        try:
            br, bw = await asyncio.open_connection("127.0.0.1", port, limit=LIMIT)
        except OSError:
            return self.json(cw, req, {"error": "your server is restarting: try again in a moment"}, 502)
        try:
            return await self._forward(req, cr, cw, br, bw, port, cookie, auth, target)
        finally:
            try:
                bw.close()
            except Exception:
                pass

    async def _forward(self, req, cr, cw, br, bw, port, cookie, auth, target):
        upgrade = req.h.get("upgrade", "").lower() == "websocket" and "upgrade" in req.h.get("connection", "").lower()
        hs = []
        for k, v in req.headers:
            lk = k.lower()
            if lk in HOP or lk in ("host", "origin", "cookie", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip") or \
                    (auth and lk == "authorization"):
                continue
            hs.append((k, v))
        hs.append(("Host", "127.0.0.1:%d" % port))
        if "origin" in req.h:
            hs.append(("Origin", "http://127.0.0.1:%d" % port))
        jar = [(k, v) for k, v in _cookies(req.h.get("cookie", "")) if k not in (COOKIE, "aihub_ui")]
        if cookie:
            jar.append(("aihub_ui", cookie))
        if jar:
            hs.append(("Cookie", "; ".join("%s=%s" % kv for kv in jar)))
        if auth:
            hs.append(("Authorization", "token " + auth))
        hs += [("X-Forwarded-For", req.ip), ("X-Forwarded-Proto", self.scheme(req)), ("X-Forwarded-Host", req.h.get("host", ""))]
        hs += [("Connection", "Upgrade"), ("Upgrade", "websocket")] if upgrade else [("Connection", "close")]
        first = "%s %s HTTP/1.1\r\n" % (req.method, target or req.target)
        bw.write((first + "".join("%s: %s\r\n" % kv for kv in hs) + "\r\n").encode("latin-1"))
        if req.h.get("expect", "").lower() == "100-continue":
            cw.write(b"HTTP/1.1 100 Continue\r\n\r\n")
        try:
            if req.h.get("transfer-encoding", "").lower() == "chunked":
                await copy_chunked(cr, bw)
            elif int(req.h.get("content-length") or 0):
                await copy_n(cr, bw, int(req.h["content-length"]))
            await bw.drain()
        except (ConnectionError, OSError):
            pass                                                # the server refused early: still pass its answer on
        try:
            raw = await br.readuntil(b"\r\n\r\n")
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, OSError):
            self.json(cw, req, {"error": "your server closed the connection (it may be restarting)"}, 502)
            return False
        lines = raw[:-4].decode("latin-1").split("\r\n")
        try:
            code = int(lines[0].split(" ", 2)[1])
        except (IndexError, ValueError):
            self.json(cw, req, {"error": "bad answer from your server"}, 502)
            return False
        if code == 101 and upgrade:
            cw.write(raw)
            await cw.drain()
            await pipe_both(cr, cw, br, bw)
            return False
        out, length, chunked, local = [], None, False, "http://127.0.0.1:%d" % port
        for ln in lines[1:]:
            k, _, v = ln.partition(":")
            lk, v = k.strip().lower(), v.strip()
            if lk in HOP:
                continue
            if lk == "content-length":
                length = int(v) if v.isdigit() else None
            elif lk == "transfer-encoding":
                chunked = "chunked" in v.lower()
            elif lk == "location" and v.startswith(local):
                v = v[len(local):] or "/"
            elif lk == "set-cookie" and v.lower().startswith("aihub_ui="):
                continue
            out.append((k.strip(), v))
        nobody = req.method == "HEAD" or code in (204, 304) or 100 <= code < 200
        keep = nobody or chunked or length is not None
        out.append(("Connection", "keep-alive" if keep else "close"))
        cw.write(("\r\n".join([lines[0]] + ["%s: %s" % kv for kv in out]) + "\r\n\r\n").encode("latin-1"))     # the server's own status line
        if nobody:
            return True
        try:
            if chunked:
                await copy_chunked(br, cw)
            elif length is not None:
                await copy_n(br, cw, length)
            else:
                await copy_eof(br, cw)
        except (ConnectionError, OSError):
            return False
        return keep

    # ---- webhooks: /u/<name>/hook/<work>/<node>/<token>
    async def hook(self, req, reader, w):
        parts = req.path.split("/", 3)                          # '', 'u', name, rest
        if len(parts) < 4 or not NAME.match(parts[2]) or not parts[3].startswith("hook/") or req.method != "POST":
            return self.send(w, req, 404, b"not found", "text/plain")
        name = parts[2]
        if not self.s.spawns.get(name) and not os.path.isdir(os.path.join(self.cfg.root, name)) and not self.s.root_ok:
            return self.send(w, req, 404, b"not found", "text/plain")
        try:
            s = await self.s.ensure_ui(name)
        except Exception as e:
            return self.json(w, req, {"error": str(e)}, 503)
        s.last = time.time()
        q = ("?" + req.query) if req.query else ""
        s.conns += 1
        try:
            return await self.forward(req, reader, w, s.port, target="/" + parts[3] + q)
        finally:
            s.conns -= 1

    # ---- the suite's own pages
    async def hub_page(self, req, reader, w):
        p, title = req.path, self.cfg.title
        raw, sess = self.session(req)
        if p == "/hub/login":
            nxt = urllib.parse.parse_qs(req.query).get("next", ["/"])[0]
            nxt = nxt if nxt.startswith("/") and not nxt.startswith("//") and not nxt.startswith("/hub/log") else "/"
            if req.method == "GET":
                if sess:
                    return self.redirect(w, req, nxt)
                return self.send(w, req, 200, login_page(title, self.cfg.hub, nxt, ""))
            if req.method != "POST":
                return self.send(w, req, 405, b"")
            body = await self.read_body(req, reader, w)
            if body is None:
                return False
            if not self.origin_ok(req):
                return self.send(w, req, 403, b"cross-site sign-in refused", "text/plain")
            f = {k: v[0] for k, v in urllib.parse.parse_qs(body.decode("utf-8", "replace")).items()}
            user, pw = f.get("username", "").strip()[:200], f.get("password", "")[:1000]
            if not user or not pw:
                return self.send(w, req, 400, login_page(title, self.cfg.hub, nxt, "Give your user name and password."))
            new, err = await self.s.login(req.ip, user, pw)
            if not new:
                return self.send(w, req, 401, login_page(title, self.cfg.hub, nxt, err, user))
            sess = self.s.sessions.get(new)
            log("signed in", sess["u"], "from", req.ip)
            asyncio.ensure_future(self._warm(sess["u"]))
            return self.redirect(w, req, nxt, [self.set_cookie(req, new, int(self.cfg.session_days * 86400))])
        if not sess:
            if p.startswith("/hub/api/"):
                return self.json(w, req, {"error": "not signed in", "login": "/hub/login"}, 401)
            return self.login_redirect(req, w)
        if p == "/hub/api/me":
            s = self.s.spawns.get(sess["u"])
            e = self.s.eff_of(sess)
            return self.json(w, req, {"user": sess["u"], "display": sess.get("d") or sess["u"], "admin": bool(sess.get("a")), "title": title,
                                      "jupyter": bool(self.s.jupyter) and "notebooks" in e["services"], "lab": bool(self.s.jupyter and self.s.jupyter["lab"]),
                                      "running": bool(s and s.alive()), "profile": e["title"], "off": e["off_nav"], "services_off": e["off"]})
        if p.startswith("/hub/admin") and not sess.get("a"):
            return self.send(w, req, 403, html_page(title, "Admins only", "<p><a href='/hub/home'>Back</a></p>"))
        if req.method == "POST":
            big = p.startswith("/hub/admin/") and req.h.get("content-type", "").lower().startswith("multipart/form-data")
            body = await self.read_body(req, reader, w, 32 * 1048576 if big else 256 * 1024 if p.startswith("/hub/admin/") else 64 * 1024)
            if body is None:
                return False
            if not self.origin_ok(req):
                return self.send(w, req, 403, b"cross-site request refused", "text/plain")
            if p in ("/hub/admin/access", "/hub/admin/data"):
                form, files = _form(req, body)
                return await self.admin_post(req, w, sess, p, form, files)
            f = {k: v[0] for k, v in urllib.parse.parse_qs(body.decode("utf-8", "replace")).items()}
            if p == "/hub/logout":
                self.s.sessions.drop(raw)
                return self.redirect(w, req, "/hub/login", [self.set_cookie(req, "", 0)])
            if p == "/hub/action":
                who = f.get("user", sess["u"]).strip().lower()
                if who != sess["u"] and not sess.get("a"):
                    return self.send(w, req, 403, b"admins only", "text/plain")
                act = f.get("action", "")
                if act in ("stop", "restart"):
                    await self.s.stop(who)
                    if act == "restart":
                        asyncio.ensure_future(self._warm(who))
                elif act == "jstop":
                    await self.s.stop(who, jupyter_only=True)
                elif act == "signout" and sess.get("a"):
                    self.s.sessions.drop_user(who)
                    await self.s.stop(who)
                elif act == "cull" and sess.get("a"):
                    await self.s.cull()
                back = f.get("back", "/hub/home")
                return self.redirect(w, req, back if back in ("/hub/home", "/hub/admin") else "/hub/home")
            return self.send(w, req, 404, b"not found", "text/plain")
        if p in ("/hub", "/hub/", "/hub/home"):
            return self.send(w, req, 200, home_page(self, sess))
        if p == "/hub/admin":
            rss = await asyncio.get_running_loop().run_in_executor(None, self._rss)
            return self.send(w, req, 200, admin_page(self, sess, rss))
        q = {k: v[0] for k, v in urllib.parse.parse_qs(req.query).items()}
        if p == "/hub/admin/access":
            return self.send(w, req, 200, access_page(self, q))
        if p == "/hub/admin/access/export":
            return self.send(w, req, 200, json.dumps(self.s.policy.d, indent=1).encode("utf-8"), "application/json", [
                ("Content-Disposition", 'attachment; filename="aisuite-policy.json"')], csp=None)
        if p == "/hub/admin/data":
            return self.send(w, req, 200, data_page(self, q))
        if p == "/hub/admin/data/export":
            c = self.s.data.conn(q.get("id", ""))
            if not c:
                return self.redirect(w, req, "/hub/admin/data?" + urllib.parse.urlencode({"msg": "That connection no longer exists.", "err": "1"}))
            try:
                text, cut = await asyncio.get_running_loop().run_in_executor(None, self.s.data.export_csv, c["id"], q.get("catalog", ""), q.get("schema", ""))
            except ValueError as e:
                return self.redirect(w, req, "/hub/admin/data?" + urllib.parse.urlencode({"id": c["id"], "msg": "Export failed: %s" % e, "err": "1"}))
            fn = re.sub(r"[^A-Za-z0-9._-]+", "-", c["name"]).strip("-") or "connection"
            hs = [("Content-Disposition", 'attachment; filename="%s-catalog%s.csv"' % (fn, "-partial" if cut else ""))]
            return self.send(w, req, 200, text.encode("utf-8-sig"), "text/csv; charset=utf-8", hs, csp=None)
        return self.send(w, req, 404, html_page(title, "Not found", "<p><a href='/hub/home'>Control panel</a></p>"))

    # ---- admin forms (access policy, shared data): every change answers with a redirect back and a message
    async def admin_post(self, req, w, sess, path, form, files):
        g = lambda k, d="": (form.get(k) or [d])[0]
        op, by, loop = g("op"), sess["u"], asyncio.get_running_loop()

        def back(msg, err=False, anchor="", **extra):
            qs = {k: v for k, v in extra.items() if v}
            qs["msg"] = msg
            if err:
                qs["err"] = "1"
            return self.redirect(w, req, path + "?" + urllib.parse.urlencode(qs) + ("#" + urllib.parse.quote(anchor[1:]) if anchor else ""))
        try:
            if path == "/hub/admin/access":
                d, snap = self.s.policy.copy(), self.s.snapshot()
                name = g("name").strip()
                if op == "profile_new":
                    if name in d["profiles"]:
                        raise ValueError("There is a profile %s already." % name)
                    base = d["profiles"].get(g("copy")) or {"signin": True, "services": list(access.KEYS), "data": {}}
                    d["profiles"][name] = dict(json.loads(json.dumps(base)), title=g("title") or name)
                elif op == "profile_save":
                    if name not in d["profiles"]:
                        raise ValueError("That profile no longer exists.")
                    d["profiles"][name] = {"title": g("title") or name, "signin": bool(g("signin")), "services": form.get("svc") or [],
                                           "data": {k[5:]: v[0] for k, v in form.items() if k.startswith("data:") and v and v[0]}}
                elif op == "profile_delete":
                    if name == d["default"] or any(r["profile"] == name for r in d["rules"]):
                        raise ValueError("%s is the default or used by a rule: change those first." % name)
                    d["profiles"].pop(name, None)
                elif op == "rule_add":
                    pos = len(d["rules"]) if g("pos") != "top" else 0
                    d["rules"].insert(pos, {"kind": g("kind"), "name": g("who").strip(), "profile": g("profile")})
                elif op in ("rule_move", "rule_delete"):
                    i = int(g("idx", "-1"))
                    if not 0 <= i < len(d["rules"]):
                        raise ValueError("That rule no longer exists.")
                    if op == "rule_delete":
                        d["rules"].pop(i)
                    else:
                        j = i - 1 if g("dir") == "up" else i + 1
                        if 0 <= j < len(d["rules"]):
                            d["rules"][i], d["rules"][j] = d["rules"][j], d["rules"][i]
                elif op == "default":
                    d["default"] = g("profile")
                elif op == "policy_import":
                    f = files.get("file")
                    if not f or not f[1].strip():
                        raise ValueError("Pick a policy file (exported from this page).")
                    try:
                        d = json.loads(f[1].decode("utf-8-sig"))
                    except ValueError as e:
                        raise ValueError("That file is not JSON: %s" % e)
                else:
                    raise ValueError("Unknown action.")
                self.s.policy.save(d, by)
                await self.s.apply_policy(snap)
                log("policy: %s by %s (version %d)" % (op, by, self.s.policy.v))
                return back("Saved: it applies to everybody now.", anchor={"profile_save": "#p-" + name, "profile_new": "#p-" + name}.get(op, "#rules"))
            # shared data
            dh, cid = self.s.data, g("cid")
            if op == "conn_save":
                c = dh.save_conn({k: v[0] for k, v in form.items()}, by)
                return back("Saved %s." % c["name"], id=c["id"])
            if op == "conn_delete":
                c = dh.conn(cid)
                dh.delete_conn(cid)
                return back("Deleted %s. Profiles that named it keep the entry (harmless)." % (c or {}).get("name", "it"))
            c = dh.conn(cid)
            if op in ("test", "layer_save", "layer_new", "layer_delete", "rule_add", "rule_delete", "import_csv") and not c:
                raise ValueError("That connection no longer exists.")
            if op == "test":
                r = await loop.run_in_executor(None, dh.run, c, {"action": "test"}, 40)
                if not r.get("ok"):
                    raise ValueError("%s: %s%s" % (c["name"], r.get("error") or "failed", (" (install in %s: %s)" % (c.get("python") or sys.executable, r["command"])) if r.get("command") else ""))
                second = ("second check: sqlglot %s" % r["sqlglot"]) if r.get("sqlglot") else \
                    "no second check: install sqlglot into %s for one" % (c.get("python") or sys.executable)
                return back("%s answers: %s %s (%s ms); %s." % (c["name"], r.get("dialect", ""), (r.get("server") or "")[:80], r.get("ms"), second), id=cid)
            lname = g("layer").strip()
            if op == "layer_new":
                base = (c.get("layers") or {}).get(g("copy")) or {"default": g("default", "deny"), "rules": []}
                if lname in c.get("layers", {}):
                    raise ValueError("%s has a layer %s already." % (c["name"], lname))
                dh.save_layer(cid, lname, dict(base, default=g("default") or base.get("default", "deny")), by)
                return back("Created layer %s. Give it to people in Access (a profile's shared data)." % lname, id=cid, anchor="#l-" + lname)
            if op == "layer_save":
                cur = (c.get("layers") or {}).get(lname)
                if cur is None:
                    raise ValueError("That layer no longer exists.")
                new = g("new_name").strip() or lname
                dh.save_layer(cid, new, dict(cur, default=g("default", cur.get("default", "deny"))), by, rename=lname)
                if new != lname:
                    pol = self.s.policy.copy()
                    for pr in pol["profiles"].values():
                        for k, v in list(pr["data"].items()):
                            if k in (cid, "*") and v == lname:
                                pr["data"][k] = new
                    self.s.policy.save(pol, by)
                return back("Saved layer %s." % new, id=cid, anchor="#l-" + new)
            if op == "layer_delete":
                dh.delete_layer(cid, lname, by)
                return back("Deleted layer %s: people it was given to have no access to %s now." % (lname, c["name"]), id=cid, anchor="#layers")
            if op == "rule_add":
                cur = (c.get("layers") or {}).get(lname)
                if cur is None:
                    raise ValueError("That layer no longer exists.")
                rule = {k: g(k) for k in ("catalog", "schema", "table", "column", "access", "mask", "where")}
                dh.save_layer(cid, lname, dict(cur, rules=list(cur.get("rules") or []) + [rule]), by)
                return back("Added the rule to %s." % lname, id=cid, anchor="#l-" + lname)
            if op == "rule_delete":
                cur = (c.get("layers") or {}).get(lname) or {}
                rules = list(cur.get("rules") or [])
                i = int(g("idx", "-1"))
                if 0 <= i < len(rules):
                    rules.pop(i)
                dh.save_layer(cid, lname, dict(cur, rules=rules), by)
                return back("Removed the rule.", id=cid, anchor="#l-" + lname)
            if op == "import_csv":
                f = files.get("file")
                if not f or not f[1].strip():
                    raise ValueError("Pick a catalog sheet (CSV) to import.")
                names = dh.import_csv(cid, f[1].decode("utf-8-sig", "replace"), by)
                log("shared data: %s imported a catalog sheet for %s (layers %s)" % (by, c["name"], ", ".join(names)))
                return back("Imported: layers %s of %s are set from the sheet, for everybody now." % (", ".join(names), c["name"]), id=cid, anchor="#layers")
            if op == "cache_clear":
                dh.results.clear()
                dh.meta.clear()
                return back("Emptied the shared caches.", anchor="#cache")
            if op == "check":
                person = g("person").strip().lower()
                if not NAME.match(person):
                    raise ValueError("Give the user name to check as.")
                e = self.s.eff(person)
                who = {"user": person, "groups": self.s.people.get(person).get("g", [])}
                r = await dh.call(who, e, cid, {"action": "query", "sql": g("sql"), "limit": 20}, 120, show_sql=True)
                return self.send(w, req, 200, data_page(self, {"id": cid}, {"person": person, "eff": e, "sql": g("sql"), "cid": cid, "r": r}))
            raise ValueError("Unknown action.")
        except ValueError as e:
            return back(str(e), True, id=cid if path == "/hub/admin/data" else "")

    def _rss(self):
        """pid -> bytes: PSS on Linux (shared preloaded code counted once, split between its users), else RSS."""
        procs = [p for s in self.s.spawns.values() for p in (s.proc, s.jproc, s.wproc) if p is not None and p.poll() is None]
        z = self.s.zygote
        if z is not None and z.proc is not None and z.proc.poll() is None:
            procs.append(z.proc)
        pids = [str(p.pid) for p in procs]
        if not pids or os.name == "nt":
            return {}
        if os.path.exists("/proc/self/smaps_rollup"):
            res = {}
            for pid in pids:
                try:
                    with open("/proc/%s/smaps_rollup" % pid, encoding="ascii", errors="replace") as f:
                        for ln in f:
                            if ln.startswith("Pss:"):
                                res[int(pid)] = int(ln.split()[1]) * 1024
                                break
                except (OSError, ValueError):
                    pass
            return res
        try:
            out = subprocess.run(["ps", "-o", "pid=,rss=", "-p", ",".join(pids)], capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            return {}
        res = {}
        for ln in out.splitlines():
            a = ln.split()
            if len(a) == 2 and a[0].isdigit() and a[1].isdigit():
                res[int(a[0])] = int(a[1]) * 1024
        return res


# ---------------------------------------------------------------- pages (no script: plain forms, so the CSP stays 'none')

STYLE = """
:root{--bg:#faf9f5;--card:#fff;--ink:#141413;--mute:#73726c;--line:#e6e3da;--acc:#ff6a3d;--accink:#fff;--bad:#b42318;--good:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#1f1e1d;--card:#262624;--ink:#ecebe6;--mute:#a3a199;--line:#3a3936;--acc:#ff7a52;--accink:#1f1e1d;--bad:#ff8a80;--good:#7ee2a8}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:980px;margin:0 auto;padding:40px 16px}h1{font:600 26px/1.2 ui-serif,Georgia,serif;margin:0 0 6px}h2{font-size:16px;margin:28px 0 10px}
.mute{color:var(--mute)}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px;margin:14px 0}
.login{max-width:380px;margin:12vh auto}label{display:block;font-size:13px;color:var(--mute);margin:12px 0 4px}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink);font:inherit}
button,.btn{display:inline-block;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;padding:8px 14px;font:inherit;cursor:pointer;text-decoration:none}
button.pri,.btn.pri{background:var(--acc);border-color:var(--acc);color:var(--accink);font-weight:600}.wide{width:100%;margin-top:18px;padding:11px}
.err{color:var(--bad);margin-top:12px}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}form.i{display:inline}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--mute);font-weight:500}.scroll{overflow-x:auto}.on{color:var(--good)}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:var(--mute)}
.dot.on{background:var(--good)}code{font:13px ui-monospace,Menlo,monospace}.stats{display:flex;gap:28px;flex-wrap:wrap}.stats b{display:block;font-size:22px}
input[type=checkbox]{width:auto;margin:0 6px 0 0}select,textarea{padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink);font:inherit;max-width:100%}
textarea{width:100%;min-height:110px;font:13px/1.5 ui-monospace,Menlo,monospace}.ck{display:inline-flex;align-items:center;margin:4px 0;font-size:14px;color:var(--ink)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:4px 18px;margin:8px 0}.grid label{margin:0}
nav.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 18px}nav.tabs a{padding:6px 14px;border-radius:999px;border:1px solid var(--line);color:var(--ink);text-decoration:none}
nav.tabs a.on{background:var(--ink);color:var(--bg);border-color:var(--ink)}nav.tabs .right{margin-left:auto}
.card.err{border-color:var(--bad);color:var(--bad)}.card.ok{border-color:var(--good)}h3{font-size:15px;margin:22px 0 6px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px;font:12.5px/1.5 ui-monospace,Menlo,monospace}
.inl{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin:8px 0}.inl label{margin:0;flex:1 1 120px}.inl label.n{flex:0 0 auto}.inl input,.inl select{width:100%}
td.wrap{white-space:normal;min-width:180px}.tag{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--line);font-size:12px;margin:1px 2px}
.tag.deny{color:var(--bad);border-color:var(--bad)}.tag.mask{color:var(--acc);border-color:var(--acc)}.tag.allow{color:var(--good);border-color:var(--good)}
"""


def html_page(title, h1, inner):
    return ("<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>%s</title>"
            "<style>%s</style><body><main><h1>%s</h1>%s</main></body></html>" % (html.escape(title), STYLE, html.escape(h1), inner)).encode("utf-8")


def login_page(title, hub, nxt, err, user=""):
    host = urllib.parse.urlsplit(hub).netloc or hub
    inner = ("<div class='card login' style='margin:0'><p class=mute>Sign in with your AI Hub account (<code>%s</code>).</p>"
             "<form method=post action='/hub/login?next=%s'><label for=u>User name or email</label><input id=u name=username autocomplete=username value='%s' required autofocus>"
             "<label for=p>Password</label><input id=p name=password type=password autocomplete=current-password required>"
             "<button class='pri wide'>Sign in</button>%s</form></div>") % (
        html.escape(host), urllib.parse.quote(nxt, safe=""), html.escape(user, quote=True), "<p class=err role=alert>%s</p>" % html.escape(err) if err else "")
    return ("<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Sign in · %s</title>"
            "<style>%s</style><body><main class=login><h1>%s</h1>%s</main></body></html>" % (html.escape(title), STYLE, html.escape(title), inner)).encode("utf-8")


def _ago(t):
    if not t:
        return "—"
    d = max(0, int(time.time() - t))
    return "%ds ago" % d if d < 60 else "%dm ago" % (d // 60) if d < 3600 else "%dh ago" % (d // 3600) if d < 86400 else "%dd ago" % (d // 86400)


def _btn(action, label, user="", back="/hub/home", cls=""):
    return ("<form class=i method=post action='/hub/action'><input type=hidden name=action value='%s'><input type=hidden name=user value='%s'>"
            "<input type=hidden name=back value='%s'><button class='%s'>%s</button></form>") % (action, html.escape(user, quote=True), back, cls, html.escape(label))


def home_page(app, sess):
    s, j = app.s.spawns.get(sess["u"]), app.s.jupyter
    running = bool(s and s.alive())
    jrun = bool(s and s.jalive())
    idle = ("stops after %s without use" % _mins(app.cfg.idle)) if app.cfg.idle else "keeps running"
    inner = "<p class=mute>Signed in as <b>%s</b>%s.</p>" % (html.escape(sess.get("d") or sess["u"]), " (admin)" if sess.get("a") else "")
    inner += ("<div class=card><div class=row><div style='flex:1;min-width:220px'><b><span class='dot%s'></span>Your workspace</b>"
              "<div class=mute>%s · started %s · your files live in your own home folder · it %s</div></div>"
              "<a class='btn pri' href='/'>Open</a>%s%s</div></div>") % (
        " on" if running else "", "running" if running else "stopped (starts when you open it)", _ago(s.started if running else 0), idle,
        _btn("restart", "Restart"), _btn("stop", "Stop") if running else "")
    e = app.s.eff_of(sess)
    shared = app.s.data.visible(e)
    inner += ("<div class=card><b>Your access</b><div class=mute>Profile %s · %s%s</div></div>" % (
        html.escape(e["title"]), html.escape(", ".join(access.TITLE[k] for k in access.KEYS if k in e["services"]) or "no services"),
        (" · shared data: " + html.escape(", ".join("%s (%s)" % (c["name"], c["layer"]) for c in shared))) if shared else ""))
    if s and app.cfg.works and _works_state(app, s) != "—":
        inner += ("<div class=card><b>Scheduled works</b><div class=mute>%s · they run on schedule also while your workspace is stopped</div></div>"
                  % html.escape(_works_state(app, s)))
    if j and "notebooks" in e["services"]:
        inner += ("<div class=card><div class=row><div style='flex:1;min-width:220px'><b><span class='dot%s'></span>Jupyter%s</b>"
                  "<div class=mute>%s · Jupyter Server %s · also listed as “My Jupyter” in Notebooks</div></div>"
                  "<a class='btn pri' href='/jupyter/%s'>Open</a>%s</div></div>") % (
            " on" if jrun else "", "Lab" if j["lab"] else "", "running" if jrun else "starts when you open it", html.escape(j["version"]),
            "lab" if j["lab"] else "api/status", _btn("jstop", "Stop") if jrun else "")
    inner += "<div class=row style='margin-top:18px'>%s<form class=i method=post action='/hub/logout'><button>Sign out</button></form></div>" % (
        "<a class=btn href='/hub/admin'>Admin</a>" if sess.get("a") else "")
    return html_page(app.cfg.title, app.cfg.title, inner)


def _until(t):
    d = int(t - time.time())
    if d <= 0:
        return "now"
    return "in %ds" % d if d < 60 else "in %dm" % (d // 60) if d < 3600 else "in %dh" % (d // 3600) if d < 86400 else "in %dd" % (d // 86400)


def _works_state(app, x):
    """What the works pool does for X, for the admin table and the control panel."""
    if x.walive():
        return "running due works" if x.wkind == "tick" else "trigger listener"
    d = (app.s.sched.get(x.name) or (0, {}))[1]
    if d.get("triggers"):
        return "trigger listener (with the server)" if x.alive() else "trigger listener starting"
    due = d.get("due")
    return ("next %s" % _until(due)) if isinstance(due, (int, float)) else "—"


def _mins(sec):
    return ("%g min" % round(sec / 60.0, 1)) if sec else "off"


def _mb(n):
    return "%.0f MB" % (n / 1048576.0) if n else "—"


def admin_page(app, sess, rss):
    sp = sorted(app.s.spawns.values(), key=lambda x: (not x.alive(), -x.last))
    live = [x for x in sp if x.alive()]
    jl = [x for x in sp if x.jalive()]
    total = sum(rss.get(p.pid, 0) for x in sp for p in (x.proc, x.jproc, x.wproc) if p is not None and p.poll() is None)
    z = app.s.zygote
    zpid = z.proc.pid if z is not None and z.alive() else 0
    total += rss.get(zpid, 0)
    pool = [x for x in sp if x.walive()]
    people = len({v.get("u") for v in app.s.sessions.d.values()})
    inner = _tabs("/hub/admin") + "<p class=mute>Hub <code>%s</code> · homes in <code>%s</code>%s</p>" % (
        html.escape(app.cfg.hub), html.escape(app.cfg.root), " (or OS accounts)" if app.s.root_ok and app.cfg.system != "off" else "")
    inner += ("<div class='card stats'><div><b>%d</b><span class=mute>signed-in people</span></div><div><b>%d / %d</b><span class=mute>servers running</span></div>"
              "<div><b>%d</b><span class=mute>Jupyter running</span></div><div><b>%s</b><span class=mute>memory</span></div>"
              "<div><b>%s</b><span class=mute>idle stop</span></div><div><b>%d / %d</b><span class=mute>works pool runs</span></div></div>"
              "<p class=mute>%s</p>") % (
        people, len(live), app.cfg.max, len(jl), _mb(total), _mins(app.cfg.idle),
        sum(1 for x in pool if x.wkind == "tick"), app.cfg.work_slots,
        ("Preloaded spawner: pid %d, %s shared by every server." % (zpid, _mb(rss.get(zpid, 0)))) if zpid
        else "Preloaded spawner: %s." % ("off" if z is None else "not running (servers start the plain way)"))
    rows = []
    for x in sp:
        on, jon = x.alive(), x.jalive()
        mem = (rss.get(x.proc.pid, 0) if on else 0) + (rss.get(x.jproc.pid, 0) if jon else 0)
        mem += rss.get(x.wproc.pid, 0) if x.walive() else 0
        rows.append("<tr><td><span class='dot%s'></span>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%d</td><td>%s</td><td>%s</td><td>%s</td><td>%s %s %s</td></tr>" % (
            " on" if on else "", html.escape(x.name), "running" if on else "stopped", _ago(x.started if on else 0), _ago(x.last), x.conns,
            "running" if jon else "—", html.escape(_works_state(app, x)), _mb(mem), _btn("restart", "Restart", x.name, "/hub/admin"), _btn("stop", "Stop", x.name, "/hub/admin") if on or jon else "",
            _btn("signout", "Sign out", x.name, "/hub/admin")))
    inner += ("<div class=card><div class=row style='justify-content:space-between'><b>Servers</b>%s</div><div class=scroll><table><tr><th>Person</th><th>Server</th>"
              "<th>Started</th><th>Last request</th><th>Open</th><th>Jupyter</th><th>Works</th><th>Memory</th><th></th></tr>%s</table></div></div>") % (
        _btn("cull", "Stop idle servers now", "", "/hub/admin"), "".join(rows) or "<tr><td colspan=9 class=mute>Nobody has opened a workspace yet.</td></tr>")
    return html_page(app.cfg.title, "Admin", inner)


# ---------------------------------------------------------------- admin: access policy and shared data (plain forms: no script)

E = html.escape


def _tabs(cur):
    items = [("/hub/admin", "Servers"), ("/hub/admin/access", "Access"), ("/hub/admin/data", "Shared data")]
    return "<nav class=tabs>%s<a class=right href='/hub/home'>Control panel</a></nav>" % "".join(
        "<a href='%s'%s>%s</a>" % (h, " class=on" if h == cur else "", l) for h, l in items)


def _flash(q):
    msg = q.get("msg")
    return "<div class='card %s' role=status>%s</div>" % ("err" if q.get("err") else "ok", E(msg)) if msg else ""


def _opt(v, label, cur):
    return "<option value='%s'%s>%s</option>" % (E(v, quote=True), " selected" if v == cur else "", E(label))


def _hidden(**kw):
    return "".join("<input type=hidden name='%s' value='%s'>" % (E(k), E(str(v), quote=True)) for k, v in kw.items())


def _pbtn(path, label, cls="", **kw):
    return "<form class=i method=post action='%s'>%s<button class='%s'>%s</button></form>" % (path, _hidden(**kw), cls, E(label))


def _layer_opts(c, cur):
    return _opt("", "no access", cur) + _opt(access.FULL, "full (everything)", cur) + "".join(_opt(n, n, cur) for n in sorted(c.get("layers") or {}))


def access_page(app, q):
    s, pol = app.s, app.s.policy.d
    conns, A = s.data.conns(), "/hub/admin/access"
    pnames = list(pol["profiles"])
    groups = s.people.groups()
    people = sorted(set(s.people.d) | set(s.users) | set(s.spawns))
    roles = sorted({str(p.get("r") or "user") for p in s.people.d.values()} | {"user", "admin"})
    out = [_tabs(A), _flash(q)]
    if s.policy.error:
        out.append("<div class='card err'>%s</div>" % E(s.policy.error))
    out.append("<p class=mute>A <b>profile</b> says which services a person gets and how they read each shared connection. A person gets the profile of the "
               "<b>first rule</b> that matches them (their user name, an AI Hub group they are in, or their hub role), else the default. A change applies to "
               "everybody at once. Admins always sign in and keep every service.</p>")
    rows = []
    for i, r in enumerate(pol["rules"]):
        rows.append("<tr><td>%d</td><td><span class=tag>%s</span> <b>%s</b></td><td>%s</td><td>%s %s %s</td></tr>" % (
            i + 1, r["kind"], E(r["name"]), E(r["profile"]), _pbtn(A, "↑", op="rule_move", idx=i, dir="up"), _pbtn(A, "↓", op="rule_move", idx=i, dir="down"),
            _pbtn(A, "Remove", op="rule_delete", idx=i)))
    dl = "<datalist id=who>%s</datalist>" % "".join("<option value='%s'>" % E(x, quote=True) for x in people + list(groups) + roles)
    out.append(("<div class=card id=rules><b>Who gets which profile</b><div class=scroll><table><tr><th>#</th><th>Matches</th><th>Profile</th><th></th></tr>%s"
                "<tr><td>—</td><td class=mute>everybody else</td><td><b>%s</b> (default)</td><td></td></tr></table></div>"
                "<form method=post action='%s' class=inl>%s<label class=n>Kind<select name=kind>%s</select></label><label>User, group or role name"
                "<input name=who list=who required></label><label class=n>Profile<select name=profile>%s</select></label><label class=n>Put it"
                "<select name=pos>%s</select></label><button class=pri>Add rule</button></form>%s"
                "<form method=post action='%s' class=inl>%s<label class=n>Default profile<select name=profile>%s</select></label><button>Set default</button></form></div>") % (
        "".join(rows), E(pol["default"]), A, _hidden(op="rule_add"), "".join(_opt(k, k, "group") for k in access.KINDS),
        "".join(_opt(n, n, "") for n in pnames), _opt("end", "last", "end") + _opt("top", "first", ""), dl, A, _hidden(op="default"),
        "".join(_opt(n, n, pol["default"]) for n in pnames)))
    used = {n: sum(1 for r in pol["rules"] if r["profile"] == n) + (n == pol["default"]) for n in pnames}
    for name, p in pol["profiles"].items():
        svc = "".join("<label class=ck><input type=checkbox name=svc value='%s'%s>%s</label>" % (k, " checked" if k in p["services"] else "", E(access.TITLE[k]))
                      for k in access.KEYS)
        data = "".join("<label>%s<select name='data:%s'>%s</select></label>" % (E(c["name"]), E(c["id"], quote=True), _layer_opts(c, p["data"].get(c["id"], "")))
                       for c in conns)
        anyc = p["data"].get("*", "")
        data += "<label>Any other shared connection<select name='data:*'>%s</select></label>" % (
            _opt("", "no access", anyc) + _opt(access.FULL, "full (everything)", anyc) + "".join(_opt(n, n, anyc) for n in sorted({l for c in conns for l in c.get("layers") or {}})))
        out.append(("<form class=card id='p-%s' method=post action='%s'>%s<div class=row><b style='flex:1'>Profile %s</b><span class=mute>%s</span></div>"
                    "<div class=inl><label>Title<input name=title value='%s'></label><label class='ck n'><input type=checkbox name=signin value=1%s>can sign in</label></div>"
                    "<div class=mute style='margin-top:10px'>Services</div><div class=grid>%s</div>"
                    "<div class=mute style='margin-top:10px'>Shared data (a layer per connection)</div><div class=grid>%s</div>"
                    "<div class=row style='margin-top:12px'><button class=pri name=op value=profile_save>Save</button>%s</div></form>") % (
            E(name, quote=True), A, _hidden(name=name), E(name), "used by %d rule%s" % (used[name], "" if used[name] == 1 else "s") if used[name] else "not used",
            E(p["title"], quote=True), " checked" if p["signin"] else "", svc, data or "<span class=mute>No shared connections yet (Shared data tab).</span>",
            "" if used[name] else "<button name=op value=profile_delete>Delete</button>"))
    out.append(("<form class=card method=post action='%s'>%s<b>New profile</b><div class=inl><label>Name<input name=name required pattern='[A-Za-z0-9][A-Za-z0-9_.\\-]{0,40}'></label>"
                "<label>Title<input name=title></label><label class=n>Start from<select name=copy>%s</select></label><button>Create</button></div></form>") % (
        A, _hidden(op="profile_new"), _opt("", "everything on", "") + "".join(_opt(n, n, "") for n in pnames)))
    gsel, find = q.get("group", ""), q.get("find", "").strip().lower()
    prow, shown = [], 0
    for n in people:
        rec = s.people.get(n)
        if (gsel and gsel not in rec.get("g", [])) or (find and find not in n and find not in str(rec.get("d", "")).lower()):
            continue
        shown += 1
        if shown > 500:
            break
        e = s.eff(n)
        x = s.spawns.get(n)
        shared = ", ".join("%s: %s" % (c["name"], access.layer_for(e, c["id"])) for c in conns if access.layer_for(e, c["id"]))
        prow.append("<tr><td><span class='dot%s'></span><b>%s</b><div class=mute>%s</div></td><td>%s</td><td class=wrap>%s</td><td><b>%s</b><div class=mute>%s</div></td>"
                    "<td class=wrap>%s</td><td class=wrap>%s</td><td>%s</td></tr>" % (
                        " on" if x and x.alive() else "", E(n), E(str(rec.get("d") or "")), E(str(rec.get("r") or "—")),
                        " ".join("<a class=tag href='?group=%s'>%s</a>" % (urllib.parse.quote(g_), E(g_)) for g_ in rec.get("g") or []) or "—",
                        E(e["profile"]), E(e["why"]) + (" · admin" if e["admin"] else "") + ("" if e["signin"] else " · <b>no sign-in</b>"),
                        E(", ".join(e["services"] and [k for k in access.KEYS if k in e["services"]]) or "none"), E(shared or "—"), _ago(rec.get("at", 0))))
    out.append(("<div class=card id=people><div class=row style='justify-content:space-between'><b>People</b>"
                "<form method=get action='%s' class=inl style='margin:0'><select name=group>%s</select><input name=find placeholder='name' value='%s' style='width:160px'>"
                "<button>Show</button></form></div><div class=scroll><table><tr><th>Person</th><th>Role</th><th>Groups</th><th>Profile</th><th>Services</th>"
                "<th>Shared data</th><th>Last sign-in</th></tr>%s</table></div></div>") % (
        A, _opt("", "all groups", gsel) + "".join(_opt(g_, "%s (%d)" % (g_, len(m)), gsel) for g_, m in groups.items()), E(q.get("find", ""), quote=True),
        "".join(prow) or "<tr><td colspan=7 class=mute>Nobody yet: people appear after their first sign-in.</td></tr>"))
    grow = []
    for g_, members in groups.items():
        r = next((r for r in pol["rules"] if r["kind"] == "group" and r["name"].lower() == g_.lower()), None)
        grow.append("<tr><td><a href='?group=%s#people'>%s</a></td><td>%d</td><td>%s</td></tr>" % (
            urllib.parse.quote(g_), E(g_), len(members), E("%s (rule %d)" % (r["profile"], pol["rules"].index(r) + 1)) if r else "<span class=mute>no group rule</span>"))
    out.append("<div class=card><b>AI Hub groups</b><div class=scroll><table><tr><th>Group</th><th>People here</th><th>Profile</th></tr>%s</table></div></div>" % (
        "".join(grow) or "<tr><td colspan=3 class=mute>No groups seen yet (they come from the hub at sign-in).</td></tr>"))
    out.append(("<div class=card><b>Backup</b><div class=row style='margin-top:8px'><a class=btn href='%s/export'>Download policy (JSON)</a>"
                "<form class=i method=post action='%s' enctype='multipart/form-data'>%s<input type=file name=file accept='.json,application/json' style='width:auto'>"
                "<button>Import policy</button></form></div><p class=mute>Version %d%s.</p></div>") % (
        A, A, _hidden(op="policy_import"), pol["v"], (" · changed by %s %s" % (E(str(pol.get("by"))), _ago(pol.get("at")))) if pol.get("by") else ""))
    return html_page(app.cfg.title, "Access", "".join(out))


def _readers(pol, cid):
    return [n for n, p in pol["profiles"].items() if p["data"].get(cid) or p["data"].get("*")]


def _rule_tag(r):
    acc = r["access"]
    return "<span class='tag %s'>%s</span>" % (acc, E(acc + ("" if acc != "mask" else ": " + r.get("mask", "redact"))))


def data_page(app, q, check=None):
    s, pol, D = app.s, app.s.policy.d, "/hub/admin/data"
    dh = s.data
    conns = dh.conns()
    sel = dh.conn(q.get("id", "")) or (conns[0] if len(conns) == 1 else None)
    edit = dh.conn(q.get("edit", "")) if q.get("edit") else None
    out = [_tabs(D), _flash(q)]
    out.append("<p class=mute>Shared connections live here, with their login. People read them from Data Studio, chats and notebooks through a <b>layer</b>: "
               "which catalogs, schemas, tables and columns they see, masks on columns and row filters. Every statement is checked and rewritten for the layer "
               "before it runs, read-only. Profiles (Access tab) give layers to people. Use a database login that can only read.</p>")
    rows = []
    for c in conns:
        rows.append("<tr><td><a href='?id=%s#layers'><b>%s</b></a><div class=mute>%s</div></td><td>%s</td><td class=wrap>%s</td><td>%s</td><td class=wrap>%s</td>"
                    "<td>%s %s <a class=btn href='%s/export?id=%s'>Export sheet</a> %s</td></tr>" % (
                        E(c["id"]), E(c["name"]), E(c["id"]), E(c["driver"]), E(", ".join(sorted(c.get("layers") or {})) or "none yet"),
                        ("%ss" % c.get("cache_seconds")) if c.get("cache_seconds") else "off", E(", ".join(_readers(pol, c["id"])) or "nobody yet"),
                        "<a class=btn href='?edit=%s#conn'>Edit</a>" % E(c["id"]), _pbtn(D, "Test", op="test", cid=c["id"]), D, E(c["id"]),
                        _pbtn(D, "Delete", op="conn_delete", cid=c["id"])))
    out.append("<div class=card><b>Shared connections</b><div class=scroll><table><tr><th>Name</th><th>Driver</th><th>Layers</th><th>Result cache</th>"
               "<th>Read by profiles</th><th></th></tr>%s</table></div></div>" % ("".join(rows) or "<tr><td colspan=6 class=mute>None yet: add one below.</td></tr>"))
    c0 = edit or {}
    val = lambda k, d="": E(str(c0.get(k, d) if c0 else d), quote=True)
    out.append(("<form class=card id=conn method=post action='%s'>%s<b>%s</b><div class=inl><label>Name<input name=name value='%s' required></label>"
                "<label>Driver<select name=driver>%s</select></label></div><div class=inl><label>Host<input name=host value='%s'></label><label class=n>Port"
                "<input name=port value='%s' style='width:90px'></label><label>User<input name=user value='%s' autocomplete=off></label><label>Password"
                "<input name=password type=password autocomplete=new-password placeholder='%s'></label></div><div class=inl><label>Database / file / catalog"
                "<input name=database value='%s'></label><label>Options (key=value&amp;...)<input name=options value='%s'></label></div>"
                "<label>Or the full SQLAlchemy URL (driver Other)<input name=url type=password autocomplete=off placeholder='%s'></label>"
                "<div class=inl><label>Python with the driver (empty = the suite's)<input name=python value='%s' placeholder='%s'></label><label class=n>Result cache, s"
                "<input name=cache_seconds value='%s' style='width:90px'></label><label class=n>Parallel queries<input name=max_parallel value='%s' style='width:90px'></label></div>"
                "<label>More functions people may call (comma separated: the database's own, e.g. my_schema.fiscal_year)<input name=functions value='%s'></label>"
                "<div class=row style='margin-top:12px'><button class=pri>%s</button>%s</div></form>") % (
        D, _hidden(op="conn_save", id=c0.get("id", "")), "Edit %s" % E(c0["name"]) if edit else "Add a shared connection", val("name"),
        "".join(_opt(k, t, c0.get("driver", "postgresql")) for k, t in suitedata.DRIVERS), val("host"), val("port"), val("user"),
        "unchanged" if c0.get("password") else "", val("database"), val("options"), "unchanged (set)" if c0.get("url") else "snowflake://user:pass@account/db/schema?warehouse=WH",
        val("python"), E(sys.executable, quote=True), val("cache_seconds", 60), val("max_parallel", 8), E(", ".join(c0.get("functions") or []), quote=True),
        "Save" if edit else "Add", "<a class=btn href='%s'>Cancel</a>" % D if edit else ""))
    if sel:
        cid = sel["id"]
        lay = sel.get("layers") or {}
        blk = ["<div class=card id=layers><div class=row style='justify-content:space-between'><b>Layers of %s</b><span class=mute>version %s%s</span></div>" % (
            E(sel["name"]), sel.get("v", 1), (" · changed by %s %s" % (E(str(sel.get("by"))), _ago(sel.get("updated")))) if sel.get("by") else "")]
        blk.append("<p class=mute>Most specific rule wins: a column rule before a table rule, exact names before patterns (* and ?), deny before mask before allow. "
                   "Empty = any. Masks: redact (****), null, hash (salted), last4, or sql:&lt;expression with {col}&gt;. A row filter (table rules) is a condition; "
                   "{user} and {groups} are the person's name and groups. The built-in layer <b>full</b> reads everything the login can.</p>")
        for ln in sorted(lay):
            L = lay[ln]
            rr = []
            for i, r in enumerate(L.get("rules") or []):
                rr.append("<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td class=wrap><code>%s</code></td><td>%s</td></tr>" % (
                    E(r["catalog"]), E(r["schema"]), E(r["table"]), E(r["column"] or "(table)"), _rule_tag(r), E(r.get("where") or ""),
                    _pbtn(D, "Remove", op="rule_delete", cid=cid, layer=ln, idx=i)))
            blk.append(("<h3 id='l-%s'>%s</h3><form method=post action='%s' class=inl>%s<label>Name<input name=new_name value='%s'></label>"
                        "<label class=n>Not covered by a rule<select name=default>%s</select></label><button>Save</button></form>"
                        "<div class=scroll><table><tr><th>Catalog</th><th>Schema</th><th>Table</th><th>Column</th><th>Access</th><th>Row filter</th><th></th></tr>%s</table></div>"
                        "<form method=post action='%s' class=inl>%s<label>Catalog<input name=catalog placeholder='*'></label><label>Schema<input name=schema placeholder='*'></label>"
                        "<label>Table<input name=table placeholder='*'></label><label>Column<input name=column placeholder='(table rule)'></label><label class=n>Access<select name=access>%s</select></label>"
                        "<label class=n>Mask<select name=mask>%s</select></label><label>Row filter<input name=where placeholder=\"region = 'EU'\"></label><button>Add rule</button></form>%s") % (
                E(ln, quote=True), E(ln), D, _hidden(op="layer_save", cid=cid, layer=ln), E(ln, quote=True),
                _opt("deny", "deny", L.get("default", "deny")) + _opt("allow", "allow", L.get("default", "deny")),
                "".join(rr) or "<tr><td colspan=7 class=mute>No rules: everything is %s.</td></tr>" % E(L.get("default", "deny")), D, _hidden(op="rule_add", cid=cid, layer=ln),
                "".join(_opt(a, a, "deny") for a in datalayer_access()), "".join(_opt(m, m, "redact") for m in ("redact", "null", "hash", "last4")),
                _pbtn(D, "Delete layer %s" % ln, op="layer_delete", cid=cid, layer=ln)))
        blk.append(("<h3>New layer</h3><form method=post action='%s' class=inl>%s<label>Name<input name=layer required placeholder='analysts'></label>"
                    "<label class=n>Not covered by a rule<select name=default>%s</select></label><label class=n>Copy rules of<select name=copy>%s</select></label>"
                    "<button>Create</button></form>") % (D, _hidden(op="layer_new", cid=cid), _opt("deny", "deny", "deny") + _opt("allow", "allow", ""),
                                                          _opt("", "nothing", "") + "".join(_opt(n, n, "") for n in sorted(lay))))
        blk.append(("<h3>Catalog sheet</h3><p class=mute>Export every table and column of the connection as a CSV sheet with one column per layer. Fill the cells with "
                    "allow, deny, mask, mask:hash, mask:last4 ... (a table row may add <code>where &lt;condition&gt;</code>), add a column to make a new layer, rows with * "
                    "for patterns; the first row holds each layer's default. Import it back: the layers in the sheet are replaced at once, for everybody.</p>"
                    "<form method=get action='%s/export' class=inl>%s<label>Catalog (optional)<input name=catalog></label><label>Schema (optional)<input name=schema></label>"
                    "<button>Export sheet (CSV)</button></form><form method=post action='%s' enctype='multipart/form-data' class=inl>%s"
                    "<input type=file name=file accept='.csv,text/csv' required style='width:auto'><button class=pri>Import sheet</button></form></div>") % (
            D, _hidden(id=cid), D, _hidden(op="import_csv", cid=cid)))
        out.append("".join(blk))
    elif conns:
        out.append("<p class=mute>Pick a connection above to edit its layers.</p>")
    if conns:
        dlp = "<datalist id=ppl>%s</datalist>" % "".join("<option value='%s'>" % E(n, quote=True) for n in sorted(set(s.people.d) | set(s.users)))
        ck = check or {}
        res = ""
        if check:
            r, e = ck["r"], ck["eff"]
            res = "<p class=mute>%s has profile <b>%s</b> (%s) → layer <b>%s</b>.</p>" % (
                E(ck["person"]), E(e["profile"]), E(e["why"]), E(access.layer_for(e, ck["cid"]) or "no access"))
            if r.get("secured"):
                res += "<div class=mute>What the database ran</div><pre>%s</pre>" % E(";\n".join(r["secured"]))
            if r.get("ok"):
                cols = r.get("columns") or []
                res += "<div class=scroll><table><tr>%s</tr>%s</table></div><p class=mute>%d row%s, %s ms</p>" % (
                    "".join("<th>%s</th>" % E(str(x)) for x in cols), "".join("<tr>%s</tr>" % "".join("<td>%s</td>" % E(("NULL" if v is None else str(v))[:200]) for v in row)
                                                                            for row in r.get("rows") or []), len(r.get("rows") or []), "" if len(r.get("rows") or []) == 1 else "s", r.get("ms"))
            else:
                res += "<div class='card err'>%s</div>" % E(str(r.get("error") or "failed"))
        out.append(("<form class=card id=check method=post action='%s'>%s<b>Check a query as somebody</b><div class=inl><label>Person<input name=person list=ppl value='%s' required></label>"
                    "<label class=n>Connection<select name=cid>%s</select></label></div>%s<label>SQL</label><textarea name=sql required>%s</textarea>"
                    "<div class=row style='margin-top:10px'><button class=pri>Run as this person (20 rows)</button></div>%s</form>") % (
            D, _hidden(op="check"), E(ck.get("person", ""), quote=True), "".join(_opt(c["id"], c["name"], ck.get("cid") or (sel or {}).get("id", "")) for c in conns),
            dlp, E(ck.get("sql", "")), res))
    st = dh.stats
    au = dh.audit_tail(40)
    arow = "".join("<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td class=wrap><code>%s</code></td></tr>" % (
        _ago(a.get("t")), E(str(a.get("user"))), E(str(a.get("conn"))), E(str(a.get("layer") or "—")),
        "<span class=on>ok</span>" if a.get("ok") else "<span class='tag deny'>%s</span>" % E(str(a.get("error") or "error")[:120]),
        a.get("rows") if a.get("rows") is not None else "—", ("cache" if a.get("cached") else "%s ms" % a.get("ms")), E(str(a.get("sql") or a.get("action") or "")[:160])) for a in au)
    out.append(("<div class=card id=cache><div class=row style='justify-content:space-between'><b>Cache and audit</b>%s</div><div class=stats style='margin:10px 0'>"
                "<div><b>%d</b><span class=mute>cached results (%s)</span></div><div><b>%d / %d</b><span class=mute>hits / misses</span></div>"
                "<div><b>%d</b><span class=mute>cached schema listings</span></div><div><b>%d</b><span class=mute>calls since start</span></div>"
                "<div><b>%d</b><span class=mute>refused by a layer</span></div></div><p class=mute>Every call is logged in <code>%s</code>.</p>"
                "<div class=scroll><table><tr><th>When</th><th>Person</th><th>Connection</th><th>Layer</th><th>Result</th><th>Rows</th><th>Time</th><th>Statement</th></tr>%s</table></div></div>") % (
        _pbtn(D, "Empty the caches", op="cache_clear"), len(dh.results.d), _mb(dh.results.size), dh.results.hits, dh.results.misses, len(dh.meta.d), st["calls"],
        st["denied"], E(dh.audit_path), arow or "<tr><td colspan=8 class=mute>Nothing yet.</td></tr>"))
    return html_page(app.cfg.title, "Shared data", "".join(out))


def datalayer_access():
    return ("allow", "deny", "mask")



# ---------------------------------------------------------------- start

def main():
    cfg = Cfg()
    suite = Suite(cfg)
    app = App(suite)

    async def run():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(__import__("concurrent.futures").futures.ThreadPoolExecutor(max_workers=32, thread_name_prefix="suite"))
        if suite.zygote is not None:
            await loop.run_in_executor(None, suite.zygote.start)          # preloads while the rest starts; the first server forks from it
        suite.jupyter = await loop.run_in_executor(None, _find_jupyter, cfg.jupyter)
        ctx = None
        if cfg.tls:
            ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
            ctx.load_cert_chain(cfg.cert, cfg.key)
        srv = await asyncio.start_server(app.client, cfg.host, cfg.port, limit=LIMIT, ssl=ctx, backlog=1024, reuse_address=True)
        isrv = await asyncio.start_server(lambda r, w: app.client(r, w, internal=True), "127.0.0.1", 0, limit=LIMIT)
        suite.internal = "http://127.0.0.1:%d" % isrv.sockets[0].getsockname()[1]
        stop = asyncio.Event()
        for sig_ in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig_, stop.set)
            except (NotImplementedError, RuntimeError):
                pass
        culler = asyncio.ensure_future(suite.cull_loop())
        pool = asyncio.ensure_future(suite.works_loop())
        log("%s on %s://%s:%d  (hub %s, homes %s, jupyter %s, idle stop %s, preload %s, works pool %s)" % (
            cfg.title, "https" if cfg.tls else "http", cfg.host, cfg.port, cfg.hub, cfg.root,
            ("%s%s" % (suite.jupyter["version"], " + lab" if suite.jupyter["lab"] else "")) if suite.jupyter else "not installed",
            _mins(cfg.idle), "on" if suite.zygote is not None else "off", ("%d slots" % cfg.work_slots) if cfg.works else "off"))
        try:                                                   # `aihub run aihub-ui` prints (and opens) the address in url_file
            home = os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
            os.makedirs(os.path.join(home, "ui"), exist_ok=True)
            _write_private(os.path.join(home, "ui", "url.txt"), (cfg.public_base() + "/hub/login\n").encode("utf-8"))
        except OSError:
            pass
        if not cfg.tls and cfg.host not in ("127.0.0.1", "localhost", "::1"):
            log("note: plain HTTP on %s: put it behind HTTPS (SUITE_CERT/SUITE_KEY or a reverse proxy) before people sign in over a network" % cfg.host)
        try:
            await stop.wait()
        finally:
            culler.cancel()
            pool.cancel()
            srv.close()
            isrv.close()
            await suite.shutdown()
            suite.sessions.flush()
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
