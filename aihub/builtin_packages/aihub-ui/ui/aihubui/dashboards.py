"""Dashboards: a page a chat built from Data Studio queries, kept in the sidebar, refreshed from the databases, published as a Space and
refreshed on a schedule by a work.

A dashboard = an HTML template + named READ-ONLY queries (connection + SQL). Refreshing runs every query (Data Studio's runner, forced
read-only) and writes index.html = the template with the rows injected at the top of <head>:
    <script id="aihub-data" type="application/json">{"sales": {"columns": [...], "rows": [[...]], ...}, "_refreshed": "..."}</script>
    <script>window.AIHUB_DATA = JSON.parse(...)</script>
so the page always draws today's data. Files live in ~/.aihub/ui/dashboards/<id>/ (meta.json, page.html, index.html, assets)."""
import json
import os
import re
import shutil
import threading
import time
import uuid

from . import sqlstudio, store
from .webconst import STATIC

ID = re.compile(r"^[a-f0-9]{10}$")
QNAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,39}$")
MAX_HTML = 4 * 1024 * 1024
MAX_QUERIES = 12
ROWS, ROWS_MAX = 1000, 5000
ECHARTS = "echarts.min.js"                                               # a page that names it gets the vendored copy (no CDN: works in a Space)
DATA_TAG = re.compile(r"<script\b[^>]*\bid=[\"']aihub-data[\"'][^>]*>.*?</script>\s*(<script>window\.AIHUB_DATA\b.*?</script>)?", re.S | re.I)
_lock = threading.Lock()
_busy = {}

GUIDE = """# Dashboards in AI Hub UI
A dashboard is a page the user keeps: it shows in the sidebar under Dashboards, refreshes its data from Data Studio, can be published as a
Space and refreshed on a schedule. Make one when the user wants a dashboard / report they will look at again (not for a one-off chart: use ```echarts).

1. Explore with `{SQL_CLI} schema CONN` and `{SQL_CLI} query CONN "SELECT ..."` until the queries are right. Aggregate in the database
   (a dashboard query returns at most a few thousand rows; usually tens).
2. Write ONE self-contained HTML template in the working folder (say dashboard.html). Its data is NOT inline: at load time
   `window.AIHUB_DATA` holds every query's result: `AIHUB_DATA.<name> = {"columns": ["month", "revenue"], "rows": [["2024-01", 1200.5], ...],
   "truncated": false, "error": ""}` and `AIHUB_DATA._refreshed` (ISO time). Build everything from it (KPI tiles, tables, charts), and show
   a query's `error` instead of breaking. For charts use ECharts from `<script src="echarts.min.js"></script>` (a local copy is provided;
   no CDN, no other network: the page also runs as a Space). Use CSS variables and system fonts; it must look right at 360-1600 px wide.
   For a quick look before saving, a sample `window.AIHUB_DATA = {...}` script is fine: the saved dashboard replaces it with real rows.
3. Write a spec file (dashboard.json):
   {"title": "Sales overview", "description": "one line", "html": "dashboard.html",
    "queries": [{"name": "monthly", "conn": "<connection name>", "sql": "SELECT ...", "limit": 1000}]}
   Query names are identifiers ([A-Za-z_][A-Za-z0-9_]*). Read-only SELECTs only (they run read-only anyway).
4. Run `{SQL_CLI} dash save dashboard.json`. It runs the queries, saves the dashboard and prints its id; it appears in the sidebar at once.
   To change it later, edit the files and run `{SQL_CLI} dash save dashboard.json --id ID` (the same id keeps its Space and schedule).
5. Tell the user it is in the sidebar, and that the dashboard page has Publish to Space and Schedule refresh buttons. Never publish or
   schedule yourself; offer it.
"""


def _dir(*a):
    return store.ui_dir("dashboards", *a)


def _read(did):
    if not ID.match(str(did or "")):
        return None
    try:
        with open(os.path.join(_dir(), did, "meta.json"), encoding="utf-8") as f:
            m = json.load(f)
        return m if isinstance(m, dict) else None
    except (OSError, ValueError):
        return None


def _write(m):
    store._write(os.path.join(_dir(), m["id"], "meta.json"), m)


def folder(did):
    return os.path.join(_dir(), did) if ID.match(str(did or "")) else None


def get(did):
    return _read(did)


def items():
    """Every dashboard, newest first (no rows)."""
    out = []
    try:
        names = os.listdir(_dir())
    except OSError:
        return out
    for n in names:
        m = _read(n)
        if m:
            out.append(m)
    return sorted(out, key=lambda m: -(m.get("updated") or 0))


