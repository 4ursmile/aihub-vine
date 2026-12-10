#!/usr/bin/env python3
"""Mini apps for Claude Code chats: talks to the running AI Suite (127.0.0.1). Stdlib only.

  appcli.py new DEST [--title T]       write a working starter app into DEST (Excel / CSV upload, column mapping, a work that runs the
                                       import; the work is created now and named in DEST/miniapp.json)
  appcli.py save FOLDER [--id ID]      save the app in FOLDER (index.html + miniapp.json); prints its id; it shows under Mini apps
  appcli.py list                       the apps here (id, title, permissions)
  appcli.py guide                      print the developer guide (the bridge API)"""
import os
import sys

from sqlcli import call  # noqa: E402  same address, cookie and error handling as the Data Studio CLI


def _opt(rest, name):
    if name in rest:
        i = rest.index(name)
        v = rest[i + 1] if i + 1 < len(rest) else ""
        del rest[i:i + 2]
        return v
    return ""


def main(a):
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return
    cmd, rest = a[0], a[1:]
    aid, title = _opt(rest, "--id"), _opt(rest, "--title")
    if cmd == "save" and rest:
        src = os.path.abspath(os.path.expanduser(rest[0]))
        m = call("POST", "apps/save", {"path": src, "id": aid, "chat": os.environ.get("AIHUB_UI_SESSION") or ""})["app"]
        print("mini app %s  \"%s\"  saved (%d files, permissions: %s)" % (m["id"], m["title"], m.get("files") or 0, ", ".join(m.get("permissions") or []) or "storage only"))
        for k, wid in (m.get("works") or {}).items():
            print("  work %s -> %s" % (k, wid))
        for n in m.get("work_notes") or []:
            print("  WARNING " + n)
        print("It is under Mini apps (pin it to the sidebar from there). Update it with: appcli.py save %s --id %s" % (rest[0], m["id"]))
    elif cmd == "new" and rest:
        dest = os.path.abspath(os.path.expanduser(rest[0]))
        r = call("POST", "apps/starter", {"dest": dest, "title": title or "My mini app"})
        print("starter written to %s (index.html, miniapp.json); its work: %s \"%s\"" % (dest, r["work"]["id"], r["work"]["title"]))
        print("Edit TARGETS in index.html, then: appcli.py save %s" % rest[0])
    elif cmd == "list":
        for m in call("GET", "apps").get("items", []):
            print("%s  %s  v%s  [%s]%s" % (m["id"], m["title"], m.get("version") or "", ", ".join(m.get("permissions") or []),
                                         "  from " + m["source"]["ref"] if m.get("source") else ""))
    elif cmd == "guide":
        print(call("GET", "apps/guide")["text"])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except BrokenPipeError:
        pass
