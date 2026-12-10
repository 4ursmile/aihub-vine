"""Everything that touches aihub or Claude Code state. The CLI is the only writer of packages, logins and runs: this module calls
`aihub --json ...` (arguments as a list, never a shell; secrets on stdin) and reads Claude's settings without ever returning a secret."""
import copy
import json
import os
import re
import shutil
import subprocess
import threading
import time
import sys

HOME = lambda: os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
CLAUDE_HOME = lambda: os.path.join(os.path.expanduser("~"), ".claude")
SECRET_KEY = re.compile(r"(token|secret|passw|credential|api[_-]?key|auth|private|cookie|bearer)", re.I)
NAME = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


class CliError(Exception):
    def __init__(self, msg, doc=None):
        super().__init__(msg)
        self.doc = doc


def command():
    """argv prefix that runs the aihub CLI: env AIHUB_CLI, `aihub` on PATH, ~/.aihub/bin/aihub, else this interpreter with -m aihub.cli."""
    e = os.environ.get("AIHUB_CLI")
    if e:
        return e.split()
    w = shutil.which("aihub")
    if w:
        return [w]
    for n in ("aihub", "aihub.cmd"):
        p = os.path.join(HOME(), "bin", n)
        if os.path.isfile(p):
            return [p]
    return [sys.executable, "-m", "aihub.cli"]


_claude = {"t": 0.0, "path": None}


