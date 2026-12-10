"""One chat turn = one `claude -p` process (the Claude Code harness) in the chat's working folder.

Prompt-cache friendly by construction:
  * the system prompt addition is built ONCE per chat (soul + note index, no clock, sorted) and stored; every turn passes the same bytes
  * the model, tools and MCP list stay the same inside a chat (the page warns before a change: it rewrites the cache)
  * turns continue the same Claude session (--resume), so the long prefix is read from cache, not written again
Claude's own login and settings.json (model, env, hooks, MCP, skills, agents) apply because the real CLI runs."""
import hashlib
import json
import os
import sys
import re
import signal
import subprocess
import threading
import time
import uuid

from . import auth, dashboards, freechat, harness, miniapps, store
from .aihub import HOME, CLAUDE_HOME, CLAUDE_MISSING, _json, claude_bin, claude_cmd, settings_path

MODES = {"auto": "auto", "edits": "acceptEdits", "plan": "plan", "ask": "dontAsk", "bypass": "bypassPermissions"}
EFFORT = ("low", "medium", "high", "xhigh", "max")
procs = {}
plock = threading.Lock()

# Always in the prompt: what most answers need. The long rules live in guide files the model reads only when it needs them
# (like Claude Code's skills), so a chat that never draws a diagram or writes a deck never pays for those rules.
CANVAS_HELP = """You run inside AI Hub UI. Answers render rich blocks from fenced code: ```sh for a shell session (lines starting with $ are commands, others output), markdown tables, ```chart for a graph
(JSON: {"type":"bar|line|pie","title":"...","labels":["a","b"],"series":[{"name":"x","data":[1,2]}]}) and ```form to ask the user for several inputs at once
(JSON: {"title":"...","fields":[{"name":"k","label":"...","type":"text|textarea|number|select|checkbox","options":["a","b"],"required":true}],"submit":"Send"}); the submitted values come back as the next user message.
To ask the user to choose, use a ```ask block (JSON: {"questions":[{"header":"short tag","question":"...","multiSelect":false,"options":[{"label":"...","description":"..."}]}]}); the page shows a card and the
answers come back as the next user message. After asking, stop and wait. Do not use the AskUserQuestion tool; it cannot be answered in this mode.
Use them when they make the answer clearer; plain prose otherwise.
Guides: read one (once per chat, only when the answer needs it) before writing what it covers:
- diagrams, graphs, maps (```mermaid, ```dot, ```echarts, ```map, ```svg): {G_DIAGRAMS}
- slides, decks and documents (one .html the canvas exports to PowerPoint, Word, PDF): {G_DOCS}
{G_EXTRA}- workflows / works / automations: {WORKS_GUIDE}
Your working folder is where this chat works (the user may have chosen it): put every file you create there.
A side canvas shows the folder live: an .html file you write (relative assets are fine; JavaScript works in full, so reports and dashboards can be fully interactive with their data inline) appears in a live preview,
so for a page, chart, diagram or small app write one index.html instead of pasting long code in the reply. Markdown, SVG and images render too.
Files the user attaches are saved under attachments/. Keep answers short; do not repeat file contents you just wrote.
When the user asks you to build a workflow / work / automation (a flow of nodes that runs on a schedule, a message or a click), FIRST read the Works guide (the rules of a run and every installed node type
with its fields), then answer with a short explanation and ONE ```workflow block (not ```json) holding the JSON {"title","description","nodes":[{"id","type","label","x","y","config"}],"edges":[{"from","to"}]}; the page shows a
button that saves it in Works (switched off) and opens it. Use only node types and field names from the guide, one Start node, required fields filled, secret fields empty (credential sets carry logins).
Without the guide: tell the user to type /create-work <description>.
To change an EXISTING work: the works are JSON files in {WORKS_DIR} (one <id>.json each: id, title, description, nodes, edges; secret values are never in them, "__stored__" marks a saved secret).
Read the file of the work the user means, then answer with ONE ```workflow block holding the whole updated work WITH its "id": keep the ids of the nodes that stay (their saved secrets
and credential sets are kept), give new nodes new ids, leave secret fields out. The page shows the changes and an Apply button (and Undo); nothing changes before the user applies it.
Data: the user's databases (Data Studio connections) are your tools: mcp__aihub-data__query (read-only SQL on a named connection, rows back at once),
mcp__aihub-data__schema and mcp__aihub-data__connections; the connection names are in their descriptions. For a data question call them directly
(never ask for credentials, never look for config files); answer from real rows. Scripts can use `{SQL_CLI} query CONN "SELECT ..." [--limit N]`. For a dashboard the user keeps (it shows in the sidebar, refreshes from the database, publishes as a Space, refreshes on a schedule) read {G_DASH} first.
Mini apps: for a tool the user will open again (an uploader, a form, a column mapper, a button that runs a work) build a mini app: it lives
under Mini apps / the sidebar, can use their files, works, data and the model, and can be shared on the hub. Read {G_APPS} first.
Earlier chats: when the user refers to an earlier conversation ("like last time", "the report we made"), run `{CHAT_CLI} search WORDS` and
`{CHAT_CLI} show ID` to read it instead of guessing.{MEM_LINE}
Notebooks: the user's Jupyter servers live on the Notebook page. `{NB_CLI} servers`, `{NB_CLI} ls SERVER [FOLDER]` and `{NB_CLI} run SERVER PATH [--param k=v ...] [--timeout S]` run a notebook on a fresh kernel and print every cell's output and its `result` variable; answer from those real outputs."""

