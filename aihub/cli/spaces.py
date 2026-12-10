"""`aihub space`: publish documents, slides, reports, PDFs, sheets, dashboards and HTML pages to the hub as a Space (`author@space-name`).
Stdlib only. A folder is packed as a .tar.gz site (needs index.html); a file is sent as it is."""
import io
import os
import re
import shutil
import stat
import tarfile
import tempfile
import time
import urllib.parse
import webbrowser
import zipfile

from ..core import archive
from . import api, paths, ui

KINDS = ("doc", "slides", "report", "pdf", "sheet", "dashboard", "html")
SKIP = {".git", "node_modules", "__pycache__", ".DS_Store", ".venv"}
REF = re.compile(r"^[^@\s/]+@[a-z0-9][a-z0-9._-]{0,63}$", re.I)


def _ref(s):
    s = (s or "").strip()
    if s.startswith("http"):                                  # a pasted link: .../#/s/owner@name
        s = urllib.parse.unquote(s.split("#/s/")[-1].split("?")[0])
    if not REF.match(s):
        raise ValueError("a space is addressed author@space-name, e.g. alice@q3-review")
    return s


def link(ref, **q):
    hub = paths.config()["hub"].rstrip("/")
    return "%s/#/s/%s%s" % (hub, urllib.parse.quote(ref, safe="@"), ("?" + urllib.parse.urlencode(q)) if q else "")


def _pack(folder):
    if not os.path.isfile(os.path.join(folder, "index.html")):
        raise ValueError("%s has no index.html at its top: a folder is published as a web page" % folder)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as t:
        for root, dirs, files in os.walk(folder):
            dirs[:] = sorted(d for d in dirs if d not in SKIP and not d.startswith("."))
            for f in sorted(files):
                if f in SKIP or f.startswith("."):
                    continue
                full = os.path.join(root, f)
                if os.path.islink(full):
                    continue
                t.add(full, arcname=os.path.relpath(full, folder).replace(os.sep, "/"))
    return buf.getvalue(), os.path.basename(os.path.abspath(folder)) + ".tar.gz"


def _publish(a):
    path = os.path.expanduser(a.path)
    if os.path.isdir(path):
        data, fname = _pack(path)
    elif os.path.isfile(path):
        with open(path, "rb") as f:
            data = f.read()
        fname = os.path.basename(path)
    else:
        raise ValueError("no such file or folder: " + a.path)
    q = {"filename": urllib.parse.quote(fname)}
    for k in ("kind", "title", "description", "tags", "view", "transition", "autoplay", "note"):
        v = getattr(a, k, None)
        if v not in (None, ""):
            q[k] = v
    if a.loop is not None:
        q["loop"] = "1" if a.loop else "0"
    if a.private and a.public:
        raise ValueError("choose --public or --private, not both")
    if a.private or a.public:
        q["visibility"] = "private" if a.private else "public"
    target = a.name or ""
    if "@" in target:                                        # new version of somebody else's space (needs edit access)
        res = api._retry(lambda: api.call("PUT", "/spaces/%s/content?%s" % (urllib.parse.quote(_ref(target), safe="@"), urllib.parse.urlencode(q)),
                                         raw=data, headers={"Content-Type": "application/octet-stream"}, timeout=900))
    else:
        if target:
            q["name"] = target
        res = api._retry(lambda: api.call("POST", "/spaces?" + urllib.parse.urlencode(q), raw=data,
                                         headers={"Content-Type": "application/octet-stream"}, timeout=900))
    sp = res["space"]
    ui.result(dict(res, url=link(sp["ref"])))
    ui.out()
    ui.good("%s %s (%s, %s, rev %d)" % ("published" if res["created"] else "updated", ui.bold(sp["ref"]), sp["kind"], sp["visibility"], sp["rev"]))
    ui.info("open: " + link(sp["ref"]))
    ui.info("full screen: " + link(sp["ref"], mode="full") + "   embed without the hub frame: " + link(sp["ref"], bare=1))
    if sp["visibility"] == "private":
        ui.info("private: share it with `aihub space share %s --user NAME` or --group NAME" % sp["ref"])
    if a.open:
        webbrowser.open(link(sp["ref"]))


def _row(s):
    return [ui.bold(s["ref"]), s["kind"], "private" if s["visibility"] == "private" else "public", str(s["views"]), s["title"]]


