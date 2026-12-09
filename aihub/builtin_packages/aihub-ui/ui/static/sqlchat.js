// Data Studio chat: a small chat window alongside the SQL workspace. Every message carries the database schema(s) and open query tabs
// (the active tab in full, with its SQL, parameters, latest results or error); the assistant answers and edits/runs queries through fenced
// blocks (```sql tab=current run``` / ```sql tab=new name="Title" run```) shown as cards: Apply / Run.
// In Auto mode read-only blocks marked `run` execute at once and their results go back to the assistant until the request is done.
// Sessions are kept server-side (POST sql/chat -> aihubui/sqlstudio.py) with their history.
import { html, useState, useEffect, useRef } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, confirmBox } from "./ui.js";
import { Md } from "./blocks.js";
import { LookMsg, newChatId, watch } from "./chatlook.js";
import { useHl, colorize } from "./code.js";
import { drag } from "./panes.js";

const LS = { get(k, d) { try { const v = localStorage.getItem("sqc_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { if (v == null) localStorage.removeItem("sqc_" + k); else localStorage.setItem("sqc_" + k, JSON.stringify(v)); } catch (e) { /* private mode */ } } };
const ROUNDS = 10;                                                           // Auto: at most this many run-and-read rounds per message
const FENCE = /```([^\n`]*)\n([\s\S]*?)\n?```/g;
const TOK = /([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|(\S+))|(\S+)/g;
const ago = (t) => { const d = (Date.now() / 1000 - (t || 0)); return d < 60 ? "just now" : d < 3600 ? Math.floor(d / 60) + " min ago" : d < 86400 ? Math.floor(d / 3600) + " h ago" : new Date(t * 1000).toLocaleDateString(); };

// the action blocks of a reply: ```sql tab=current run``` / ```sql tab=new name="Top 10" conn="Sales" run``` / ```sql tab=<id>``` / ```run tab=<id>```;
// other fences (no tab=) are plain code to show
export function parseActs(text) {
  const out = []; let m; FENCE.lastIndex = 0;
  while ((m = FENCE.exec(text || ""))) {
    const info = m[1].trim(), kv = {}; let lang = "", run = false, idx = 0, tm;
    TOK.lastIndex = 0;
    while ((tm = TOK.exec(info))) {
      if (tm[1]) kv[tm[1].toLowerCase()] = (tm[2] ?? tm[3] ?? tm[4] ?? "").trim();
      else {
        const w = tm[5];
        if (w.toLowerCase() === "run") { if (idx === 0) lang = "run"; run = true; }
        else if (idx === 0) lang = w.toLowerCase();
      }
      idx++;
    }
    const tab = (kv.tab || "").replace(/^#/, "");
    const op = lang === "run" ? (tab && tab !== "new" ? "run" : "") : tab === "new" ? "new" : tab ? "replace" : "";
    if (!op) continue;
    let src = op === "run" ? "" : m[2], conn = kv.conn || "";
    if (op !== "run" && !conn) {
      const cm = src.match(/^\s*--\s*conn:\s*(.+)/i);
      if (cm) { conn = cm[1].trim(); src = src.slice(cm[0].length).replace(/^\r?\n/, ""); }
    }
    out.push({ start: m.index, end: m.index + m[0].length, op, lang: lang === "run" ? "" : lang, src, tab: op === "new" ? "" : tab, name: kv.name || "", conn, run: op === "run" || run });
  }
  return out;
}

const clipCell = (v) => { const s = v == null ? "NULL" : String(v).replace(/\s+/g, " "); return s.length <= 90 ? s : s.slice(0, 90) + "…"; };
export function resultText(r) {
  const who = 'tab "' + (r.name || "Query") + '"' + (r.connName ? " (" + r.connName + ")" : "");
  if (!r.ok) return who + " FAILED\nerror:\n" + String(r.err || "failed").slice(-1500);
  const cols = r.columns || [], rows = r.rows || [];
  if (!cols.length) return who + " ran OK" + (r.rowcount != null && r.rowcount >= 0 ? " (" + r.rowcount + " rows affected)" : "") + (r.ms != null ? " · " + r.ms + " ms" : "");
  const head = who + " ran OK (" + rows.length + " row" + (rows.length === 1 ? "" : "s") + (r.truncated ? "+" : "") + (r.ms != null ? ", " + r.ms + " ms" : "") + ")";
  const lines = [head, cols.slice(0, 40).join(" | ")];
  for (let i = 0; i < Math.min(rows.length, 20); i++) lines.push(rows[i].slice(0, 40).map(clipCell).join(" | "));
  if (rows.length > 20) lines.push("…(" + (rows.length - 20) + " more rows shown in Data Studio)");
  return lines.join("\n").slice(0, 4000);
}

function Code({ lang, src }) {
  const h = useHl();
  const hlLang = /^(mongo|mongodb|js|javascript)$/i.test(lang || "") ? "javascript" : (lang || "sql");
  return html`<pre class="nbc-code" dangerouslySetInnerHTML=${{ __html: colorize(h, hlLang, src) }}></pre>`;
}

// one reply: markdown with the action cards in place of their blocks
function Reply({ m, i, studio, state, act, busy }) {
  const acts = parseActs(m.text), parts = []; let at = 0;
  acts.forEach((a, k) => { if (a.start > at) parts.push({ md: m.text.slice(at, a.start) }); parts.push({ a, k }); at = a.end; });
  if (at < m.text.length) parts.push({ md: m.text.slice(at) });
  return html`<div class="nbc-msg ai">${parts.map((p) => p.md != null ? (p.md.trim() ? html`<${Md} text=${p.md}/>` : null) : (() => {
    const { a, k } = p, st = state(i, k), appliedId = studio.applied(i, k), tid = appliedId || (a.tab ? studio.resolveTabId(a.tab) : "");
    const tname = tid ? studio.tabName(tid) : (a.tab === "current" || a.tab === "active" ? "active tab" : a.tab);
    const what = a.op === "run" ? "Run " + (tname ? '"' + tname + '"' : "query")
      : a.op === "replace" ? "Replace SQL in " + (tname ? '"' + tname + '"' : "active tab")
      : "New query tab" + (a.name ? ' "' + a.name + '"' : "");
    const tag = st === "ran" ? html`<span class="tag good">${Ic("check", 11)} ran</span>` : st === "failed" ? html`<span class="tag bad">${Ic("alert", 11)} failed</span>` : st === "applied" ? html`<span class="tag">${Ic("check", 11)} applied</span>` : st === "busy" ? html`<span class="tag acc"><i class="spin"></i> working</span>` : null;
    return html`<div class=${"nbc-act" + (st && st !== "busy" ? " done" : "")}><div class="nbc-acth">${Ic(a.op === "run" ? "play" : a.op === "replace" ? "edit" : "plus", 13)}<b class="sq-ell">${what}</b>
        ${a.conn && html`<span class="tag">${a.conn}</span>`}${a.run && a.op !== "run" ? html`<span class="mute small">then run</span>` : ""}<span class="grow"></span>${tag}</div>
      ${a.src && html`<${Code} lang=${a.lang} src=${a.src}/>`}
      <div class="nbc-actb">${a.op === "run" ? html`<button class="btn sm acc" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, true)}>${Ic("play", 11)} ${st ? "Run again" : "Run"}</button>`
        : html`<button class="btn sm acc" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, true)}>${Ic("play", 11)} ${st ? "Apply and run again" : "Apply and run"}</button><button class="btn sm" disabled=${busy || st === "busy"} onClick=${() => act(i, k, a, false)}>${st ? "Apply again" : "Apply"}</button>`}
        ${tid && html`<button class="btn sm ghost" onClick=${() => studio.show(tid)}>Show</button>`}</div></div>`;
  })())}${m.model && html`<div class="nbc-meta">${m.model}</div>`}</div>`;
}

export function SqlChat({ conns, conn, tab, results, running, post, studio, dock, setDock, close }) {
  const [sess, setSess] = useState(null), [list, setList] = useState(null), [hist, setHist] = useState(false), [allHist, setAllHist] = useState(false);
  const [text, setText] = useState(() => LS.get("draft", "")), [busy, setBusy] = useState(""), [err, setErr] = useState("");
  const [mode, setMode] = useState(() => LS.get("mode", "auto")), [withFocus, setWithFocus] = useState(true), [pending, setPending] = useState([]);
  const [others, setOthers] = useState([]), [pickDb, setPickDb] = useState(false);
  const [w, setW] = useState(() => LS.get("w", 380));                        // docked width (drag its left edge)
  const dragW = (e) => { const w0 = w; let v = w0; drag(e, "x", (dx) => setW((v = Math.max(300, Math.min(innerWidth * 0.6, w0 - dx)))), () => LS.set("w", Math.round(v))); };
  const [marks, setMarks] = useState({}), keys = useRef({}), stop = useRef(false), box = useRef(), ta = useRef();
  const connId = conn ? conn.id : "";
  useEffect(() => {                                                          // reopen the last Data Studio chat
    const id = LS.get("sess", "");
    if (id) post("sql/chat", { op: "get", id }).then((r) => setSess(r.session)).catch(() => LS.set("sess", null));
  }, []);
  useEffect(() => { LS.set("draft", text || null); }, [text]);
  useEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [sess, busy, err, hist]);
  useEffect(() => { setTimeout(() => ta.current && ta.current.focus(), 30); }, []);
  useEffect(() => { setOthers((o) => o.filter((id) => id !== connId && conns.some((c) => c.id === id))); }, [connId, conns]);
  const use = (s) => { setSess(s); if (s) LS.set("sess", s.id); };
  const state = (i, k) => marks[i + ":" + k] || (sess && sess.messages[i] && sess.messages[i].acts && sess.messages[i].acts[k]) || "";
  const mark = (sid, i, k, st) => { setMarks((m) => ({ ...m, [i + ":" + k]: st })); if (st !== "busy") post("sql/chat", { op: "mark", id: sid, i, a: k, state: st }).catch(() => {}); };
  const call = (body) => post("sql/chat", { conn: connId, others, ctx: studio.ctx(withFocus), focus: withFocus && tab ? tab.name : "", ...body });
  // apply one block -> {ran, ok, id, name, connName, columns, rows, rowcount, truncated, ms, err}
  const applyOne = async (sid, i, k, a, runIt, auto) => {
    mark(sid, i, k, "busy");
    try {
      const r = await studio.apply({ ...a, run: !!runIt, auto: !!auto });
      if (r.id) keys.current[i + ":" + k] = r.id;
      mark(sid, i, k, r.ran ? (r.ok ? "ran" : "failed") : "applied");
      return r;
    } catch (e) { mark(sid, i, k, "failed"); toast(e.message); return { ran: false, ok: false, failed: e.message }; }
  };
  // every block of reply I in order; stops at the first query that fails (the assistant gets the error and fixes it) -> results to send back
  const applyAll = async (s, i) => {
    const acts = parseActs(s.messages[i].text), res = [];
    for (let k = 0; k < acts.length; k++) {
      if (stop.current) break;
      if (state(i, k)) continue;
      setBusy(acts[k].run ? "Running " + (acts[k].name || (acts[k].op === "new" ? "new query" : "query")) + "…" : "Writing SQL…");
      const r = await applyOne(s.id, i, k, acts[k], acts[k].run, true);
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
    const unwatch = watch(post, "sql/chat", body.id, (s) => setSess((cur) => (!cur || cur.id === s.id) && s.messages.length >= ((cur && cur.messages.length) || 0) ? s : cur));
    stop.current = false; setErr(""); setPickDb(false); setBusy("Thinking…");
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
  const retry = () => { if (!sess) return; setMarks({}); keys.current = {}; send({ op: "retry", id: sess.id }); };
  const act = async (i, k, a, runIt) => {                                     // a card's button (manual: not auto-readonly)
    if (!sess) return;
    setBusy(runIt ? "Running…" : "Applying…");
    try { const r = await applyOne(sess.id, i, k, a, runIt, false); if (r.ran) setPending((p) => [...p, resultText(r)]); }
    finally { setBusy(""); }
  };
  const loadHist = (every) => post("sql/chat", { op: "list", conn: connId, all: every }).then((r) => setList(r.sessions)).catch((e) => toast(e.message));
  const openHist = () => { const next = !hist; setHist(next); if (next) loadHist(allHist || !connId); };
  const toggleAllHist = () => { const next = !allHist; setAllHist(next); loadHist(next); };
  const load = (id) => post("sql/chat", { op: "get", id }).then((r) => { use(r.session); setMarks({}); keys.current = {}; setHist(false); }).catch((e) => toast(e.message));
  const fresh = () => { setSess(null); LS.set("sess", null); setMarks({}); keys.current = {}; setPending([]); setErr(""); setHist(false); setTimeout(() => ta.current && ta.current.focus(), 30); };
  const del = async (r) => {
    if (!(await confirmBox({ title: "Delete this chat?", text: r.title || "Data Studio chat", ok: "Delete", danger: true }))) return;
    await post("sql/chat", { op: "delete", id: r.id }).catch(() => {});
    setList((l) => (l || []).filter((x) => x.id !== r.id)); if (sess && sess.id === r.id) fresh();
  };
  const api = { ...studio, applied: (i, k) => keys.current[i + ":" + k] || "" };
  const msgs = (sess && sess.messages) || [];
  const tabRes = tab ? results[tab.id] : null;
  const tabErr = tabRes && !tabRes.ok && tabRes.error;
  const tabHasRows = tabRes && tabRes.ok && tabRes.columns && tabRes.columns.length > 0;
  const tabSqlHead = tab && tab.sql.trim() ? tab.sql.trim().split("\n")[0].slice(0, 50) : "(empty)";
  const anyRun = Object.keys(running || {}).find((id) => running[id]);
  const otherConns = conns.filter((c) => c.id !== connId);
  const sugg = [
    tabErr ? "Fix the error in this query" : "What tables are in this database?",
    tab && tab.sql.trim() ? "Explain the current query" : "Explore the main tables and row counts",
    tabHasRows ? "Summarize these results" : "Show top insights from this database",
    tab && tab.sql.trim() ? "Optimize this query" : "Write a query ready for a chart",
  ];
  return html`<div class=${"nbc" + (dock ? " dock" : "")} style=${dock ? "--nbc-w:" + w + "px" : ""} role="dialog" aria-label="Data Studio chat"
      onKeyDown=${(e) => { if (e.key === "Escape") { if (pickDb) { e.stopPropagation(); setPickDb(false); } else if (hist) { e.stopPropagation(); setHist(false); } } }}>
    ${dock && html`<div class="nbc-grip" role="separator" aria-orientation="vertical" title="Drag to resize" onPointerDown=${dragW}></div>`}
    <div class="nbc-head">${Ic("sparkles", 15)}<b class="sq-ell grow" title=${sess ? sess.title : ""}>${sess && sess.title ? sess.title : "Data Studio chat"}</b>
      <span class="nbc-mode" role="group" aria-label="Mode"><button class=${mode === "ask" ? "on" : ""} title="Blocks wait for you: Apply / Run on each" onClick=${() => { setMode("ask"); LS.set("mode", "ask"); }}>Ask</button><button class=${mode === "auto" ? "on" : ""} title="Agent: looks things up, opens and runs read-only query tabs, reads the results, until done" onClick=${() => { setMode("auto"); LS.set("mode", "auto"); }}>Agent</button></span>
      <button class=${"ibtn sm" + (hist ? " on" : "")} title="History: Data Studio chats" aria-label="History" onClick=${openHist}>${Ic("clock", 14)}</button>
      <button class="ibtn sm" title="New chat" aria-label="New chat" onClick=${fresh}>${Ic("plus", 14)}</button>
      <button class="ibtn sm" title=${dock ? "Float as a small window" : "Dock beside Data Studio"} aria-label="Dock" onClick=${() => setDock(!dock)}>${Ic(dock ? "shrink" : "sidebar", 14)}</button>
      <button class="ibtn sm" title="Close (the chat is kept)" aria-label="Close chat" onClick=${close}>${Ic("x", 14)}</button></div>
    <div class="nbc-body" ref=${box}>
      ${hist ? html`<div class="nbc-hist"><div class="nbc-hh"><b class="sq-ell">${allHist || !conn ? "All chats" : "Chats on " + conn.name}</b><span class="grow"></span>
          ${conn && html`<button class=${"btn sm" + (allHist ? " acc" : "")} onClick=${toggleAllHist}>${allHist ? "This DB" : "All"}</button>`}
          <button class="btn sm" onClick=${fresh}>${Ic("plus", 12)} New</button></div>
          ${list === null ? html`<p class="mute small"><i class="spin"></i> Loading…</p>` : !list.length ? html`<p class="mute small">No chats yet.</p>`
          : list.map((r) => html`<div key=${r.id} class=${"nbc-hrow" + (sess && sess.id === r.id ? " on" : "")} role="button" tabindex="0" onClick=${() => load(r.id)} onKeyDown=${(e) => e.key === "Enter" && load(r.id)}>
              <span class="grow sq-ell"><b class="sq-ell">${r.title || "Data Studio chat"}</b><small>${r.conn_name ? r.conn_name + " · " : ""}${ago(r.updated)} · ${r.n} message${r.n === 1 ? "" : "s"}</small></span>
              <button class="ibtn sm bad" title="Delete" aria-label="Delete chat" onClick=${(e) => { e.stopPropagation(); del(r); }}>${Ic("trash", 12)}</button></div>`)}</div>`
      : !msgs.length ? html`<div class="nbc-empty">${Ic("sparkles", 22)}<b>Work on your data with AI</b><span class="mute small">It sees your database schema, open tabs, and latest query results or errors. It queries any saved database itself to explore and check values. In <b>Agent</b> mode it also opens and runs query tabs and reads the results until done.</span>
          <div class="nbc-sugg">${sugg.map((q) => html`<button class="btn sm" onClick=${() => setText(q)}>${q}</button>`)}</div></div>`
      : msgs.map((m, i) => m.role === "assistant" ? html`<${Reply} key=${i} m=${m} i=${i} studio=${api} state=${state} act=${act} busy=${!!busy}/>`
        : m.role === "look" ? html`<${LookMsg} key=${i} m=${m}/>`
        : m.role === "result" ? html`<details key=${i} class="nbc-res"><summary>${Ic("table", 12)} Query result${/FAILED/.test(m.text) ? html` <span class="nbj-bad">· failed</span>` : ""}</summary><pre>${m.text}</pre></details>`
        : html`<div key=${i} class="nbc-msg me">${m.focus && html`<span class="nbc-fchip" title="The active tab when this was sent">${m.focus}</span>`}${m.text}</div>`)}
      ${!hist && busy && html`<div class="nbc-busy"><i class="spin"></i><span class="grow">${busy}</span><button class="btn sm ghost" onClick=${() => { stop.current = true; if (sess) post("sql/chat", { op: "stop", id: sess.id }).catch(() => {}); setBusy("Stopping after this step…"); }}>Stop</button></div>`}
      ${!hist && err && html`<div class="nbc-err">${Ic("alert", 13)}<span class="grow">${err}</span>${sess && html`<button class="btn sm" onClick=${retry}>Retry</button>`}</div>`}</div>
    <div class="nbc-foot">
      ${pickDb && otherConns.length > 0 && html`<div class="sqc-pop"><div class="sqc-ph"><b class="grow">Also include schemas</b><button class="ibtn sm" aria-label="Close" onClick=${() => setPickDb(false)}>${Ic("x", 11)}</button></div>
        ${otherConns.map((c) => html`<label class="sqc-opt"><input type="checkbox" checked=${others.includes(c.id)} onChange=${() => setOthers((m) => m.includes(c.id) ? m.filter((x) => x !== c.id) : [...m, c.id])}/><span class="sq-ell">${c.name}</span></label>`)}</div>`}
      <div class="nbc-ctx">
        ${tab ? html`<button class=${"nbc-focus" + (withFocus ? " on" : "")} title=${withFocus ? "The active tab (SQL + results) is sent in full: click to leave it out" : "Click to include the active tab"} aria-pressed=${withFocus} onClick=${() => setWithFocus(!withFocus)}>${Ic("eye", 11)} ${tab.name}<span class="sq-ell">${tabSqlHead}</span></button>` : html`<span class="mute small">No tab active</span>`}
        ${otherConns.length > 0 && html`<button class=${"nbc-focus sqc-db" + (others.length ? " on" : "")} title="Also give the AI the schemas of other connections" aria-expanded=${pickDb} onClick=${() => setPickDb(!pickDb)}>${Ic("database", 11)} ${others.length ? "+" + others.length : "+DB"}</button>`}
        <span class="grow"></span>
        ${anyRun ? html`<button class="nbc-work" title="Show the running tab" onClick=${() => studio.show(anyRun)}><i class="nbj-kdot run"></i>Running…</button>`
          : html`<span class="mute small sq-ell" style="max-width:40%" title=${conn ? conn.name + " (" + conn.driver + ")" : ""}>${conn ? conn.name : "No connection"}</span>`}</div>
      ${pending.length > 0 && html`<div class="nbc-pend">${Ic("table", 12)} ${pending.length} result${pending.length === 1 ? "" : "s"} go with your next message<span class="grow"></span><button class="btn sm" disabled=${!!busy} onClick=${submit}>Send results</button><button class="ibtn sm" aria-label="Drop the results" onClick=${() => setPending([])}>${Ic("x", 12)}</button></div>`}
      <div class="nbc-in"><textarea ref=${ta} rows="2" placeholder=${"Ask about " + (conn ? conn.name : "your data") + "… (Enter sends, Shift+Enter new line)"} value=${text} onInput=${(e) => setText(e.target.value)}
          onKeyDown=${(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } e.stopPropagation(); }} aria-label="Message"></textarea>
        <button class="btn acc nbc-send" disabled=${!!busy || (!text.trim() && !pending.length)} title="Send (Enter)" aria-label="Send" onClick=${submit}>${busy ? html`<i class="spin"></i>` : Ic("send", 14)}</button></div></div></div>`;
}