GUIDES = {
    "diagrams": """# Diagrams in AI Hub UI answers
Diagrams are drawn from code, so write code, not hand-made SVG:
- ```mermaid: flowchart, sequenceDiagram, mindmap, classDiagram, stateDiagram-v2, erDiagram, gantt, timeline, journey, gitGraph, pie
- ```dot (Graphviz): graphs, networks, trees, dependency maps; `layout=neato|circo|twopi|fdp` picks another engine
- ```echarts: a JSON ECharts option, no functions: graph, tree, treemap, sunburst, sankey, radar, heatmap, scatter, gauge...
- ```map: JSON {"center":[lat,lng],"zoom":5,"markers":[{"lat":0,"lng":0,"label":"..."}],"lines":[{"points":[[lat,lng],[lat,lng]],"label":"..."}],"geojson":{...}} on OpenStreetMap
- ```svg only for an icon, logo or illustration that code cannot express (self-contained, viewBox set, no script).
Prefer ```chart for simple bar/line/pie numbers.
""",
    "documents": """# Slides and documents in AI Hub UI
Write ONE self-contained .html file in the working folder.
- A deck has <meta name="aihub-kind" content="slides"> and `<section class="slide">` blocks of exactly 1280x720 CSS px (one idea each, h1/h2, short ul, img, table;
  speaker notes in <aside class="notes">).
- A document has <meta name="aihub-kind" content="doc"> and one <article class="doc"> (h1-h3, p, ul/ol, table, img, pre).
Take every color and font from CSS variables on :root (--bg --fg --muted --accent --accent2 --surface --font-head --font-body) so a theme can replace them;
use system fonts and local images only; slides and documents carry no scripts. The canvas presents the file as a slideshow or paged document
and exports PowerPoint, Word, PDF or Markdown. If the user's message carries a [Theme "Name" ...] block, use those variable values exactly.
""",
}
LAZY_EXTRA = 4000                  # page rules longer than this (the OpenUI language, ~30 KB) go to a guide file instead of the prompt


def sql_cli():
    """The command a chat runs for Data Studio (connections, schema, read-only queries, dashboards)."""
    return "%s %s" % (sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "sqlcli.py"))


def chat_cli():
    """The command a chat runs to find and read the user's earlier chats (chatcli.py: search, show)."""
    return "%s %s" % (sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "chatcli.py"))


def memory_dir():
    """One Claude Code auto-memory folder for every UI chat, or None. Each chat works in its own folder, and Claude Code keeps its memory per
    folder, so without this a note saved in one chat is never seen again. None: Settings switched it off, or the user's own settings
    already choose the memory folder or switch memory off (theirs wins)."""
    if not store.prefs().get("shared_memory", True) or os.environ.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY"):
        return None
    sp, custom = settings_path()
    for f in (os.path.join(CLAUDE_HOME(), "settings.json"), os.path.join(CLAUDE_HOME(), "settings.local.json")) + ((sp,) if custom else ()):
        d = _json(f)
        if isinstance(d, dict) and (d.get("autoMemoryDirectory") or d.get("autoMemoryEnabled") is False):
            return None
    d = store.ui_dir("memory")
    os.makedirs(d, exist_ok=True)
    return d


def settings_args():
    """--settings for a chat's claude: the file chosen in Settings and the shared memory folder. Claude Code keeps only the LAST --settings,
    so a chosen file is copied with the memory folder added (rewritten only when it changes)."""
    sp, custom = settings_path()
    mem = memory_dir()
    if not mem:
        return ["--settings", sp] if custom else []
    if not custom:
        return ["--settings", json.dumps({"autoMemoryDirectory": mem})]
    d = _json(sp)
    if not isinstance(d, dict) or not d:
        return ["--settings", sp]
    d["autoMemoryDirectory"] = mem
    out = store.ui_dir("claude-settings.json")
    blob = json.dumps(d, indent=1, sort_keys=True)
    try:
        with open(out, encoding="utf-8") as f:
            same = f.read() == blob
    except OSError:
        same = False
    if not same:
        from .secretbox import write_private
        write_private(out, blob.encode("utf-8"))                     # it may carry env secrets like the original
    return ["--settings", out]


def guides_dir():
    return os.path.join(HOME(), "ui", "guides")


def _guide(name, text):
    """Write a guide file when it is missing or changed. -> its path. Content-named files never change under a running chat."""
    d = guides_dir()
    path = os.path.join(d, name + ".md")
    try:
        os.makedirs(d, exist_ok=True)
        try:
            with open(path, encoding="utf-8") as f:
                same = f.read() == text
        except OSError:
            same = False
        if not same:
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(text)
            os.replace(tmp, path)
    except OSError:
        return ""
    return path


def _lazy_extra(extra):
    """Long page rules -> (one guide line for the prompt, ""), short ones stay inline -> ("", extra)."""
    if len(extra) <= LAZY_EXTRA:
        return "", extra
    head = next((ln.strip("# ").strip() for ln in extra.splitlines() if ln.strip()), "Extra rules")[:80]
    name = "extra-" + hashlib.sha1(extra.encode("utf-8", "replace")).hexdigest()[:10]
    path = _guide(name, extra)
    if not path:
        return "", extra
    what = "OpenUI Lang (a ```openui block for a dashboard, form, table or cards the canvas renders with components)" if "openui" in head.lower() else head
    return "- %s: %s\n" % (what, path), ""


def knowledge_index():
    d = os.path.join(HOME(), "knowledge")
    rows = []
    try:
        for f in sorted(os.listdir(d)):
            if f.endswith(".md") and f != "soul.md":
                with open(os.path.join(d, f), encoding="utf-8", errors="replace") as fh:
                    first = next((ln.strip("# \n") for ln in fh if ln.strip()), "")
                rows.append("- %s: %s" % (f[:-3], first[:90]))
    except OSError:
        pass
    return rows[:60]