def _list(a, sort):
    q = {"sort": sort, "limit": a.limit}
    if getattr(a, "kind", None):
        q["kind"] = a.kind
    if getattr(a, "query", None):
        q["q"] = a.query
    if getattr(a, "mine", False):
        q["mine"] = "true"
    if getattr(a, "shared", False):
        q["shared"] = "true"
    if getattr(a, "tag", None):
        q["tag"] = a.tag
    if getattr(a, "since", None) is not None:          # spaces changed since then, oldest first (an older hub ignores it: newest first)
        q["since"] = a.since
    res = api.call("GET", "/spaces?" + urllib.parse.urlencode(q))
    ui.result(res)
    ui.out()
    if not res["items"]:
        ui.info("no spaces found")
        return
    ui.table(["SPACE", "KIND", "WHO", "VIEWS", "TITLE"], [_row(s) for s in res["items"]])
    if res["total"] > len(res["items"]):
        ui.info("%d of %d shown (--limit)" % (len(res["items"]), res["total"]))


def cli(a):
    act = a.action
    if act == "publish":
        if not a.target:
            raise ValueError("aihub space publish PATH [NAME]   (a file, or a folder with index.html)")
        a.path, a.name = a.target, a.extra
        return _publish(a)
    if act in ("list", "top", "search"):
        a.query = " ".join(x for x in (a.target, a.extra) if x) if act == "search" else None     # `space search WORDS`: the words land in TARGET
        if act == "search" and not a.query:
            raise ValueError("aihub space search WORDS")
        return _list(a, "top" if act == "top" else "new" if act == "list" else "top")
    ref = _ref(a.target)
    e = urllib.parse.quote(ref, safe="@")
    if act == "info":
        d = api.call("GET", "/spaces/" + e)
        ui.result(d)
        ui.out()
        ui.out("%s  %s" % (ui.bold(d["ref"]), d["title"]))
        for k in ("kind", "visibility", "public_access", "net_origins", "views", "rev", "comments", "filename", "size", "tags", "description"):
            if k in d:                                        # public_access / comments: hubs from before comments do not send them
                ui.out("  %-14s %s" % (k, ", ".join(d[k]) if isinstance(d[k], list) else d[k]))
        ui.out("  %-14s %s" % ("viewer", json_line(d["settings"]) or "(defaults)"))
        ui.out("  %-14s %s" % ("link", link(ref)))
        if d.get("can_manage"):
            for x in api.call("GET", "/spaces/%s/access" % e)["access"]:
                ui.out("  shared         %s %s: %s" % (x["type"], x["name"], x["access"]))
    elif act == "url":
        u = link(ref, **({"mode": a.view} if a.view else {}), **({"bare": 1} if a.bare else {}))
        ui.result({"url": u})
        print(u)
    elif act == "open":
        u = link(ref, **({"mode": a.view} if a.view else {}))
        ui.result({"url": u})
        ui.out()
        ui.out(u)
        webbrowser.open(u)
    elif act == "get":
        rev = getattr(a, "rev", None)
        name = _filename(ref, e, rev)
        out = a.output or name or (ref.split("@")[1] + ".bin")
        _download(e, rev, out)
        ui.result({"saved": out, "rev": rev})
        ui.out()
        ui.good("saved " + out + (" (revision %d)" % rev if rev is not None else ""))
    elif act == "pull":
        return _pull(a, ref, e)
    elif act == "rm":
        if not a.yes and not ui.confirm("Delete %s for everyone?" % ref, default=False):
            raise ValueError("not deleted (use --yes to skip the question)")
        api.call("DELETE", "/spaces/" + e)
        ui.out()
        ui.good("deleted " + ref)
    elif act == "set":
        body = {}
        for k in ("title", "description", "tags", "view", "transition", "autoplay", "kind", "public_access"):
            v = getattr(a, k, None)
            if v not in (None, ""):
                body[k] = v
        if a.loop is not None:
            body["loop"] = a.loop
        if a.private or a.public:
            body["visibility"] = "private" if a.private else "public"
        if getattr(a, "block_sites", False):
            body["net_origins"] = []
        elif getattr(a, "allow_site", None):
            body["net_origins"] = [x.strip() for v in a.allow_site for x in v.split(",") if x.strip()]
        if not body:
            raise ValueError("nothing to change: pass --title, --view, --transition, --public, --public-access, --allow-site, ...")
        d = api.call("PATCH", "/spaces/" + e, body)
        ui.result(d)
        ui.out()
        ui.good("updated " + ref)
    elif act in ("share", "unshare", "shares"):
        if act == "shares":
            res = api.call("GET", "/spaces/%s/access" % e)
            ui.result(res)
            ui.out()
            ui.out("%s is %s" % (ref, res["visibility"]))
            for x in res["access"]:
                ui.out("  %-6s %-20s %s" % (x["type"], x["name"], x["access"]))
            return
        who = [("user", a.user)] if a.user else []
        who += [("group", a.group)] if a.group else []
        if not who:
            raise ValueError("name who: --user NAME or --group NAME")
        ui.out()
        level = getattr(a, "access", None) or ("edit" if a.edit else "view")
        if a.edit and level != "edit":
            raise ValueError("choose --edit or --access %s, not both" % level)
        for t, n in who:
            if act == "share":
                api.call("PUT", "/spaces/%s/access" % e, {"type": t, "name": n, "access": level})
                ui.good("shared %s with %s %s (%s)" % (ref, t, n, level))
            else:
                api.call("DELETE", "/spaces/%s/access/%s/%s" % (e, t, urllib.parse.quote(n)))
                ui.good("removed %s %s from %s" % (t, n, ref))
    elif act in ("comments", "comment", "resolve"):
        return _comments(a, act, ref, e)
    elif act in ("versions", "restore"):
        return _versions(a, act, ref, e)
    else:
        raise ValueError("unknown action " + act)


