"""AI Suite shared data: connections the admin keeps in the suite, read by everybody through the data layer (datalayer.py). Stdlib only.

  person's Data Studio / chat / notebook --(their server, sqlstudio.py)--> suite /data/ (loopback door, a token per person)
     --> this hub: which layer this person reads the connection with (access.py profile), metadata cache, result cache
     --> sqlrunner.py in the connection's Python: every statement secured for that layer, read-only, then run
The login (password / URL) never leaves the suite: people see the connection by name only, as "sh-<id>". Changing a layer or a profile takes
effect on the next call for everybody (cache keys carry the connection's version). Every call is written to logs/data-audit.jsonl.

<state>/data.json (mode 0600): {"connections": [{id, name, driver, host, port, user, password, database, options, url, python, readonly,
  cache_seconds, max_parallel, functions, salt, layers: {name: {default, rules}}, v, updated, by}]}"""
import asyncio
import collections
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time

from . import access, datalayer

RUNNER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sqlrunner.py")
DRIVERS = [("postgresql", "PostgreSQL"), ("mysql", "MySQL / MariaDB / Doris / StarRocks"), ("mssql", "SQL Server"), ("mssql-odbc", "SQL Server (ODBC)"),
           ("oracle", "Oracle"), ("trino", "Trino / Presto"), ("sqlite", "SQLite"), ("duckdb", "DuckDB"),
           ("other", "Other (SQLAlchemy URL: Snowflake, BigQuery, Databricks, Redshift, ClickHouse ...)")]
DRIVER_KEYS = [d[0] for d in DRIVERS]
PREFIX = "sh-"
LNAME = re.compile(r"^[A-Za-z0-9][\w .-]{0,40}$")