def build_system(extra="", soul=None):
    """Frozen text for a new chat. Same inputs -> same bytes (cache hit across chats that start from the same notes).
    SOUL = this chat's own persona text instead of the soul note (None = use the note)."""
    line, extra = _lazy_extra(extra or "")
    g = {k: _guide(k, v) or "(not available)" for k, v in GUIDES.items()}
    parts = [CANVAS_HELP.replace("{WORKS_GUIDE}", os.path.join(HOME(), "ui", "works-guide.md")).replace("{WORKS_DIR}", os.path.join(HOME(), "ui", "works")).replace("{G_DIAGRAMS}", g["diagrams"])
             .replace("{SQL_CLI}", sql_cli()).replace("{CHAT_CLI}", chat_cli()).replace("{MEM_LINE}", " Your memory folder is shared by every chat here: keep in it what the user will want remembered next time." if memory_dir() else "").replace("{G_DASH}", dashboards.guide_path() or "(not available)").replace("{G_APPS}", miniapps.guide_path() or "(not available)").replace("{NB_CLI}", "%s %s" % (sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "nbcli.py"))).replace("{G_DOCS}", g["documents"]).replace("{G_EXTRA}", line)]
    try:
        if soul is None:
            with open(os.path.join(HOME(), "knowledge", "soul.md"), encoding="utf-8") as f:
                soul = f.read()
        soul = soul.strip()
        if soul:
            parts.append("# Soul (the user's persona note)\n" + soul[:6000])
    except OSError:
        pass
    idx = knowledge_index()
    if idx:
        parts.append("# Knowledge notes (read one with: aihub knowledge get NAME)\n" + "\n".join(idx))
    if extra:
        parts.append(extra)
    return "\n\n".join(parts)


class Run:
    """One answer turn running in the background: the events it produced so far. The turn does not depend on a page being connected;
    a page (or several, or none) follows it with `follow`, also after it left and came back."""

    def __init__(self, base):
        self.cond = threading.Condition()
        self.events = []
        self.done = False
        self.cancel = threading.Event()       # set by stop(): a turn that has not started claude yet must not start it
        self.base = base                      # history lines before this run (a returning page loads those, then replays the run)
        self.since = time.time()

    def add(self, ev):
        with self.cond:
            self.events.append(ev)
            self.cond.notify_all()

    def finish(self):
        with self.cond:
            self.done = True
            self.cond.notify_all()


runs = {}
ENGINES = {"free": freechat.turn, "harness": harness.turn}           # the UI's own engines; anything else is Claude Code (turn)


def active(sid):
    with plock:
        r = runs.get(sid)
    return r if r and not r.done else None


def start(sess, *a, **kw):
    """Run turn() in a thread. -> the Run, or None when this chat is already answering."""
    sid = sess["id"]
    engine, files = kw.pop("engine", "claude"), kw.pop("files", None)           # "free" / "harness" (AIHubness) = the UI's own engines (no Claude Code)
    if engine in ENGINES:
        kw["files"] = files
    base = store.count(sid)                                         # in memory after the first call; never counted while plock is held
    with plock:
        old = runs.get(sid)
        if old and not old.done:
            return None
        run = runs[sid] = Run(base)
        stopped.discard(sid)

    def go():
        try:
            if engine not in ENGINES and not claude_bin() and not sess.get("work"):   # no Claude Code here (API-key users often have none): AIHubness answers instead
                gen = _handoff(sid, a, kw, "Claude Code (the `claude` command) is not installed or not on this service's PATH; AIHubness uses your API key instead", "harness")
            else:
                gen = ENGINES.get(engine, turn)(sess, *a, **kw)
            while gen is not None:                                   # free chat -> AIHubness -> Claude Code: each step may hand the message on
                handed = None
                for ev in gen:
                    if ev.get("k") == "handoff":
                        handed = ev
                        continue
                    run.add(ev)
                gen = None
                if handed and not run.cancel.is_set():
                    gen = _handoff(sid, a, kw, handed.get("reason") or "", handed.get("to") or "claude")
                elif handed:
                    run.add({"k": "done"})
        except Exception as e:                                       # the thread must always end the run
            ev = {"k": "error", "text": "%s: %s" % (type(e).__name__, e)}
            store.append(sid, ev)
            run.add(ev)
            run.add({"k": "done"})
        finally:
            run.finish()
            t = threading.Timer(120, lambda: _forget(sid, run))
            t.daemon = True
            t.start()
    threading.Thread(target=go, daemon=True).start()
    return run


def _handoff(sid, a, kw, why, to="claude"):
    """One engine hands the SAME user message to the next in the same run: free chat -> AIHubness (it reads the chat history itself),
    AIHubness or free chat -> Claude Code (a new Claude session that gets the earlier conversation, and what AIHubness tried, as text, like
    a manual switch). A note says why. Each engine counted its own tokens (Claude's are in Claude's logs), so nothing is logged twice."""
    if to == "harness":
        cur = store.update_session(sid, engine="harness")
        ev = {"k": "note", "text": "Switched to AIHubness: " + why}
        store.append(sid, ev)
        yield ev
        yield {"k": "engine", "engine": "harness"}
        prompt = a[0] if a else ""
        if kw.get("files"):
            prompt += "\n\n[Attached files in your working folder: %s]" % ", ".join(kw["files"])
        yield from harness.turn(cur, prompt, *a[1:], **kw)
        return
    rows = store.history(sid)
    last = max((i for i, r in enumerate(rows) if r.get("k") == "user"), default=len(rows))
    seed = store.transcript(rows[:last])
    tried = store.transcript(rows[last + 1:], 8000) if last + 1 < len(rows) else ""
    cur = store.update_session(sid, engine="claude", started=False, claude=str(uuid.uuid4()), themes=[], seed="")
    prompt = a[0] if a else ""
    files = kw.get("files") or []
    if files:
        prompt += "\n\n[Attached files in your working folder: %s]" % ", ".join(files)
    if tried:
        prompt += "\n\n[AIHubness worked on this message first and handed it over (%s). What it did:]\n%s\n[End of what it did]" % (why, tried)
    if seed:
        prompt = "[Earlier conversation of this chat, restored. Continue from it; its files are in your working folder.]\n" + seed + "\n[End of earlier conversation]\n\n" + prompt
    ev = {"k": "note", "text": "Switched to Claude Code: " + why}
    store.append(sid, ev)
    yield ev
    yield {"k": "engine", "engine": "claude"}
    model = a[1] if len(a) > 1 and (a[1] or "").split("[")[0] in ("opus", "sonnet", "haiku") else ""       # a free-chat model id means nothing to Claude Code
    rest = tuple(a[2:])
    kw2 = {k: v for k, v in kw.items() if k != "files"}
    yield from turn(cur, prompt, model, *rest, **kw2)