def _filename(ref, e, rev):
    """The stored file name of the current revision, or of revision `rev`."""
    if rev is not None:                                       # an older revision: its own file name
        v = [x for x in api.call("GET", "/spaces/%s/versions" % e)["items"] if x["rev"] == rev]
        if not v:
            raise ValueError("%s has no revision %d (see `aihub space versions %s`)" % (ref, rev, ref))
        return v[0]["filename"]
    return api.call("GET", "/spaces/" + e)["filename"]


def _download(e, rev, out):
    path = "/spaces/%s/file" % e + ("?rev=%d" % rev if rev is not None else "")
    with api._req("GET", path, timeout=600) as r, open(out, "wb") as f:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)


ARCHIVES = (".tar.gz", ".tgz", ".zip")


def _bad_name(n):
    parts = n.replace("\\", "/").split("/")
    return not n or n.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", n) is not None or ".." in parts


def _check_archive(path, zipped):
    """Refuse absolute paths, `..`, links and devices before anything is written (count and size caps: archive.safe_extract)."""
    if zipped:
        with zipfile.ZipFile(path) as z:
            for i in z.infolist():
                if _bad_name(i.filename):
                    raise ValueError("unsafe path in archive: %s" % i.filename)
                if stat.S_ISLNK(i.external_attr >> 16):
                    raise ValueError("archive holds a symlink: %s" % i.filename)
        return
    with tarfile.open(path) as t:
        for m in t.getmembers():
            if _bad_name(m.name):
                raise ValueError("unsafe path in archive: %s" % m.name)
            if m.issym() or m.islnk():
                raise ValueError("archive holds a link: %s" % m.name)
            if not (m.isfile() or m.isdir()):
                raise ValueError("unsupported member: %s" % m.name)


def _pull(a, ref, e):
    """Download a space into DEST: a packed site (.tar.gz / .zip) is extracted safely, any other file is saved under its name."""
    rev = getattr(a, "rev", None)
    name = os.path.basename((_filename(ref, e, rev) or "").replace("\\", "/")) or (ref.split("@")[1] + ".bin")
    dest = os.path.abspath(os.path.expanduser(a.extra or a.output or ref.split("@")[1]))
    if os.path.exists(dest) and not os.path.isdir(dest):
        raise ValueError("%s exists and is not a folder" % dest)
    if os.path.isdir(dest) and os.listdir(dest) and not getattr(a, "force", False):
        raise ValueError("%s is not empty (use --force to write into it)" % dest)
    tmp = tempfile.mkdtemp(prefix="aihub-pull-")
    try:
        got = os.path.join(tmp, "dl", name)
        os.makedirs(os.path.dirname(got))
        _download(e, rev, got)
        site = name.lower().endswith(ARCHIVES)
        if site:
            _check_archive(got, name.lower().endswith(".zip"))
            root = archive.safe_extract(got, os.path.join(tmp, "x"))
        else:
            root = os.path.dirname(got)
        written = []
        for d, dirs, files in os.walk(root):
            dirs.sort()
            for f in sorted(files):
                src = os.path.join(d, f)
                if os.path.islink(src):
                    continue
                rel = os.path.relpath(src, root)
                out = os.path.join(dest, rel)
                os.makedirs(os.path.dirname(out), exist_ok=True)
                shutil.copyfile(src, out)
                written.append(rel.replace(os.sep, "/"))
        os.makedirs(dest, exist_ok=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    ui.result({"ref": ref, "rev": rev, "dest": dest, "extracted": site, "filename": name, "files": written})
    ui.out()
    for w in written[:50]:
        ui.out("  " + os.path.join(dest, w))
    if len(written) > 50:
        ui.info("... and %d more" % (len(written) - 50))
    ui.good("pulled %s%s into %s (%d file%s%s)" % (ref, " revision %d" % rev if rev is not None else "", dest, len(written),
                                                 "" if len(written) == 1 else "s", ", extracted from " + name if site else ""))


def _size(n):
    return "%d B" % n if n < 1024 else "%.1f KB" % (n / 1024.0) if n < 1 << 20 else "%.1f MB" % (n / 1048576.0)


def _when(t):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(t or 0))


