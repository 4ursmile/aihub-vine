#!/usr/bin/env python3
"""Refresh dashboard: runs a dashboard's Data Studio queries again (read-only) inside the running AI Suite UI, which holds the connections and
their secrets, and optionally publishes the new version to its Space. JSON on stdin, JSON on stdout."""
import json
import os
import sys
import urllib.error
import urllib.request

d = json.load(sys.stdin)
cfg = d["config"]


def done(**k):
    print(json.dumps(k, ensure_ascii=False))
    sys.exit(0)


did = str(cfg.get("dashboard") or "").strip()
if not did:
    done(ok=False, error="choose the dashboard (its id is on the dashboard page)")
home = os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub")
try:
    with open(os.path.join(home, "ui", "url.txt"), encoding="utf-8") as f:
        base, _, tok = f.read().strip().partition("/?t=")
except OSError:
    done(ok=False, error="the AI Suite UI is not running (it refreshes dashboards: aihub run start aihub-ui)")
body = json.dumps({"id": did, "publish": bool(cfg.get("publish"))}).encode()
req = urllib.request.Request(base + "/api/dash/refresh", data=body, method="POST",
                             headers={"Content-Type": "application/json", "Cookie": "aihub_ui=" + tok, "X-AIHub-UI": "1"})
try:
    with urllib.request.urlopen(req, timeout=900) as r:
        res = json.loads(r.read().decode("utf-8", "replace"))
except urllib.error.HTTPError as e:
    try:
        why = json.loads(e.read().decode()).get("error") or str(e)
    except ValueError:
        why = str(e)
    done(ok=False, error=why)
except OSError as e:
    done(ok=False, error="cannot reach the AI Suite UI: %s" % e)
m = res.get("dashboard") or {}
rows = ", ".join("%s %s rows" % kv for kv in (m.get("rows") or {}).items())
url = (res.get("space") or {}).get("url") or ""
if m.get("errors"):
    done(ok=False, error="; ".join(m["errors"])[:800], output=rows)
done(ok=True, output=url or ("refreshed %s: %s" % (m.get("title") or did, rows)), data={"id": did, "rows": m.get("rows") or {}, "url": url},
     log="refreshed %s (%s)%s" % (m.get("title") or did, rows, " and published " + url if url else ""))
