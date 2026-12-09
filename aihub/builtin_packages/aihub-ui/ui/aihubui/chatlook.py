"""Agentic turns for the Data Studio and notebook chats: the model can LOOK before it answers, in the same turn.

A reply may hold lookup blocks the server runs at once (read-only, no page round trip, nothing added to the user's tabs or cells):
    ```query conn="Sales" limit=50          read-only SQL (mongo-shell for MongoDB) on a saved connection
    SELECT ...
    ```
    ```schema conn="Sales" table="orders"   tables / columns (no table: the connection's tables)
    ```
    ```peek                                 notebook only, Agent mode only: Python run in the live kernel, its prints + last value
    df.describe()
    ```
Their results go straight back to the model, which looks again or answers (its answer may carry the action blocks the page applies:
tab=/cell= blocks). Each lookup round is kept in the session as a {"role": "look"} message with its steps, saved as it happens, so the page
shows the work live while it polls the session."""
import re
import threading
import time

LOOK = re.compile(r"```[ \t]*(query|schema|peek)\b([^\n`]*)\n(.*?)\n?[ \t]*```", re.S | re.I)
ATTR = re.compile(r"([A-Za-z_]\w*)=(?:\"([^\"]*)\"|'([^']*)'|(\S+))")
ROUNDS = 8                         # lookup rounds per turn (then the model must answer)
SECONDS = 240                      # per turn
OBS = 3500                         # chars of one lookup result the model sees
_stop, _lock = set(), threading.Lock()


def parse(text):
    """-> [{kind, attrs, body}] for the lookup blocks of a reply."""
    out = []
    for m in LOOK.finditer(text or ""):
        attrs = {a.group(1).lower(): (a.group(2) if a.group(2) is not None else a.group(3) if a.group(3) is not None else a.group(4) or "").strip()
                 for a in ATTR.finditer(m.group(2))}
        out.append({"kind": m.group(1).lower(), "attrs": attrs, "body": m.group(3).strip()})
    return out[:6]


def stop(cid):
    with _lock:
        _stop.add(str(cid))


def _stopped(cid):
    with _lock:
        if str(cid) in _stop:
            _stop.discard(str(cid))
            return True
    return False


def clear(cid):
    with _lock:
        _stop.discard(str(cid))


def obs_text(m):
    """A look message as the model reads it back in the transcript."""
    lines = []
    for s in m.get("steps") or []:
        lines.append("- %s%s\n%s" % (s.get("title") or s.get("kind"), "" if s.get("ok") else " (FAILED)", str(s.get("out") or "")[:OBS]))
    return "Assistant (looking things up): %s\n\nLookup results:\n%s" % (str(m.get("text") or "")[:4000], "\n".join(lines))


def turn(d, ask, build, handlers, save):
    """Run one agentic turn on session D. ASK(prompt) -> (reply, model); BUILD(forced) -> the prompt from d["messages"];
    HANDLERS = {kind: fn(attrs, body) -> (title, out, ok)}; SAVE() persists D. Appends look messages and the final assistant message
    (the last round is forced: BUILD(True) must tell the model to answer now; any lookup blocks in that answer are not run)."""
    clear(d["id"])
    t0 = time.time()
    for n in range(ROUNDS + 1):
        forced = n >= ROUNDS or time.time() - t0 > SECONDS
        reply, used = ask(build(forced))
        looks = [] if forced else [x for x in parse(reply) if x["kind"] in handlers]
        if not looks:
            d["messages"].append({"role": "assistant", "text": reply.strip() or "(no answer)", "at": time.time(), "model": used})
            return
        steps = []
        for x in looks:
            try:
                title, out, ok = handlers[x["kind"]](x["attrs"], x["body"])
            except Exception as e:                                       # a broken lookup never ends the turn: the model sees the error
                title, out, ok = "%s failed" % x["kind"], "%s: %s" % (type(e).__name__, e), False
            out = str(out or "")
            steps.append({"kind": x["kind"], "title": str(title)[:200], "code": x["body"][:4000], "conn": x["attrs"].get("conn", ""),
                          "out": out[:OBS] + ("…[cut]" if len(out) > OBS else ""), "ok": bool(ok)})
        d["messages"].append({"role": "look", "text": reply.strip()[:6000], "steps": steps, "at": time.time(), "model": used})
        d["updated"] = time.time()
        save()
        if _stopped(d["id"]):
            d["messages"].append({"role": "assistant", "text": "Stopped. Ask me to continue when you are ready.", "at": time.time(), "model": used})
            return