def _forget(sid, run):
    with plock:
        if runs.get(sid) is run:
            runs.pop(sid, None)


def _merge(evs):
    """Consecutive text/thinking deltas as one event: what a page that comes back needs to redraw the answer so far."""
    out = []
    for e in evs:
        if out and e["k"] in ("delta", "think") and out[-1]["k"] == e["k"]:
            out[-1] = {"k": e["k"], "text": out[-1]["text"] + e["text"]}
        else:
            out.append(e)
    return out


def follow(sid):
    """Generator of a running (or just finished) turn's events from its start. Ends after `done`; returns at once when nothing ran."""
    with plock:
        run = runs.get(sid)
    if not run:
        yield {"k": "done"}
        return
    with run.cond:
        pos = len(run.events)
        first = _merge(run.events[:pos])
    for e in first:
        yield e
    while True:
        with run.cond:
            while len(run.events) == pos and not run.done:
                run.cond.wait(15)
                if len(run.events) == pos and not run.done:
                    break                                           # nothing new: let the caller send a keep-alive
            new = run.events[pos:]
            pos = len(run.events)
            end = run.done and not new
        if end:
            return
        if not new:
            yield {"k": "ping"}
        for e in new:
            yield e


stopped = set()


def _kill(p):
    """End the child and what it started: its process group (POSIX) or the whole tree (Windows, where there is no killpg)."""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=10)
        else:
            os.killpg(p.pid, signal.SIGTERM)
    except Exception:
        try:
            p.terminate()
        except Exception:
            pass


def stop(sid):
    if freechat.cancel(sid):
        return True
    with plock:
        p = procs.get(sid)
        r = runs.get(sid)
    if r and not r.done:                                             # also a turn that is still preparing (before claude exists)
        r.cancel.set()
        stopped.add(sid)
    if p and p.poll() is None:
        stopped.add(sid)
        _kill(p)
        return True
    return bool(r and not r.done)


def _cancelled(sid):
    with plock:
        r = runs.get(sid)
    return sid in stopped or bool(r and not r.done and r.cancel.is_set())


ENV_NAME = re.compile(r"^[A-Z_][A-Z0-9_]*$")


def clean_env(extra):
    """Only real environment variable names reach the child; secret box entries such as node:<work>:<node>:<field> never do."""
    return {k: str(v) for k, v in (extra or {}).items() if isinstance(k, str) and ENV_NAME.match(k) and not k.startswith("node:") and v is not None}


def busy(sid):
    with plock:
        p = procs.get(sid)
    return bool(p and p.poll() is None)


def window(model=""):
    """Context window in tokens the UI assumes: the Settings value (default 1M)."""
    return store.prefs()["window"]


def _usage(u):
    u = u or {}
    return {"input": u.get("input_tokens", 0), "output": u.get("output_tokens", 0),
            "cache_read": u.get("cache_read_input_tokens", 0), "cache_write": u.get("cache_creation_input_tokens", 0)}


def _blocks(content):
    out = []
    for b in content if isinstance(content, list) else []:
        t = b.get("type")
        if t == "text" and b.get("text"):
            out.append({"type": "text", "text": b["text"]})
        elif t == "tool_use":
            out.append({"type": "tool", "id": b.get("id"), "name": b.get("name"), "input": b.get("input")})
        elif t == "thinking" and b.get("thinking"):
            out.append({"type": "thinking", "text": b["thinking"]})
    return out


def _fresh(blocks, mid, seen):
    """Only the blocks not shown yet in this turn. Claude Code may send one message several times (one event per block, or the whole
    content again): a tool call (same tool_use id) or a block of the same message id must not become a second row, or a question shows as two cards."""
    out = []
    for b in blocks:
        key = ("tool", b.get("id")) if b["type"] == "tool" and b.get("id") else ("m", mid, b["type"], b.get("text")) if mid else None
        if key is not None:
            if key in seen:
                continue
            seen.add(key)
        out.append(b)
    return out


def _result_text(c):
    if isinstance(c, str):
        return c
    return "\n".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text") if isinstance(c, list) else ""


_cj = {"stamp": None, "data": {}}


def _claude_json():
    """~/.claude.json (can be MBs) parsed again only when the file changed."""
    p = os.path.join(os.path.expanduser("~"), ".claude.json")
    st = os.stat(p)
    stamp = (st.st_mtime_ns, st.st_size)
    if _cj["stamp"] != stamp:
        with open(p, encoding="utf-8") as f:
            _cj["data"] = json.load(f)
        _cj["stamp"] = stamp
    return _cj["data"]


DATA_MCP = "aihub-data"


def data_mcp():
    """The built-in MCP server that exposes the saved Data Studio connections (datamcp.py: query / schema / connections)."""
    return {"type": "stdio", "command": sys.executable, "args": [os.path.join(os.path.dirname(os.path.abspath(__file__)), "datamcp.py")]}


