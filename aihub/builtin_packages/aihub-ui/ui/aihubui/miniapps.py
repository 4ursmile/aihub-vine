"""Mini apps: small web apps that live inside AI Suite. A chat (or a person) builds one, it opens from the sidebar, and it can be published to
the hub so other people browse, install and pin it.

An app is a folder (the bundle) with index.html, miniapp.json and any assets; nothing is built, nothing comes from a CDN:
    miniapp.json  {"title": "Excel importer", "description": "...", "icon": "table", "version": "1.0.0", "tags": ["excel"],
                   "permissions": ["files", "works", "data", "ai"], "works": {"import": "works/import.work.json"}}
The page runs in a sandboxed frame (no cookie, no /api). It talks to AI Suite only through aihub-app.js (window.aihub), a postMessage bridge
that the host page answers by calling /api/apps/call; every call is checked HERE against the app's permissions:
    storage  always: a small JSON key/value store of the app (per person)
    files    files the person gives the app (upload, list, read as text / bytes / a table from .xlsx / .csv, write, remove)
    works    run the works the app ships (manifest "works": key -> a .work.json in the bundle, imported on install) and follow their runs
    data     read-only SQL on Data Studio connections
    ai       one prompt to the model (no tools)
On disk: ~/.aihub/ui/miniapps/<id>/{meta.json, app/ (the bundle), data/ (storage.json, files/)}. Updating or reinstalling an app replaces
app/ and keeps data/. Sharing = a Space of kind html tagged `miniapp` (a .tar.gz of the bundle, its works included). Stdlib only."""
import base64
import csv
import json
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
import zipfile

from . import store

ID = re.compile(r"^[a-f0-9]{10}$")
KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]{0,39}$")
FNAME = re.compile(r"^[^/\\\x00]{1,120}$")
TAG = "miniapp"
PERMS = ("files", "works", "data", "ai")
MANIFEST = "miniapp.json"
SDK = "aihub-app.js"
MAX_BUNDLE = 30 * 1024 * 1024          # everything in app/
MAX_FILE = 25 * 1024 * 1024            # one file given to the app
MAX_FILES = 40 * 1024 * 1024 * 10      # all of an app's files (400 MB)
MAX_STORE = 2 * 1024 * 1024            # storage.json
TABLE_ROWS = 5000
SKIP = {".git", "node_modules", "__pycache__", ".DS_Store", ".venv", "data"}
ICONS = ("grid", "table", "chart", "flow", "database", "upload", "file", "form", "book", "sparkles", "chat", "cloud", "package", "layers",
         "sliders", "clock", "folder", "search", "plug", "server", "note", "mail", "code", "inbox", "clipboard", "gauge", "zap")
_lock = threading.Lock()

