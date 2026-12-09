// Notebook chat: a small chat window that works on the open notebook. Every message carries the notebook as it is now (cells, the focused one in full,
// what runs); the assistant answers and changes the notebook through fenced blocks (```python cell=new run```) shown as cards: Apply / Run.
// In Auto mode the blocks are applied and run at once and their results go back to the assistant until the request is done (a few rounds at most).
// Sessions are kept per notebook (server side: POST jupyter/chat -> aihubui/jupyterai.py), with their history; the last one reopens with the notebook.
import { html, useState, useEffect, useRef } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, confirmBox } from "./ui.js";
import { Md } from "./blocks.js";
import { LookMsg, newChatId, watch } from "./chatlook.js";
import { useHl, colorize } from "./code.js";
import { drag } from "./sqlstudio.js";

const LS = { get(k, d) { try { const v = localStorage.getItem("nbc_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { if (v == null) localStorage.removeItem("nbc_" + k); else localStorage.setItem("nbc_" + k, JSON.stringify(v)); } catch (e) { /* private mode */ } } };
const ROUNDS = 10;                                                           // Auto: at most this many run-and-read rounds per message
const FENCE = /```([^\n`]*)\n([\s\S]*?)\n?```/g;
const TOK = /([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|(\S+))|(\S+)/g;
const ago = (t) => { const d = (Date.now() / 1000 - (t || 0)); return d < 60 ? "just now" : d < 3600 ? Math.floor(d / 60) + " min ago" : d < 86400 ? Math.floor(d / 3600) + " h ago" : new Date(t * 1000).toLocaleDateString(); };

// the action blocks of a reply: ```python cell=new after=ab12 run``` / ```python cell=ab12``` / ```run cell=ab12```; other fences are just code to show
export function parseActs(text) {
  const out = []; let m; FENCE.lastIndex = 0;
  while ((m = FENCE.exec(text || ""))) {
    const kv = {}; let lang = "", run = false, i = 0, tm; TOK.lastIndex = 0;
    while ((tm = TOK.exec(m[1].trim()))) {
      if (tm[1]) kv[tm[1].toLowerCase()] = (tm[2] ?? tm[3] ?? tm[4] ?? "").replace(/^#/, "").trim();
      else { const t = tm[5].toLowerCase(); if (t === "run") { if (i === 0) lang = "run"; run = true; } else if (i === 0) lang = t; }
      i++;
    }
    const cell = kv.cell || "";
    const op = lang === "run" ? (cell && cell !== "new" ? "run" : "") : cell === "new" ? "new" : cell ? "replace" : "";
    if (!op) continue;
    out.push({ start: m.index, end: m.index + m[0].length, op, lang: lang === "run" ? "" : lang, src: op === "run" ? "" : m[2], cell: op === "new" ? "" : cell, after: (kv.after || "").replace(/^#/, ""), conn: kv.conn || "", var: kv.var || "", run: op === "run" || run });
  }
  return out;
}
const resultText = (r) => "cell " + r.id + " (#" + r.n + ") " + (r.ok ? "ran OK" : "FAILED") + "\n" + (r.err ? "error:\n" + r.err.slice(-1500) : r.out ? "output:\n" + r.out.slice(0, 1500) : "(no output)");

function Code({ lang, src }) {
  const h = useHl();
  return html`<pre class="nbc-code" dangerouslySetInnerHTML=${{ __html: colorize(h, lang === "markdown" || lang === "md" ? "markdown" : lang || "python", src) }}></pre>`;
}

// one reply: markdown with the action cards in place of their blocks
function Reply({ m, i, nb, state, act, busy }) {
  const acts = parseActs(m.text), parts = []; let at = 0;
  acts.forEach((a, k) => { if (a.start > at) parts.push({ md: m.text.slice(at, a.start) }); parts.push({ a, k }); at = a.end; });
  if (at < m.text.length) parts.push({ md: m.text.slice(at) });
  return html`<div class="nbc-msg ai">${parts.map((p) => p.md != null ? (p.md.trim() ? html`<${Md} text=${p.md}/>` : null) : (() => {
    const { a, k } = p, st = state(i, k), n = a.cell ? nb.numOf(a.cell) : "", after = a.after ? nb.numOf(a.after) : "";
    const what = a.op === "run" ? "Run cell #" + n : a.op === "replace" ? "Replace cell #" + n : "New " + (a.lang === "markdown" || a.lang === "md" ? "text" : a.lang === "sql" ? "SQL" : "code") + " cell" + (after ? " after #" + after : "");
    const tag = st === "ran" ? html`<span class="tag good">${Ic("check", 11)} ran</span>` : st === "failed" ? html`<span class="tag bad">${Ic("alert", 11)} failed</span>` : st === "applied" ? html`<span class="tag">${Ic("check", 11)} applied</span>` : st === "busy" ? html`<span class="tag acc"><i class="spin"></i> working</span>` : null;
    return html`<div class=${"nbc-act" + (st && st !== "busy" ? " done" : "")}><div class="nbc-acth">${Ic(a.op === "run" ? "play" : a.op === "replace" ? "edit" : "plus", 13)}<b>${what}</b>${a.run && a.op !== "run" ? html`<span class="mute small">then run</span>` : ""}<span class="grow"></span>${tag}</div>
      ${a.src && html`<${Code} lang=${a.lang} src=${a.src}/>`}
      <div class="nbc-actb">${a.op === "run" ? html`<button class="btn sm acc" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, true)}>${Ic("play", 11)} ${st ? "Run again" : "Run"}</button>`
        : html`<button class="btn sm acc" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, true)}>${Ic("play", 11)} ${st ? "Apply again and run" : "Apply and run"}</button><button class="btn sm" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, false)}>${st ? "Apply again" : "Apply"}</button>`}
        ${(a.cell || nb.applied(i, k)) && html`<button class="btn sm ghost" onClick=${() => nb.show(nb.applied(i, k) || a.cell)}>Show</button>`}</div></div>`;
  })())}${m.model && html`<div class="nbc-meta">${m.model}</div>`}</div>`;
}

export function NbChat({ server, path, post, nb, sel, run, dock, setDock, close }) {
  const skey = server + "|" + path;
  const [sess, setSess] = useState(null), [list, setList] = useState(null), [hist, setHist] = useState(false), [text, setText] = useState(() => LS.get("draft_" + skey, ""));
  const [busy, setBusy] = useState(""), [err, setErr] = useState(""), [mode, setMode] = useState(() => LS.get("mode", "auto")), [withFocus, setWithFocus] = useState(true), [pending, setPending] = useState([]);
  const [w, setW] = useState(() => LS.get("w", 380));                      // docked width (drag its left edge)
  const dragW = (e) => { const w0 = w; let v = w0; drag(e, "x", (dx) => setW((v = Math.max(300, Math.min(innerWidth * 0.6, w0 - dx)))), () => LS.set("w", Math.round(v))); };
  const [marks, setMarks] = useState({}), keys = useRef({}), stop = useRef(false), box = useRef(), ta = useRef(), sessRef = useRef(null);
  sessRef.current = sess;
  useEffect(() => {                                                          // reopen this notebook's last chat
    const id = LS.get("sess_" + skey, ""); setSess(null); setMarks({}); keys.current = {};
    if (id) post("jupyter/chat", { op: "get", id }).then((r) => setSess(r.session)).catch(() => LS.set("sess_" + skey, null));
  }, [skey]);
  useEffect(() => { LS.set("draft_" + skey, text || null); }, [text]);
  useEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [sess, busy, err, hist]);
  useEffect(() => { setTimeout(() => ta.current && ta.current.focus(), 30); }, []);
  const use = (s) => { setSess(s); if (s) LS.set("sess_" + skey, s.id); };
  const state = (i, k) => marks[i + ":" + k] || (sess && sess.messages[i] && sess.messages[i].acts && sess.messages[i].acts[k]) || "";
  const mark = (sid, i, k, st) => { setMarks((m) => ({ ...m, [i + ":" + k]: st })); if (st !== "busy") post("jupyter/chat", { op: "mark", id: sid, i, a: k, state: st }).catch(() => {}); };
  const call = (body) => post("jupyter/chat", { server, path, ctx: nb.ctx(withFocus), kid: nb.kid(), focus: withFocus ? nb.focusId() : "", ...body });
  // apply one block -> {ran, ok, id, n, out, err} (the cell it made or changed is remembered for Show)
  const applyOne = async (sid, i, k, a, runIt) => {
    mark(sid, i, k, "busy");
    try {
      const r = await nb.apply({ ...a, run: !!runIt });
      keys.current[i + ":" + k] = r.id;
      mark(sid, i, k, r.ran ? (r.ok ? "ran" : "failed") : "applied");
      return r;
    } catch (e) { mark(sid, i, k, "failed"); toast(e.message); return { ran: false, ok: false, failed: e.message }; }
  };
  // every block of reply I in order; stops at the first cell that fails (the assistant gets the error and fixes it) -> the results to send back
  const applyAll = async (s, i) => {
    const acts = parseActs(s.messages[i].text), res = [];
    for (let k = 0; k < acts.length; k++) {
      if (stop.current) break;
      if (state(i, k)) continue;
      setBusy(acts[k].run ? "Running " + (acts[k].op === "new" ? "a new cell" : "cell #" + nb.numOf(acts[k].cell)) + "…" : "Writing the cell…");
      const r = await applyOne(s.id, i, k, acts[k], acts[k].run);
      if (r.failed) { res.push("block " + (k + 1) + " could not be applied: " + r.failed); break; }
      if (r.ran) { res.push(resultText(r)); if (!r.ok) break; }
    }
    return res.join("\n\n");
  };
  const loop = async (s) => {
    for (let round = 0; round < ROUNDS && s && !stop.current; round++) {
      const i = s.messages.length - 1; if (!s.messages[i] || s.messages[i].role !== "assistant") break;
      const res = await applyAll(s, i);
      if (!res || stop.current) break;
      setBusy("Reading the results…");
      const r = await call({ op: "send", id: s.id, text: res, kind: "result" }); use(r.session); s = r.session;
      if (r.error) { setErr(r.error); break; }
    }
  };
  const send = async (body0) => {
    const body = { ...body0, id: body0.id || newChatId(), mode };
    const unwatch = watch(post, "jupyter/chat", body.id, (s) => setSess((cur) => (!cur || cur.id === s.id) && s.messages.length >= ((cur && cur.messages.length) || 0) ? s : cur));
    stop.current = false; setErr(""); setBusy("Thinking…");
    try {
      const r = await call(body); use(r.session);
      if (r.error) { setErr(r.error); return; }
      if (mode === "auto") await loop(r.session);
    } catch (e) { setErr(e.message); }
    finally { unwatch(); setBusy(""); }
  };
  const submit = () => {
    const t = text.trim(); if (busy || (!t && !pending.length)) return;
    const results = pending.join("\n\n"); setPending([]); setText("");
    send({ op: "send", id: sess ? sess.id : "", text: t || "Here are the results. Continue.", results });
  };
  const retry = () => sess && send({ op: "retry", id: sess.id });
  const act = async (i, k, a, runIt) => {                                     // a card's button
    if (!sess) return;
    setBusy(runIt ? "Running…" : "Applying…");
    try { const r = await applyOne(sess.id, i, k, a, runIt); if (r.ran) setPending((p) => [...p, resultText(r)]); }
    finally { setBusy(""); }
  };
  const openHist = () => { setHist(!hist); if (!hist) post("jupyter/chat", { op: "list", server, path }).then((r) => setList(r.sessions)).catch((e) => toast(e.message)); };
  const load = (id) => post("jupyter/chat", { op: "get", id }).then((r) => { use(r.session); setMarks({}); keys.current = {}; setHist(false); }).catch((e) => toast(e.message));
  const fresh = () => { setSess(null); LS.set("sess_" + skey, null); setMarks({}); keys.current = {}; setPending([]); setErr(""); setHist(false); setTimeout(() => ta.current && ta.current.focus(), 30); };
  const del = async (r) => {
    if (!(await confirmBox({ title: "Delete this chat?", text: r.title || "Notebook chat", ok: "Delete", danger: true }))) return;
    await post("jupyter/chat", { op: "delete", id: r.id }).catch(() => {});
    setList((l) => (l || []).filter((x) => x.id !== r.id)); if (sess && sess.id === r.id) fresh();
  };
  const api = { ...nb, applied: (i, k) => keys.current[i + ":" + k] || "" };
  const msgs = (sess && sess.messages) || [];
  const fid = sel ? nb.idOf(sel) : "", fn = sel ? nb.numOf(fid) : "", fc = sel ? nb.cellInfo(sel) : null;
  const nRun = Object.values(run || {}).filter((v) => v === "run").length, nWait = Object.values(run || {}).filter((v) => v === "wait").length;
  const runKey = Object.keys(run || {}).find((k) => run[k] === "run");
  return html`<div class=${"nbc" + (dock ? " dock" : "")} style=${dock ? "--nbc-w:" + w + "px" : ""} role="dialog" aria-label="Notebook chat" onKeyDown=${(e) => { if (e.key === "Escape" && hist) { e.stopPropagation(); setHist(false); } }}>
    ${dock && html`<div class="nbc-grip" role="separator" aria-orientation="vertical" title="Drag to resize" onPointerDown=${dragW}></div>`}
    <div class="nbc-head">${Ic("sparkles", 15)}<b class="sq-ell grow" title=${sess ? sess.title : ""}>${sess && sess.title ? sess.title : "Notebook chat"}</b>
      <span class="nbc-mode" role="group" aria-label="Mode"><button class=${mode === "ask" ? "on" : ""} title="Blocks wait for you: Apply / Run on each" onClick=${() => { setMode("ask"); LS.set("mode", "ask"); }}>Ask</button><button class=${mode === "auto" ? "on" : ""} title="Agent: looks things up, writes and runs cells, reads the results, until done" onClick=${() => { setMode("auto"); LS.set("mode", "auto"); }}>Agent</button></span>
      <button class=${"ibtn sm" + (hist ? " on" : "")} title="History: this notebook's chats" aria-label="History" onClick=${openHist}>${Ic("clock", 14)}</button>
      <button class="ibtn sm" title="New chat" aria-label="New chat" onClick=${fresh}>${Ic("plus", 14)}</button>
      <button class="ibtn sm" title=${dock ? "Float as a small window" : "Dock beside the notebook"} aria-label="Dock" onClick=${() => setDock(!dock)}>${Ic(dock ? "shrink" : "sidebar", 14)}</button>
      <button class="ibtn sm" title="Close (the chat is kept)" aria-label="Close chat" onClick=${close}>${Ic("x", 14)}</button></div>
    <div class="nbc-body" ref=${box}>
      ${hist ? html`<div class="nbc-hist"><div class="nbc-hh"><b>Chats on ${path.split("/").pop()}</b><span class="grow"></span><button class="btn sm" onClick=${fresh}>${Ic("plus", 12)} New chat</button></div>
          ${list === null ? html`<p class="mute small"><i class="spin"></i> Loading…</p>` : !list.length ? html`<p class="mute small">No chats on this notebook yet.</p>`
          : list.map((r) => html`<div key=${r.id} class=${"nbc-hrow" + (sess && sess.id === r.id ? " on" : "")} role="button" tabindex="0" onClick=${() => load(r.id)} onKeyDown=${(e) => e.key === "Enter" && load(r.id)}>
              <span class="grow sq-ell"><b class="sq-ell">${r.title || "Notebook chat"}</b><small>${ago(r.updated)} · ${r.n} message${r.n === 1 ? "" : "s"}</small></span>
              <button class="ibtn sm bad" title="Delete" aria-label="Delete chat" onClick=${(e) => { e.stopPropagation(); del(r); }}>${Ic("trash", 12)}</button></div>`)}</div>`
      : !msgs.length ? html`<div class="nbc-empty">${Ic("sparkles", 22)}<b>Work on this notebook with AI</b><span class="mute small">It sees every cell, the one you are on in full, the outputs and errors, and the live variables. Ask it to explain, write or fix cells; it also queries your saved databases and inspects live variables itself. In <b>Agent</b> mode it writes and runs cells and reads the results until done.</span>
          <div class="nbc-sugg">${["Explain the focused cell", "Fix the error in the focused cell", "Add a cell that summarizes the data", "What does this notebook do?"].map((q) => html`<button class="btn sm" onClick=${() => setText(q)}>${q}</button>`)}</div></div>`
      : msgs.map((m, i) => m.role === "assistant" ? html`<${Reply} key=${i} m=${m} i=${i} nb=${api} state=${state} act=${act} busy=${!!busy}/>`
        : m.role === "look" ? html`<${LookMsg} key=${i} m=${m}/>`
        : m.role === "result" ? html`<details key=${i} class="nbc-res"><summary>${Ic("table", 12)} Notebook result${/FAILED/.test(m.text) ? html` <span class="nbj-bad">· failed</span>` : ""}</summary><pre>${m.text}</pre></details>`
        : html`<div key=${i} class="nbc-msg me">${m.focus && html`<span class="nbc-fchip" title="The focused cell when this was sent">#${nb.numOf(m.focus) || "?"}</span>`}${m.text}</div>`)}
      ${!hist && busy && html`<div class="nbc-busy"><i class="spin"></i><span class="grow">${busy}</span><button class="btn sm ghost" onClick=${() => { stop.current = true; if (sess) post("jupyter/chat", { op: "stop", id: sess.id }).catch(() => {}); setBusy("Stopping after this step…"); }}>Stop</button></div>`}
      ${!hist && err && html`<div class="nbc-err">${Ic("alert", 13)}<span class="grow">${err}</span>${sess && html`<button class="btn sm" onClick=${retry}>Retry</button>`}</div>`}</div>
    <div class="nbc-foot">
      <div class="nbc-ctx">
        ${fc ? html`<button class=${"nbc-focus" + (withFocus ? " on" : "")} title=${withFocus ? "The focused cell is sent in full: click to leave it out" : "Click to send the focused cell"} aria-pressed=${withFocus} onClick=${() => setWithFocus(!withFocus)}>${Ic("eye", 11)} #${fn} ${fc.type}<span class="sq-ell">${fc.head}</span></button>` : html`<span class="mute small">No cell focused</span>`}
        <span class="grow"></span>
        ${nRun || nWait ? html`<button class="nbc-work" title="Show the running cell" onClick=${() => runKey && nb.show(nb.idOf(runKey))}><i class="nbj-kdot run"></i>${nRun ? "Running #" + nb.numOf(nb.idOf(runKey)) : ""}${nWait ? (nRun ? " · " : "") + nWait + " waiting" : ""}</button>` : html`<span class="mute small">${nb.kstate()}</span>`}</div>
      ${pending.length > 0 && html`<div class="nbc-pend">${Ic("table", 12)} ${pending.length} result${pending.length === 1 ? "" : "s"} go with your next message<span class="grow"></span><button class="btn sm" disabled=${!!busy} onClick=${submit}>Send results</button><button class="ibtn sm" aria-label="Drop the results" onClick=${() => setPending([])}>${Ic("x", 12)}</button></div>`}
      <div class="nbc-in"><textarea ref=${ta} rows="2" placeholder=${"Ask about " + path.split("/").pop() + "… (Enter sends, Shift+Enter new line)"} value=${text} onInput=${(e) => setText(e.target.value)}
          onKeyDown=${(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } e.stopPropagation(); }} aria-label="Message"></textarea>
        <button class="btn acc nbc-send" disabled=${!!busy || (!text.trim() && !pending.length)} title="Send (Enter)" aria-label="Send" onClick=${submit}>${busy ? html`<i class="spin"></i>` : Ic("send", 14)}</button></div></div></div>`;
}
