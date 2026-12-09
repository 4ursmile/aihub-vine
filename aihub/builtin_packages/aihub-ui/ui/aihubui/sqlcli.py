#!/usr/bin/env python3
"""SQL for Claude Code chats: talks to the running AI Hub UI (127.0.0.1) so saved connections and their secrets stay inside it. Stdlib only.

  sqlcli.py connections                      list saved connections (names, ids, read-only flag)
  sqlcli.py schema [CONN ...] [--table T]    tables + columns of the connections (default: all)
  sqlcli.py query CONN "SELECT ..." [--limit N]    run a READ-ONLY statement (SQL may also come from stdin)
  sqlcli.py dash save SPEC.json [--id ID]    save a dashboard (spec: title, description, html file, queries) and refresh it
  sqlcli.py dash list                        dashboards in the sidebar
  sqlcli.py dash refresh ID                  run its queries again"""
import json
import os
import sys
import urllib.error
import urllib.request


def _ui():
    home = os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
    with open(os.path.join(home, "ui", "url.txt"), encoding="utf-8") as f:
        url = f.read().strip()
    base, _, tok = url.partition("/?t=")
    return base, tok


def call(method, path, body=None):
    try:
        base, tok = _ui()
    except OSError:
        sys.exit("The AI Hub UI is not running (no ~/.aihub/ui/url.txt). Start it with: aihub run start aihub-ui")
    req = urllib.request.Request(base + "/api/" + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                                 headers={"Content-Type": "application/json", "Cookie": "aihub_ui=" + tok, "X-AIHub-UI": "1"})
    try:
        with urllib.request.urlopen(req, timeout=330) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        try:
            sys.exit(json.loads(e.read().decode()).get("error") or str(e))
        except ValueError:
            sys.exit(str(e))
    except OSError as e:
        sys.exit("Cannot reach the AI Hub UI: %s" % e)


def main(a):
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return
    cmd, rest = a[0], a[1:]
    opts = {}
    for n in ("--table", "--limit", "--id"):
        if n in rest:
            i = rest.index(n)
            opts[n] = rest[i + 1] if i + 1 < len(rest) else ""
            del rest[i:i + 2]
    if cmd == "connections":
        for c in call("GET", "sql/connections").get("connections", []):
            print("%s  id=%s  %s%s" % (c["name"], c["id"], c["driver"], "  read-only" if c.get("readonly") else ""))
    elif cmd == "schema":
        print(call("POST", "sql/ai/context", {"conns": rest or None, "table": opts.get("--table", "")})["text"])
    elif cmd == "query":
        if not rest:
            sys.exit("usage: sqlcli.py query CONN \"SELECT ...\"")
        sql = " ".join(rest[1:]) if len(rest) > 1 else sys.stdin.read()
        r = call("POST", "sql/ai/query", {"conn": rest[0], "sql": sql, "limit": int(opts.get("--limit") or 30)})
        print(r["text"])
        sys.exit(0 if r.get("ok") else 1)
    elif cmd == "dash":
        dash(rest, opts)
    else:
        sys.exit(__doc__)


def dash(rest, opts):
    act = rest[0] if rest else ""
    if act == "list":
        for d in call("GET", "dash").get("items", []):
            print("%s  %s  (%s)" % (d["id"], d["title"], ", ".join("%s: %s rows" % kv for kv in (d.get("rows") or {}).items())))
    elif act == "refresh" and len(rest) > 1:
        d = call("POST", "dash/refresh", {"id": rest[1]})["dashboard"]
        _said(d)
    elif act == "save" and len(rest) > 1:
        path = rest[1]
        try:
            with open(path, encoding="utf-8") as f:
                spec = json.load(f)
        except (OSError, ValueError) as e:
            sys.exit("cannot read the spec %s: %s" % (path, e))
        if not isinstance(spec, dict):
            sys.exit("the spec is a JSON object: {title, description, html, queries: [{name, conn, sql}]}")
        page = os.path.join(os.path.dirname(os.path.abspath(path)), str(spec.get("html") or "dashboard.html"))
        try:
            with open(page, encoding="utf-8") as f:
                html = f.read()
        except OSError as e:
            sys.exit("cannot read the page %s: %s" % (page, e))
        body = {"title": spec.get("title"), "description": spec.get("description") or "", "html": html, "queries": spec.get("queries"),
                "chat": os.environ.get("AIHUB_UI_SESSION") or "", "id": opts.get("--id") or spec.get("id") or ""}
        d = call("POST", "dash/save", body)["dashboard"]
        _said(d)
        print("It is in the sidebar under Dashboards. Update it with: dash save %s --id %s" % (path, d["id"]))
    else:
        sys.exit("usage: sqlcli.py dash save SPEC.json [--id ID] | dash list | dash refresh ID")


def _said(d):
    print("dashboard %s  \"%s\"  refreshed" % (d["id"], d["title"]))
    for n, k in (d.get("rows") or {}).items():
        print("  %s: %s rows" % (n, k))
    for e in d.get("errors") or []:
        print("  ERROR " + e)
    if d.get("errors"):
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