def mcp_config():
    """Path of an --mcp-config file for `claude -p`, or None. The chat runs in its own folder, so servers Claude Code keeps per
    PROJECT (~/.claude.json `projects.<dir>.mcpServers`, the default scope of `claude mcp add`) would never load here: they are
    merged in (user scope and the UI list win), so what works in a terminal also works in the chat."""
    merged = {}
    try:
        d = _claude_json()
        for proj in (d.get("projects") or {}).values():
            for n, v in ((proj or {}).get("mcpServers") or {}).items():
                if isinstance(v, dict):
                    merged[n] = v
        for n, v in (d.get("mcpServers") or {}).items():
            if isinstance(v, dict):
                merged[n] = v
    except (OSError, ValueError, AttributeError):
        pass
    for n, v in (store.ui_mcp().get("mcpServers") or {}).items():
        if isinstance(v, dict):
            merged[n] = v
    merged[DATA_MCP] = data_mcp()                                    # the user's Data Studio connections as tools (always ours)
    path = os.path.join(store.ui_dir(), "mcp.effective.json")
    store._write(path, {"mcpServers": merged})
    return path


def _msg(text):
    return json.dumps({"type": "user", "message": {"role": "user", "content": text}}, ensure_ascii=False) + "\n"


class Feed:
    """stdin of a running `claude -p --input-format stream-json`. A message written while it answers is read at its next step (after a
    tool call) and changes the rest of THIS answer, like typing into Claude Code while it works. Claude echoes every message it read
    (--replay-user-messages): that echo is when a hint really reached it. stdin closes once an answer ends with no hint waiting, and
    claude then exits; a hint written after that is refused (the page sends it as the next message)."""

    def __init__(self, p):
        self.p, self.lock, self.open, self.seen, self.pending = p, threading.Lock(), True, False, []

    def write(self, text, hint=False):
        with self.lock:
            if not self.open or self.p.poll() is not None:
                return False
            try:
                self.p.stdin.write(_msg(text))
                self.p.stdin.flush()
            except (OSError, ValueError):
                self.open = False
                return False
            if hint:
                self.pending.append(text)
            return True

    def took(self, said):
        """An echo arrived. -> True when it is a hint (False for the first prompt)."""
        with self.lock:
            if not self.seen:
                self.seen = True
                return False
            if said in self.pending:
                self.pending.remove(said)
            elif self.pending:
                self.pending.pop(0)
            return True

    def begin(self):
        """A new message on a kept process: its first echo is the prompt again."""
        with self.lock:
            self.seen, self.pending = False, []

    def answered(self, keep=False):
        """An answer ended. -> True when the turn is over (no hint waiting). KEEP: stdin stays open for the chat's next message."""
        with self.lock:
            if self.pending and self.seen:                           # a hint came too late for this answer: claude answers it next, keep reading
                return False
            if not keep:
                self._close()
            return True

    def close(self):
        with self.lock:
            self._close()

    def _close(self):
        if self.open:
            self.open = False
            try:
                self.p.stdin.close()
            except (OSError, ValueError):
                pass

    def left(self):
        with self.lock:
            out, self.pending = self.pending, []
            return out if self.seen else []                          # a claude without echoes: whatever was written was read


feeds = {}


# ---------- warm processes: `claude -p` spends ~4-6 s booting (node, settings, plugins, hooks, MCP) before it reads a message.
# A chat keeps its process after an answer (stdin stays open: the next message goes to the same process), and the page asks for one
# while the user types (warm()). Measured: first token 9.7 s cold -> 4.5 s pre-started -> 2.1 s on a kept process. An idle process
# group holds ~380 MB, so few are kept and not for long. A process is reused only for the exact same command line, settings and env.
WARM_MAX = max(0, int(os.environ.get("AIHUB_UI_WARM", "2") or 0))
WARM_IDLE = max(30, int(os.environ.get("AIHUB_UI_WARM_IDLE", "300") or 300))


class Proc:
    """One `claude -p --input-format stream-json` process of a chat: its stdin feed and the tail of its stderr."""

    def __init__(self, p, key):
        self.p, self.key, self.feed, self.err, self.last = p, key, Feed(p), [], time.time()
        threading.Thread(target=self._drain, daemon=True).start()

    def _drain(self):
        try:
            for ln in self.p.stderr:
                self.err.append(ln)
                del self.err[:-20]
        except (OSError, ValueError):
            pass

    def alive(self):
        return self.p.poll() is None and self.feed.open


pool = {}                                                                # sid -> Proc waiting for its next message


def _spec(sess, model="", effort="", mode="auto", extra_env=None, mcp=None, add_dirs=None):
    """-> (cmd, env, cwd, key) of the claude process for this chat. KEY says when a waiting process may take the message."""
    sid = sess["id"]
    cwd = store.session_dir(sid)
    cmd = [claude_cmd(), "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
           "--input-format", "stream-json", "--replay-user-messages",          # stdin stays open: messages sent mid-answer reach it (hint())
           "--permission-mode", MODES.get(mode, "auto")]
    sp, custom = settings_path()
    cmd += settings_args()                                           # the file chosen in Settings (merged over ~/.claude/settings.json) + shared memory
    if model:
        cmd += ["--model", model]
    if effort in EFFORT:
        cmd += ["--effort", effort]
    stamp = []
    for f in (sp, os.path.join(CLAUDE_HOME(), "settings.json")):
        try:
            st = os.stat(f)
            stamp.append((f, st.st_mtime_ns, st.st_size))
        except OSError:
            pass
    if sess.get("system"):
        spf = os.path.join(store.ui_dir("system"), sid + ".md")     # a file, not argv: the prompt can be tens of KB
        try:
            with open(spf, encoding="utf-8") as f:
                same = f.read() == sess["system"]
        except OSError:
            same = False
        if not same:
            with open(spf, "w", encoding="utf-8") as f:
                f.write(sess["system"])
        cmd += ["--append-system-prompt-file", spf]
        stamp.append(hashlib.sha1(sess["system"].encode("utf-8", "replace")).hexdigest())
    kd = os.path.join(HOME(), "knowledge")
    if os.path.isdir(kd):
        cmd += ["--add-dir", kd]
    if os.path.isdir(guides_dir()):                                  # the guide files the prompt points to (read on demand)
        cmd += ["--add-dir", guides_dir()]
    for ad in add_dirs or ():                                        # folders a Works pointer names: Claude may read them
        if os.path.isdir(ad):
            cmd += ["--add-dir", ad]
    mcp = mcp_config() or mcp
    if mcp:
        cmd += ["--mcp-config", mcp]
        try:
            with open(mcp, "rb") as f:
                stamp.append(hashlib.sha1(f.read()).hexdigest())
        except OSError:
            pass
    cmd += ["--allowedTools", "mcp__%s" % DATA_MCP]                  # read-only data tools: never wait for a permission
    if sess.get("work"):                                             # a Works run: nobody can answer a question (auto mode's classifier decides tools)
        cmd += ["--disallowedTools", "AskUserQuestion"]
    env = dict(os.environ)
    env.update(store.prefs_env())
    env.update(clean_env(extra_env))
    env["AIHUB_UI_SESSION"] = sid
    key = hashlib.sha1(json.dumps([cmd, sess.get("claude"), sorted(env.items()), stamp], default=str).encode("utf-8", "replace")).hexdigest()
    cmd += ["--resume", sess["claude"]] if sess.get("started") else ["--session-id", sess["claude"]]
    return cmd, env, cwd, key