def clean_queries(qs):
    if not isinstance(qs, list) or not qs:
        raise ValueError("a dashboard needs at least one query: [{name, conn, sql}]")
    if len(qs) > MAX_QUERIES:
        raise ValueError("at most %d queries" % MAX_QUERIES)
    out, seen = [], set()
    for q in qs:
        if not isinstance(q, dict):
            raise ValueError("each query is {name, conn, sql}")
        name, conn, sql = str(q.get("name") or "").strip(), str(q.get("conn") or "").strip(), str(q.get("sql") or "").strip()
        if not QNAME.match(name):
            raise ValueError("query name %r: letters, digits and _ (start with a letter)" % name)
        if name in seen:
            raise ValueError("two queries are named %s" % name)
        if not conn or not sql or len(sql) > 20000:
            raise ValueError("query %s needs conn and sql (max 20000 characters)" % name)
        try:
            limit = max(1, min(int(q.get("limit") or ROWS), ROWS_MAX))
        except (TypeError, ValueError):
            limit = ROWS
        sqlstudio.resolve(conn)                                          # raises ValueError for an unknown connection
        seen.add(name)
        out.append({"name": name, "conn": conn, "sql": sql, "limit": limit})
    return out


def save(box, title, page, queries, chat="", description="", did=""):
    """Create (no DID) or update a dashboard, then refresh it. -> meta."""
    title = " ".join(str(title or "").split())[:120] or "Dashboard"
    page = str(page or "")
    if "<" not in page or len(page.encode("utf-8")) > MAX_HTML:
        raise ValueError("the dashboard needs its HTML template (max 4 MB)")
    qs = clean_queries(queries)
    with _lock:
        m = _read(did) if did else None
        if did and not m:
            raise ValueError("no dashboard %s" % did)
        now = time.time()
        if not m:
            m = {"id": uuid.uuid4().hex[:10], "created": now}
        m.update(title=title, description=" ".join(str(description or "").split())[:300], queries=qs, updated=now)
        if chat and store.ID.match(str(chat)):
            m["chat"] = chat
        os.makedirs(_dir(m["id"]), exist_ok=True)
        with open(os.path.join(_dir(m["id"]), "page.html"), "w", encoding="utf-8") as f:
            f.write(page)
        _write(m)
    return refresh(box, m["id"])


def _inject(page, data):
    blob = json.dumps(data, ensure_ascii=False, default=str).replace("</", "<\\/").replace("<!--", "<\\!--")
    tag = ('<script id="aihub-data" type="application/json">%s</script>'
           '<script>window.AIHUB_DATA = JSON.parse(document.getElementById("aihub-data").textContent);</script>' % blob)
    page = DATA_TAG.sub("", page)
    m = re.search(r"<head\b[^>]*>", page, re.I)
    if m:
        return page[:m.end()] + tag + page[m.end():]
    m = re.search(r"<html\b[^>]*>", page, re.I)
    return page[:m.end()] + "<head>" + tag + "</head>" + page[m.end():] if m else tag + page


def run_query(box, q):
    try:
        c = sqlstudio.resolve(q["conn"])
        r = sqlstudio.call(box, c["id"], {"action": "query", "sql": q["sql"], "limit": q.get("limit") or ROWS, "force_ro": True}, 180)
    except Exception as e:                                               # one broken query never stops the others
        return {"columns": [], "rows": [], "truncated": False, "error": "%s" % e}
    if not r.get("ok"):
        return {"columns": [], "rows": [], "truncated": False, "error": str(r.get("error") or "failed")[:600]}
    return {"columns": r.get("columns") or [], "rows": r.get("rows") or [], "truncated": bool(r.get("truncated")), "error": "", "ms": r.get("ms")}


def refresh(box, did):
    """Run every query and rewrite index.html. -> meta (with `rows` per query and `errors`)."""
    m = _read(did)
    if not m:
        raise ValueError("no dashboard %s" % did)
    with _lock:
        lk = _busy.setdefault(did, threading.Lock())
    with lk:
        d = _dir(did)
        try:
            with open(os.path.join(d, "page.html"), encoding="utf-8") as f:
                page = f.read()
        except OSError:
            raise ValueError("dashboard %s has no page" % did)
        data, stats, errors = {}, {}, []
        for q in m.get("queries") or []:
            r = run_query(box, q)
            data[q["name"]] = r
            stats[q["name"]] = len(r["rows"])
            if r["error"]:
                errors.append("%s: %s" % (q["name"], r["error"][:200]))
        data["_refreshed"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        if ECHARTS in page:
            src = os.path.join(STATIC, "vendor", "lazy", ECHARTS)
            dst = os.path.join(d, ECHARTS)
            try:
                if not os.path.exists(dst) or os.path.getsize(dst) != os.path.getsize(src):
                    shutil.copyfile(src, dst)
            except OSError:
                pass
        tmp = os.path.join(d, "index.html.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(_inject(page, data))
        os.replace(tmp, os.path.join(d, "index.html"))
        with _lock:
            m = _read(did) or m
            m.update(refreshed=time.time(), rows=stats, errors=errors)
            _write(m)
    return m


def set_fields(did, **kw):
    with _lock:
        m = _read(did)
        if not m:
            raise ValueError("no dashboard %s" % did)
        m.update(kw)
        _write(m)
        return m


def delete(did):
    d = folder(did)
    if d:
        shutil.rmtree(d, ignore_errors=True)


def guide_path():
    """The dashboards guide file (written when missing or changed) for a chat that works with data."""
    from . import chat
    return chat._guide("dashboards", GUIDE.replace("{SQL_CLI}", chat.sql_cli()))
