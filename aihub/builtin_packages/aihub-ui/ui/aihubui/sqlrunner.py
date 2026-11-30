#!/usr/bin/env python3
"""Data Studio runner: one JSON request on stdin, one JSON answer (last stdout line). Runs in the connection's Python environment so the
drivers installed there are found. Actions: test, tables, columns, digest, query, import, catalog (every table and column, for the AI Suite catalog sheet). Never prints the password;
secrets only live in memory. A request with a `layer` (AI Suite shared connections) runs every statement through datalayer.secure_script() first:
the database only ever sees the checked, rewritten statement. A SQLite file works without SQLAlchemy (stdlib sqlite3) for everything but import."""
import hashlib
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "lib"))
if sys.prefix == getattr(sys, "base_prefix", sys.prefix):
    # we run with -I, which hides the user site-packages; pip installs there when the Python's own folder is not writable
    # (Windows: Program Files / Microsoft Store Python), so without this a driver that was just installed is "missing" again
    try:
        import site
        _us = site.getusersitepackages()
        if _us and os.path.isdir(_us) and _us not in sys.path:
            site.addsitedir(_us)
    except Exception:
        pass


def _datalayer():
    """aihubui/datalayer.py, loaded by path: this folder is not put on sys.path (its module names could shadow a driver's imports)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("aihub_datalayer", os.path.join(HERE, "datalayer.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def secured(dialect, req, dcat, dsch, cols_of):
    """The statements of req['sql'] as the layer lets them run (answers and exits when the layer refuses)."""
    dl = _datalayer()
    who = req.get("who") if isinstance(req.get("who"), dict) else {}
    try:
        return dl.secure_script(str(req.get("sql") or ""), dialect, dl.Layer(req.get("layer") or {}, str(req.get("layer_name") or "")),
                                {"default_catalog": dcat, "default_schema": dsch, "columns_of": cols_of, "user": who.get("user") or "",
                                 "groups": who.get("groups") or [], "salt": str(req.get("salt") or ""), "functions": req.get("functions") or []})
    except dl.Denied as e:
        out(ok=False, error="Data layer: %s." % e, denied=True)


def md5_udf(salt):
    return lambda v: None if v is None else hashlib.md5((salt + str(v)).encode("utf-8")).hexdigest()


def default_catalog(eng, cat):
    """The catalog an unqualified table is read from (what the layer's catalog rules are checked against)."""
    d = eng.dialect.name
    if d == "sqlite":
        return ""
    if d in ("mysql", "mariadb"):
        return cat or ""
    if d == "bigquery":
        return str(eng.url.host or "")
    return str(eng.url.database or "").split("/")[0]


def out(**k):
    sys.stdout.write("\n" + json.dumps(k, ensure_ascii=False, default=str) + "\n")
    sys.stdout.flush()
    sys.exit(0)


def cell(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return v if v == v and v not in (float("inf"), float("-inf")) else str(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        b = bytes(v)
        return "\\x" + b[:32].hex() + ("…" if len(b) > 32 else "")
    return str(v)


def split(sql):
    """Statements split on ';' outside quotes and comments."""
    res, cur, i, n = [], [], 0, len(sql)
    while i < n:
        c = sql[i]
        if c in "'\"`":
            j = i + 1
            while j < n:
                if sql[j] == c:
                    if j + 1 < n and sql[j + 1] == c:
                        j += 2
                        continue
                    break
                j += 1
            cur.append(sql[i:j + 1])
            i = j + 1
        elif sql.startswith("--", i):
            j = sql.find("\n", i)
            j = n if j < 0 else j
            cur.append(sql[i:j])
            i = j
        elif sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            j = n if j < 0 else j + 2
            cur.append(sql[i:j])
            i = j
        elif c == ";":
            res.append("".join(cur))
            cur = []
            i += 1
        else:
            cur.append(c)
            i += 1
    res.append("".join(cur))
    return [s.strip() for s in res if re.sub(r"--[^\n]*|/\*.*?\*/", "", s, flags=re.S).strip()]


def param_spans(sql):
    """[(start, end, name)] of `:name` bind parameters outside quotes and comments (`::cast` and `:1` are not parameters)."""
    res, i, n = [], 0, len(sql)
    while i < n:
        c = sql[i]
        if c in "'\"`":
            j = i + 1
            while j < n:
                if sql[j] == c:
                    if j + 1 < n and sql[j + 1] == c:
                        j += 2
                        continue
                    break
                j += 1
            i = j + 1
        elif sql.startswith("--", i):
            j = sql.find("\n", i)
            i = n if j < 0 else j
        elif sql.startswith("/*", i):
            j = sql.find("*/", i + 2)
            i = n if j < 0 else j + 2
        elif c == ":":
            if sql.startswith("::", i):
                i += 2
                continue
            m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", sql[i + 1:i + 80])
            if m and (i == 0 or sql[i - 1] not in ":\\" and not (sql[i - 1].isalnum() or sql[i - 1] == "_")):
                res.append((i, i + 1 + m.end(), m.group(0)))
                i += 1 + m.end()
            else:
                i += 1
        else:
            i += 1
    return res


_SA_BIND = re.compile(r"(?<![:\w\x5c]):(\w+)(?!:)")          # what sqlalchemy.text() takes for a bind parameter (it ignores quotes and comments)


def bind_sql(sql, params):
    """-> (text for sqlalchemy.text(), {name: value}) or None when no parameter of PARAMS is used.
    Only real parameters stay `:name`; every other colon text() would misread (inside quotes, comments, unknown names) is escaped."""
    real = {a: n for a, _, n in param_spans(sql) if n in params}
    if not real:
        return None
    text = _SA_BIND.sub(lambda m: m.group(0) if real.get(m.start()) == m.group(1) else "\\" + m.group(0), sql)
    return text, {n: params[n] for n in real.values()}


SYSTEM_SCHEMAS = {"information_schema", "mysql", "performance_schema", "sys", "__internal_schema", "_statistics_", "pg_catalog"}


def first_schema(schemas):
    """A database to show when the login names none (MySQL / Doris / StarRocks fail with "No database selected" otherwise)."""
    for s in schemas:
        if str(s).lower() not in SYSTEM_SCHEMAS:
            return s
    return schemas[0] if schemas else None


def user_schemas(schemas):
    return [s for s in schemas if str(s).lower() not in SYSTEM_SCHEMAS]


def list_schemas(eng, insp):
    """Databases / schemas of the login, real ones first. MySQL-protocol servers (Doris / StarRocks) that reject SHOW SCHEMAS: SHOW DATABASES."""
    names = []
    try:
        names = [str(s) for s in insp.get_schema_names()]
    except Exception:
        pass
    if not names and eng.dialect.name == "mysql":
        try:
            with eng.connect() as cn:
                names = [str(r[0]) for r in cn.exec_driver_sql("SHOW DATABASES").fetchall()]
        except Exception:
            pass
    return user_schemas(names) + [s for s in names if s not in user_schemas(names)]


def mysql_catalogs(eng):
    """Doris / StarRocks catalogs over the MySQL protocol: [names], or None on plain MySQL (no SHOW CATALOGS)."""
    try:
        with eng.connect() as cn:
            r = cn.exec_driver_sql("show catalogs")
            keys = [str(k).lower() for k in r.keys()]
            i = keys.index("catalogname") if "catalogname" in keys else keys.index("catalog") if "catalog" in keys else 0
            names = [str(row[i]) for row in r.fetchall()]
        return names or None
    except Exception:
        return None


def use_catalog(sa, eng, cat, db=""):
    """Every new connection of ENG switches to catalog CAT first (Doris: SWITCH, StarRocks: SET CATALOG), then to database DB (USE)."""
    bq = lambda n: "`%s`" % n.replace("`", "``")

    @sa.event.listens_for(eng, "connect")
    def _switch(dbapi_con, _rec):
        cur = dbapi_con.cursor()
        try:
            if cat:
                try:
                    cur.execute("SWITCH " + bq(cat))
                except Exception:
                    cur.execute("SET CATALOG " + bq(cat))
            if db:
                cur.execute("USE " + bq(db))
        finally:
            cur.close()


NODB_HINT = (" Pick a database in the Schema panel (queries run in it), write the table as database.table, or set Database on the connection"
             " (Doris / StarRocks external catalog: catalog.database).")


IMPORT_TYPES = ("text", "integer", "real", "boolean", "date", "timestamp")


def _when(v, kind):
    """An ISO date / datetime string -> date / datetime (SQLAlchemy's Date / DateTime want objects); anything else unchanged."""
    import datetime as dt
    if not isinstance(v, str) or not v.strip():
        return None if isinstance(v, str) else v
    t = v.strip().replace("Z", "+00:00").replace(" ", "T", 1)
    try:
        d = dt.datetime.fromisoformat(t)
    except ValueError:
        try:
            d = dt.datetime.fromisoformat(t[:10])
        except ValueError:
            return v
    return d.date() if kind == "date" else d


def import_rows(sa, eng, req):
    """Rows from a file (parsed in the browser) into a table. mode: create (new table), replace (drop + create), append (existing table).
    The browser sends big files in several requests: the first one carries the mode, the next ones append."""
    if req.get("readonly"):
        raise ValueError("This connection is read-only: importing is turned off.")
    name, sch = str(req.get("table") or "").strip(), (str(req.get("schema") or "").strip() or None)
    if not name:
        raise ValueError("Give the table a name.")
    mode = str(req.get("mode") or "create")
    cols = [x for x in (req.get("columns") or []) if isinstance(x, dict) and str(x.get("name") or "").strip()]
    rows = [r for r in (req.get("rows") or []) if isinstance(r, list)]
    if not cols:
        raise ValueError("The file has no columns.")
    names = [str(x["name"]).strip() for x in cols]
    if len(set(n.lower() for n in names)) != len(names):
        raise ValueError("Two columns have the same name.")
    T = {"text": sa.UnicodeText, "integer": sa.BigInteger, "real": sa.Float, "boolean": sa.Boolean, "date": sa.Date, "timestamp": sa.DateTime}
    kinds = [x.get("type") if x.get("type") in IMPORT_TYPES else "text" for x in cols]
    insp = sa.inspect(eng)
    exists = insp.has_table(name, schema=sch)
    md = sa.MetaData()
    with eng.begin() as cn:
        if mode == "append":
            if not exists:
                raise ValueError("There is no table %s to append to." % name)
            t = sa.Table(name, md, autoload_with=cn, schema=sch)
            have = {c.name.lower(): c for c in t.columns}
            extra = [n for n in names if n.lower() not in have]
            if extra:
                raise ValueError("Not in table %s: %s. Rename them in the preview or import into a new table." % (name, ", ".join(extra[:12])))
            names = [have[n.lower()].name for n in names]
            kinds = []
            for n in names:
                try:
                    pt = t.columns[n].type.python_type.__name__
                except Exception:
                    pt = ""
                kinds.append("timestamp" if pt == "datetime" else "date" if pt == "date" else "")
        else:
            if exists and mode != "replace":
                raise ValueError("Table %s already exists. Pick Replace or Append." % name)
            t = sa.Table(name, md, *[sa.Column(n, T[k]()) for n, k in zip(names, kinds)], schema=sch)
            if exists:
                t.drop(cn)
            t.create(cn)
        when = [(i, k) for i, k in enumerate(kinds) if k in ("date", "timestamp")]
        n = 0
        for i in range(0, len(rows), 1000):
            batch = []
            for r in rows[i:i + 1000]:
                r = (list(r) + [None] * len(names))[:len(names)]
                for j, k in when:
                    r[j] = _when(r[j], k)
                batch.append(dict(zip(names, r)))
            if batch:
                cn.execute(t.insert(), batch)
                n += len(batch)
    return {"rows": n, "table": name, "created": mode != "append"}


def lite(act, req, c, ad):
    """A SQLite file with only the standard library (no SQLAlchemy in this Python): test, tables, columns, digest, catalog, query."""
    import sqlite3
    import urllib.parse
    path, u = str(c.get("database") or ""), str(c.get("url") or "")
    if u.startswith("sqlite:///"):
        path = u[len("sqlite:///"):]
    if not path:
        out(ok=False, error="Set the database file of this SQLite connection.")
    t0 = time.time()
    ro = bool(req.get("readonly")) or req.get("layer") is not None or act != "query"
    try:
        cn = sqlite3.connect("file:%s?mode=ro" % urllib.parse.quote(os.path.abspath(path)), uri=True) if ro else sqlite3.connect(path)
    except sqlite3.Error as e:
        out(ok=False, error="cannot open %s: %s" % (path, e))
    if ro:
        cn.execute("PRAGMA query_only = ON")
    cn.create_function("aihub_md5", 1, md5_udf(str(req.get("salt") or "")))
    qi = lambda n: '"%s"' % str(n).replace('"', '""')

    def tabs():
        return sorted(((str(r[0]), "view" if r[1] == "view" else "table") for r in
                       cn.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'")), key=lambda t: t[0].lower())

    def cols(t):
        return [{"name": r[1], "type": r[2] or "", "null": not r[3], "pk": bool(r[5])} for r in cn.execute("PRAGMA table_info(%s)" % qi(t))]
    try:
        if act == "test":
            out(ok=True, dialect="sqlite", server=sqlite3.sqlite_version, sqlglot=_datalayer().sqlglot_version(), ms=int((time.time() - t0) * 1000))
        if act == "tables":
            if str(req.get("schema") or "main") != "main":
                out(ok=True, schemas=["main"], schema=req.get("schema"), tables=[], more=False, dcat="", dschema=req.get("schema"))
            t = [{"name": n, "kind": k} for n, k in tabs()]
            out(ok=True, schemas=["main"], schema="main", tables=t[:2000], more=len(t) > 2000, catalogs=None, catalog=None, dcat="", dschema="main")
        if act == "columns":
            out(ok=True, columns=cols(str(req.get("table") or "")), schema="main", table=str(req.get("table") or ""), dcat="")
        if act == "digest":
            max_t, max_c, want = int(req.get("max_tables") or 60), int(req.get("max_columns") or 40), str(req.get("table") or "").lower()
            names = [t for t in tabs() if not want or want in t[0].lower()]
            out_t = []
            for n, kind in names[:max_t]:
                cs = cols(n)
                fks = {}
                for r in cn.execute("PRAGMA foreign_key_list(%s)" % qi(n)):
                    f = fks.setdefault(r[0], {"cols": [], "to": r[2], "to_cols": []})
                    f["cols"].append(r[3])
                    f["to_cols"].append(r[4])
                out_t.append({"name": n, "kind": kind, "columns": [{"name": x["name"], "type": x["type"], "pk": x["pk"]} for x in cs[:max_c]],
                              "more_columns": max(0, len(cs) - max_c), "fks": list(fks.values())[:12]})
            out(ok=True, dialect="sqlite", schemas=["main"], schema="main", tables=out_t, total=len(names), dcat="", dschema="main",
                ms=int((time.time() - t0) * 1000))
        if act == "catalog":
            rows = []
            for n, kind in tabs():
                cs = cols(n)
                rows += [["", "main", n, kind, x["name"], x["type"]] for x in cs] or [["", "main", n, kind, "", ""]]
            out(ok=True, catalog="", rows=rows, truncated=False, ms=int((time.time() - t0) * 1000))
        if act == "query":
            limit = max(1, min(int(req.get("limit") or 1000), 50000))
            cache = {}

            def cols_of(cat, sch, t):
                if cat or str(sch or "main").lower() != "main":
                    return None
                if t not in cache:
                    cache[t] = [x["name"] for x in cols(t)] or None
                return cache[t]
            layered = req.get("layer") is not None
            stmts = secured("sqlite", req, "", str(req.get("schema") or "main"), cols_of) if layered else split(str(req.get("sql") or ""))
            if not stmts:
                out(ok=False, error="Write a statement first.")
            params = req.get("params") if isinstance(req.get("params"), dict) else {}
            res, done = {"columns": [], "rows": [], "rowcount": None, "truncated": False}, 0
            for st in stmts:
                if (req.get("readonly") or layered) and not ad.is_query(st):
                    out(ok=False, error="This connection is read-only: only SELECT / WITH / SHOW / EXPLAIN style statements run.")
                names = {n for _, _, n in param_spans(st)}
                missing = sorted(names - set(params)) if req.get("strict") else []
                if missing:
                    out(ok=False, error="Parameter without a value: " + ", ".join(":" + m for m in missing))
                cur = cn.execute(st, {n: params.get(n) for n in names}) if names else cn.execute(st)
                done += 1
                if cur.description:
                    rows = cur.fetchmany(limit + 1)
                    res = {"columns": [d[0] for d in cur.description], "rows": [[cell(v) for v in row] for row in rows[:limit]], "rowcount": None,
                           "truncated": len(rows) > limit}
                else:
                    res = {"columns": [], "rows": [], "rowcount": cur.rowcount, "truncated": False}
                if not ro:
                    cn.commit()
            extra = {"secured": stmts} if layered and req.get("show_sql") else {}
            out(ok=True, statements=done, ms=int((time.time() - t0) * 1000), **dict(res, **extra))
        out(ok=False, error="unknown action")
    except SystemExit:
        raise
    except Exception as e:
        out(ok=False, error=str(e)[:1500], ms=int((time.time() - t0) * 1000))


def main():
    req = json.loads(sys.stdin.read() or "{}")
    try:
        import aihub_data as ad
    except Exception as e:
        out(ok=False, error="cannot load the data helpers: %s" % e)
    act, c = req.get("action"), req.get("conn") or {}
    if str(c.get("driver") or "") == "mongodb":                          # not SQL: its own runner (pymongo, shell-style statements)
        sys.path.insert(0, HERE)
        import mongorunner
        mongorunner.handle(act, req, c, out, ad)
    if str(c.get("driver") or "") == "sqlite" and act != "import" and not ad.has("sqlalchemy"):
        lite(act, req, c, ad)
    cat = str(req.get("catalog") or "").strip()
    if cat and act != "query" and str(c.get("driver") or "") == "trino" and not str(c.get("url") or "").strip():
        c = dict(c, database=cat)                                         # Trino: one connection per catalog, picked in the tree
    try:
        eng = ad.engine(c)
    except ad.Missing as e:
        pips = list(e.pips)
        if any(p.startswith("sqlalchemy") for p in pips):                 # one hint for everything: the core AND the driver of this database
            key = ad.driver_of(str(c.get("url") or "").split("://")[0]) if "://" in str(c.get("url") or "") else str(c.get("driver") or "")
            drv = (ad.DRIVERS.get(key) or {})
            if drv.get("pip") and not ad.has(drv.get("module") or "") and drv["pip"] not in pips:
                pips.append(drv["pip"])
        out(ok=False, error=str(e).split(" Install with")[0], missing=pips, command=ad.install_command(pips))
    except Exception as e:
        out(ok=False, error=str(e)[:600])
    sa = ad.need("sqlalchemy")
    layered = act == "query" and req.get("layer") is not None
    if layered and eng.dialect.name == "sqlite":
        @sa.event.listens_for(eng, "connect")
        def _udf(dbapi_con, _rec):
            dbapi_con.create_function("aihub_md5", 1, md5_udf(str(req.get("salt") or "")))
    dcat = default_catalog(eng, cat)
    if eng.dialect.name == "mysql":
        # the Schema panel's pick: a login without a database (Doris / StarRocks / MySQL) fails "No database selected" on plain table names
        use_db = str(req.get("schema") or "").strip() if act == "query" and not eng.url.database else ""
        if cat or use_db:
            use_catalog(sa, eng, cat, use_db)
    t0 = time.time()
    try:
        if act == "test":
            with eng.connect() as cn:
                ver = ""
                try:
                    ver = str(cn.exec_driver_sql("select version()").scalar() or "")
                except Exception:
                    try:
                        cn.rollback()
                        ver = str(cn.exec_driver_sql("select sqlite_version()").scalar() or "")
                    except Exception:
                        pass
            out(ok=True, dialect=eng.dialect.name, server=ver[:160], sqlglot=_datalayer().sqlglot_version(), ms=int((time.time() - t0) * 1000))
        if act == "tables":
            catalogs, cur = None, cat
            if eng.dialect.name == "trino":                               # several catalogs behind one login: list them, no database needed
                with eng.connect() as cn:
                    catalogs = sorted(str(r[0]) for r in cn.exec_driver_sql("show catalogs").fetchall())
                if not cur:
                    cur = (str(c.get("database") or "").split("/")[0].strip()) or ""
                if not cur:
                    out(ok=True, catalogs=catalogs, catalog="", schemas=[], schema=None, tables=[], more=False)
            elif eng.dialect.name == "mysql":
                catalogs = mysql_catalogs(eng)
                if catalogs and len(catalogs) < 2:
                    catalogs = None                                       # one catalog: nothing to pick
                elif catalogs and not cur:
                    cur = "internal" if "internal" in catalogs else "default_catalog" if "default_catalog" in catalogs else catalogs[0]
            insp = sa.inspect(eng)
            schemas = list_schemas(eng, insp)[:300]
            sch = req.get("schema") or None
            if sch is None and not req.get("schema_given"):
                sch = getattr(insp, "default_schema_name", None)
            if sch is None and eng.dialect.name == "mysql":
                if not req.get("schema_given") and len(user_schemas(schemas)) == 1:
                    sch = user_schemas(schemas)[0]                        # one real database: open it
                else:
                    out(ok=True, schemas=schemas, schema=None, tables=[], more=False, catalogs=catalogs, catalog=cur, pick=True)
            try:
                tabs = [{"name": n, "kind": "table"} for n in insp.get_table_names(schema=sch)]
            except Exception as e:
                if not schemas:
                    raise
                out(ok=True, schemas=schemas, schema=sch, tables=[], more=False, catalogs=catalogs, catalog=cur,
                    note=str(getattr(e, "orig", None) or e)[:300])
            try:
                tabs += [{"name": n, "kind": "view"} for n in insp.get_view_names(schema=sch)]
            except Exception:
                pass
            tabs.sort(key=lambda t: t["name"].lower())
            out(ok=True, schemas=schemas, schema=sch, tables=tabs[:2000], more=len(tabs) > 2000, catalogs=catalogs, catalog=cur, dcat=dcat, dschema=sch)
        if act == "digest":
            # tables + columns + keys of one schema in ONE process: the data context an AI needs to write correct SQL (capped, time-boxed)
            insp = sa.inspect(eng)
            schemas = list_schemas(eng, insp)[:60]
            sch = req.get("schema") or None
            if sch is None:
                sch = getattr(insp, "default_schema_name", None)
            if sch is None and eng.dialect.name == "mysql":
                sch = first_schema(schemas)
            max_t, max_c, budget = int(req.get("max_tables") or 60), int(req.get("max_columns") or 40), float(req.get("budget") or 20)
            names = [(n, "table") for n in insp.get_table_names(schema=sch)]
            try:
                names += [(n, "view") for n in insp.get_view_names(schema=sch)]
            except Exception:
                pass
            names.sort(key=lambda t: t[0].lower())
            want = str(req.get("table") or "").lower()
            if want:
                names = [t for t in names if want in t[0].lower()]
            tabs = []
            for n, kind in names[:max_t]:
                if time.time() - t0 > budget:
                    break
                t = {"name": n, "kind": kind, "columns": []}
                try:
                    pk = set(insp.get_pk_constraint(n, schema=sch).get("constrained_columns") or [])
                    cols = insp.get_columns(n, schema=sch)
                    t["columns"] = [{"name": x["name"], "type": str(x.get("type")), "pk": x["name"] in pk} for x in cols[:max_c]]
                    t["more_columns"] = max(0, len(cols) - max_c)
                    fks = insp.get_foreign_keys(n, schema=sch)
                    t["fks"] = [{"cols": f.get("constrained_columns") or [], "to": (f.get("referred_table") or ""), "to_cols": f.get("referred_columns") or []} for f in fks][:12]
                except Exception as e:
                    t["error"] = str(e)[:120]
                tabs.append(t)
            out(ok=True, dialect=eng.dialect.name, schemas=schemas, schema=sch, tables=tabs, total=len(names), dcat=dcat, dschema=sch,
                ms=int((time.time() - t0) * 1000))
        if act == "columns":
            insp = sa.inspect(eng)
            sch, tb = req.get("schema") or getattr(insp, "default_schema_name", None) or None, str(req.get("table") or "")
            pk = set()
            try:
                pk = set(insp.get_pk_constraint(tb, schema=sch).get("constrained_columns") or [])
            except Exception:
                pass
            cols = [{"name": x["name"], "type": str(x.get("type")), "null": bool(x.get("nullable", True)), "pk": x["name"] in pk}
                    for x in insp.get_columns(tb, schema=sch)]
            out(ok=True, columns=cols, schema=sch, table=tb, dcat=dcat)
        if act == "catalog":
            # every table / view and column of the login (one catalog), for the AI Suite catalog sheet: capped and time-boxed
            insp = sa.inspect(eng)
            budget, cap = float(req.get("budget") or 240), int(req.get("max_columns") or 100000)
            schemas = [str(req["schema"])] if req.get("schema") else user_schemas(list_schemas(eng, insp))
            rows, trunc = [], False
            for sch in schemas:
                names = []
                try:
                    names = [(n, "table") for n in insp.get_table_names(schema=sch)]
                    names += [(n, "view") for n in insp.get_view_names(schema=sch)]
                except Exception:
                    pass
                for n, kind in sorted(names, key=lambda t: t[0].lower()):
                    if time.time() - t0 > budget or len(rows) >= cap:
                        trunc = True
                        break
                    try:
                        cols = insp.get_columns(n, schema=sch)
                    except Exception:
                        cols = []
                    rows += [[dcat, sch, n, kind, x["name"], str(x.get("type"))] for x in cols] or [[dcat, sch, n, kind, "", ""]]
                if trunc:
                    break
            out(ok=True, catalog=dcat, rows=rows, truncated=trunc, ms=int((time.time() - t0) * 1000))
        if act == "query":
            limit = max(1, min(int(req.get("limit") or 1000), 50000))
            ro = bool(req.get("readonly")) or layered
            if layered:
                insp = sa.inspect(eng)
                dsch = str(req.get("schema") or "") or str(getattr(insp, "default_schema_name", None) or "") or (str(eng.url.database or "") if eng.dialect.name == "mysql" else "")
                cache = {}

                def cols_of(c_, s_, t_):
                    if c_ and c_.lower() != (dcat or "").lower():
                        return None
                    if (s_, t_) not in cache:
                        try:
                            cache[(s_, t_)] = [x["name"] for x in insp.get_columns(t_, schema=s_ or None)] or None
                        except Exception:
                            cache[(s_, t_)] = None
                    return cache[(s_, t_)]
                stmts = secured(eng.dialect.name, req, dcat, dsch, cols_of)
            else:
                stmts = split(str(req.get("sql") or ""))
            if not stmts:
                out(ok=False, error="Write a statement first.")
            res = {"columns": [], "rows": [], "rowcount": None, "truncated": False}
            done = 0
            params = req.get("params") if isinstance(req.get("params"), dict) else {}
            with eng.connect() as cn:
                for s in stmts:
                    if ro and not ad.is_query(s):
                        out(ok=False, error="This connection is read-only: only SELECT / WITH / SHOW / EXPLAIN style statements run.")
                    if params:
                        missing = sorted({n for _, _, n in param_spans(s)} - set(params)) if req.get("strict") else []
                        if missing:
                            out(ok=False, error="Parameter without a value: " + ", ".join(":" + m for m in missing))
                    bound = bind_sql(s, params) if params else None
                    # no_parameters: cursor.execute(sql) with no args, else pymysql / psycopg2 %-format the text and LIKE '%x%' breaks
                    r = cn.execute(sa.text(bound[0]), bound[1]) if bound else cn.exec_driver_sql(s, execution_options={"no_parameters": True})
                    done += 1
                    if r.returns_rows:
                        rows = r.fetchmany(limit + 1)
                        res = {"columns": list(r.keys()), "rows": [[cell(v) for v in row] for row in rows[:limit]],
                               "rowcount": None, "truncated": len(rows) > limit}
                    else:
                        res = {"columns": [], "rows": [], "rowcount": r.rowcount, "truncated": False}
                    if not ro:
                        cn.commit()
            if layered and req.get("show_sql"):
                res["secured"] = stmts
            out(ok=True, statements=done, ms=int((time.time() - t0) * 1000), **res)
        if act == "import":
            out(ok=True, ms=int((time.time() - t0) * 1000), **import_rows(sa, eng, req))
        out(ok=False, error="unknown action")
    except SystemExit:
        raise
    except Exception as e:
        msg = str(getattr(e, "orig", None) or e)
        if "No database selected" in msg:
            msg += NODB_HINT
        out(ok=False, error=msg[:1500], ms=int((time.time() - t0) * 1000))


if __name__ == "__main__":
    main()