def _spawn(cmd, env, cwd, key):
    os.makedirs(cwd, exist_ok=True)
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", errors="replace", start_new_session=True)
    return Proc(p, key)


def _end(proc):
    proc.feed.close()
    if proc.p.poll() is None:
        _kill(proc.p)


def _take(sid, key):
    """The waiting process of this chat when it fits KEY (else it is ended). -> Proc or None."""
    with plock:
        proc = pool.pop(sid, None)
    if proc and proc.key == key and proc.alive():
        return proc
    if proc:
        _end(proc)
    return None


def _park(sid, proc):
    """Keep a process that just answered for the chat's next message (at most WARM_MAX wait; the oldest goes)."""
    if not WARM_MAX or not proc.alive():
        _end(proc)
        return
    proc.last = time.time()
    out = []
    with plock:
        old = pool.pop(sid, None)
        pool[sid] = proc
        while len(pool) > WARM_MAX:
            oldest = min(pool, key=lambda k: pool[k].last)
            out.append(pool.pop(oldest))
    for x in out + ([old] if old and old is not proc else []):
        _end(x)
    _reaper()


_reap = {"t": None}


def _reaper():
    with plock:
        if _reap["t"] and _reap["t"].is_alive():
            return

        def loop():
            while True:
                time.sleep(20)
                now, out = time.time(), []
                with plock:
                    for k in list(pool):
                        if not pool[k].alive() or now - pool[k].last > WARM_IDLE:
                            out.append(pool.pop(k))
                    empty = not pool
                for x in out:
                    _end(x)
                if empty:
                    with plock:
                        if not pool:
                            _reap["t"] = None
                            return
        _reap["t"] = threading.Thread(target=loop, daemon=True)
        _reap["t"].start()


def warm(sess, model="", effort="", mode="auto", extra_env=None, mcp=None):
    """Start this chat's claude process now (the page asks while the user types), so the message does not wait for it to boot.
    -> True when one is waiting. Never for a chat that is answering, a Works run, or with warm processes turned off."""
    sid = sess["id"]
    if not WARM_MAX or sess.get("work") or active(sid) or busy(sid) or not claude_bin():
        return False
    if not auth.ready()["ok"]:
        return False
    cmd, env, cwd, key = _spec(sess, model, effort, mode, extra_env, mcp)
    with plock:
        cur = pool.get(sid)
    if cur and cur.key == key and cur.alive():
        cur.last = time.time()
        return True
    try:
        proc = _spawn(cmd, env, cwd, key)
    except OSError:
        return False
    if active(sid):                                                  # a message went out meanwhile: its turn starts its own
        _end(proc)
        return False
    _park(sid, proc)
    return True


def release(sid):
    """End the waiting process of a chat (deleted, its Claude session replaced)."""
    with plock:
        proc = pool.pop(sid, None)
    if proc:
        _end(proc)


def shutdown():
    with plock:
        out = list(pool.values())
        pool.clear()
    for x in out:
        _end(x)


def hint(sid, text):
    """Give a running Claude Code answer one more message. -> True when claude has it (it reads it at its next step)."""
    with plock:
        f = feeds.get(sid)
    if f:
        return f.write(text, hint=True)
    return harness.hint(sid, text)                                    # AIHubness reads it at its next step too


def stop_agent(sid, aid):
    """Stop one helper agent of a running AIHubness turn (Claude Code's own sub-agents end with the turn). -> True when one stopped."""
    return harness.stop_agent(sid, aid)


BTW_PROMPT = ("[Side question (/btw). Answer it briefly from what you already know in this conversation: no tools, no files, do not continue "
              "the main task here (it goes on separately). This question and your answer are not kept in the conversation.]\n")