def _claude_candidates():
    """Where Claude Code usually lives when the UI service's PATH (a launcher, a login item, a Windows service) does not have it:
    the native installer, the old local install, npm / pnpm / bun / volta / nvm globals, Homebrew, and the binary bundled in the
    VS Code / Cursor extension (API-key users often have only that)."""
    import glob
    h = os.path.expanduser("~")
    win = os.name == "nt"
    names = ("claude.exe", "claude.cmd", "claude") if win else ("claude",)
    dirs = [os.path.join(h, ".local", "bin"), os.path.join(h, ".claude", "local"), os.path.join(h, ".claude", "local", "node_modules", ".bin"),
            os.path.join(h, ".npm-global", "bin"), os.path.join(h, ".bun", "bin"), os.path.join(h, ".volta", "bin"),
            os.path.join(h, "Library", "pnpm"), os.path.join(h, ".local", "share", "pnpm"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
    if os.environ.get("npm_config_prefix"):
        dirs.append(os.path.join(os.environ["npm_config_prefix"], "" if win else "bin"))
    if win:
        for v in ("APPDATA", "LOCALAPPDATA"):
            b = os.environ.get(v)
            if b:
                dirs += [os.path.join(b, "npm"), os.path.join(b, "pnpm"), os.path.join(b, "Programs", "claude")]
    dirs += sorted(glob.glob(os.path.join(h, ".nvm", "versions", "node", "*", "bin")), reverse=True)
    for d in dirs:
        for n in names:
            yield os.path.join(d, n)
    for ext in (".vscode", ".vscode-insiders", ".cursor", ".windsurf"):
        for p in sorted(glob.glob(os.path.join(h, ext, "extensions", "anthropic.claude-code-*", "resources", "native-binary", "claude*")), reverse=True):
            yield p


def claude_bin(fresh=False):
    """Full path of the Claude Code CLI, or None. Env AIHUB_CLAUDE (or CLAUDE_BIN) wins, then PATH, then the usual install places
    (that scan is cached a minute when it finds one, 10 s when not: installing Claude Code needs no UI restart)."""
    for e in (os.environ.get("AIHUB_CLAUDE"), os.environ.get("CLAUDE_BIN")):
        if e and os.path.isfile(os.path.expanduser(e)):
            return os.path.expanduser(e)
    w = (os.name == "nt" and shutil.which("claude.exe")) or shutil.which("claude")     # Windows: the real exe before an npm .cmd shim (cmd.exe quoting)
    if w:
        return w
    now = time.time()
    if fresh or now - _claude["t"] >= (60 if _claude["path"] else 10):
        found = next((p for p in _claude_candidates() if os.path.isfile(p) and (os.name == "nt" or os.access(p, os.X_OK))), None)
        _claude.update(t=now, path=found)
    return _claude["path"]


def claude_cmd():
    """argv[0] for running Claude Code: the resolved path, else plain "claude" (Popen then raises a clear OSError)."""
    return claude_bin() or "claude"


CLAUDE_MISSING = ("Claude Code (the `claude` command) was not found on this machine. Install it (https://docs.claude.com/en/docs/claude-code/setup), "
                  "or set AIHUB_CLAUDE to its full path. With an API key, set ANTHROPIC_API_KEY (Settings > Encrypted secrets, or the `env` block of "
                  "Claude's settings.json); no `claude` sign-in is needed. Or switch this chat to AIHubness or Free chat, which need no Claude Code.")


# ---- short-lived cache for the two read-only listings every page polls (a CLI process costs ~0.4 s)
TTL = {("list",): 5.0, ("run", "list"): 2.0}
# `aihub --json list` reads only these files of ~/.aihub (and the CLI build): while none changed, its answer is reused up to STAMP_TTL
# (tab switches no longer start a CLI process every 5 s); a change made outside the UI (`aihub install` in a terminal) shows at once
STAMPED = {("list",): ("state.json", "config.json", "credentials.json")}
STAMP_TTL = 60.0
_cache = {}                                            # key -> (time, doc, stamp); callers get a deep copy
_cl = threading.Lock()
_flight = {}                                           # key -> lock (single flight: N callers at once = one process)
_epoch = [0]                                           # bumped by invalidate(): an answer that started before it is not stored
CHANGES = {"install", "uninstall", "enable", "disable", "update", "upgrade", "login", "logout", "sync", "setup", "register", "vault", "config", "restore"}
RUN_READ = {"list", "logs", "status", "show", "ps"}


def invalidate():
    """Forget the cached listings (after anything that installs, removes, enables, signs in/out, starts/stops a run) and the Works node catalogue."""
    with _cl:
        _epoch[0] += 1
        _cache.clear()
        _runs_real.update(at=0.0, doc=None, stamp=None)
    m = sys.modules.get((__package__ or "aihubui") + ".works")
    reset = getattr(m, "catalogue_reset", None)
    if reset:
        try:
            reset()
        except Exception:
            pass


def _changes(args):
    a = list(args)
    if a[:1] == ["vault"] and a[1:2] in (["list"], ["test"]):      # read only: the Logins card no longer drops the package list cache
        return False
    return bool(a) and (a[0] in CHANGES or (a[0] == "run" and len(a) > 1 and a[1] not in RUN_READ))


def _stamp(key):
    """(mtime, size) of every file the answer of KEY depends on, or None when KEY has no such list."""
    files = STAMPED.get(key)
    if not files:
        return None
    paths = [os.path.join(HOME(), n) for n in files] + [os.path.join(HOME(), "bin", "aihub.pyz")] + command()[:1]
    out = []
    for p in paths:
        try:
            st = os.stat(p)
            out.append((st.st_mtime_ns, st.st_size))
        except (OSError, ValueError):
            out.append(None)
    return tuple(out)


def _fresh(hit, ttl, key):
    if not hit:
        return False
    age = time.time() - hit[0]
    return age < ttl or (hit[2] is not None and age < STAMP_TTL and hit[2] == _stamp(key))


# `aihub --json list` is a projection of state.json + config.json + credentials.json (cmd_list / installed_view / _context in
# aihub/cli/main.py). Every page load asks for it (boot, brand, slash) and a CLI process costs 1-3 s of CPU (4-5 s on a person's first
# run, while their bytecode cache fills): with ten people signing in at once the first page took 30-50 s. So the UI reads those files
# itself (~1 ms) and still runs the real CLI behind, at most every REAL_EVERY s, for what a CLI start does on the side (hook check,
# policy and update checks) and to notice a broken CLI: after a failed real run, callers wait for the CLI again (its error is shown).
INSTALLED_KEYS = ("version", "type", "components", "path", "bot_home", "venv", "rev", "repo", "source", "installed", "tools", "shims")
CLI_SECRET = re.compile(r"token|secret|passw|credential|api_?key", re.I)   # the CLI's own masked() rule
REAL_EVERY = 300.0
REAL_DELAY = 2.0                                       # the background run waits this long: the page it was asked for loads first
_real = {"ok": None, "at": 0.0, "busy": False, "version": None}


def _masked(v):
    if isinstance(v, dict):
        return {k: ("set" if x else "") if CLI_SECRET.search(str(k)) and not isinstance(x, (dict, list, bool)) else _masked(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_masked(x) for x in v]
    return v


def list_local():
    """The document `aihub --json list` would print, read from its files; None when one of them is unreadable (the CLI decides then)."""
    def load(name):
        try:
            with open(os.path.join(HOME(), name), encoding="utf-8") as f:
                d = json.load(f)
        except FileNotFoundError:
            return {}
        if not isinstance(d, dict):
            raise ValueError(name)
        return d
    try:
        st, cfg, cred = load("state.json"), load("config.json"), load("credentials.json")
        pk = st.get("packages", {})
        if not isinstance(pk, dict) or not all(isinstance(r, dict) for r in pk.values()):
            return None
    except (OSError, ValueError):
        return None
    data = [_masked(dict({k: r[k] for k in INSTALLED_KEYS if k in r}, name=n, enabled=r.get("enabled", True))) for n, r in sorted(pk.items())]
    ctx = {"hub": cfg["hub"] if "hub" in cfg else os.environ.get("AIHUB_URL", "http://localhost:8000"),
           "hub_configured": bool(os.environ.get("AIHUB_URL") or cfg.get("hub")), "signed_in": bool(cred.get("token")),
           "username": cred.get("username") or None, "cli_version": _real["version"], "home": HOME(), "client_id": cfg.get("client_id")}
    return {"schema": 1, "ok": True, "command": "list", "exit": 0, "error": None, "hint": None, "data": data, "output": None, "messages": [],
            "changes": {}, "context": ctx}


def _real_seen(doc=None, err=None):
    with _cl:
        _real.update(ok=err is None, at=time.time())
        if doc:
            _real["version"] = (doc.get("context") or {}).get("cli_version") or _real["version"]


def _real_behind():
    """Start the real `aihub --json list` in a thread when the last one is older than REAL_EVERY (one at a time)."""
    with _cl:
        if _real["busy"] or time.time() - _real["at"] < REAL_EVERY:
            return
        _real.update(busy=True, at=time.time())          # one check per REAL_EVERY even when the run below is answered from the cache

    def go():
        try:
            time.sleep(REAL_DELAY)
            run(["list"], _local=False)
        except Exception:
            pass
        finally:
            with _cl:
                _real["busy"] = False
    threading.Thread(target=go, daemon=True, name="cli-list").start()


# `aihub --json run list` = every runs/<id>.json + state/alive (cmd_list, status_of, alive in aihub/cli/runs.py) + the run's python
# (installer logic, only changes with state.json). The Services page asks every 5 s, and each CLI process cost 0.4-1.5 s of CPU: so
# between real runs (at most RUNS_REAL apart, or when state.json changed or a new bot shows up) the rows are read from their files.
RUN_STALE = 10.0                                       # runs.STALE: a supervisor whose heartbeat is older is gone
RUNS_REAL = 60.0
_runs_real = {"at": 0.0, "doc": None, "stamp": None}


def _runs_stamp():
    p = os.path.join(HOME(), "state.json")
    try:
        st = os.stat(p)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def runs_local():
    """The document `aihub --json run list` would print, from runs/*.json and the last real answer's python per bot; None = ask the CLI."""
    with _cl:
        base, at, stamp = _runs_real["doc"], _runs_real["at"], _runs_real["stamp"]
    if not base or time.time() - at > RUNS_REAL or stamp != _runs_stamp():
        return None
    py = {r.get("bot"): r.get("python") for r in base.get("data") or [] if isinstance(r, dict)}
    d = os.path.join(HOME(), "runs")
    rows, now = [], time.time()
    try:
        names = sorted(os.listdir(d))
    except FileNotFoundError:
        names = []
    except OSError:
        return None
    for n in names:
        if not n.endswith(".json"):
            continue
        try:
            with open(os.path.join(d, n), encoding="utf-8") as f:
                r = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(r, dict) or r.get("id") != n[:-5]:
            continue
        if r.get("bot") not in py:
            return None                                # a bot the last real answer did not know: its python comes from the CLI
        try:
            live = bool(r.get("sup_pid") and now - float(r.get("beat") or 0) < RUN_STALE)
        except (TypeError, ValueError):
            live = False
        st = (r.get("status") or "starting") if live else (r.get("status") or "stopped")
        if not live and st not in ("stopped", "exited", "failed"):
            st = "dead"
        rows.append(dict(r, state=st, alive=live, python=copy.deepcopy(py[r.get("bot")])))
    doc = copy.deepcopy(base)
    doc["data"] = rows
    return doc


def run(args, stdin=None, timeout=600, _local=True):
    """-> the JSON document of `aihub --json ARGS`. Raises CliError (message = the CLI's own error) when ok is false.
    `list` is read from its files while the CLI works (see list_local), `run list` too between real runs (see runs_local); both are
    cached and single flight; commands that change state drop the cache when they end."""
    key = tuple(args)
    ttl = TTL.get(key)
    if _local and key == ("list",) and stdin is None and _real["ok"] is not False:
        doc = list_local()
        if doc is not None:
            _real_behind()
            return doc
    if _local and key == ("run", "list") and stdin is None:
        doc = runs_local()
        if doc is not None:
            return doc
    if not ttl or stdin is not None:
        try:
            return _run(args, stdin, timeout)
        finally:
            if _changes(args):
                invalidate()
    with _cl:
        hit = _cache.get(key)
        gate = _flight.setdefault(key, threading.Lock())
    if _fresh(hit, ttl, key):
        return copy.deepcopy(hit[1])
    with gate:
        with _cl:
            hit = _cache.get(key)
            epoch = _epoch[0]
        if _fresh(hit, ttl, key):
            return copy.deepcopy(hit[1])
        stamp = _stamp(key)                            # taken BEFORE the run: a file written while it runs makes the next call ask again
        t0, rstamp = time.time(), _runs_stamp()
        try:
            doc = _run(args, stdin, timeout)
        except CliError as e:
            if key == ("list",):
                _real_seen(err=e)
            raise
        if key == ("list",):
            _real_seen(doc)
        with _cl:
            if epoch == _epoch[0]:
                _cache[key] = (time.time(), copy.deepcopy(doc), stamp)
                if key == ("run", "list"):
                    _runs_real.update(at=t0, doc=copy.deepcopy(doc), stamp=rstamp)
        return doc


def prefetch():
    """Warm the `aihub list` cache in the background (UI start): the first page load then needs no CLI process of its own."""
    def go():
        try:
            run(["list"])
        except Exception:
            pass
    threading.Thread(target=go, daemon=True, name="cli-prefetch").start()


def _run(args, stdin=None, timeout=600):
    try:
        p = subprocess.run(command() + ["--json"] + list(args), input=stdin, capture_output=True, text=True, timeout=timeout,
                           env=dict(os.environ, AIHUB_JSON="1", AIHUB_NO_UPDATE="1"))
    except subprocess.TimeoutExpired:
        raise CliError("aihub %s timed out" % " ".join(args[:2]))
    except OSError as e:
        raise CliError("cannot start the aihub CLI: %s" % e)
    try:
        doc = json.loads(p.stdout)
    except ValueError:
        raise CliError((p.stderr or p.stdout or "aihub gave no answer").strip()[-400:])
    if not doc.get("ok"):
        raise CliError((doc.get("error") or "failed") + ((" (" + doc["hint"] + ")") if doc.get("hint") else ""), doc)
    return doc


def safe_name(n):
    if not isinstance(n, str) or not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", n):
        raise CliError("bad name")
    return n


# ---- .env of a service (the CLI's own file: NAME=value lines, mode 0600)

def env_path(rec):
    return os.path.join(rec.get("bot_home") or "", ".env")


def read_env(path):
    out = {}
    try:
        with open(path, encoding="utf-8") as f:
            for ln in f:
                ln = ln.strip()
                if ln and not ln.startswith("#") and "=" in ln:
                    k, v = ln.split("=", 1)
                    out[k.strip()] = v.strip().strip("\"'")
    except OSError:
        pass
    return out


def write_env(path, values):
    """Set KEY=value lines in place (comments and other lines kept); new keys are appended. Values with a newline are refused."""
    for k, v in values.items():
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", k) or "\n" in v or "\r" in v or "\0" in v:
            raise CliError("bad setting %r" % k)
    lines, seen = [], set()
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        pass
    for i, ln in enumerate(lines):
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k = s.split("=", 1)[0].strip()
            if k in values:
                lines[i] = "%s=%s" % (k, values[k])
                seen.add(k)
    lines += ["%s=%s" % (k, v) for k, v in values.items() if k not in seen]
    from .secretbox import write_private
    os.makedirs(os.path.dirname(path), exist_ok=True)
    write_private(path, ("\n".join(lines) + "\n").encode("utf-8"))


def env_spec(rec):
    """Settings a bot/service package declares ([[bot.env]] / [[service.env]]): [{name,hint,required,secret,default}]. Never raises."""
    try:
        with open(os.path.join(rec["path"], "aihub.toml"), "rb") as f:
            raw = f.read().decode("utf-8", "replace")
    except (OSError, KeyError):
        return []
    try:
        import tomllib
        d = tomllib.loads(raw)
        t = d.get("service") or d.get("bot") or {}
        return [{"name": str(e.get("name", "")), "hint": str(e.get("hint", "")), "required": bool(e.get("required", True)),
                 "secret": bool(e.get("secret", False)), "default": str(e.get("default", ""))} for e in t.get("env", []) if e.get("name")]
    except Exception:
        pass
    out, cur = [], None
    for ln in raw.splitlines():                       # python < 3.11: read just the env tables
        s = ln.strip()
        if re.match(r"^\[\[(bot|service)\.env\]\]$", s):
            cur = {"name": "", "hint": "", "required": True, "secret": False, "default": ""}
            out.append(cur)
        elif s.startswith("["):
            cur = None
        elif cur is not None and "=" in s and not s.startswith("#"):
            k, v = [x.strip() for x in s.split("=", 1)]
            v = re.sub(r"\s+#.*$", "", v) if not v.startswith('"') else v
            if v in ("true", "false"):
                cur[k] = v == "true"
            elif v.startswith('"') and v.endswith('"') and len(v) > 1:
                cur[k] = v[1:-1]
    return [e for e in out if e["name"]]


def services():
    """Installed bots and services with their settings (secret values are reported as set / not set, never returned)."""
    got = {}

    def run_list():                                    # at the same time as `list`: two CLI processes in parallel, not one after the other
        try:
            got["runs"] = run(["run", "list"]).get("data") or []
        except CliError:
            pass
        except Exception as e:
            got["err"] = e
    t = threading.Thread(target=run_list, daemon=True)
    t.start()
    try:
        doc = run(["list"])
    finally:
        t.join()
    if "err" in got:
        raise got["err"]
    runs = {}
    for r in got.get("runs") or []:
        runs.setdefault(r.get("bot"), []).append(r)
    out = []
    for p in doc.get("data") or []:
        comps = p.get("components") or []
        kind = next((k for k in ("service", "bot") if k + ":" + p["name"] in comps), None)
        if not kind:
            continue
        env = read_env(env_path(p))
        fields = []
        for e in env_spec(p):
            v = env.get(e["name"], "")
            fields.append(dict(e, set=bool(v), value="" if e["secret"] else v))
        out.append({"name": p["name"], "kind": kind, "version": p.get("version"), "enabled": p.get("enabled", True),
                    "env": fields, "runs": runs.get(p["name"], []), "home": p.get("bot_home")})
    return out


# ---- Claude Code settings (read for models, hooks, MCP; secrets masked)

def _jsonc(text):
    """json.loads that also accepts what Claude Code tolerates in settings.json: // and /* */ comments and trailing commas."""
    try:
        return json.loads(text)
    except ValueError:
        pass
    out, i, n, q = [], 0, len(text), False
    while i < n:
        c = text[i]
        if q:
            out.append(c)
            if c == "\\" and i + 1 < n:
                i += 1
                out.append(text[i])
            elif c == '"':
                q = False
        elif c == '"':
            q = True
            out.append(c)
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                i += 1
            continue
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
            continue
        else:
            out.append(c)
        i += 1
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))


def _json(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            return _jsonc(f.read())
    except (OSError, ValueError):
        return {}


def user_path(raw):
    """A path as a person types or pastes it: quotes (Windows "Copy as path"), ~ and %VAR% / $VAR expanded, made absolute."""
    c = str(raw or "").strip().strip("\"'").strip()
    return os.path.abspath(os.path.expanduser(os.path.expandvars(c))) if c else ""


def settings_path():
    """The Claude settings.json the UI follows: the custom file chosen in Settings (pref `claude_settings`), else ~/.claude/settings.json."""
    try:
        with open(os.path.join(HOME(), "ui", "prefs.json"), encoding="utf-8-sig") as f:
            c = str((json.load(f) or {}).get("claude_settings") or "").strip()
    except (OSError, ValueError, AttributeError):
        c = ""
    return (user_path(c), True) if c else (os.path.join(CLAUDE_HOME(), "settings.json"), False)


def settings_files():
    """Files read in order (later wins): the chosen file, plus settings.local.json next to the default one."""
    path, custom = settings_path()
    return [path] if custom else [path, os.path.join(CLAUDE_HOME(), "settings.local.json")]


def mask_env(env):
    return {k: ("set" if SECRET_KEY.search(k) and v else v) for k, v in (env or {}).items()}


def _opt_list(opts):
    """modelPicker.options as a list: a list, or a {model: label-or-option} mapping."""
    if isinstance(opts, dict):
        return [dict(v, model=k) if isinstance(v, dict) else {"model": k, "label": str(v)} for k, v in opts.items()]
    return list(opts) if isinstance(opts, list) else []


def merged_settings():
    """The settings files in order (later wins), like Claude Code: `env` merged key by key, picker options and availableModels joined."""
    out = {}
    for fn in settings_files():
        d = _json(fn)
        if not isinstance(d, dict):
            continue
        for k, v in d.items():
            if k == "env" and isinstance(v, dict):
                out["env"] = dict(out.get("env") or {}, **v)
            elif k == "modelPicker" and isinstance(v, (dict, list)):
                prev = out.get("modelPicker") or {}
                mine = v if isinstance(v, dict) else {"options": v}
                out["modelPicker"] = {**prev, **mine, "options": list(prev.get("options") or []) + _opt_list(mine.get("options"))}
            elif k == "availableModels" and isinstance(v, list):
                out[k] = list(out.get(k) or []) + v
            else:
                out[k] = v
    return out


def claude_settings():
    s = merged_settings()
    return {"path": settings_path()[0], "custom": settings_path()[1], "exists": os.path.isfile(settings_path()[0]), "helper": bool(isinstance(s.get("apiKeyHelper"), str) and s.get("apiKeyHelper")), "model": s.get("model"), "effort": s.get("effortLevel"), "env": mask_env(s.get("env")),
            "available": s.get("availableModels") or [], "plugins": sorted((s.get("enabledPlugins") or {}).keys()),
            "mode": (s.get("permissions") or {}).get("defaultMode")}


def _pref(name, default=None):
    try:
        with open(os.path.join(HOME(), "ui", "prefs.json"), encoding="utf-8-sig") as f:
            return (json.load(f) or {}).get(name, default)
    except (OSError, ValueError, AttributeError):
        return default


def model_kind(o, mid):
    """chat | image | tts: an explicit `type`/`kind`/`capability` of the picker option, else guessed from the model id."""
    for k in ("type", "kind", "capability", "modality"):
        v = str(o.get(k) or "").lower() if isinstance(o, dict) else ""
        if v:
            return "image" if "image" in v else "tts" if ("tts" in v or "speech" in v or "audio" in v) else "chat"
    n = mid.lower()
    if re.search(r"image|dall-?e|imagen|flux|diffusion|midjourney", n):
        return "image"
    if re.search(r"tts|speech|voice", n):
        return "tts"
    return "chat"


def models():
    """The three tiers (ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL) plus, unless the Settings switch `model_picker` is turned off
    (default on), the `modelPicker.options` of the settings file (chat, image and tts models)."""
    s = merged_settings()
    env = s.get("env") if isinstance(s.get("env"), dict) else {}
    out = [{"id": "", "label": "Default" + ((" (%s)" % s["model"]) if s.get("model") else "")}]
    seen = {""}

    def add(i, label):
        if i and i not in seen:
            seen.add(i)
            out.append({"id": i, "label": label})
    for alias in ("opus", "sonnet", "haiku"):
        real = env.get("ANTHROPIC_DEFAULT_%s_MODEL" % alias.upper())
        add(alias, alias.capitalize() + ((" (%s)" % real) if real else ""))
    picker, kinds = {}, {}
    if _pref("model_picker", True):
        mp = s.get("modelPicker")
        for o in _opt_list(mp.get("options") if isinstance(mp, dict) else mp)[:200]:
            if isinstance(o, str):
                o = {"model": o}
            mid = next((o[k].strip() for k in ("model", "id", "value", "modelId", "model_id", "name") if isinstance(o, dict) and isinstance(o.get(k), str) and o[k].strip()), None)
            if mid and re.match(r"^[A-Za-z0-9][A-Za-z0-9._:/\[\]@+=,-]{0,150}$", mid):
                picker[mid] = str(o.get("label") or o.get("name") or mid)[:80]
                kinds[mid] = model_kind(o, mid)
                add(mid, picker[mid])
    info = {"opus": "Most capable. Deep reasoning and hard problems.", "sonnet": "Balanced. Everyday work and coding.", "haiku": "Fastest and lightest. Quick tasks."}
    for m in out:
        base = m["id"].lower()
        m["window"] = 1_000_000 if "1m" in base else 200_000
        m["group"] = "alias" if (not base or base in info) else "picker"
        m["kind"] = kinds.get(m["id"], "chat")
        m["note"] = info.get(base) or ("Your Claude settings default." if not base else {"image": "Image generation model (model picker).", "tts": "Text-to-speech model (model picker)."}.get(m["kind"], "Model picker option in your settings."))
        m["real"] = env.get("ANTHROPIC_DEFAULT_%s_MODEL" % base.upper(), "") if base in info else (m["id"] if base else s.get("model") or "")
        m["label"] = base.capitalize() if base in info else (m["label"] if base else "Default")
    return {"models": out, "default": s.get("model") or "", "effort": s.get("effortLevel") or ""}


_slash = {"t": 0.0, "root": None, "out": []}
SLASH_TTL = 30.0


def slash_commands():
    """Slash commands Claude Code knows: ~/.claude/commands/**/*.md and skills (~/.claude/skills/*/SKILL.md, plugin skills). Names + descriptions only.
    Kept SLASH_TTL s: the walk reads every plugin folder (hundreds of dirs, ~50 ms of CPU) and every page load asks for it."""
    root = CLAUDE_HOME()
    if _slash["root"] == root and time.time() - _slash["t"] < SLASH_TTL:
        return [dict(c) for c in _slash["out"]]
    out = _slash_scan(root)
    _slash.update(t=time.time(), root=root, out=out)
    return [dict(c) for c in out]


def _slash_scan(root):
    out, seen = [], set()

    def front(path):
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                head = f.read(2000)
        except OSError:
            return ""
        m = re.search(r"^description:\s*(.+)$", head, re.M)
        return m.group(1).strip().strip("\"'")[:160] if m else ""

    def add(name, desc, src):
        if re.match(r"^[A-Za-z0-9][\w:.-]{0,60}$", name) and name not in seen:
            seen.add(name)
            out.append({"name": name, "description": desc, "source": src})
    cmd = os.path.join(root, "commands")
    for d, _, fs in os.walk(cmd):
        for f in fs:
            if f.endswith(".md"):
                rel = os.path.relpath(os.path.join(d, f), cmd)[:-3].replace(os.sep, ":")
                add(rel, front(os.path.join(d, f)), "command")
    sk = os.path.join(root, "skills")
    try:
        for n in sorted(os.listdir(sk)):
            p = os.path.join(sk, n, "SKILL.md")
            if os.path.isfile(p):
                add(n, front(p), "skill")
    except OSError:
        pass
    pl = os.path.join(root, "plugins")
    n = 0
    for d, dirs, fs in os.walk(pl):
        if d[len(pl):].count(os.sep) > 7:
            dirs[:] = []
        if "SKILL.md" in fs and n < 300:
            n += 1
            add(os.path.basename(d), front(os.path.join(d, "SKILL.md")), "plugin")
    return out


def claude_mcp():
    """MCP servers Claude Code knows (~/.claude.json): name -> {command,args,type,url}; env values masked."""
    d = _json(os.path.join(os.path.expanduser("~"), ".claude.json"))
    out = []
    for n, v in sorted((d.get("mcpServers") or {}).items()):
        if isinstance(v, dict):
            out.append({"name": n, "command": v.get("command", ""), "args": [str(a) for a in v.get("args", [])], "type": v.get("type", "stdio"),
                        "url": v.get("url", ""), "env": mask_env(v.get("env")), "source": "claude"})
    return out