GUIDE = """# Mini apps in AI Suite
A mini app is a small web app the user keeps: it shows under Mini apps (and in the sidebar when pinned), runs inside AI Suite with
access to the user's files, works (workflows), Data Studio and the model, and can be published to the hub so others install it.
Build one when the user wants a tool they will use again (an uploader, a form, a mapper, a small CRUD screen, a run-a-process button).

1. Make a folder (say ./app) with:
   - index.html: the whole UI. Plain HTML/CSS/JS, no build step, no CDN and no network (the page is sandboxed and offline).
     Load the bridge FIRST: `<script src="aihub-app.js"></script>` (served by AI Suite; do not write that file).
     Use the CSS variables the host sets on :root (--bg --fg --muted --surface --line --accent --radius --font) so the app
     follows the user's theme (light and dark); it must work from 360 px to full width.
   - miniapp.json: {"title": "...", "description": "one line", "icon": "table", "version": "1.0.0", "tags": ["excel"],
     "permissions": ["files", "works"], "works": {"import": "<work id>"}}
     icon is one of: {ICONS}. Ask only for the permissions the app uses (storage is always there).
     "works" maps a short key the page uses to a work: a local work id (8 hex, from {WORKS_DIR}) while you build it; publishing
     packs a copy and installing imports it, so the key keeps working on another machine.
   - any other files (style.css, app.js, images): relative paths.
2. The bridge (every call returns a Promise; errors reject with an Error whose message is for the user):
   aihub.ready                                   resolves with {app, user, theme} once the host answered
   aihub.storage.get(key) / set(key, value) / remove(key) / all()      JSON values, per app and person, 2 MB in all
   aihub.files.pick({accept: ".xlsx,.csv", multiple: false})          opens the file picker, saves the picked files, -> [{name, size}]
   aihub.files.save(name, data)                  data = string | ArrayBuffer | Uint8Array | Blob -> {name, size}
   aihub.files.list() / remove(name)             the app's files
   aihub.files.text(name) / bytes(name)          read back (bytes -> Uint8Array)
   aihub.files.table(name, {sheet, limit})       .xlsx / .csv / .tsv -> {sheets: [...], sheet, columns: [...], rows: [[...]], total, truncated}
                                                 (first row = column names; limit default 1000, max 5000)
   aihub.files.download(name)                    the browser saves it
   aihub.works.list()                            the app's works: [{key, id, title, inputs: [{name, label, type, required, options}]}]
   aihub.works.run(key, {inputs: {...}, files: {inputName: fileName}, text})   -> {run}
                                                 `files` puts the absolute path of an app file into a work input (the work
                                                 must declare that input on its Start: run by hand node, e.g. `file|Excel file|text||*`)
   aihub.works.status(key, run)                  -> {status: queued|running|done|failed|stopped, nodes: [{id, label, status: running|ok|error|skipped,
                                                 error, output}], result: {text}, files}
   aihub.works.wait(key, run, onUpdate)          polls until the run ends (done, failed or stopped) -> the last status
   A work that writes into the folder of the file it was given (os.path.dirname(file)) puts its output among the
   app's files: the page can then list / read / download it.
   aihub.works.stop(key, run)
   aihub.data.connections() / query(conn, sql, {limit})   read-only -> {columns, rows, truncated}
   aihub.ai.ask(prompt, {system})                -> {text}
   aihub.ui.toast(text) / aihub.ui.open(route)   a note in AI Suite / open a page (e.g. "works/<id>")
   Outside AI Suite (a hub preview) aihub.hosted is false and calls reject: show a short note instead of breaking.
3. Test it in the chat's canvas if you like, then save it: `{APP_CLI} save ./app` (prints the id; it appears under Mini apps at once).
   Change it later with `{APP_CLI} save ./app --id ID` (the same id keeps its data, pin and hub link). `{APP_CLI} list` lists apps,
   `{APP_CLI} new ./app --title "..."` writes a working starter (Excel upload + column mapping + run a work) to begin from.
4. Tell the user where it is (Mini apps, pin it to the sidebar) and that the app page has Publish to share it. Never publish yourself.
"""