def btw(sess, text, model="", effort=""):
    """/btw: a quick side question that does not touch the conversation. A throwaway fork of the chat's Claude session
    (--fork-session --no-session-persistence) answers it in one step, also while the main answer is still running. -> dict."""
    sid = sess["id"]
    cwd = store.session_dir(sid)
    os.makedirs(cwd, exist_ok=True)
    cmd = [claude_cmd(), "-p", "--output-format", "json", "--max-turns", "1", "--permission-mode", "dontAsk", "--no-session-persistence"]
    cmd += settings_args()
    model = model or sess.get("model") or ""
    if model:
        cmd += ["--model", model]
    effort = effort or sess.get("effort") or ""
    if effort in EFFORT:
        cmd += ["--effort", effort]
    sysp = os.path.join(store.ui_dir("system"), sid + ".md")         # same frozen prompt as the turns: the cached prefix stays the same
    if os.path.exists(sysp):
        cmd += ["--append-system-prompt-file", sysp]
    env = dict(os.environ)
    env.update(store.prefs_env())
    env["AIHUB_UI_SESSION"] = sid

    def ask(resume):
        prompt = BTW_PROMPT + text
        if not resume:                                               # no Claude session on disk yet (a first answer just started): the chat as text
            told = store.transcript([e for e in store.history(sid) if e.get("k") in ("user", "msg")], 40000)
            if told:
                prompt = BTW_PROMPT + "[The conversation so far]\n" + told + "\n[End of the conversation]\n\n" + text
        r = subprocess.run(cmd + (["--resume", sess["claude"], "--fork-session"] if resume else []), input=prompt, cwd=cwd, env=env,
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180, start_new_session=True)
        try:
            return json.loads(r.stdout.strip().splitlines()[-1]), r
        except (ValueError, IndexError):
            return None, r
    try:
        m, r = ask(bool(sess.get("started")))
        said = (m.get("result") or "") if m else r.stderr + r.stdout
        if sess.get("started") and "no conversation found" in said.lower():
            m, r = ask(False)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "no answer within 3 minutes"}
    except OSError as e:
        return {"ok": False, "error": "cannot start claude: %s. %s" % (e, CLAUDE_MISSING)}
    if m is None:
        return {"ok": False, "error": (r.stderr.strip() or "claude ended without an answer (exit %s)" % r.returncode)[-600:]}
    u = _usage(m.get("usage"))
    u["cost"] = m.get("total_cost_usd") or 0
    used = next(iter(m.get("modelUsage") or {}), model)
    try:
        from . import hubusage
        hubusage.note(sid, "free", used, u)                          # not in Claude's logs (no session file): counted like the UI's own turns
    except Exception:
        pass
    answer = (m.get("result") or "").strip()
    if m.get("is_error") or not answer:
        return {"ok": False, "error": answer or "no answer (%s)" % m.get("subtype", "error"), "usage": u}
    return {"ok": True, "answer": answer, "usage": u}


