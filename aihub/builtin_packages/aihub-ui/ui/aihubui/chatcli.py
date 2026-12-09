#!/usr/bin/env python3
"""The user's earlier chats in AI Hub UI, for a Claude Code chat that needs one ("like last time"). Talks to the running UI. Stdlib only.

  chatcli.py search WORDS [--limit N]     chats whose title or text match (id, date, title, a snippet); this chat is left out
  chatcli.py show ID [--chars N]          the chat as text: the user's words and the answers (the last N characters, default 12000)"""
import os
import sys
import time

try:                                                                      # same login to the UI: url.txt + cookie
    from .sqlcli import call
except ImportError:                                                       # run as a script: this folder is sys.path[0]
    from sqlcli import call

try:
    from urllib.parse import quote
except ImportError:                                                       # pragma: no cover
    from urllib import quote


def _opt(rest, name, default):
    if name in rest:
        i = rest.index(name)
        v = rest[i + 1] if i + 1 < len(rest) else ""
        del rest[i:i + 2]
        try:
            return int(v)
        except ValueError:
            sys.exit("%s needs a number" % name)
    return default


def main(a):
    if not a or a[0] in ("-h", "--help"):
        print(__doc__)
        return
    cmd, rest = a[0], list(a[1:])
    if cmd == "search":
        limit = _opt(rest, "--limit", 10)
        q = " ".join(rest).strip()
        if len(q) < 2:
            sys.exit("usage: chatcli.py search WORDS")
        me = os.environ.get("AIHUB_UI_SESSION") or ""
        hits = [r for r in call("GET", "sessions/search?q=" + quote(q)).get("results", []) if r.get("id") != me][:max(1, limit)]
        if not hits:
            print("No earlier chat matches %r." % q)
        for r in hits:
            when = time.strftime("%Y-%m-%d", time.localtime(r.get("updated") or 0))
            print("%s  %s  %s" % (r["id"], when, r.get("title") or "(untitled)"))
            if r.get("snippet"):
                print("    " + r["snippet"])
    elif cmd == "show" and rest:
        chars = _opt(rest, "--chars", 12000)
        r = call("GET", "chat/recall?id=%s&chars=%d" % (quote(rest[0]), chars))
        print("[Chat %s \"%s\", last active %s, folder %s]%s" % (r["id"], r.get("title") or "", time.strftime("%Y-%m-%d %H:%M", time.localtime(r.get("updated") or 0)),
                                                              r.get("folder") or "", "\n[... earlier part left out; --chars N shows more]" if r.get("cut") else ""))
        print(r.get("text") or "(no messages)")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