def _write(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


class Cache:
    """LRU with a byte budget and a time-to-live given on read: shared by everybody (keys say who may see what)."""

    def __init__(self, max_bytes):
        self.d, self.size, self.max = collections.OrderedDict(), 0, max_bytes
        self.hits = self.misses = 0

    def get(self, k, ttl):
        e = self.d.get(k)
        if e is None or time.time() - e[0] > ttl:
            if e is not None:
                self._drop(k)
            self.misses += 1
            return None
        self.d.move_to_end(k)
        self.hits += 1
        return e[2]

    def put(self, k, v):
        n = len(json.dumps(v, default=str))
        if n > self.max // 8:                                    # one huge answer must not flush everybody's cache
            return
        if k in self.d:
            self._drop(k)
        self.d[k] = (time.time(), n, v)
        self.size += n
        while self.size > self.max and self.d:
            self._drop(next(iter(self.d)))

    def _drop(self, k):
        e = self.d.pop(k, None)
        if e:
            self.size -= e[1]

    def clear(self):
        self.d.clear()
        self.size = 0


class DataHub:
    def __init__(self, state, cache_mb=64, meta_minutes=10, log=print):
        self.path = os.path.join(state, "data.json")
        self.audit_path = os.path.join(state, "logs", "data-audit.jsonl")
        self.log = log
        self.d = {"connections": []}
        try:
            with open(self.path, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict) and isinstance(d.get("connections"), list):
                self.d = d
        except (OSError, ValueError):
            pass
        self.results = Cache(int(cache_mb * 1048576))
        self.meta = Cache(16 * 1048576)
        self.meta_ttl = max(0.0, meta_minutes * 60)
        self.sems = {}
        self.runs = {}
        self.lock = threading.Lock()
        self.stats = {"calls": 0, "denied": 0, "errors": 0}

    # ---- connections
    def conns(self):
        return [c for c in self.d["connections"] if isinstance(c, dict)]

    def conn(self, cid):
        cid = cid[len(PREFIX):] if str(cid).startswith(PREFIX) else str(cid)
        return next((c for c in self.conns() if c.get("id") == cid), None)

    def _save(self):
        _write(self.path, json.dumps(self.d, indent=1).encode("utf-8"))

    def _bump(self, c, by=""):
        c["v"] = int(c.get("v") or 0) + 1
        c["updated"], c["by"] = int(time.time()), by

    def save_conn(self, f, by=""):
        """F: the admin form (strings). A blank password / URL keeps the stored one. -> the connection. ValueError on bad input."""
        name = str(f.get("name") or "").strip()[:60]
        if not name:
            raise ValueError("Give the connection a name.")
        drv = str(f.get("driver") or "")
        if drv not in DRIVER_KEYS:
            raise ValueError("Pick a driver.")
        cur = self.conn(str(f.get("id") or "")) if f.get("id") else None
        if f.get("id") and cur is None:
            raise ValueError("That connection no longer exists.")
        if any(c is not cur and c.get("name", "").lower() == name.lower() for c in self.conns()):
            raise ValueError("Another shared connection is named %s." % name)
        if cur is None:
            cur = {"id": secrets.token_hex(4), "layers": {}, "salt": secrets.token_hex(16)}
            self.d["connections"].append(cur)
        for k in ("host", "port", "user", "database", "options", "python"):
            cur[k] = str(f.get(k) or "").strip()[:500]
        cur.update(name=name, driver=drv, readonly=True)
        for k in ("password", "url"):
            v = str(f.get(k) or "")
            if v:
                cur[k] = v
            elif f.get("clear_" + k):
                cur.pop(k, None)
        if drv == "other" and "://" not in str(cur.get("url") or ""):
            raise ValueError("Driver 'other' needs the SQLAlchemy URL (snowflake://..., bigquery://...).")
        if cur["python"] and not os.path.isfile(cur["python"]):
            raise ValueError("There is no Python at %s." % cur["python"])
        try:
            cur["cache_seconds"] = max(0, min(int(str(f.get("cache_seconds") or "60").strip() or 60), 86400))
            cur["max_parallel"] = max(1, min(int(str(f.get("max_parallel") or "8").strip() or 8), 64))
        except ValueError:
            raise ValueError("Cache seconds and parallel queries are whole numbers.")
        cur["functions"] = sorted({x.strip().lower() for x in re.split(r"[\s,]+", str(f.get("functions") or "")) if re.match(r"^[\w.$]+$", x.strip())})[:200]
        cur.setdefault("layers", {})
        cur.setdefault("salt", secrets.token_hex(16))
        self._bump(cur, by)
        self._save()
        return cur

    def delete_conn(self, cid):
        c = self.conn(cid)
        if c:
            self.d["connections"] = [x for x in self.conns() if x is not c]
            self._save()
        return bool(c)

    def save_layer(self, cid, name, layer, by="", rename=""):
        c = self.conn(cid)
        if not c:
            raise ValueError("That connection no longer exists.")
        name = str(name or "").strip()
        if not LNAME.match(name) or name.lower() == datalayer.FULL:
            raise ValueError("A layer name is letters, digits, space . _ - (and not 'full').")
        lay = datalayer.clean_layer(layer)
        if rename and rename != name:
            c["layers"].pop(rename, None)
        c["layers"][name] = lay
        self._bump(c, by)
        self._save()
        return lay

    def delete_layer(self, cid, name, by=""):
        c = self.conn(cid)
        if c and c["layers"].pop(name, None) is not None:
            self._bump(c, by)
            self._save()
            return True
        return False

    def visible(self, eff):
        """The shared connections a person sees, as their Data Studio lists them."""
        out = []
        for c in self.conns():
            ln = access.layer_for(eff, c["id"])
            if ln and (ln == datalayer.FULL or ln in c.get("layers", {})):
                out.append({"id": PREFIX + c["id"], "name": c["name"], "driver": c["driver"] if c["driver"] != "other" else _url_driver(c), "layer": ln})
        return out

    # ---- running (blocking: call in a thread)
    def fields(self, c):
        return {k: c.get(k, "") for k in ("driver", "host", "port", "user", "password", "database", "options", "url") if c.get(k)}

    def run(self, c, req, timeout=120, rid=None):
        req = dict(req, conn=self.fields(c))
        py = c.get("python") or sys.executable
        try:
            p = subprocess.Popen([py, "-I", RUNNER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                                 errors="replace", cwd=os.path.dirname(self.path))
        except OSError as e:
            return {"ok": False, "error": "cannot start %s: %s" % (py, e)}
        if rid:
            with self.lock:
                self.runs[rid] = p
        try:
            o, e = p.communicate(json.dumps(req), timeout=timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()
            return {"ok": False, "error": "Timed out after %d s. The query was stopped." % timeout}
        finally:
            if rid:
                with self.lock:
                    self.runs.pop(rid, None)
        if p.returncode in (-9, -15):
            return {"ok": False, "error": "Stopped.", "stopped": True}
        try:
            return json.loads((o or "").strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"ok": False, "error": ((e or o or "the runner gave no answer").strip())[-800:]}

    def cancel(self, rid):
        with self.lock:
            p = self.runs.get(rid)
        if p and p.poll() is None:
            p.terminate()
            return True
        return False

    def _sem(self, c):
        s = self.sems.get(c["id"])
        if s is None or s[0] != c.get("max_parallel", 8):
            s = self.sems[c["id"]] = (c.get("max_parallel", 8), asyncio.Semaphore(c.get("max_parallel", 8)))
        return s[1]

    # ---- a person's call (from their server, through the loopback door)
    async def call(self, who, eff, sid, req, timeout=120, rid=None, show_sql=False):
        """WHO: {"user", "groups"}. EFF: their access.effective(). -> the runner's answer, filtered / secured for their layer."""
        c = self.conn(sid)
        act = str(req.get("action") or "")
        if not c:
            return {"ok": False, "error": "That shared connection no longer exists."}
        lname = access.layer_for(eff, c["id"])
        if not lname or (lname != datalayer.FULL and lname not in c.get("layers", {})):
            self.stats["denied"] += 1
            self.audit(who, c, lname, act, req.get("sql"), {"ok": False, "error": "no access"})
            return {"ok": False, "error": "You have no access to %s. Ask the AI Suite admin." % c["name"], "denied": True}
        ldata = {"full": True} if lname == datalayer.FULL else c["layers"][lname]
        layer = datalayer.Layer(ldata, lname)
        loop = asyncio.get_running_loop()
        self.stats["calls"] += 1
        if act in ("tables", "columns", "digest"):
            q = {k: req.get(k) for k in ("catalog", "schema", "table", "schema_given", "max_tables", "max_columns", "budget") if req.get(k) not in (None, "")}
            q["action"] = act
            key = json.dumps([c["id"], c.get("v"), q], sort_keys=True, default=str)
            r = self.meta.get(key, self.meta_ttl) if self.meta_ttl else None
            if r is None:
                async with self._sem(c):
                    r = await loop.run_in_executor(None, self.run, c, q, min(timeout, 120))
                if r.get("ok") and self.meta_ttl:
                    self.meta.put(key, r)
            return datalayer.filter_answer(layer, act, r, str(req.get("catalog") or ""), str(req.get("schema") or ""), str(req.get("table") or ""))
        if act != "query":
            return {"ok": False, "error": "A shared connection is read-only: %s is not available on it." % (act or "that")}
        q = {"action": "query", "sql": str(req.get("sql") or ""), "limit": req.get("limit") or 1000, "params": req.get("params") or {},
             "catalog": str(req.get("catalog") or ""), "schema": str(req.get("schema") or ""), "strict": bool(req.get("strict")),
             "readonly": True, "layer": ldata, "layer_name": lname, "who": {"user": who.get("user", ""), "groups": list(who.get("groups") or [])},
             "salt": c.get("salt", ""), "functions": c.get("functions") or [], "show_sql": bool(show_sql)}
        personal = any("{user}" in (r.get("where") or "") or "{groups}" in (r.get("where") or "") for r in layer.trules)
        key = hashlib.sha256(json.dumps([c["id"], c.get("v"), lname, [q["who"]] if personal else "", q["sql"], q["params"], q["limit"], q["catalog"],
                                         q["schema"], q["strict"], q["show_sql"]], sort_keys=True, default=str).encode("utf-8")).hexdigest()
        ttl = int(c.get("cache_seconds", 60) or 0)
        if ttl and not show_sql:
            hit = self.results.get(key, ttl)
            if hit is not None:
                self.audit(who, c, lname, act, q["sql"], hit, cached=True)
                return dict(hit, cached=True)
        t0 = time.time()
        async with self._sem(c):
            r = await loop.run_in_executor(None, self.run, c, q, timeout, rid)
        r.setdefault("ms", int((time.time() - t0) * 1000))
        if r.get("denied"):
            self.stats["denied"] += 1
        elif not r.get("ok"):
            self.stats["errors"] += 1
        self.audit(who, c, lname, act, q["sql"], r)
        if ttl and r.get("ok") and not show_sql:
            self.results.put(key, r)
        return r

    def audit(self, who, c, lname, act, sql, r, cached=False):
        rec = {"t": int(time.time()), "user": who.get("user", ""), "conn": c.get("name"), "id": c.get("id"), "layer": lname, "action": act,
               "ok": bool(r.get("ok")), "rows": len(r.get("rows") or []) if r.get("ok") else None, "ms": r.get("ms"), "cached": cached}
        if sql:
            rec["sql"] = str(sql)[:2000]
        if not r.get("ok"):
            rec["error"] = str(r.get("error") or "")[:300]
        try:
            if os.path.exists(self.audit_path) and os.path.getsize(self.audit_path) > 20 * 1048576:
                os.replace(self.audit_path, self.audit_path + ".1")
            fd = os.open(self.audit_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        except OSError as e:
            self.log("could not write the data audit log:", e)

    def audit_tail(self, n=40):
        try:
            with open(self.audit_path, "rb") as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - 256 * 1024))
                lines = f.read().decode("utf-8", "replace").splitlines()[-n:]
        except OSError:
            return []
        out = []
        for ln in reversed(lines):
            try:
                out.append(json.loads(ln))
            except ValueError:
                pass
        return out

    # ---- the catalog sheet
    def export_csv(self, cid, catalog="", schema=""):
        """Blocking. -> (CSV text, truncated)."""
        c = self.conn(cid)
        if not c:
            raise ValueError("That connection no longer exists.")
        r = self.run(c, {"action": "catalog", "catalog": catalog, "schema": schema}, 330)
        if not r.get("ok"):
            raise ValueError(str(r.get("error") or "the catalog could not be read") + ((" (install: %s)" % r["command"]) if r.get("command") else ""))
        return datalayer.export_csv(r.get("rows") or [], c.get("layers") or {}), bool(r.get("truncated"))

    def import_csv(self, cid, text, by=""):
        c = self.conn(cid)
        if not c:
            raise ValueError("That connection no longer exists.")
        layers, names = datalayer.import_csv(text, c.get("layers") or {})
        c["layers"] = layers
        self._bump(c, by)
        self._save()
        return names


def _url_driver(c):
    u = str(c.get("url") or "")
    return u.split("://")[0].split("+")[0] if "://" in u else "other"