def _where(c):
    an = c.get("anchor") or {}
    return " ".join("%s %s" % (k, v) for k, v in sorted(an.items()))


def _comments(a, act, ref, e):
    if act == "comment":
        text = a.extra
        if not text:
            raise ValueError('aihub space comment %s "your text" [--reply ID] [--slide N]' % ref)
        body = {"body": text}
        if a.reply is not None:
            body["parent_id"] = a.reply
        if a.slide is not None:
            body["anchor"] = {"slide": a.slide}
        c = api.call("POST", "/spaces/%s/comments" % e, body)
        ui.result(c)
        ui.out()
        ui.good("comment %d added to %s" % (c["id"], ref))
        return
    if act == "resolve":
        try:
            cid = int(a.extra or "")
        except ValueError:
            raise ValueError("aihub space resolve %s COMMENT_ID [--reopen]   (ids: aihub space comments %s)" % (ref, ref))
        c = api.call("PATCH", "/spaces/%s/comments/%d" % (e, cid), {"resolved": not a.reopen})
        ui.result(c)
        ui.out()
        ui.good("comment %d %s" % (cid, "resolved" if c["resolved"] else "reopened"))
        return
    res = api.call("GET", "/spaces/%s/comments" % e)
    ui.result(res)
    ui.out()
    if not res["items"]:
        ui.info("no comments on %s yet%s" % (ref, "" if res.get("can_comment") else " (you may read, not write)"))
        return

    def show(c, depth):
        pad = "  " * depth
        if c["deleted"]:
            ui.out("%s#%d  (deleted)" % (pad, c["id"]))
        else:
            who = (c["author"] or {}).get("username") or "?"
            tags = [x for x in (_where(c), "resolved" if c["resolved"] else "", "edited" if c["edited"] else "", "rev %d" % c["rev"]) if x]
            ui.out("%s#%d  %s  %s  %s" % (pad, c["id"], ui.bold(who), _when(c["created"]), ", ".join(tags)))
            for line in c["body"].splitlines() or [""]:
                ui.out("%s    %s" % (pad, line))
        for x in c["replies"]:
            show(x, depth + 1)
    for c in res["items"]:
        show(c, 0)
    ui.info("%d comment%s, %d open" % (res["total"], "" if res["total"] == 1 else "s", res["open"]))


def _versions(a, act, ref, e):
    if act == "restore":
        try:
            rev = int(a.extra or "")
        except ValueError:
            raise ValueError("aihub space restore %s REV   (revisions: aihub space versions %s)" % (ref, ref))
        res = api.call("POST", "/spaces/%s/versions/%d/restore" % (e, rev), {"note": a.note} if a.note else {})
        ui.result(dict(res, url=link(ref)))
        ui.out()
        ui.good("restored revision %d of %s as revision %d" % (rev, ref, res["rev"]))
        return
    res = api.call("GET", "/spaces/%s/versions" % e)
    ui.result(res)
    ui.out()
    rows = [[("* " if v["current"] else "  ") + str(v["rev"]), _when(v["created"]), v["author"] or "?", _size(v["size"] or 0),
             v["filename"] + ("" if v["available"] else " (files gone)"), v["note"]] for v in res["items"]]
    ui.table(["REV", "DATE", "BY", "SIZE", "FILE", "NOTE"], rows)
    ui.info("* = current; up to %d revisions are kept. Open one: aihub space get %s --rev N; bring it back: aihub space restore %s N"
            % (res["keep"], ref, ref))


def json_line(d):
    return " ".join("%s=%s" % (k, v) for k, v in sorted((d or {}).items()))