def turn(sess, text, model="", effort="", mode="auto", extra_env=None, mcp=None, add_dirs=None):
    """Generator of UI events for one user message. Stores them in the chat history as it goes."""
    sid = sess["id"]
    if busy(sid):
        yield {"k": "error", "text": "this chat is still answering"}
        return
    ok = auth.ready()                                               # apiKeyHelper needing a sign-in: say so instead of failing inside claude
    if not ok["ok"]:
        ev = {"k": "error", "text": "Sign-in needed: " + ok["error"], "auth": True}
        store.append(sid, ev)
        yield ev
        return
    cur = store.get_session(sid)
    if not cur:                                                     # deleted while queued: no folder, no history
        yield {"k": "done"}
        return
    if "system" not in sess:                                         # a slim row from the list: use the frozen prompt from the files
        sess = cur
    if not active(sid):
        stopped.discard(sid)                                         # (a Run from start() cleared it already; a stop since then must survive)
    if _cancelled(sid):
        stopped.discard(sid)
        yield {"k": "done", "stopped": True}
        return
    cwd = store.session_dir(sid)
    os.makedirs(cwd, exist_ok=True)
    prep = {"before": {}}

    def snap():                                                      # runs while claude boots; the prompt is sent only after it ends
        files = store.tree(sid)
        prep["before"] = {f["path"]: (f["mtime"], f["size"]) for f in files}               # to list what this turn created or changed
        try:
            store.snapshot(sid, files)                                                     # what Diff compares against
        except OSError:
            pass
    snap_t = threading.Thread(target=snap, daemon=True)
    snap_t.start()
    cmd, env, cwd, key = _spec(sess, model, effort, mode, extra_env, mcp, add_dirs)
    keep = bool(WARM_MAX) and not sess.get("work")                    # a Works run is one message: its process ends with it
    if _cancelled(sid):
        snap_t.join()
        stopped.discard(sid)
        yield {"k": "done", "stopped": True}
        return
    proc = _take(sid, key)                                           # started while the user typed, or kept from the last answer
    if proc is None:
        try:
            proc = _spawn(cmd, env, cwd, key)
        except OSError as e:
            snap_t.join()
            ev = {"k": "error", "text": "cannot start claude: %s. %s" % (e, CLAUDE_MISSING)}
            store.append(sid, ev)
            yield ev
            return
    p = proc.p
    with plock:
        procs[sid] = p
    if _cancelled(sid):                                              # Stop arrived while claude was starting
        _kill(p)
    errbuf = proc.err
    snap_t.join()                                                    # the snapshot must hold the files as they were before claude sees the prompt
    before = prep["before"]
    feed = proc.feed
    feed.begin()
    with plock:
        feeds[sid] = feed
    if not feed.write(text):                                         # a kept process that died meanwhile: one fresh start
        _end(proc)
        try:
            proc = _spawn(cmd, env, cwd, key)
        except OSError as e:
            ev = {"k": "error", "text": "cannot start claude: %s. %s" % (e, CLAUDE_MISSING)}
            store.append(sid, ev)
            yield ev
            return
        p, errbuf, feed = proc.p, proc.err, proc.feed
        with plock:
            procs[sid], feeds[sid] = p, feed
        feed.write(text)
    store.update_session(sid, started=True, model=model, effort=effort, mode=mode)       # (no write when nothing changed)
    ctx = None                                                       # context size: kept here, written once when the turn ends
    got_result = False
    seen_blocks = set()                                              # blocks of this turn already shown (see _fresh)
    t0 = time.time()
    try:
        for ln in iter(p.stdout.readline, ""):                       # (readline, not the file iterator: the process outlives this turn)
            try:
                m = json.loads(ln)
            except ValueError:
                continue
            if not isinstance(m, dict):                              # "null" or a bare number on stdout (a killed child): not an event
                continue
            t = m.get("type")
            parent = m.get("parent_tool_use_id") or ""                 # set on everything a sub-agent (Task / Agent tool) does
            if t == "stream_event" and parent:
                continue                                             # a sub-agent's streamed text is not the answer: its whole messages come below
            if t == "stream_event":
                e = m.get("event") or {}
                d = e.get("delta") or {}
                if e.get("type") == "content_block_delta":
                    if d.get("type") == "text_delta":
                        yield {"k": "delta", "text": d.get("text", "")}
                    elif d.get("type") == "thinking_delta":
                        yield {"k": "think", "text": d.get("thinking", "")}
            elif t == "system" and m.get("subtype") == "status":          # "compacting" while Claude Code summarises the conversation, then null
                yield {"k": "status", "status": str(m.get("status") or "")}
            elif t == "system" and m.get("subtype") in ("task_started", "task_notification", "task_progress"):
                ev = {"k": "task", "id": m.get("tool_use_id") or "", "task": str(m.get("task_id") or ""),
                      "state": "run" if m.get("subtype") != "task_notification" else str(m.get("status") or "completed"),
                      "text": str(m.get("summary") or m.get("description") or "")[:600]}
                if m.get("subtype") == "task_notification":             # a background agent ended: keep it (the page marks its card)
                    store.append(sid, ev)
                yield ev
            elif t == "system" and m.get("subtype") == "compact_boundary":
                c = m.get("compact_metadata") or {}
                ev = {"k": "compact", "pre": c.get("pre_tokens", 0), "post": c.get("post_tokens", 0), "trigger": c.get("trigger", "auto")}
                store.append(sid, ev)
                ctx = ev["post"]
                yield ev
                yield {"k": "ctx", "used": ev["post"]}
            elif t == "assistant":
                u = _usage((m.get("message") or {}).get("usage"))
                used = 0 if parent else u["input"] + u["cache_read"] + u["cache_write"]     # a sub-agent has its own context
                if used:
                    ctx = used
                    yield {"k": "ctx", "used": used}
                blocks = _fresh(_blocks((m.get("message") or {}).get("content")), (m.get("message") or {}).get("id"), seen_blocks)
                if blocks:
                    ev = {"k": "msg", "blocks": blocks}
                    if parent:
                        ev["parent"] = parent
                    store.append(sid, ev)
                    yield ev
                    for b in blocks:
                        if b["type"] == "tool" and b["name"] in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
                            yield {"k": "file", "path": (b.get("input") or {}).get("file_path", "")}
            elif t == "user" and m.get("isReplay"):                  # Claude read a message from stdin: the first prompt, or a hint now
                said = _result_text((m.get("message") or {}).get("content"))
                if feed.took(said):
                    ev = {"k": "user", "text": said, "files": [], "hint": True}
                    store.append(sid, ev)
                    yield ev
            elif t == "user":
                for b in (m.get("message") or {}).get("content") or []:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        ev = {"k": "tool_result", "id": b.get("tool_use_id"), "text": _result_text(b.get("content"))[:4000], "error": bool(b.get("is_error"))}
                        if parent:
                            ev["parent"] = parent
                        store.append(sid, ev)
                        yield ev
            elif t == "result":
                got_result = True
                over = feed.answered(keep)                                # no hint waiting: the turn ends (the process waits for the next message, or exits)
                made = [{"path": f["path"], "size": f["size"], "new": f["path"] not in before} for f in store.tree(sid) if before.get(f["path"]) != (f["mtime"], f["size"])]
                if made:                                                  # whatever made them (Write, a shell command, a script)
                    ev = {"k": "files", "items": sorted(made, key=lambda x: (not x["new"], x["path"]))[:16]}
                    store.append(sid, ev)
                    yield ev
                u = _usage(m.get("usage"))
                u["cost"] = m.get("total_cost_usd") or 0
                store.add_usage(sid, u)
                ev = {"k": "result", "usage": u, "ms": m.get("duration_ms") or int((time.time() - t0) * 1000), "error": bool(m.get("is_error")),
                      "text": m.get("result") if m.get("is_error") else ""}
                store.append(sid, ev)
                yield ev
                if ev["error"] or m.get("subtype", "success") != "success":
                    why = (m.get("result") or "").strip() or "".join(errbuf).strip() or "claude stopped: %s" % m.get("subtype", "error")
                    err = {"k": "error", "text": why[-1200:]}      # the API's own message, not only a "failed" tag after the thinking
                    store.append(sid, err)
                    yield err
                if over and keep:
                    break
            elif t == "system" and m.get("subtype") == "api_retry":
                ev = {"k": "note", "text": "API error%s, retrying (%s/%s): %s" % (
                    " " + str(m["error_status"]) if m.get("error_status") else "", m.get("attempt", "?"), m.get("max_retries", "?"), m.get("error") or "")}
                store.append(sid, ev)
                yield ev
        if not (got_result and keep and p.poll() is None):
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                _kill(p)
    except GeneratorExit:                                            # whoever drives turn() went away: stop the child
        stop(sid)
        raise
    finally:
        with plock:
            procs.pop(sid, None)
            if feeds.get(sid) is feed:
                feeds.pop(sid, None)
        if got_result and keep and p.poll() is None and sid not in stopped:
            _park(sid, proc)                                         # the next message goes to this process: no boot
        else:
            _end(proc)
        if ctx is not None:
            store.update_session(sid, ctx=ctx)                       # one write per turn (a crash loses only this number)
    for lost in feed.left():                                         # sent but never read (stopped, crashed): the page offers it again
        yield {"k": "hint_lost", "text": lost}
    if not got_result and sid in stopped:
        stopped.discard(sid)                                         # the user pressed Stop: not an error
    elif not got_result:
        ev = {"k": "error", "text": ("".join(errbuf).strip() or "claude ended without an answer (exit %s)" % p.returncode)[-600:]}
        store.append(sid, ev)
        yield ev
    yield {"k": "done"}