STARTER_HTML = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>%(title)s</title>
<script src="aihub-app.js"></script>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 var(--font,system-ui,sans-serif);background:var(--bg,#fff);color:var(--fg,#111)}
main{max-width:980px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:20px;margin:0 0 4px}.mut{color:var(--muted,#777)}
.card{background:var(--surface,#f6f6f6);border:1px solid var(--line,#ddd);border-radius:var(--radius,10px);padding:16px;margin-top:16px}
.drop{border:2px dashed var(--line,#ccc);border-radius:var(--radius,10px);padding:28px;text-align:center;cursor:pointer}
.drop.on{border-color:var(--accent,#2563eb);background:color-mix(in srgb,var(--accent,#2563eb) 8%%,transparent)}
button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid var(--line,#ccc);background:transparent;color:inherit;cursor:pointer}
button.acc{background:var(--accent,#2563eb);border-color:var(--accent,#2563eb);color:#fff}
button:disabled{opacity:.5;cursor:default}
select,input{font:inherit;padding:6px 8px;border-radius:8px;border:1px solid var(--line,#ccc);background:var(--bg,#fff);color:inherit;width:100%%}
table{border-collapse:collapse;width:100%%;font-size:13px}th,td{border-bottom:1px solid var(--line,#ddd);padding:5px 8px;text-align:left;white-space:nowrap}
.scroll{overflow:auto;max-height:280px}
.map{display:grid;grid-template-columns:minmax(120px,1fr) minmax(140px,1.4fr);gap:8px 12px;align-items:center}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.st{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line,#ccc)}
.st.done{color:#16a34a}.st.failed{color:#dc2626}.st.running,.st.queued{color:var(--accent,#2563eb)}
.note{padding:10px 12px;border-radius:8px;background:color-mix(in srgb,var(--accent,#2563eb) 10%%,transparent)}
</style></head>
<body><main>
<h1>%(title)s</h1><div class="mut">Upload an Excel or CSV file, map its columns, then run the import.</div>
<div id="offline" class="note" hidden>Open this app in AI Suite to use it.</div>

<div class="card"><div id="drop" class="drop" tabindex="0" role="button">Drop an .xlsx / .csv file here, or click to choose</div>
  <div id="picked" class="mut" style="margin-top:8px"></div></div>

<div class="card" id="mapcard" hidden><h3 style="margin:0 0 10px">Column mapping</h3>
  <div class="row" style="margin-bottom:10px"><label class="mut">Sheet</label><select id="sheet" style="width:auto"></select></div>
  <div id="map" class="map"></div>
  <h4>Preview</h4><div class="scroll"><table id="prev"></table></div></div>

<div class="card" id="runcard" hidden><div class="row"><button class="acc" id="run">Run import</button><button id="save">Save mapping</button>
  <span id="status"></span></div><div id="steps" class="mut" style="margin-top:8px"></div></div>
</main>
<script>
// The fields this app imports into: change them to the target table's columns.
var TARGETS = %(targets)s;
var file = null, table = null, mapping = {};
var $ = function (id) { return document.getElementById(id); };
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]; }); }
function guess(t) { var n = t.toLowerCase().replace(/[^a-z0-9]/g, ""); return (table.columns.find(function (c) { var m = String(c).toLowerCase().replace(/[^a-z0-9]/g, ""); return m === n || m.indexOf(n) >= 0 || n.indexOf(m) >= 0; })) || ""; }
function drawMap() {
  $("map").innerHTML = TARGETS.map(function (t) { var cur = mapping[t] != null ? mapping[t] : guess(t); mapping[t] = cur;
    return "<label>" + esc(t) + "</label><select data-t='" + esc(t) + "'><option value=''>(skip)</option>" + table.columns.map(function (c) { return "<option" + (c === cur ? " selected" : "") + ">" + esc(c) + "</option>"; }).join("") + "</select>"; }).join("");
  $("map").querySelectorAll("select").forEach(function (s) { s.onchange = function () { mapping[s.dataset.t] = s.value; drawPrev(); }; });
  drawPrev();
}
function drawPrev() {
  var cols = TARGETS.filter(function (t) { return mapping[t]; }), idx = cols.map(function (t) { return table.columns.indexOf(mapping[t]); });
  $("prev").innerHTML = "<tr>" + cols.map(function (t) { return "<th>" + esc(t) + "</th>"; }).join("") + "</tr>" +
    table.rows.slice(0, 20).map(function (r) { return "<tr>" + idx.map(function (i) { return "<td>" + esc(r[i]) + "</td>"; }).join("") + "</tr>"; }).join("");
}
async function load(sheet) {
  table = await aihub.files.table(file, { sheet: sheet, limit: 200 });
  $("sheet").innerHTML = table.sheets.map(function (s) { return "<option" + (s === table.sheet ? " selected" : "") + ">" + esc(s) + "</option>"; }).join("");
  $("picked").textContent = file + " · " + table.total + " rows · " + table.columns.length + " columns";
  $("mapcard").hidden = $("runcard").hidden = false; drawMap();
}
async function take(list) { if (!list.length) return; file = list[0].name; mapping = (await aihub.storage.get("mapping")) || {}; await load(""); }
$("drop").onclick = function () { aihub.files.pick({ accept: ".xlsx,.csv,.tsv" }).then(take).catch(function (e) { aihub.ui.toast(e.message); }); };
$("drop").ondragover = function (e) { e.preventDefault(); $("drop").classList.add("on"); };
$("drop").ondragleave = function () { $("drop").classList.remove("on"); };
$("drop").ondrop = async function (e) { e.preventDefault(); $("drop").classList.remove("on"); var f = e.dataTransfer.files[0]; if (!f) return;
  try { await take([await aihub.files.save(f.name, f)]); } catch (err) { aihub.ui.toast(err.message); } };
$("sheet").onchange = function () { load($("sheet").value); };
$("save").onclick = function () { aihub.storage.set("mapping", mapping).then(function () { aihub.ui.toast("Mapping saved"); }); };
$("run").onclick = async function () {
  var works = await aihub.works.list();
  if (!works.length) { $("status").innerHTML = "<span class='mut'>This app has no work yet: add one under \"works\" in miniapp.json.</span>"; return; }
  $("run").disabled = true;
  try {
    var key = works[0].key, r = await aihub.works.run(key, { files: { file: file }, inputs: { sheet: table.sheet, mapping: JSON.stringify(mapping) } });
    var last = await aihub.works.wait(key, r.run, function (s) {
      $("status").innerHTML = "<span class='st " + s.status + "'>" + s.status + "</span>";
      $("steps").innerHTML = s.nodes.map(function (n) { return esc(n.label || n.id) + ": " + esc(n.status) + (n.error ? " (" + esc(n.error) + ")" : ""); }).join("<br>");
    });
    if (last.status === "done" && (await aihub.files.list()).some(function (f) { return f.name === "mapped.csv"; }))
      $("steps").insertAdjacentHTML("beforeend", "<div style='margin-top:10px'><button id='dl'>Download mapped.csv</button></div>"), $("dl").onclick = function () { aihub.files.download("mapped.csv"); };
    else if (last.result && last.result.text) $("steps").innerHTML += "<pre style='white-space:pre-wrap'>" + esc(last.result.text) + "</pre>";
  } catch (e) { $("status").textContent = e.message; } finally { $("run").disabled = false; }
};
aihub.ready.then(function () {}, function () { $("offline").hidden = false; });
</script></body></html>
"""

STARTER_WORK_CODE = '''import csv, json, os

def main(args: dict):
    path, mapping = args.get("file") or "", json.loads(args.get("mapping") or "{}")
    if not os.path.isfile(path):
        raise ValueError("no file: %s" % path)
    if path.lower().endswith(".xlsx"):
        try:
            import openpyxl
        except ImportError:
            raise ValueError("reading .xlsx here needs openpyxl (python -m pip install openpyxl); or upload a .csv")
        ws = openpyxl.load_workbook(path, read_only=True, data_only=True)
        ws = ws[args.get("sheet")] if args.get("sheet") in ws.sheetnames else ws.worksheets[0]
        rows = [["" if v is None else v for v in r] for r in ws.iter_rows(values_only=True)]
    else:
        with open(path, newline="", encoding="utf-8-sig") as f:
            rows = list(csv.reader(f, delimiter="\\t" if path.lower().endswith(".tsv") else ","))
    head, body = [str(h) for h in rows[0]], rows[1:]
    pick = [(t, head.index(c)) for t, c in mapping.items() if c in head]
    out = os.path.join(os.path.dirname(path), "mapped.csv")
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow([t for t, _ in pick])
        for r in body:
            w.writerow([r[i] if i < len(r) else "" for _, i in pick])
    return {"rows": len(body), "columns": [t for t, _ in pick], "output": out}
'''


def _root(*a):
    return store.ui_dir("miniapps", *a)


def folder(aid):
    return os.path.join(_root(), aid) if ID.match(str(aid or "")) else None


def bundle_dir(aid):
    d = folder(aid)
    return os.path.join(d, "app") if d else None


def data_dir(aid, *a):
    d = folder(aid)
    if not d:
        raise ValueError("bad app id")
    p = os.path.join(d, "data", *a)
    os.makedirs(p if not a or "." not in a[-1] else os.path.dirname(p), exist_ok=True)
    return p


def get(aid):
    d = folder(aid)
    if not d:
        return None
    try:
        with open(os.path.join(d, "meta.json"), encoding="utf-8") as f:
            m = json.load(f)
        return m if isinstance(m, dict) else None
    except (OSError, ValueError):
        return None


def _write(m):
    store._write(os.path.join(_root(), m["id"], "meta.json"), m)


def items():
    """Every app, pinned first, then most recently used."""
    out = []
    try:
        names = os.listdir(_root())
    except OSError:
        return out
    for n in names:
        m = get(n)
        if m:
            out.append(m)
    return sorted(out, key=lambda m: (not m.get("pinned"), -(m.get("used") or m.get("updated") or 0)))


def set_fields(aid, **kw):
    with _lock:
        m = get(aid)
        if not m:
            raise ValueError("no app %s" % aid)
        m.update(kw)
        _write(m)
        return m


# ---------- manifest

def _words(v, n):
    return " ".join(str(v or "").split())[:n]


def clean_manifest(d):
    """Manifest -> a clean copy. Bad optional values are dropped, never raised; a missing title is the only error."""
    if not isinstance(d, dict):
        raise ValueError("%s must be a JSON object" % MANIFEST)
    title = _words(d.get("title") or d.get("name"), 80)
    if not title:
        raise ValueError("%s needs a title" % MANIFEST)
    icon = str(d.get("icon") or "grid")
    tags = []
    for t in d.get("tags") if isinstance(d.get("tags"), list) else []:
        t = str(t).strip().lower()
        if re.match(r"^[a-z0-9][a-z0-9 _.-]{0,29}$", t) and t != TAG and t not in tags:
            tags.append(t)
    perms = [p for p in PERMS if p in (d.get("permissions") if isinstance(d.get("permissions"), list) else [])]
    works = {}
    if isinstance(d.get("works"), dict):
        for k, v in list(d["works"].items())[:20]:
            v = str(v or "").strip()
            if KEY.match(str(k)) and (store.ID.match(v) or re.match(r"^works/[A-Za-z0-9_.-]{1,80}\.work\.json$", v)):
                works[str(k)] = v
    if works and "works" not in perms:
        perms.append("works")
    version = str(d.get("version") or "1.0.0").strip()
    return {"title": title, "description": _words(d.get("description"), 300), "icon": icon if icon in ICONS else "grid",
            "version": version if re.match(r"^\d+(\.\d+){0,3}([-+][0-9A-Za-z.-]{1,20})?$", version) else "1.0.0",
            "tags": tags[:8], "permissions": perms, "works": works, "author": _words(d.get("author"), 60)}


def read_manifest(src):
    try:
        with open(os.path.join(src, MANIFEST), encoding="utf-8") as f:
            d = json.load(f)
    except OSError:
        raise ValueError("%s has no %s" % (src, MANIFEST))
    except ValueError as e:
        raise ValueError("%s is not valid JSON: %s" % (MANIFEST, e))
    return clean_manifest(d)


def _copy_bundle(src, dst):
    """Copy the app folder SRC to DST (replaced), skipping dot files, links and build junk. Raises over MAX_BUNDLE."""
    src = os.path.realpath(src)
    if not os.path.isfile(os.path.join(src, "index.html")):
        raise ValueError("%s has no index.html" % src)
    total, files = 0, []
    for root, dirs, names in os.walk(src):
        dirs[:] = sorted(x for x in dirs if x not in SKIP and not x.startswith(".") and not os.path.islink(os.path.join(root, x)))
        for n in sorted(names):
            p = os.path.join(root, n)
            if n.startswith(".") or os.path.islink(p) or n == SDK:
                continue
            total += os.path.getsize(p)
            if total > MAX_BUNDLE:
                raise ValueError("the app is bigger than %d MB" % (MAX_BUNDLE >> 20))
            files.append(os.path.relpath(p, src))
    tmp = dst + ".new"
    shutil.rmtree(tmp, ignore_errors=True)
    for rel in files:
        out = os.path.join(tmp, rel)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        shutil.copyfile(os.path.join(src, rel), out)
    os.makedirs(tmp, exist_ok=True)
    old = dst + ".old"
    shutil.rmtree(old, ignore_errors=True)
    if os.path.isdir(dst):
        os.replace(dst, old)
    os.replace(tmp, dst)
    shutil.rmtree(old, ignore_errors=True)
    return len(files), total


def _meta_from(man, m):
    m.update({k: man[k] for k in ("title", "description", "icon", "version", "tags", "permissions", "author")})
    m["manifest_works"] = man["works"]
    return m


def save(src, aid="", chat="", source=None):
    """Create (no AID) or update an app from folder SRC. -> meta. The works a manifest names by local id are linked as they are;
    .work.json files in the bundle are imported (once per key; an update replaces the work it imported before)."""
    man = read_manifest(src)
    with _lock:
        m = get(aid) if aid else None
        if aid and not m:
            raise ValueError("no app %s" % aid)
        now = time.time()
        if not m:
            m = {"id": uuid.uuid4().hex[:10], "created": now, "pinned": False, "works": {}}
        os.makedirs(folder(m["id"]), exist_ok=True)
        n, size = _copy_bundle(src, bundle_dir(m["id"]))
        _meta_from(man, m)
        m.update(updated=now, files=n, size=size)
        if chat and store.ID.match(str(chat)):
            m["chat"] = chat
        if source is not None:
            m["source"] = source
        if not m.get("source") and not m.get("src_dir") and os.path.realpath(src) != os.path.realpath(bundle_dir(m["id"])):
            m["src_dir"] = os.path.realpath(src)
        _write(m)
    link_works(m["id"])
    return get(m["id"])


def link_works(aid):
    """Resolve the manifest's works into m["works"] = {key: local work id}: local ids as they are, bundled files imported."""
    from . import workpkg
    m = get(aid)
    links, notes = dict(m.get("works") or {}), []
    want = m.get("manifest_works") or {}
    for key, ref in want.items():
        if store.ID.match(ref):
            links[key] = ref
            continue
        p = store.safe_join(bundle_dir(aid), ref)
        if not p or not os.path.isfile(p):
            notes.append("%s: %s is missing" % (key, ref))
            continue
        old = links.get(key)
        try:
            with open(p, encoding="utf-8") as f:
                w = json.load(f)
            if not isinstance(w, dict) or not isinstance(w.get("nodes"), list):
                raise ValueError("not a work file")
            w.pop("id", None)
            if old and store.get_work(old):
                w["id"] = old                                       # an update replaces the copy it made before
            w["enabled"] = False
            w["miniapp"] = aid
            w = store.save_work(workpkg.bind_credentials(store.clean_work(w)))
            workpkg.install_files(workpkg.files_dir_of(p), w["id"])
            links[key] = w["id"]
        except (OSError, ValueError, KeyError) as e:
            notes.append("%s: %s" % (key, e))
    for key in [k for k in links if k not in want]:
        links.pop(key)
    return set_fields(aid, works=links, work_notes=notes)


def delete(aid, drop_works=True):
    m = get(aid)
    if not m:
        return []
    gone = []
    if drop_works:
        for wid in (m.get("works") or {}).values():
            w = store.get_work(wid)
            if w and w.get("miniapp") == aid:                       # only the copies installing made; a linked local work stays
                gone.append(wid)
    shutil.rmtree(folder(aid), ignore_errors=True)
    return gone


def touch(aid):
    try:
        set_fields(aid, used=time.time())
    except ValueError:
        pass


# ---------- sharing

def stage(aid, tmp):
    """A copy of the bundle fit to publish in TMP/<slug>: works linked by local id are packed into works/<key>.work.json (no secrets),
    the manifest rewritten to point at them, and a copy of the bridge so a hub preview loads. -> the folder."""
    from . import workpkg, works as W
    m = get(aid)
    src = bundle_dir(aid)
    out = os.path.join(tmp, "app")
    shutil.copytree(src, out, ignore=shutil.ignore_patterns(".*", "__pycache__"))
    with open(os.path.join(out, MANIFEST), encoding="utf-8") as f:
        raw = json.load(f)
    works = {}
    for key, wid in (m.get("works") or {}).items():
        w = store.get_work(wid)
        if not w:
            continue
        rel = "works/%s.work.json" % key
        os.makedirs(os.path.join(out, "works"), exist_ok=True)
        with open(os.path.join(out, rel), "w", encoding="utf-8") as f:
            json.dump(workpkg.strip_for_share(w), f, indent=1)
        src_files = W.work_files_dir(wid)
        if src_files and os.path.isdir(src_files) and os.listdir(src_files):
            shutil.copytree(src_files, os.path.join(out, "works", key + ".files"), dirs_exist_ok=True)
        works[key] = rel
    raw["works"] = works
    raw.pop("id", None)
    with open(os.path.join(out, MANIFEST), "w", encoding="utf-8") as f:
        json.dump(raw, f, indent=1)
    from .webconst import STATIC
    shutil.copyfile(os.path.join(STATIC, "miniapp-sdk.js"), os.path.join(out, SDK))
    return out


def find_installed(ref):
    for m in items():
        if (m.get("source") or {}).get("ref") == ref:
            return m
    return None


def install_from(folder_path, ref, rev=0, author=""):
    """Install (or update in place) the app pulled from hub space REF into FOLDER_PATH. -> meta."""
    if not os.path.isfile(os.path.join(folder_path, MANIFEST)):
        raise ValueError("%s is not a mini app (no %s)" % (ref, MANIFEST))
    have = find_installed(ref)
    src = {"ref": ref, "rev": int(rev or 0), "author": author, "at": time.time()}
    return save(folder_path, have["id"] if have else "", source=src)


# ---------- what an app may do (the bridge calls)

def _fname(name):
    name = os.path.basename(str(name or "").replace("\\", "/")).strip()
    if not FNAME.match(name) or name.startswith(".") or name in (".", ".."):
        raise ValueError("bad file name")
    return name


def _store_path(aid):
    return data_dir(aid, "storage.json")


def storage_all(aid):
    try:
        with open(_store_path(aid), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def storage_set(aid, key, value=None, remove=False):
    key = str(key or "")
    if not key or len(key) > 200:
        raise ValueError("storage keys are 1-200 characters")
    with _lock:
        d = storage_all(aid)
        if remove:
            d.pop(key, None)
        else:
            d[key] = value
        blob = json.dumps(d, ensure_ascii=False)
        if len(blob.encode("utf-8")) > MAX_STORE:
            raise ValueError("the app's storage is full (2 MB)")
        tmp = _store_path(aid) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(blob)
        os.replace(tmp, _store_path(aid))
    return {"ok": True}


def files_dir(aid):
    return data_dir(aid, "files")


def file_path(aid, name):
    p = os.path.join(files_dir(aid), _fname(name))
    if not os.path.isfile(p):
        raise ValueError("no file %s" % name)
    return p


def files_list(aid):
    d, out = files_dir(aid), []
    for n in sorted(os.listdir(d)):
        p = os.path.join(d, n)
        if os.path.isfile(p) and not n.startswith("."):
            st = os.stat(p)
            out.append({"name": n, "size": st.st_size, "mtime": st.st_mtime})
    return out


def file_save(aid, name, data):
    name = _fname(name)
    if len(data) > MAX_FILE:
        raise ValueError("a file may be %d MB at most" % (MAX_FILE >> 20))
    used = sum(f["size"] for f in files_list(aid) if f["name"] != name)
    if used + len(data) > MAX_FILES:
        raise ValueError("the app's files are full")
    p = os.path.join(files_dir(aid), name)
    tmp = p + ".part"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, p)
    return {"name": name, "size": len(data)}


def file_remove(aid, name):
    try:
        os.remove(file_path(aid, name))
    except ValueError:
        pass
    return {"ok": True}


def file_read(aid, name, as_text=False):
    p = file_path(aid, name)
    if os.path.getsize(p) > MAX_FILE:
        raise ValueError("too big to read")
    with open(p, "rb") as f:
        b = f.read()
    return {"text": b.decode("utf-8", "replace")} if as_text else {"data": base64.b64encode(b).decode("ascii"), "size": len(b)}


def _xlsx_tables(path, sheet, limit):
    from . import officeview as O
    import xml.etree.ElementTree as ET
    with zipfile.ZipFile(path) as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(O.M + "si"):
                shared.append("".join(t.text or "" for t in si.iter(O.M + "t")))
        files = sorted((n for n in z.namelist() if re.match(r"xl/worksheets/sheet\d+\.xml$", n)), key=lambda n: int(re.findall(r"\d+", n)[-1]))
        if not files:
            raise ValueError("no worksheet found")
        names = {}
        try:
            rid = {r.get("Id"): "xl/" + r.get("Target").lstrip("/").replace("xl/", "", 1) for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
            order = []
            for sh in ET.fromstring(z.read("xl/workbook.xml")).iter(O.M + "sheet"):
                names[rid.get(sh.get(O.RN + "id"))] = sh.get("name")
                order.append(rid.get(sh.get(O.RN + "id")))
            files = [f for f in order if f in files] + [f for f in files if f not in order]
        except (KeyError, ET.ParseError, AttributeError):
            pass
        labels = [names.get(f) or "Sheet%d" % (i + 1) for i, f in enumerate(files)]
        k = labels.index(sheet) if sheet in labels else 0
        rows, total = [], 0
        for row in O._rows(z, files[k]):
            cells = []
            for c in row.findall(O.M + "c"):
                idx = O._col(c.get("r", "A1"))
                if idx >= 500:
                    continue
                while len(cells) < idx:
                    cells.append("")
                t = c.get("t")
                if t == "inlineStr":
                    v = "".join(x.text or "" for x in c.iter(O.M + "t"))
                else:
                    e = c.find(O.M + "v")
                    v = (e.text or "") if e is not None else ""
                    if t == "s" and v.isdigit() and int(v) < len(shared):
                        v = shared[int(v)]
                    elif t == "b":
                        v = v == "1"
                    elif t not in ("str", "e") and v:
                        try:
                            f = float(v)
                            v = int(f) if f.is_integer() and "." not in v and "E" not in v.upper() else f
                        except ValueError:
                            pass
                cells.append(v)
            if not any(x not in ("", None) for x in cells):
                continue
            total += 1
            if len(rows) <= limit:
                rows.append(cells)
        return labels, labels[k], rows, total


def file_table(aid, name, sheet="", limit=1000):
    """An .xlsx / .csv / .tsv file of the app as {sheets, sheet, columns, rows, total, truncated}; the first row names the columns."""
    p = file_path(aid, name)
    try:
        limit = max(1, min(int(limit or 1000), TABLE_ROWS))
    except (TypeError, ValueError):
        limit = 1000
    low = p.lower()
    if low.endswith((".xlsx", ".xlsm")):
        try:
            sheets, cur, rows, total = _xlsx_tables(p, str(sheet or ""), limit)
        except zipfile.BadZipFile:
            raise ValueError("%s is not an .xlsx workbook" % name)
    elif low.endswith((".csv", ".tsv", ".txt")):
        with open(p, encoding="utf-8-sig", errors="replace", newline="") as f:
            head = f.read(8192)
            f.seek(0)
            try:
                dialect = csv.Sniffer().sniff(head, delimiters=",;\t|") if not low.endswith(".tsv") else csv.excel_tab
            except csv.Error:
                dialect = csv.excel
            rows, total = [], 0
            for r in csv.reader(f, dialect):
                if not any(x.strip() for x in r):
                    continue
                total += 1
                if len(rows) <= limit:
                    rows.append(r)
        sheets, cur = [os.path.splitext(name)[0]], os.path.splitext(name)[0]
    elif low.endswith(".xls"):
        raise ValueError("old .xls files cannot be read here: save it as .xlsx or .csv")
    else:
        raise ValueError("only .xlsx, .csv and .tsv files are read as a table")
    cols = [str(c) if c not in ("", None) else "column %d" % (i + 1) for i, c in enumerate(rows[0])] if rows else []
    body = rows[1:limit + 1]
    width = max([len(cols)] + [len(r) for r in body]) if rows else 0
    cols += ["column %d" % (i + 1) for i in range(len(cols), width)]
    return {"sheets": sheets, "sheet": cur, "columns": cols, "rows": [list(r) + [""] * (width - len(r)) for r in body],
            "total": max(0, total - 1), "truncated": total - 1 > len(body)}


def work_of(aid, key):
    m = get(aid) or {}
    wid = (m.get("works") or {}).get(str(key or ""))
    w = store.get_work(wid) if wid else None
    if not w:
        raise ValueError("this app has no work %r" % key)
    return w


def works_list(aid):
    m = get(aid) or {}
    out = []
    for key, wid in (m.get("works") or {}).items():
        w = store.get_work(wid)
        if w:
            out.append({"key": key, "id": wid, "title": w.get("title") or key, "description": w.get("description") or "", "inputs": store.work_inputs(w)})
    return out


def run_view(run, files=None):
    """What an app sees of a run: no machine paths except the files it wrote, no logs."""
    nodes = []
    for nid, v in (run.get("nodes") or {}).items():
        nodes.append({"id": nid, "label": v.get("label") or "", "status": v.get("status") or "", "error": str(v.get("error") or "")[:600],
                      "output": str(v.get("output") or "")[:2000], "started": v.get("started"), "ended": v.get("ended")})
    nodes.sort(key=lambda n: n.get("started") or 9e18)
    res = run.get("result") or None
    return {"id": run.get("id"), "status": run.get("status") or "queued", "started": run.get("started"), "ended": run.get("ended"),
            "error": str(run.get("error") or "")[:600], "nodes": nodes, "result": res, "files": files or []}


def new_starter(dest, title="My mini app", targets=None):
    """Write a working starter app (Excel / CSV upload, column mapping, run a work) into DEST. -> DEST."""
    os.makedirs(dest, exist_ok=True)
    if os.path.exists(os.path.join(dest, "index.html")):
        raise ValueError("%s already has an index.html" % dest)
    targets = [str(t) for t in (targets or ["id", "name", "email", "amount", "date"])][:40]
    with open(os.path.join(dest, "index.html"), "w", encoding="utf-8") as f:
        f.write(STARTER_HTML % {"title": _html_escape(title), "targets": json.dumps(targets)})
    with open(os.path.join(dest, MANIFEST), "w", encoding="utf-8") as f:
        json.dump({"title": title, "description": "Upload an Excel or CSV file, map its columns and run the import.", "icon": "table",
                   "version": "1.0.0", "tags": ["excel", "import"], "permissions": ["files", "works"], "works": {}}, f, indent=1)
    return dest


def starter_work(title):
    """The work a starter app runs: Start (file, sheet, mapping) -> Python that writes mapped.csv next to the file."""
    return {"title": ("Import: " + title)[:80], "enabled": False, "description": "Maps the columns of an uploaded Excel / CSV file and writes mapped.csv (from the mini app %s)." % title,
            "nodes": [{"id": "start", "type": "start.manual", "x": 80, "y": 140, "label": "From the app",
                       "config": {"inputs": "file|File path|text||*\nsheet|Sheet|text\nmapping|Mapping (JSON)|textarea|{}"}},
                      {"id": "map", "type": "code.python", "x": 360, "y": 140, "label": "Map columns", "config": {"code": STARTER_WORK_CODE, "args": "", "timeout": 120}}],
            "edges": [{"from": "start", "to": "map"}]}


def _html_escape(s):
    import html
    return html.escape(str(s or ""), quote=True)


def guide_path():
    from . import chat
    return chat._guide("miniapps", GUIDE.replace("{APP_CLI}", app_cli()).replace("{ICONS}", ", ".join(ICONS))
                       .replace("{WORKS_DIR}", os.path.join(os.environ.get("AIHUB_HOME") or os.path.join(os.path.expanduser("~"), ".aihub"), "ui", "works")))


def app_cli():
    import sys
    return "%s %s" % (sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "appcli.py"))


def b64(data):
    try:
        return base64.b64decode(str(data or ""), validate=True)
    except (ValueError, TypeError):
        raise ValueError("bad file data")


def bundle_zip(aid):
    """The bundle as a .zip in a temp file (download / hand to someone without a hub). -> path."""
    fd, tmp = tempfile.mkstemp(suffix=".zip", prefix="aihub-app-")
    os.close(fd)
    src = bundle_dir(aid)
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, names in os.walk(src):
            dirs.sort()
            for n in sorted(names):
                p = os.path.join(root, n)
                z.write(p, os.path.relpath(p, src).replace(os.sep, "/"))
    return tmp
