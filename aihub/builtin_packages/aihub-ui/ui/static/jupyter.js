// Notebook: work with Jupyter servers (JupyterHub, Jupyter Server / Lab, or one this UI installs and runs locally).
// File browser, notebook editor with a live kernel (tables, figures, rich HTML), SQL cells that can fill a pandas DataFrame, a remote terminal,
// and AI help (inline suggestions, write a cell, fix an error) where each of the three has its own model. A notebook can become a Works node.
// Data: /api/jupyter/* (server.py -> aihubui/jupyter.py). Tokens never reach the browser.
import { h, html, Component, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, guard, escPush, Seg, Modal, Switch, Pop, confirmBox, ask, CtxMenu, menuAt } from "./ui.js";
import { Output, notebookJson, parseNotebook, cellsOf, fixCR, widgetEvent, widgetSnap } from "./notebook.js";
import { Grid } from "./sqlstudio.js";
import { drag, normLay, mapLay, filterLay, openLay, moveLay, canSplit, splitLay, joinLay, layGrid, gripDrag, barIndex, zoneSide, glide, stopGlide } from "./panes.js";
import { DataView, frameFromHtml, frameFromResource, isDataFrameHtml } from "./dataviz.js";
import { Md, FastMd } from "./blocks.js";
import { useHl, loadHl, colorize, esc, langOf } from "./code.js";
import { CodeBox, IDENT, KW } from "./codebox.js";
import { sqlComplete, sqlSignature, SQL_WORDS } from "./sqlintel.js";
import { loadXterm, wireTerm, termSuggestOn, setTermSuggest, termTheme } from "./term.js";
import { NbChat } from "./nbchat.js";
import { FileBrowser } from "./finder.js";

const LS = { get(k, d) { try { const v = localStorage.getItem("nbj_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem("nbj_" + k, JSON.stringify(v)); } catch (e) { /* private mode */ } } };
const enc = encodeURIComponent, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
const join = (s) => (Array.isArray(s) ? s.join("") : typeof s === "string" ? s : "");
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g, isMacJ = /Mac/.test(navigator.platform);
let nbClip = null;                                                          // Copy / Cut of the Notebook file list: {sid, path, name, type, cut}
const fmtSize = (n) => (n == null ? "" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB" : (n / 1048576).toFixed(1) + " MB");
const ago = (t) => { const d = t ? (Date.now() - new Date(t).getTime()) / 1000 : NaN; return isNaN(d) ? "" : d < 60 ? "just now" : d < 3600 ? Math.floor(d / 60) + " min ago" : d < 86400 ? Math.floor(d / 3600) + " h ago" : d < 2592000 ? Math.floor(d / 86400) + " d ago" : new Date(t).toLocaleDateString(); };
const KSHORT = { hub: "JupyterHub", server: "Jupyter Server", local: "Local" };
const KIND = { hub: "JupyterHub", server: "Jupyter Server / Lab", local: "Local (installed by AI Hub)" };
const sqlOf = (c) => (c.type === "code" && c.raw && c.raw.metadata && c.raw.metadata.aihub && c.raw.metadata.aihub.sql) || null;
// chart / stats views of a cell's data, kept in the cell metadata so they come back with the notebook: aihub.viz = {sql | output index: spec}
const vizOf = (c, k) => ((c.raw && c.raw.metadata && c.raw.metadata.aihub && c.raw.metadata.aihub.viz) || {})[k] || null;
const withViz = (c, k, spec) => {
  const raw = { ...(c.raw || {}) }, md = { ...(raw.metadata || {}) }, ai = { ...(md.aihub || {}) }, v = { ...(ai.viz || {}) };
  if (spec && (spec.view !== "table" || (spec.charts || []).length)) v[k] = spec; else delete v[k];
  if (Object.keys(v).length) ai.viz = v; else delete ai.viz;
  if (Object.keys(ai).length) md.aihub = ai; else delete md.aihub;
  raw.metadata = md; return raw;
};
const frameOf = (o) => { if (o.output_type !== "display_data" && o.output_type !== "execute_result") return null; const d = o.data || {}; return (d["application/vnd.dataresource+json"] && frameFromResource(d["application/vnd.dataresource+json"])) || frameFromHtml(join(d["text/html"])); };
const hasDataFrame = (o) => { if (!o || (o.output_type !== "display_data" && o.output_type !== "execute_result")) return false; const d = o.data || {}; return !!(d["application/vnd.dataresource+json"] || isDataFrameHtml(join(d["text/html"]))); };
// output view per cell, in the standard nbformat fields so Jupyter shows the same: metadata.jupyter.outputs_hidden (+ collapsed) and metadata.scrolled
const metaOf = (c) => (c.raw && c.raw.metadata) || {};
const hiddenOf = (c) => !!((metaOf(c).jupyter || {}).outputs_hidden || metaOf(c).collapsed === true);
const scrollOf = (c) => metaOf(c).scrolled !== false;                       // default: a long output scrolls in its own box
const withMeta = (c, f) => { const raw = { ...(c.raw || {}) }; raw.metadata = f({ ...(raw.metadata || {}) }); return raw; };
const withHidden = (c, on) => withMeta(c, (m) => { const j = { ...(m.jupyter || {}) }; if (on) { j.outputs_hidden = true; m.collapsed = true; } else { delete j.outputs_hidden; delete m.collapsed; } if (Object.keys(j).length) m.jupyter = j; else delete m.jupyter; return m; });
const withScroll = (c, on) => withMeta(c, (m) => ({ ...m, scrolled: !!on }));
const hasOut = (c) => c.type === "code" && (c.outputs.length > 0 || !!c.sqlres);
// the output area of one cell: scrolls in a box (and follows a running cell's new output while you are at the bottom) or shows everything
// A box scrolls on the selected cell or an actively running cell (the wheel over any other cell's output scrolls the notebook, like VS Code):
// the page no longer gets stuck on every output it passes. A box that holds more than it shows fades at the bottom ("more").
function OutBox({ scroll, running, children }) {
  const r = useRef(), wrap = useRef(), stick = useRef(true), prog = useRef(false), lastTop = useRef(0);
  const [stuck, setStuck] = useState(true);
  const scrollToBot = (el) => {
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    if (el.scrollTop !== before) { prog.current = true; lastTop.current = el.scrollTop; }
  };
  useEffect(() => {
    if (running) { stick.current = true; setStuck(true); }
  }, [running]);
  useEffect(() => {
    const el = r.current, w = wrap.current; if (!el || !w) return;
    if (!scroll) { w.classList.remove("more"); return; }
    let raf = 0;
    const upd = () => {
      raf = 0;
      w.classList.toggle("more", el.scrollHeight > el.clientHeight + 4);
      if (running && stick.current) scrollToBot(el);
    };
    const sched = () => { if (!raf) raf = requestAnimationFrame(upd); };
    sched();
    if (!running) return () => { if (raf) cancelAnimationFrame(raf); };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sched) : null;
    if (ro) ro.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sched) : null;
    if (mo) mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => { if (raf) cancelAnimationFrame(raf); if (ro) ro.disconnect(); if (mo) mo.disconnect(); };
  }, [scroll, running, children]);
  const onScroll = (e) => {
    const el = e.currentTarget;
    if (prog.current) { prog.current = false; lastTop.current = el.scrollTop; return; }
    const nearBot = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    const scrolledUp = el.scrollTop < lastTop.current - 2;
    lastTop.current = el.scrollTop;
    const next = nearBot ? true : scrolledUp ? false : stick.current;
    if (next !== stick.current) { stick.current = next; setStuck(next); }
  };
  const toBottom = (e) => {
    e.stopPropagation();
    const el = r.current; if (!el) return;
    stick.current = true; setStuck(true);
    scrollToBot(el);
  };
  return html`<div ref=${wrap} class="nb-outw"><div ref=${r} class=${"nb-outs " + (scroll ? "scroll" : "full")} onScroll=${onScroll}>${children}</div>${scroll && running && !stuck && html`<button type="button" class="nbj-outjump" title="Follow latest output" onClick=${toBottom}>${Ic("down", 12)} Latest output</button>`}</div>`;
}
// collapsible headings: a text cell that starts with a heading folds every cell after it up to the next heading of the same or a higher level.
// Kept in the metadata JupyterLab (jp-MarkdownHeadingCollapsed) and the classic notebook (heading_collapsed) use
const headCache = new Map();
const headOf = (c) => {                                                     // level of the cell's first heading line (0 = none), outside code fences
  if (c.type !== "markdown") return 0;
  let v = headCache.get(c.src); if (v != null) return v;
  v = 0; let fence = false;
  for (const l of c.src.split("\n")) { if (/^\s*(```|~~~)/.test(l)) fence = !fence; else if (!fence) { const m = /^(#{1,6})\s+\S/.exec(l); if (m) { v = m[1].length; break; } } }
  if (headCache.size > 3000) headCache.clear(); headCache.set(c.src, v); return v;
};
const foldedOf = (c) => { const m = metaOf(c); return !!(m["jp-MarkdownHeadingCollapsed"] || m.heading_collapsed); };
const withFolded = (c, on) => withMeta(c, (m) => { if (on) { m["jp-MarkdownHeadingCollapsed"] = true; m.heading_collapsed = true; } else { delete m["jp-MarkdownHeadingCollapsed"]; delete m.heading_collapsed; } return m; });
const withSql = (c, sql) => { const raw = { ...(c.raw || {}) }, md = { ...(raw.metadata || {}) }, ai = { ...(md.aihub || {}) }; if (sql) ai.sql = sql; else delete ai.sql; if (Object.keys(ai).length) md.aihub = ai; else delete md.aihub; raw.metadata = md; return raw; };

// kernel output event -> the cell's nbformat outputs (same rules as the server's Fold)
function fold(o, dids, e) {
  const t = e.t, c = e.c || {};
  if (t === "clear_output") { if (c.wait) { dids.__wait = 1; return o; } dids.__wait = 0; return []; }     // wait=True: clear when the next output comes (no empty frame in between)
  if (dids.__wait && (t === "stream" || t === "display_data" || t === "execute_result" || t === "error")) { dids.__wait = 0; o = []; }
  if (t === "stream") { const l = o[o.length - 1]; return l && l.output_type === "stream" && l.name === c.name ? [...o.slice(0, -1), { ...l, text: fixCR(join(l.text) + (c.text || "")) }] : [...o, { output_type: "stream", name: c.name || "stdout", text: fixCR(c.text || "") }]; }
  if (t === "display_data" || t === "execute_result" || t === "update_display_data") {
    const did = c.transient && c.transient.display_id;
    if (t === "update_display_data" && did && dids[did]) { const old = dids[did], nw = { ...old, data: c.data || {}, metadata: c.metadata || {} }; dids[did] = nw; return o.map((x) => (x === old ? nw : x)); }
    const x = { output_type: t === "update_display_data" ? "display_data" : t, data: c.data || {}, metadata: c.metadata || {} };
    if (t === "execute_result") x.execution_count = c.execution_count;
    if (did) dids[did] = x;
    return [...o, x];
  }
  if (t === "error") return [...o, { output_type: "error", ename: c.ename, evalue: c.evalue, traceback: c.traceback || [] }];
  return o;
}
const outText = (c, n = 300) => { const s = (c.outputs || []).map((o) => (o.output_type === "stream" ? join(o.text) : o.output_type === "error" ? o.ename + ": " + o.evalue : join((o.data || {})["text/plain"]))).join("\n").replace(ANSI, ""); return s.slice(0, n); };
const errText = (c) => { const e = (c.outputs || []).find((o) => o.output_type === "error"); return e ? (e.traceback || []).join("\n").replace(ANSI, "") || e.ename + ": " + e.evalue : c.sqlres && !c.sqlres.ok ? c.sqlres.error : c.sqlres && c.sqlres.assigned && !c.sqlres.assigned.ok ? c.sqlres.assigned.error : ""; };

// ---------- one output: rich HTML that needs scripts (plotly, bokeh) runs in a sandboxed frame served by the UI, everything else is the shared renderer
const frameSrcCache = new WeakMap(), dfCache = new WeakMap();
const dfNote = (df) => (df ? "from the " + df.rows.length + " rows printed" + (df.partial ? " (output was cut: show more rows for full charts)" : "") : "");
function Out({ o, post, viz, onViz }) {
  const d = o.data || {}, h = join(d["text/html"]);
  const cached = o && typeof o === "object" ? frameSrcCache.get(o) : "";
  const [src, setSrc] = useState(cached || ""), [fh, setFh] = useState(0), fr = useRef();
  const isDf = useMemo(() => hasDataFrame(o), [o]);
  const getDf = useCallback(() => {
    if (!o || typeof o !== "object") return frameOf(o);
    if (dfCache.has(o)) return dfCache.get(o);
    const v = frameOf(o); dfCache.set(o, v); return v;
  }, [o]);
  const rich = (o.output_type === "display_data" || o.output_type === "execute_result") && h && /<script/i.test(h) && !d["image/png"];
  useEffect(() => {
    if (!rich) return;
    const hit = o && typeof o === "object" ? frameSrcCache.get(o) : "";
    if (hit) { setSrc(hit); return; }
    post("jupyter/frame", { html: h }).then((r) => { const u = "/nbframe/" + r.id; if (o && typeof o === "object") frameSrcCache.set(o, u); setSrc(u); }).catch(() => {});
  }, [rich, h, o]);
  useEffect(() => {                                                      // the frame reports its content height: no scroll of its own inside the output panel
    if (!src) return;
    const on = (e) => { if (fr.current && e.source === fr.current.contentWindow && e.data && e.data.nbframe && +e.data.h > 0) setFh(Math.min(4000, Math.max(60, Math.round(+e.data.h)))); };
    addEventListener("message", on); return () => removeEventListener("message", on);
  }, [src]);
  if (rich) return src ? html`<iframe ref=${fr} class="nbj-frame" sandbox="allow-scripts allow-popups" src=${src} title="Interactive output" scrolling=${fh ? "no" : undefined} style=${fh ? "height:" + fh + "px" : ""}></iframe>` : html`<div class="nb-o mute small">Loading output…</div>`;
  if (isDf) return html`<${DataView} getRes=${getDf} spec=${viz} onSpec=${onViz} table=${html`<${Output} o=${o}/>`} note=${dfNote}/>`;
  return html`<${Output} o=${o}/>`;
}

// ---------- AI model picker (same list and look as the chat's model picker)
function ModelSelect({ models, value, onChange }) {
  const [open, setOpen] = useState(false), cur = models.find((m) => m.id === value) || models[0];
  return html`<${Pop} open=${open} setOpen=${setOpen} up=${false} width=${340} button=${html`<button class="btn" onClick=${() => setOpen(!open)}>${Ic("cpu", 14)} ${cur ? cur.label : "Default"} ${Ic("down", 12)}</button>`}>
    <div class="optlist"><h5>Model</h5><div class="mlist">${models.map((m) => html`<button class=${"opt" + (m.id === value ? " on" : "")} onClick=${() => { onChange(m.id); setOpen(false); }}><span class="oi">${Ic("cpu", 16)}</span>
      <span class="grow"><b>${m.label}</b><span class="d">${m.note}</span></span><span class="ck">${Ic("check", 16)}</span></button>`)}</div></div><//>`;
}
function AiSettings({ settings, models, post, setSettings }) {
  const chat = (models || []).filter((m) => (m.kind || "chat") === "chat");
  const set = (k, patch) => { const next = { ...settings, [k]: { ...settings[k], ...patch } }; setSettings(next); post("jupyter/settings", { [k]: patch }).then((r) => setSettings(r.settings)).catch((e) => toast(e.message)); };
  const row = (k, icon, title, text, extra) => html`<div class="nbj-set"><span class="sq-logo">${Ic(icon, 16)}</span><div class="grow"><b>${title}</b><div class="mute small">${text}</div></div>${extra}<${ModelSelect} models=${chat} value=${settings[k].model} onChange=${(v) => set(k, { model: v })}/></div>`;
  return html`<div class="nbj-sets">
    ${row("suggest", "zap", "Code suggestions", "Grey ghost text while you type at the end of a cell. Tab accepts, Esc dismisses. A small fast model works best.", html`<div class="row" style="gap:8px"><label class="mute small">after <select value=${settings.suggest.delay} onChange=${(e) => set("suggest", { delay: +e.target.value })} aria-label="Delay">${[500, 900, 1500, 2500].map((n) => html`<option value=${n}>${n / 1000} s</option>`)}</select></label><${Switch} on=${settings.suggest.on} onChange=${(v) => set("suggest", { on: v })} label="Code suggestions"/></div>`)}
    ${row("write", "sparkles", "Write code", "Ask AI on a cell: describe what you want, it writes the cell using the earlier cells (and, for SQL cells, your database schema).")}
    ${row("fix", "bolt", "Fix errors", "Fix with AI on a failed cell: sends the code and the traceback; you review the fix before it replaces anything.")}
    ${row("chat", "chat", "Notebook chat", "The chat window of a notebook: sees every cell and the live variables, writes and runs cells (Auto) or proposes them (Ask).")}
    <p class="mute small" style="margin:6px 2px 0">Models come from your Claude settings, the same list as the chat model picker. Default = your Claude default.</p></div>`;
}

// ---------- one long poll for every kernel and terminal on the page (POST jupyter/mpoll). Browsers open at most 6 connections to a host:
// a long poll per open notebook and terminal used them all, and every other request (save, run, completion, the chat) waited up to 15 s.
// pollSub(api, {server, kind, id}, on) -> stop(). ON(answer) gets this channel's poll answer ({events, ch, closed} or {error}); it returns
// the next cursor and may pause the channel for a while (return {after, pause: ms}).
const PH = { subs: new Set(), ctl: null, on: false, wake: null, legacy: false };
const pollSub = (api, key, on) => {
  const s = { ...key, api, on, after: 0, until: 0 };
  PH.subs.add(s);
  if (PH.legacy) pollOne(s); else pollKick();
  return () => { PH.subs.delete(s); if (!PH.legacy) pollKick(); };
};
const pollKick = () => { if (PH.ctl) PH.ctl.abort(); if (PH.wake) PH.wake(); if (!PH.on) pollLoop(); };
const pollFeed = (s, a) => {                                              // one channel's answer -> its handler; the cursor and pause it returns
  let v; try { v = s.on(a); } catch (x) { v = null; }
  if (v && typeof v === "object") { if (v.after != null) s.after = v.after; if (v.pause) s.until = Date.now() + v.pause; }
  else if (typeof v === "number") s.after = v;
  if (a.error && !(v && v.pause)) s.until = Date.now() + 3000;
};
async function pollLoop() {
  PH.on = true;
  try {
    while (PH.subs.size && !PH.legacy) {
      const now = Date.now(), all = [...PH.subs], live = all.filter((s) => s.until <= now);
      const next = Math.min(...all.map((s) => (s.until > now ? s.until - now : 15000)));
      if (!live.length) { await new Promise((r) => { PH.wake = r; setTimeout(r, next); }); PH.wake = null; continue; }
      const ctl = new AbortController(); PH.ctl = ctl;
      let r;
      try { r = await live[0].api("jupyter/mpoll", { method: "POST", body: { wait: Math.max(0, Math.min(15, (next - 50) / 1000)), subs: live.map((s) => ({ server: s.server, kind: s.kind, id: s.id, after: s.after })) }, signal: ctl.signal }); }
      catch (e) {
        if (ctl.signal.aborted) continue;                                 // a channel came or went: ask again with the new set
        if (e.status === 404) { PH.legacy = true; [...PH.subs].forEach(pollOne); return; }   // a UI server from before jupyter/mpoll (not restarted yet)
        live.forEach((s) => { if (PH.subs.has(s)) pollFeed(s, { error: e.message || "Lost the connection" }); });
        continue;
      } finally { if (PH.ctl === ctl) PH.ctl = null; }
      live.forEach((s, i) => { if (PH.subs.has(s)) pollFeed(s, (r.subs || [])[i] || { error: "No answer" }); });
    }
  } finally { PH.on = false; }
}
async function pollOne(s) {                                               // the old way: a long poll of its own
  while (PH.subs.has(s)) {
    const w = s.until - Date.now(); if (w > 0) { await sleep(w); continue; }
    let a; try { a = await s.api(`jupyter/poll?server=${enc(s.server)}&kind=${s.kind}&id=${enc(s.id)}&after=${s.after}&wait=15`); } catch (e) { a = { error: e.message || "Lost the connection" }; }
    if (PH.subs.has(s)) pollFeed(s, a);
  }
}

// ---------- a live kernel for one notebook: session (reused after a reload), its channel on the shared poll, and run-with-callback
function useKernel(server, path, nbKernel, post, api, ready) {
  const [k, setK] = useState({ id: "", name: "", sid: "", state: "starting", err: "" }), [specs, setSpecs] = useState([]), [gen, setGen] = useState(0);
  const waiters = useRef({}), kid = useRef(""), kst = useRef("starting");
  kid.current = k.id; kst.current = k.state;
  // the running cells of a kernel that restarted or died never get their reply: end them, or they spin forever and block Run all
  const dropAll = (why) => { const ws = Object.values(waiters.current); waiters.current = {}; ws.forEach((w) => w.done({ status: "error", lost: true, restarted: true, error: why })); };
  useEffect(() => {                                                      // the Running panel shut this kernel down: drop it (Reconnect or a kernel pick starts a new one)
    const on = (e) => { const d = e.detail || {}; if (d.server !== server || !d.kid || d.kid !== kid.current) return;
      if (d.op === "shutdown") { Object.values(waiters.current).forEach((w) => w.done({ status: "error", lost: true, error: "The kernel was shut down" })); waiters.current = {}; setK((x) => ({ ...x, id: "", sid: "", state: "dead", err: "Kernel shut down" })); } };
    addEventListener("nbj-kernel", on); return () => removeEventListener("nbj-kernel", on);
  }, [server]);
  useEffect(() => {
    if (!ready) return;
    let off = false;
    setK({ id: "", name: "", sid: "", state: "starting", err: "" });
    (async () => {
      try {
        const sp = await post("jupyter/kernelspecs", { server }); if (off) return; setSpecs(sp.kernelspecs);
        const want = nbKernel && sp.kernelspecs.some((s) => s.name === nbKernel) ? nbKernel : sp.default;
        const s = await post("jupyter/session", { server, path, kernel: want }); if (off) return;
        setK({ id: s.kernel.id, name: s.kernel.name, sid: s.id, state: "idle", err: "" });
      } catch (e) { if (!off) setK((x) => ({ ...x, state: "dead", err: e.message })); }
    })();
    return () => { off = true; };
  }, [server, path, ready, gen]);
  useEffect(() => {
    if (!k.id) return;
    let after = 0, chid = 0, lost = "";
    return pollSub(api, { server, kind: "k", id: k.id }, (r) => {
      if (r.error) { lost = r.error; setK((x) => ({ ...x, state: "dead", err: r.error })); return { after, pause: 3000 }; }
      if (lost) { const was = lost; lost = ""; setK((x) => (x.state === "dead" && x.err === was ? { ...x, state: "idle", err: "" } : x)); }   // the poll is back
      if (chid && r.ch !== chid) { chid = r.ch; Object.values(waiters.current).forEach((w) => w.done({ status: "error", lost: true })); waiters.current = {}; return (after = 0); }
      chid = r.ch;
      for (const e of r.events) {
        after = e.n;
        if (e.t === "status" && e.c) {
          const es = e.c.execution_state;                                   // busy, idle, starting, restarting (a restart or an auto-restart after a crash), dead
          setK((x) => (x.state === "dead" ? x : { ...x, state: es === "busy" || es === "idle" ? es : es === "dead" ? "dead" : "starting", err: es === "dead" ? "The kernel died" : x.err }));
          if (es === "restarting" || es === "dead") { dropAll(es === "dead" ? "The kernel died" : "The kernel restarted"); continue; }
        }
        if (widgetEvent(e)) continue;                                       // ipywidgets (tqdm.notebook bars ...): models live in notebook.js
        const w = waiters.current[e.p];
        // done = execute_reply (shell) AND status idle (iopub). They come on separate channels, so the reply often
        // arrives before the last outputs: finishing on the reply alone dropped them. Same rule as the server's exec_wait.
        if (!w) continue;
        if (e.t === "execute_input" || (e.t === "status" && e.c && e.c.execution_state === "busy")) w.go();
        if (e.t === "execute_reply") { w.reply = e.c; if (w.idle) w.done(e.c); else if (!w.t) w.t = setTimeout(() => w.done(w.reply), 3000); }
        else if (e.t === "status") { if (e.c && e.c.execution_state === "idle") { w.idle = true; if (w.reply) w.done(w.reply); } }
        else w.on(e);
      }
      if (r.closed) { setK((x) => ({ ...x, state: "dead", err: "Disconnected from the kernel." })); setTimeout(() => setK((x) => (x.state === "dead" && !x.err.startsWith("Disconnected") ? x : { ...x, state: "idle", err: "" })), 2500); return { after, pause: 2500 }; }
      return after;
    });
  }, [k.id, server]);
  // onStart: the kernel began THIS code (it queues requests while another cell runs: until then the cell only waits)
  const exec = useCallback((code, on, onStart) => {
    const msg = uid(); let done;
    const p = new Promise((res) => { done = res; });
    const w = { on, reply: null, idle: false, t: 0, fin: false, go: () => { if (!w.went) { w.went = true; onStart && onStart(); } }, done: (c) => { if (w.fin) return; w.fin = true; clearTimeout(w.t); if (waiters.current[msg] === w) delete waiters.current[msg]; done(c); } };
    waiters.current[msg] = w;
    post("jupyter/kernel/execute", { server, kid: kid.current, code, msg }).catch((e) => waiters.current[msg] && waiters.current[msg].done({ status: "error", lost: true, error: e.message }));
    return p;
  }, [server]);
  const op = (o) => post("jupyter/kernel/op", { server, kid: k.id, op: o });
  const switchTo = async (name) => {
    const was = k.state; setK((x) => ({ ...x, state: "starting" }));
    try { const s = await post("jupyter/session", k.sid ? { server, switch: k.sid, kernel: name } : { server, path, kernel: name }); setK({ id: s.kernel.id, name: s.kernel.name, sid: s.id, state: "idle", err: "" }); }
    catch (e) { setK((x) => ({ ...x, state: was })); toast(e.message); }
  };
  const complete = (code, pos) => post("jupyter/kernel/complete", { server, kid: kid.current, code, pos });
  const signature = (code, pos) => post("jupyter/kernel/inspect", { server, kid: kid.current, code, pos });
  const live = () => (kid.current && k.state === "idle" ? { server, kid: kid.current } : {});
  // restart: the server answers once the new kernel is up. The cells that ran in the old one end now (not when a reply that never comes arrives)
  const restart = async () => {
    dropAll("The kernel restarted"); setK((x) => ({ ...x, state: "starting", err: "" }));
    try { await op("restart"); } finally { setK((x) => ({ ...x, state: x.state === "dead" ? x.state : "idle" })); }
  };
  // interrupt -> true when cells still run after a few seconds (code that ignores KeyboardInterrupt, a blocking native call): only a restart stops those.
  // Cells whose kernel is idle by then lost their reply: they end here.
  const interrupt = async () => {
    const ids = Object.keys(waiters.current);
    await op("interrupt");
    if (!ids.length) return false;
    for (let t = 0; t < 12 && ids.some((i) => waiters.current[i]); t++) await sleep(500);
    const left = ids.filter((i) => waiters.current[i]);
    if (!left.length) return false;
    if (kst.current === "idle") { left.forEach((i) => waiters.current[i] && waiters.current[i].done({ status: "error", lost: true, restarted: true, error: "Interrupted" })); return false; }
    return true;
  };
  return { k, specs, exec, complete, signature, live, interrupt, restart, switchTo, reconnect: () => setGen((g) => g + 1), reply: (value) => post("jupyter/kernel/op", { server, kid: k.id, op: "input", value }) };
}

// ---------- AI bar under a cell: write / fix, the proposal is shown first
function AiBar({ c, sql, conns, post, ctx, lang, apply, close, failed }) {
  const [q, setQ] = useState(""), [busy, setBusy] = useState(false), [prop, setProp] = useState(null);
  const kind = sql ? "sql" : "code";
  const go = guard(async (fix) => {
    if (!fix && !q.trim()) return toast("Describe what you want");
    setBusy(true); setProp(null);
    try {
      const body = { code: c.src, lang, cells: ctx(), kind, conn: sql ? sql.conn : "" };
      const r = fix ? await post("jupyter/ai/fix", { ...body, error: errText(c) }) : await post("jupyter/ai/write", { ...body, ask: q });
      if (!r.code) toast(r.note || "No code came back"); else setProp(r);
    } finally { setBusy(false); }
  });
  return html`<div class="nbj-ai"><div class="row" style="gap:6px">${Ic("sparkles", 15)}
      <input class="grow" autofocus placeholder=${c.src.trim() ? "Ask AI to change this cell…" : "Ask AI to write this cell, e.g. plot revenue per month"} value=${q} disabled=${busy} onInput=${(e) => setQ(e.target.value)}
        onKeyDown=${(e) => { if (e.key === "Enter" && !e.shiftKey) go(false); else if (e.key === "Escape") close(); }} aria-label="Ask AI"/>
      <button class="btn acc" disabled=${busy} onClick=${() => go(false)}>${busy ? html`<i class="spin"></i>` : Ic("sparkles", 13)} Write</button>
      ${failed && html`<button class="btn" disabled=${busy} onClick=${() => go(true)}>${Ic("bolt", 13)} Fix error</button>`}
      <button class="ibtn" aria-label="Close" onClick=${close}>${Ic("x", 14)}</button></div>
    ${prop && html`<div class="nbj-prop"><pre>${prop.code}</pre>${prop.note && html`<div class="mute small">${prop.note}</div>`}
      <div class="row" style="gap:6px"><button class="btn acc sm" onClick=${() => { apply(prop, "replace"); setProp(null); setQ(""); close(); }}>${Ic("check", 12)} Replace cell</button>
        <button class="btn sm" onClick=${() => { apply(prop, "below"); setProp(null); }}>Insert below</button><button class="btn sm" onClick=${() => setProp(null)}>Discard</button><span class="grow"></span>
        <span class="mute small">${prop.model || ""}</span></div></div>`}</div>`;
}

// ---------- one cell. Memoized: typing in a cell, or output streaming into it, re-renders that cell only. Handlers come through `fx`
// (one object, refreshed by the notebook each render), so a cell never holds a stale closure and its props stay comparable.
function memo(C, same) {
  class M extends Component { shouldComponentUpdate(n) { return !same(this.props, n); } render(p) { return h(C, p); } }
  return M;
}
const sameCell = (a, b) => { for (const k in b) if (a[k] !== b[k]) return false; return true; };
// lightweight static code preview for unselected cells: zero <textarea>, zero CodeBox hooks; clicking places the caret at the exact clicked offset
function clickOffsetInPre(pre, x, y) {
  let range = null;
  if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(x, y);
  else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (p) { range = document.createRange(); range.setStart(p.offsetNode, p.offset); }
  }
  if (!range || !pre.contains(range.startContainer)) return null;
  const r = document.createRange();
  r.selectNodeContents(pre);
  r.setEnd(range.startContainer, range.startOffset);
  return r.toString().length;
}
function StaticCode({ value, lang, marks, onPick }) {
  const h = useHl(), preRef = useRef(null);
  const hl = useMemo(() => colorize(h, lang, value), [h, lang, value]);
  const mk = useMemo(() => {
    if (!marks || !marks.length) return "";
    let o = "", at = 0;
    for (const [a, b, on] of marks) {
      if (a < at || b > value.length) continue;
      o += esc(value.slice(at, a)) + "<mark" + (on ? ' class="on"' : "") + ">" + esc(value.slice(a, b)) + "</mark>";
      at = b;
    }
    return o + esc(value.slice(at)) + "\n";
  }, [marks, value]);
  const onDown = (e) => {
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    e.stopPropagation();
    const off = preRef.current ? clickOffsetInPre(preRef.current, e.clientX, e.clientY) : null;
    onPick(off);
  };
  return html`<div class="nb-src syn static" onPointerDown=${onDown}>${mk && html`<pre class="nbj-marks" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: mk }}></pre>`}<pre ref=${preRef} dangerouslySetInnerHTML=${{ __html: hl + "\n" }}></pre></div>`;
}
// how long a running cell has run (replaces Jupyter's [*]); it lives in the cell's gutter, positioned so it never moves the cell
function Elapsed() {
  const [t0] = useState(Date.now), [, tick] = useState(0);
  useEffect(() => { const i = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(i); }, []);
  const n = Math.floor((Date.now() - t0) / 1000);
  return n < 60 ? n + "s" : Math.floor(n / 60) + "m" + String(n % 60).padStart(2, "0");
}
const CELL_TYPE = (x) => (sqlOf(x) ? "sql" : x.type);
// the height an unmounted cell is given before it renders: close to the real one so the scrollbar stays accurate; once mounted, its real height is measured
const estCache = new WeakMap();
const nLines = (t) => { let n = 1; for (let i = t.indexOf("\n"); i >= 0; i = t.indexOf("\n", i + 1)) n++; return n; };
const estH = (c) => {
  let v = estCache.get(c); if (v) return v;
  v = 22 + Math.min(nLines(c.src), 600) * (c.type === "markdown" ? 24 : 22);
  if (hasOut(c) && !hiddenOf(c)) {
    let o = 8;
    if (c.sqlres) o += c.sqlres.ok && c.sqlres.rows ? 120 + Math.min(c.sqlres.rows.length, 200) * 26 : 40;
    else for (const x of c.outputs) {
      const d = x.data || {};
      o += x.output_type === "stream" ? 21 * Math.min(nLines(join(x.text)), 2000) : x.output_type === "error" ? 21 * nLines((x.traceback || []).join("\n"))
        : d["image/png"] || d["image/jpeg"] || d["image/svg+xml"] ? 340 : d["text/html"] ? Math.min(900, 40 + 27 * (join(d["text/html"]).match(/<tr/g) || []).length) : 21 * Math.min(nLines(join(d["text/plain"])), 400);
    }
    v += scrollOf(c) ? Math.min(o, 560) : o;
  }
  v = Math.round(v); estCache.set(c, v); return v;
};
const Cell = memo(function Cell({ c, i, last, sel, edit, fold, rs, aiOpen, marks, lang, kOk, sugg, conns, fx }) {
  const running = rs === "run", waiting = rs === "wait";
  const F = () => fx.current, sql = sqlOf(c), failed = !!errText(c), ec = c.raw && c.raw.execution_count, out = hasOut(c);
  const connId = sql ? (conns.find((q) => q.name === sql.conn) || {}).id || "" : "";
  const adder = html`<div class="nb-add"><button type="button" onClick=${() => F().insert(i + 1, "code", true)}>${Ic("plus", 12)} Code</button><button type="button" onClick=${() => F().insert(i + 1, "markdown")}>${Ic("plus", 12)} Text</button><button type="button" onClick=${() => F().insert(i + 1, "sql", true)}>${Ic("plus", 12)} SQL</button></div>`;
  // fold: "" (not a heading), "o" (open heading), "c:N:R" (collapsed: N cells hidden, R of them running)
  const [fN, fR] = fold && fold[0] === "c" ? fold.slice(2).split(":").map(Number) : [0, 0], folded = fold && fold[0] === "c";
  const mdView = c.type === "markdown" && !(sel && (edit || !c.src.trim()));
  const codeLang = sql ? "sql" : c.type === "code" ? lang : c.type === "markdown" ? "markdown" : "";
  const pick = sel ? F().takeCaret(c.key) : null;
  return html`<div data-cw=${c.key} class=${"nb-cw" + (sel ? " sel" : "") + (running ? " run" : "")}><div data-ck=${c.key} tabindex="-1" class=${"nb-cell " + c.type + (sql ? " sql" : "") + (sel ? " sel" : "") + (running ? " run" : waiting ? " wait" : "") + (c.stale ? " stale" : "") + (folded ? " folded" : "")} onPointerDown=${() => F().select(c.key)} onFocusIn=${() => F().focused(c.key)} onContextMenu=${(e) => F().openCtx(c, e)}>
    <div class="nb-gut">${fold ? html`<button class=${"nbj-fold" + (folded ? "" : " o")} title=${folded ? "Expand this section" : "Collapse this section"} aria-label=${folded ? "Expand section" : "Collapse section"} aria-expanded=${!folded} onPointerDown=${(e) => e.stopPropagation()} onClick=${(e) => { e.stopPropagation(); F().toggleFold(c.key); }}>${Ic("right", 13)}</button>` : ""}${c.type === "code" ? html`<button class=${"nbj-run" + (running ? " busy" : waiting ? " wait" : "")} title=${running ? "Running: click to interrupt" : waiting ? "Waiting for the cell before it: click to stop the run" : "Run cell (Shift+Enter)"} aria-label=${running ? "Interrupt the kernel" : waiting ? "Waiting, stop the run" : "Run cell"} onClick=${(e) => { e.stopPropagation(); if (running || waiting) F().interrupt(); else F().runCell(c.key); }}>${running ? html`<i class="nbj-ring" aria-hidden="true"></i>${Ic("stop", 9)}` : waiting ? html`<span class="nbj-wait" aria-hidden="true">${Ic("clock", 14)}</span>` : Ic("play", 12)}</button><span class="mono nbj-n">${running ? html`<${Elapsed} key=${"r" + c.key}/>` : waiting ? "" : sql ? "sql" : ec ? "[" + ec + "]" : "[ ]"}</span>` : ""}</div>
    <div class="nb-body">
      <div class="nb-tools">
        <select aria-label="Cell type" value=${CELL_TYPE(c)} onChange=${(e) => F().retype(c.key, e.target.value)}><option value="code">Code</option><option value="sql">SQL</option><option value="markdown">Text</option><option value="raw">Raw</option></select>
        <button class="ibtn sm" title="Move up" aria-label="Move up" disabled=${!i} onClick=${() => F().move(i, -1)}>${Ic("up", 13)}</button><button class="ibtn sm" title="Move down" aria-label="Move down" disabled=${last} onClick=${() => F().move(i, 1)}>${Ic("down", 13)}</button>
        <button class="ibtn sm" title="More: run, output, AI, convert" aria-label="More cell actions" onClick=${(e) => { e.stopPropagation(); F().openCtx(c, e, e.currentTarget); }}>${Ic("more", 13)}</button>
        <button class="ibtn sm bad" title="Delete cell" aria-label="Delete cell" onClick=${() => F().remove(c.key)}>${Ic("trash", 13)}</button></div>
      ${sql && html`<div class="nbj-sqlbar"><b>SQL</b>
        <select value=${sql.conn} onChange=${(e) => F().setSql(c.key, { conn: e.target.value })} aria-label="Connection"><option value="">Connection…</option>${conns.map((q) => html`<option value=${q.name}>${q.name}</option>`)}</select>
        <label class="mute small">into <input class="nbj-var" placeholder="no variable" value=${sql.var || ""} onInput=${(e) => F().setSql(c.key, { var: e.target.value.replace(/[^A-Za-z0-9_]/g, "") })} aria-label="Python variable"/></label>
        <label class="mute small">rows <select value=${sql.limit || 10000} onChange=${(e) => F().setSql(c.key, { limit: +e.target.value })}>${[100, 1000, 10000, 50000, 200000].map((n) => html`<option value=${n}>${n.toLocaleString()}</option>`)}</select></label>
        ${!conns.length && html`<span class="mute small">Add a database in Data Studio first.</span>`}</div>`}
      ${mdView ? html`<div class="nb-md" title="Click to edit (Enter on a selected cell)" onClick=${() => F().editMd(c.key)}>${c.src.trim() ? html`<${FastMd} text=${c.src}/>` : html`<span class="mute small">Empty text cell. Click to write.</span>`}</div>`
        : !sel && !edit ? html`<${StaticCode} value=${c.src} lang=${codeLang} marks=${marks} onPick=${(off) => F().selectEdit(c.key, off)}/>`
        : html`<${CodeBox} value=${c.src} lang=${codeLang} autofocus=${!!pick || (sel && !c.src)} initCaret=${pick ? pick.pos : null}
            onChange=${(v) => { F().upd(c.key, { src: v }); if (c.type === "markdown" && !edit) F().setMdEdit(c.key); }} onKey=${(e) => F().key(c.key, e)} delay=${c.type === "code" && !sql ? sugg : 0}
            intel=${c.type === "code"} marks=${marks} hist=${F().histOf(c.key)} onAi=${(s2, m) => F().setAi({ s: s2, m: m || "" })} words=${sql ? SQL_WORDS : F().wordsFor(c.key)}
            complete=${sql ? sqlComplete(F().post, connId) : kOk ? (code, pos) => F().kern.complete(code, pos) : null}
            signature=${c.type !== "code" ? null : sql ? sqlSignature : kOk ? (code, pos) => F().kern.signature(code, pos) : null}
            suggest=${(prefix, suffix) => F().post("jupyter/ai/suggest", { prefix, suffix, lang, cells: F().ctxFor(c.key)(), ...F().kern.live() }).then((r) => r.text || "")}/>`}
      ${folded && html`<button class="nbj-folded" title="Expand this section" onClick=${() => F().toggleFold(c.key)}>${Ic("right", 11)} ${fN} cell${fN === 1 ? "" : "s"} hidden${fR ? html` · <span class="nbj-frun"><i class="nbj-kdot run"></i>${fR} running</span>` : ""}</button>`}
      ${aiOpen && html`<${AiBar} c=${c} sql=${sql ? { ...sql, conn: connId || sql.conn } : null} conns=${conns} post=${F().post} ctx=${F().ctxFor(c.key)} lang=${lang} apply=${F().aiApply(c, i)} close=${() => F().setAiOpen(null)} failed=${failed}/>`}
      ${out && hiddenOf(c) && html`<button class="nbj-ohid" title="Show this cell's output" onClick=${() => F().upd(c.key, (x) => ({ raw: withHidden(x, false) }))}>${Ic("eye", 12)} Output hidden${c.outputs.length > 1 ? " (" + c.outputs.length + ")" : ""}. Show</button>`}
      ${out && !hiddenOf(c) && html`<div class="nbj-ow">
      <${OutBox} scroll=${scrollOf(c)} running=${running}>
        ${c.sqlres && c.sqlres.ok && c.sqlres.columns && c.sqlres.columns.length ? html`<${DataView} res=${c.sqlres} spec=${vizOf(c, "sql")} onSpec=${(s) => F().upd(c.key, (x) => ({ raw: withViz(x, "sql", s) }))} table=${html`<${Grid} res=${c.sqlres} name=${(sql && sql.conn) || "result"}/>`}/>${c.sqlres.assigned && html`<div class=${"small " + (c.sqlres.assigned.ok ? "mute" : "nbj-bad")}>${c.sqlres.assigned.ok ? "Also in the kernel as DataFrame " : "Could not assign "}<code>${c.sqlres.assigned.var}</code>${c.sqlres.assigned.error ? ": " + c.sqlres.assigned.error : ""}</div>`}`
          : c.sqlres && !c.sqlres.ok ? html`<pre class="nb-o err">${c.sqlres.error}</pre>`
          : c.outputs.map((o, j) => html`<${Out} key=${j} o=${o} post=${F().post} viz=${vizOf(c, String(j))} onViz=${(s) => F().upd(c.key, (x) => ({ raw: withViz(x, String(j), s) }))}/>`)}
        ${failed && !aiOpen && !running && html`<div><button class="btn sm" onClick=${() => F().setAiOpen(c.key)}>Fix with AI</button></div>`}<//></div>`}
    </div></div>${adder}</div>`;
}, sameCell);

// the notebook as a .py file in the percent format (Jupytext, VS Code, Spyder): `# %%` code cells, `# %% [markdown]` text cells as comments
const toPy = (cells) => cells.map((c) => { const q = (s) => s.split("\n").map((l) => (l ? "# " + l : "#")).join("\n"), s = sqlOf(c);
  return c.type === "code" && !s ? "# %%\n" + c.src : c.type === "code" ? "# %% [sql] " + (s.conn || "") + (s.var ? " -> " + s.var : "") + "\n" + q(c.src) : "# %% [" + c.type + "]\n" + q(c.src); }).join("\n\n") + "\n";
export const saveBlob = (blob, name) => { const url = URL.createObjectURL(blob), a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); };

// undo / redo of cell operations (insert, delete, move, convert, replace, clear outputs, AI and chat changes). A step keeps the cell list before
// and after; going back takes the earlier list but keeps what happened since in other ways: a cell you typed in after the step keeps its text,
// cells that ran keep their new outputs (outputs come back only for a step that changed them, OUT), cells added later stay where they are.
const metaRaw = (c) => (c.raw && c.raw.metadata) || null;
function restoreCells(to, from, now, out) {
  const F = new Map(from.map((c) => [c.key, c])), N = new Map(now.map((c) => [c.key, c])), T = new Set(to.map((c) => c.key));
  const pick = (t) => {
    const n = N.get(t.key), f = F.get(t.key); if (!n) return t;
    const c = { ...n };
    if (!f || n.src === f.src) c.src = t.src;
    if (!f || n.type === f.type) c.type = t.type;
    if ((!f || metaRaw(n) === metaRaw(f)) && (t.raw || n.raw)) c.raw = { ...(n.raw || {}), metadata: metaRaw(t) || {} };
    if (out && (!f || (n.outputs === f.outputs && n.sqlres === f.sqlres))) { c.outputs = t.outputs; c.sqlres = t.sqlres; c.cleared = t.cleared; }
    return c;
  };
  const res = to.map(pick);
  now.forEach((c, i) => { if (T.has(c.key) || F.has(c.key)) return; let j = -1; for (let k = i - 1; k >= 0 && j < 0; k--) j = res.findIndex((x) => x.key === now[k].key); res.splice(j + 1, 0, c); });
  return res;
}
// where Shift+Enter, the arrows, Run follow, or TOC put a cell (px from the top of the view; null when !active means it already fits).
// Once glide() begins moving (active=true), every placement returns a concrete px offset so the target never drops out mid-flight.
const PM = 24;
const placeNear = (r, v, active, dir) => {
  const vh = v.height, top = r.top - v.top;
  if (!active) {
    if (r.height <= vh - 2 * PM) { if (top >= PM / 2 && top + r.height <= vh - PM / 2) return null; }
    else if (top >= PM / 2 && top <= vh * 0.45) return null;
  }
  const d = dir || (top < PM ? -1 : 1);
  if (r.height <= vh - 2 * PM) return d < 0 ? PM : Math.max(PM, Math.min(vh * 0.25, vh - PM - r.height));
  return PM;
};
const placeTop = () => 12;
const placeRun = (r, v, active) => {
  const vh = v.height, top = r.top - v.top;
  if (!active && top >= 8 && top <= vh * 0.45 && (r.height > vh * 0.65 || top + r.height <= vh - 20)) return null;
  return Math.min(20, Math.round(vh * 0.06));
};
const placeMid = (r, v, active) => {
  const top = r.top - v.top;
  if (!active && top >= v.height * 0.18 && top + r.height <= v.height * 0.82) return null;
  return Math.max(36, (v.height - Math.min(r.height, v.height * 0.65)) / 2);
};

// ---------- floating run-follow pill: appears at the bottom-right of the notebook canvas while cells run
function RunFollowBar({ run, runQueue, cells, followRun, userPaused, runPos, onFollow, onPause, onInterrupt }) {
  const rk = Object.keys(run);
  if (!rk.length) return null;
  const running = rk.filter((k) => run[k] === "run");
  const activeKey = running[0] || rk[0];
  const nWait = rk.length - running.length;
  const cellIdx = cells.findIndex((c) => c.key === activeKey);
  const label = runQueue && runQueue.total > 1 ? `Cell ${runQueue.idx} of ${runQueue.total}` : cellIdx >= 0 ? `Cell #${cellIdx + 1}` : "Running";
  const sub = running.length ? (nWait && !(runQueue && runQueue.total > 1) ? `+${nWait} queued` : "") : (nWait > 1 ? `${nWait} waiting` : "waiting");
  const following = followRun && !userPaused;
  const offscreen = runPos !== "in";
  const dirIcon = runPos === "above" ? "up" : runPos === "below" ? "down" : "eye";
  return html`<div class=${"nbj-runbar" + (offscreen ? " away" : "")} role="status" aria-live="polite">
    <span class=${"nbj-rb-dot " + (running.length ? "run" : "wait")} aria-hidden="true"></span>
    <span class="nbj-rb-txt"><b>${label}</b>${sub && html` <span class="nbj-rb-sub">· ${sub}</span>`}</span>
    ${running.length > 0 && html`<span class="mono nbj-rb-time"><${Elapsed} key=${"rb-" + activeKey}/></span>`}
    <span class="nbj-rb-sep"></span>
    ${following && !offscreen
      ? html`<button type="button" class="nbj-rb-btn on" title="Following the running cell · click to pause (or scroll anywhere)" onClick=${onPause}>${Ic("eye", 13)} Following</button>`
      : html`<button type="button" class="nbj-rb-btn acc" title=${offscreen ? "Jump to the running cell and resume auto-follow" : "Resume auto-following the running cell"} onClick=${() => onFollow(activeKey)}>${Ic(dirIcon, 13)} ${offscreen ? "Jump & follow" : "Follow"}</button>`}
    <button type="button" class="nbj-rb-stop" title="Interrupt kernel" aria-label="Interrupt kernel" onClick=${onInterrupt}>${Ic("stop", 10)}</button>
  </div>`;
}

// ---------- the notebook
const VIRT_MIN = 28, OVERSCAN_TOP = 1200, OVERSCAN_BOT = 1600, WIN_HYST = 500;
const escAttr = (k) => String(k).replace(/["\\]/g, "\\$&");
function Notebook({ server, path, post, api, conns, settings, models, dirtyRef, onExpose, onOutline, onFileMenu, onRunState, onSpy, isTocOpen, regApi }) {
  const [mdEdit, setMdEdit] = useState(null), [chat, setChat] = useState(() => !!LS.get("chat_" + server + "|" + path, false)), [dock, setDockS] = useState(() => LS.get("chatdock", false)), hiddenRef = useRef({});
  const [cells, setCells] = useState(null), [dirty, setDirty] = useState(false), [err, setErr] = useState(""), [sel, setSelS] = useState(null), [run, setRun] = useState({}), [aiOpen, setAiOpen] = useState(null);
  const [followRun, setFollowRunS] = useState(() => LS.get("follow_run", true)), [userPaused, setUserPausedS] = useState(false), [runQueue, setRunQueue] = useState(null), [runPos, setRunPos] = useState("in");
  // the selected cell, also in a ref: key handlers read it before the next render (a fast second Shift+Enter saw the old cell and ran it again)
  const selR = useRef(null), setSel = (k) => { selR.current = k; setSelS(k); };
  const caretRef = useRef(null);
  const takeCaret = (k) => { const p = caretRef.current; if (p && p.key === k) { caretRef.current = null; return p; } return null; };
  const runRef = useRef({}), followRunRef = useRef(followRun), userPausedRef = useRef(false);
  runRef.current = run;
  const setFollowRun = (v) => { followRunRef.current = !!v; setFollowRunS(!!v); LS.set("follow_run", !!v); if (v) { userPausedRef.current = false; setUserPausedS(false); } };
  const setUserPaused = (v) => { if (userPausedRef.current === !!v) return; userPausedRef.current = !!v; setUserPausedS(!!v); };
  const nbRef = useRef(null), cellsRef = useRef([]), dids = useRef({}), runAll = useRef(false), fx = useRef(null), lastPut = useRef("");
  const cellsEl = useRef(null), follow = useRef(null), hists = useRef({}), ust = useRef({ un: [], re: [] }), [, setUv] = useState(0);
  const outlineRef = useRef([]), outlineReady = useRef(false), spyLock = useRef(null), lastSpy = useRef(""), pingTimers = useRef(new WeakMap());
  const heightsRef = useRef(new Map()), visRef = useRef([]), anchorRef = useRef(null), cellRo = useRef(null), wordsCache = useRef({ key: "", len: 0, base: null });
  const [win, setWin] = useState({ s: 0, e: 12, topPx: 0, botPx: 2600 });
  const winRef = useRef(win); winRef.current = win;
  const [pinKey, setPinKey] = useState(null);
  const heightOf = (c) => {
    const m = heightsRef.current.get(c.key);
    const hid = hiddenOf(c), scr = scrollOf(c), outN = (c.outputs ? c.outputs.length : 0) + (c.sqlres ? 1 : 0);
    if (m && m.hidden === hid && m.scroll === scr && m.outN === outN) return m.h;
    return estH(c);
  };
  const recordH = (c, h) => {
    if (!c || !(h > 0)) return;
    heightsRef.current.set(c.key, { h: Math.round(h), hidden: hiddenOf(c), scroll: scrollOf(c), outN: (c.outputs ? c.outputs.length : 0) + (c.sqlres ? 1 : 0) });
  };
  const cellOffset = (key) => {
    let y = 0;
    for (const item of visRef.current) { if (item.c.key === key) return y; y += heightOf(item.c); }
    return y;
  };
  const calcWin = (list, scrollTop, viewH) => {
    const n = list.length;
    if (n <= VIRT_MIN) return { s: 0, e: Math.max(0, n - 1), topPx: 0, botPx: Infinity };
    const lo = Math.max(0, scrollTop - OVERSCAN_TOP), hi = scrollTop + (viewH || 900) + OVERSCAN_BOT;
    let y = 0, s = 0, e = n - 1, foundS = false, topPx = 0, botPx = 0;
    for (let k = 0; k < n; k++) {
      const h = heightOf(list[k].c);
      if (!foundS && y + h >= lo) { s = k; topPx = y; foundS = true; }
      y += h;
      if (y >= hi) { e = k; botPx = y; break; }
    }
    if (!foundS) { s = Math.max(0, n - 12); topPx = Math.max(0, y - OVERSCAN_TOP); }
    if (!botPx) botPx = y;
    return { s, e, topPx, botPx };
  };
  const cellEl = (k) => { const sc = cellsEl.current; if (!sc || !k) return null; return sc.querySelector('[data-ck="' + escAttr(k) + '"]'); };
  const ensureMounted = (k, snapScroll = false) => {
    if (!k) return;
    setPinKey((p) => (p === k ? p : k));
    const sc = cellsEl.current, list = visRef.current;
    if (!snapScroll || !sc || list.length <= VIRT_MIN || cellEl(k)) return;
    const vh = sc.clientHeight || 900, y = cellOffset(k);
    const target = Math.max(0, Math.round(y - Math.min(vh * 0.25, 160)));
    anchorRef.current = null;
    sc.scrollTop = target;
    const nw = calcWin(list, target, vh);
    winRef.current = nw; setWin(nw);
  };
  const flashCell = (el) => {
    const cell = el && el.closest ? el.closest(".nb-cell") : el; if (!cell) return;
    const prev = pingTimers.current.get(cell); if (prev) clearTimeout(prev);
    cell.classList.remove("ping"); void cell.offsetWidth; cell.classList.add("ping");
    pingTimers.current.set(cell, setTimeout(() => cell.classList.remove("ping"), 950));
  };
  const histOf = (k) => (hists.current[k] ||= {});
  cellsRef.current = cells || [];
  const nbKernel = nbRef.current && ((nbRef.current.metadata || {}).kernelspec || {}).name;
  const kern = useKernel(server, path, nbKernel || "", post, api, !!cells);
  dirtyRef.current = dirty;
  useEffect(() => { loadHl(); return () => { dirtyRef.current = false; }; }, []);
  useEffect(() => { if (!dirty) return; const b = (e) => { e.preventDefault(); e.returnValue = ""; }; addEventListener("beforeunload", b); return () => removeEventListener("beforeunload", b); }, [dirty]);
  const load = () => post("jupyter/file/get", { server, path }).then((r) => {
    try { const nb = typeof r.content === "string" ? parseNotebook(r.content) : r.content; if (!nb || !Array.isArray(nb.cells)) throw new Error("not a notebook"); nbRef.current = nb; lastPut.current = ""; outlineReady.current = false; ust.current = { un: [], re: [] }; hists.current = {}; heightsRef.current.clear(); setPinKey(null); const cs = cellsOf(nb); const nw = calcWin(cs.map((c, origIdx) => ({ c, origIdx })), 0, (cellsEl.current && cellsEl.current.clientHeight) || innerHeight || 900); winRef.current = nw; setWin(nw); setCells(cs); setDirty(false); setErr(""); }
    catch (e) { setErr("Cannot read this notebook: " + e.message); }
  }).catch((e) => setErr(e.message));
  useEffect(() => { setCells(null); load(); }, [server, path]);
  const spec = kern.specs.find((s) => s.name === kern.k.name), lang = ((spec && spec.language) || "python").toLowerCase();
  const upd = (key, f) => { setDirty(true); setCells((cs) => cs.map((c) => (c.key === key ? { ...c, ...(typeof f === "function" ? f(c) : f) } : c))); };
  // a change that Undo can take back (OUT: it changes outputs)
  const mut = (f, out) => { setDirty(true); setCells((cs) => { const n = f(cs); if (n !== cs) { const u = ust.current; u.un.push({ to: cs, from: n, out: !!out }); if (u.un.length > 100) u.un.shift(); u.re = []; setUv((x) => x + 1); } return n; }); };
  const updU = (key, f, out) => mut((cs) => cs.map((c) => (c.key === key ? { ...c, ...(typeof f === "function" ? f(c) : f) } : c)), out);
  const undoCells = (redo) => {
    const u = ust.current, e = (redo ? u.re : u.un).pop();
    if (!e) { toast(redo ? "Nothing to redo" : "No cell change to undo (in a cell's editor, Ctrl/⌘+Z undoes its text)"); return; }
    const now = cellsRef.current, res = restoreCells(e.to, e.from, now, e.out);
    (redo ? u.un : u.re).push({ to: e.from, from: res, out: e.out });
    setDirty(true); setCells(res); setUv((x) => x + 1);
    const was = new Map(now.map((c) => [c.key, c])), ch = res.find((c) => { const w = was.get(c.key); return !w || w.src !== c.src || w.type !== c.type || (e.out && w.outputs !== c.outputs); });
    const k = ch ? ch.key : (res[Math.min(Math.max(0, now.findIndex((c) => !res.some((x) => x.key === c.key))), res.length - 1)] || {}).key;
    if (k) { setSel(k); setMdEdit(null); setTimeout(() => { unfoldTo(k); scrollCell(k, placeNear); const el = cellEl(k); if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true }); }, 0); }
  };
  const newSql = (x) => withSql(x, { conn: (conns[0] || {}).name || "", var: "df", limit: 10000 });
  const insert = (at, type, focus, extra = {}) => { const c = { key: uid(), type: type === "sql" ? "code" : type, src: "", outputs: [], raw: null, ...extra }; if (type === "sql") c.raw = newSql(c); mut((cs) => [...cs.slice(0, at), c, ...cs.slice(at)]); setSel(c.key); setMdEdit(type === "markdown" && !c.src ? c.key : null); if (focus) focusCell(c.key); return c; };
  const move = (i, by) => { mut((cs) => { const j = i + by; if (j < 0 || j >= cs.length) return cs; const n = [...cs]; [n[i], n[j]] = [n[j], n[i]]; return n; }); const k = (cellsRef.current[i] || {}).key; if (k) setTimeout(() => scrollCell(k, placeNear), 0); };
  const remove = (key) => {
    const cs = cellsRef.current, i = cs.findIndex((c) => c.key === key), nx = cs[i + 1] || cs[i - 1];
    mut((xs) => xs.filter((c) => c.key !== key)); toast("Cell deleted · " + (isMacJ ? "⌘" : "Ctrl+") + "Z (or Z) outside the editor brings it back");
    if (nx && selR.current === key) { setSel(nx.key); setTimeout(() => focusCell(nx.key, false), 0); }
  };
  const retype = (key, t) => updU(key, (x) => (t === "sql" ? { type: "code", raw: sqlOf(x) ? x.raw : newSql(x) } : { type: t, raw: sqlOf(x) ? withSql(x, null) : x.raw }));
  const setSql = (key, patch) => upd(key, (x) => ({ raw: withSql(x, { ...sqlOf(x), ...patch }) }));
  const wordsFor = (key) => () => {                          // names used in this notebook, nearest cells first (cached across keystrokes in the same cell)
    const cs = cellsRef.current, wc = wordsCache.current;
    let base = wc.base;
    if (wc.key !== key || !base || wc.len !== cs.length) {
      base = new Set(KW);
      const i = cs.findIndex((c) => c.key === key);
      for (let d = 1; d < cs.length; d++) {
        for (const j of [i - d, i + d]) { const c = cs[j]; if (c && c.type === "code") for (const w of c.src.match(IDENT) || []) base.add(w); if (base.size > 520) break; }
        if (base.size > 520) break;
      }
      wc.key = key; wc.len = cs.length; wc.base = base;
    }
    const cur = cs.find((c) => c.key === key);
    if (!cur || cur.type !== "code") return base;
    const out = new Set(base);
    for (const w of cur.src.match(IDENT) || []) { out.add(w); if (out.size > 600) break; }
    return out;
  };
  const ctxFor = (key) => () => { const i = cellsRef.current.findIndex((c) => c.key === key); return cellsRef.current.slice(Math.max(0, i - 8), i < 0 ? 0 : i).map((c) => ({ type: sqlOf(c) ? "sql" : c.type, src: c.src.slice(0, 1500), out: outText(c) })); };

  const followRunningCell = (key) => {
    if (!followRunRef.current || userPausedRef.current) return;
    const unfolded = unfoldTo(key);
    const go = (n) => {
      const el = cellEl(key);
      if (!el) { if (n < 10) requestAnimationFrame(() => go(n + 1)); return; }
      scrollCell(key, placeRun, { onCancel: () => setUserPaused(true) });
    };
    if (unfolded) requestAnimationFrame(() => go(0)); else go(0);
  };
  const runCell = async (key, opts = {}) => {
    const c = cellsRef.current.find((x) => x.key === key);
    if (!c || c.type !== "code") return true;
    if (!kern.k.id || kern.k.state === "dead") { toast(kern.k.err || "The kernel is not ready"); return false; }
    if (!c.src.trim()) return true;
    const sql = sqlOf(c), autoFollow = !opts.fromAdvance;
    if (autoFollow && !Object.keys(runRef.current).length) setUserPaused(false);
    const mark = (v) => setRun((r) => (r[key] === v ? r : { ...r, [key]: v }));
    mark(sql ? "run" : "wait");
    if (sql && autoFollow) followRunningCell(key);
    // the last output stays (dimmed) until the first new one arrives: clearing it at the start collapsed the cell and the page below jumped up and back
    upd(key, (x) => ({ stale: hasOut(x), sqlres: x.sqlres, cleared: false, raw: { ...(hiddenOf(x) ? withHidden(x, false) : x.raw || {}), execution_count: null } }));   // running shows the output again
    // kernel events are folded into the cell once per frame, not once per message: a chatty loop (prints, progress bars) stays one render a frame
    // (a hidden tab gets no animation frames: a timer then, so a long run in the background does not pile up its output)
    const q = [], d = {}; let raf = 0;
    const later = () => (document.hidden ? { t: setTimeout(flush, 250) } : { r: requestAnimationFrame(flush) }), unlater = (h) => { if (h && h.r) cancelAnimationFrame(h.r); if (h && h.t) clearTimeout(h.t); };
    const flush = () => { raf = 0; if (!q.length) return; const evs = q.splice(0); upd(key, (x) => ({ outputs: evs.reduce((o, e) => fold(o, d, e), x.stale ? [] : x.outputs), sqlres: null, stale: false })); };
    const unstale = () => upd(key, (x) => (x.stale ? { outputs: [], sqlres: null, stale: false } : {}));
    try {
      if (sql) {
        if (!sql.conn) { toast("Pick a SQL connection for this cell"); return false; }
        const r = await post("jupyter/sql/run", { server, kid: kern.k.id, sql: c.src, conn: sql.conn, var: sql.var || "", limit: sql.limit || 10000 });
        const a = r.assigned, sum = r.ok ? `${(r.rows || []).length} row${(r.rows || []).length === 1 ? "" : "s"} × ${(r.columns || []).length} columns${a && a.ok ? " → DataFrame " + a.var : ""}` : "SQL failed";
        upd(key, { sqlres: r, stale: false, outputs: r.ok ? [{ output_type: "display_data", data: { "text/plain": sum }, metadata: {} }] : [] });
        return !!r.ok && (!a || a.ok);
      }
      const reply = await kern.exec(c.src, (e) => {
        if (e.t === "input_request") { flush(); const v = window.prompt(e.c.prompt || "Input", ""); kern.reply(v == null ? "" : v).catch(() => {}); return; }
        q.push(e); if (!raf) raf = later();
      }, () => { mark("run"); if (autoFollow) followRunningCell(key); });
      unlater(raf); flush(); unstale();
      if (reply.lost) { if (!reply.restarted) toast(reply.error || "Lost the connection to the kernel"); return false; }
      upd(key, (x) => ({ outputs: widgetSnap(x.outputs), raw: { ...(x.raw || {}), execution_count: reply.execution_count == null ? null : reply.execution_count } }));
      return reply.status !== "error";
    } catch (e) { toast(e.message); return false; }
    finally {
      unlater(raf); flush(); unstale();
      if (follow.current && follow.current.runKey === key) follow.current.doneAt = Date.now();
      setRun((r) => { const n = { ...r }; delete n[key]; return n; });
    }
  };
  const codeKeys = (cs) => cs.filter((c) => c.type === "code").map((c) => c.key);
  const runMany = async (keys) => {
    const code = keys.filter((k) => { const c = cellsRef.current.find((x) => x.key === k); return c && c.src.trim(); });
    if (!code.length) return;
    runAll.current = true;
    setUserPaused(false);
    setRunQueue({ total: code.length, idx: 1, key: code[0] });
    setRun((r) => { const n = { ...r }; code.forEach((k) => { if (!n[k]) n[k] = "wait"; }); return n; });
    let i = 0;
    try {
      for (; i < code.length; i++) {
        if (!runAll.current) break;
        setRunQueue({ total: code.length, idx: i + 1, key: code[i] });
        if (!(await runCell(code[i], { autoFollow: true }))) {
          if (followRunRef.current && !userPausedRef.current) scrollCell(code[i], placeNear);
          i++; break;
        }
      }
    } finally {
      runAll.current = false;
      setRunQueue(null);
      const left = code.slice(i);
      if (left.length) setRun((r) => { const n = { ...r }; left.forEach((k) => { if (n[k] === "wait") delete n[k]; }); return n; });
    }
  };
  const interrupt = guard(async () => { runAll.current = false; if (await kern.interrupt()) toast("Still running: this code does not stop on an interrupt. Restart the kernel (Run menu) to stop it."); });
  const restart = guard(async (thenAll) => {
    if (!(await confirmBox({ title: "Restart the kernel?", text: "All variables are lost.", ok: "Restart" }))) return;
    runAll.current = false; toast("Restarting the kernel…"); await kern.restart(); toast("Kernel restarted"); if (thenAll) { await sleep(300); runMany(codeKeys(cellsRef.current)); }
  });
  const persist = async () => {
    const nb = nbRef.current, snap = cellsRef.current;
    if (kern.k.name && kern.specs.length) { const sp = kern.specs.find((x) => x.name === kern.k.name); if (sp) nb.metadata = { ...(nb.metadata || {}), kernelspec: { name: sp.name, display_name: sp.display, language: sp.language } }; }
    // the body is built as text: the notebook JSON goes in as it is (Jupyter writes the file in its own format), no parse + stringify of every output
    const content = notebookJson(nb, snap);
    if (content !== lastPut.current) {
      await post("jupyter/file/put", { __json: '{"server":' + JSON.stringify(server) + ',"path":' + JSON.stringify(path) + ',"type":"notebook","content":' + content + "}" });
      lastPut.current = content;
    }
    if (cellsRef.current === snap) setDirty(false);                      // edited while saving: stay dirty, the next round saves it
  };
  const save = guard(async () => { await persist(); toast("Saved " + path.split("/").pop()); });
  const clearOut = (key) => updU(key, { outputs: [], sqlres: null, cleared: true }, true);
  const allOut = (f, out) => mut((cs) => cs.map((c) => (c.type === "code" ? { ...c, ...f(c) } : c)), out);
  const clearAll = guard(async () => { if (await confirmBox({ title: "Clear all outputs?", text: "Every cell's output is removed (a smaller file, clean diffs). Variables in the kernel stay; outputs come back when cells run again.", ok: "Clear" })) allOut(() => ({ outputs: [], sqlres: null, cleared: true }), true); });
  const [ctx, setCtx] = useState(null);
  const openCtx = (c, e, btnEl) => {                                       // right-click on a cell (or its ⋯ button); the editor and Shift+right-click keep the browser's menu
    if (!btnEl && (e.shiftKey || e.target.closest("textarea,input,select,a,.nbj-ctx"))) return;
    e.preventDefault(); setSel(c.key); setCtx({ key: c.key, at: btnEl ? menuAt(null, btnEl) : { x: e.clientX, y: e.clientY } });
  };
  const ctxItems = (key) => {
    const cs = cellsRef.current, i = cs.findIndex((x) => x.key === key), c = cs[i]; if (!c) return [];
    const code = c.type === "code", out = hasOut(c), any = cs.some(hasOut), mod = isMacJ ? "⌘" : "Ctrl";
    return [
      code && ["Run cell", "play", mod + "+Enter", !!run[c.key], () => runCell(c.key)],
      code && ["Run this and below", "down", "", busy, () => runMany(codeKeys(cs.slice(i)))],
      code && "-",
      code && ["Clear output", "x", "", !out, () => clearOut(c.key)],
      code && [hiddenOf(c) ? "Show output" : "Hide output", "eye", "", !out, () => upd(c.key, (x) => ({ raw: withHidden(x, !hiddenOf(x)) }))],
      code && [scrollOf(c) ? "Expand output (full height)" : "Scroll output in a box", scrollOf(c) ? "expand" : "shrink", "", !out, () => upd(c.key, (x) => ({ raw: withScroll(x, !scrollOf(x)) }))],
      code && ["Clear all outputs", "trash", "", !any, clearAll],
      "-",
      ["Insert code cell above", "up", "", false, () => insert(i, "code", true)],
      ["Insert code cell below", "plus", "", false, () => insert(i + 1, "code", true)],
      ["Insert text cell below", "note", "", false, () => insert(i + 1, "markdown")],
      ["Ask AI about this cell", "sparkles", "", false, () => setAiOpen(c.key)],
      ["Discuss in the notebook chat", "chat", "", false, () => openChat(true)],
      ["Copy cell source", "copy", "", !c.src, () => navigator.clipboard.writeText(c.src).then(() => toast("Copied"), () => toast("Could not copy"))],
      "-",
      c.type !== "code" || sqlOf(c) ? ["Convert to code", "code", "", false, () => retype(c.key, "code")] : ["Convert to text", "note", "", false, () => retype(c.key, "markdown")],
      code && !sqlOf(c) && ["Convert to SQL", "database", "", false, () => retype(c.key, "sql")],
      ["Move up", "up", "", !i, () => move(i, -1)],
      ["Move down", "down", "", i === cs.length - 1, () => move(i, 1)],
      "-",
      ["Delete cell", "trash", "", false, () => remove(c.key), true],
    ];
  };
  const [addMenu, setAddMenu] = useState(false), [runMenu, setRunMenu] = useState(false), [outMenu, setOutMenu] = useState(false), [kMenu, setKMenu] = useState(false), [fnd, setFnd] = useState(null), [ai, setAi] = useState({ s: "", m: "" }), findIn = useRef();
  const findRe = (global = true) => { if (!fnd || !fnd.q) return null; try { return new RegExp(fnd.rx ? fnd.q : fnd.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), (global ? "g" : "") + (fnd.cs ? "" : "i") + "m"); } catch (e) { return null; } };
  const matches = useMemo(() => {
    const re = findRe(); if (!re || !cells) return [];
    const out = []; for (const c of cells) { re.lastIndex = 0; let m; while ((m = re.exec(c.src)) && out.length < 3000) { if (!m[0]) { re.lastIndex++; continue; } out.push({ key: c.key, start: m.index, end: m.index + m[0].length, text: m[0] }); } }
    return out;
  }, [fnd && fnd.q, fnd && fnd.cs, fnd && fnd.rx, cells]);
  // the match N: its cell opens (folded section, text cell shown as source) and the match itself (not just its cell: a long cell hid it) comes to the middle
  const goto = (i, list = matches) => {
    if (!list.length) return; const n = (i + list.length) % list.length; setFnd((f) => f && { ...f, i: n }); const m = list[n];
    unfoldTo(m.key); setSel(m.key); ensureMounted(m.key, true);
    const c = cellsRef.current.find((x) => x.key === m.key); if (c && c.type === "markdown") setMdEdit(m.key); else setMdEdit(null);
    requestAnimationFrame(() => scrollCell(() => { const el = cellEl(m.key); return el && (el.querySelector(".nbj-marks mark.on") || el); }, placeMid));
  };
  // a new search starts at the selected cell, not at the top of the notebook
  const firstFrom = () => { const cs = cellsRef.current, si = Math.max(0, cs.findIndex((c) => c.key === selR.current)), at = new Map(cs.map((c, j) => [c.key, j])); const k = matches.findIndex((m) => at.get(m.key) >= si); return k < 0 ? 0 : k; };
  useEffect(() => { if (fnd && matches.length) goto(firstFrom()); }, [fnd && fnd.q, fnd && fnd.cs, fnd && fnd.rx]);
  const afterRep = useRef(null);
  useEffect(() => {                                                      // after Replace: on to the next match after the replaced text (it may match again)
    const a = afterRep.current; if (!a || !fnd) return; afterRep.current = null;
    const at = new Map(cellsRef.current.map((c, j) => [c.key, j])), ai = at.get(a.key);
    const k = matches.findIndex((m) => at.get(m.key) > ai || (m.key === a.key && m.start >= a.pos));
    if (matches.length) goto(k < 0 ? 0 : k);
  }, [matches]);
  const replaceOne = () => {
    const m = matches[fnd.i]; if (!m) return; const re = findRe(false), to = fnd.rx && re ? m.text.replace(re, fnd.r) : fnd.r;
    afterRep.current = { key: m.key, pos: m.start + to.length }; updU(m.key, (x) => ({ src: x.src.slice(0, m.start) + to + x.src.slice(m.end) }));
  };
  const replaceAll = () => { const re = findRe(); if (!re || !matches.length) return; const keys = new Set(matches.map((m) => m.key)), n = matches.length; mut((cs) => cs.map((c) => (keys.has(c.key) ? { ...c, src: c.src.replace(re, fnd.rx ? fnd.r : () => fnd.r) } : c))); toast(n + " replaced · " + (isMacJ ? "⌘" : "Ctrl+") + "Z outside the editor (or the undo button) takes it back"); };
  const closeFind = () => { setFnd(null); const k = selR.current; if (k) focusCell(k, false); };
  const marksByCell = useMemo(() => {
    if (!fnd || !matches.length) return null;
    const map = new Map(), cur = matches[fnd.i];
    for (const m of matches) { let a = map.get(m.key); if (!a) { a = []; map.set(m.key, a); } a.push([m.start, m.end, m === cur]); }
    return map;
  }, [matches, fnd && fnd.i]);
  const marksOf = (k) => (marksByCell ? marksByCell.get(k) || null : null);
  useEffect(() => {                                                      // the headings for the Contents panel: immediate on load, debounced while typing
    if (!onOutline || !cells) return;
    const build = () => {                                                // each heading with the cells of its section (sub-sections included): run, error, fold counts
      const items = [], stack = [];
      for (const c of cells) {
        if (c.type === "markdown") {
          const hs = c.src.split("\n").filter(((fence) => (l) => { if (/^\s*(```|~~~)/.test(l)) fence = !fence; return !fence && /^#{1,6}\s+\S/.test(l); })(false));
          hs.forEach((l, j) => {
            const level = /^#+/.exec(l)[0].length;
            while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
            const text = l.replace(/^#+\s+/, "").replace(/\s+#+\s*$/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_`~]/g, "").trim();
            const it = { id: c.key + ":" + j, key: c.key, hIdx: j, level, text, keys: [], nCells: 0, bad: false, fold: j === 0 ? (foldedOf(c) ? "c" : "o") : "" };
            items.push(it); stack.push(it);
          });
        }
        const bad = c.type === "code" && !!errText(c);
        for (const it of stack) { it.keys.push(c.key); if (it.key !== c.key) it.nCells++; if (bad) it.bad = true; }
      }
      outlineRef.current = items;
      outlineReady.current = true;
      onOutline(path, items);
      requestAnimationFrame(() => measureScrollRef.current());
    };
    if (!outlineReady.current) { build(); return; }
    const t = setTimeout(build, 200);
    return () => clearTimeout(t);
  }, [cells]);
  const addAfter = (t) => { const cs = cellsRef.current, i = cs.findIndex((c) => c.key === sel), at = i < 0 ? cs.length : i + 1; const c = insert(at, t === "ai" ? "code" : t, t === "code" || t === "sql"); if (t === "ai") setAiOpen(c.key); };
  useEffect(() => { onRunState && onRunState(path, run, sel, followRun); }, [run, sel, followRun]);
  useEffect(() => {
    if (!regApi) return;
    regApi(path, {
      jumpTo: (k, opts) => fx.current && fx.current.jumpTo(k, opts),
      toggleFold: (k) => fx.current && fx.current.toggleFold(k),
      foldAll: (on) => fx.current && fx.current.foldAll(on),
      setFollowRun: (v) => fx.current && fx.current.setFollowRun(v),
      interrupt: () => fx.current && fx.current.interrupt(),
      syncSpy: () => measureScrollRef.current && measureScrollRef.current(),
    });
    return () => regApi(path, null);
  }, [path]);
  const saving = useRef(false), [auto, setAuto] = useState(() => LS.get("auto", true)), [busySave, setBusySave] = useState(false), [saveErr, setSaveErr] = useState("");
  const autoRef = useRef(auto); autoRef.current = auto;
  const persistRef = useRef(persist); persistRef.current = persist;
  const flush = async () => { if (saving.current) return; saving.current = true; setBusySave(true); try { await persistRef.current(); setSaveErr(""); } catch (e) { setSaveErr(e.message); } saving.current = false; setBusySave(false); };
  const flushRef = useRef(flush); flushRef.current = flush;
  useEffect(() => {
    const hide = () => { if (document.visibilityState === "hidden" && dirtyRef.current && autoRef.current) flushRef.current(); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);
  useEffect(() => {                                                      // auto-save: 1.5 s after the last change
    if (!dirty || !auto) return;
    const t = setTimeout(() => flushRef.current(), 1500);
    return () => clearTimeout(t);
  }, [dirty, auto, cells]);
  const openFind = () => {                                               // the selected text (one line) is what you look for
    const a = document.activeElement, t = a && a.tagName === "TEXTAREA" && a.closest(".nb-cells") ? a.value.slice(a.selectionStart, a.selectionEnd) : "";
    const q = t && !t.includes("\n") && t.length < 200 ? t : "";
    setFnd((f) => (f ? (q ? { ...f, q, rx: false, i: 0 } : f) : { q, r: "", cs: false, rx: false, i: 0 }));
    setTimeout(() => { if (findIn.current) { findIn.current.focus(); findIn.current.select(); } }, 30);
  };
  const aiApply = (c, i) => (prop, mode) => {
    if (mode === "replace") updU(c.key, (x) => ({ src: prop.code, raw: sqlOf(x) && prop.conn ? withSql(x, { ...sqlOf(x), conn: (conns.find((q) => q.id === prop.conn) || {}).name || sqlOf(x).conn }) : x.raw }));
    else insert(i + 1, sqlOf(c) ? "sql" : "code", false, { src: prop.code });
  };
  // focus a cell: EDIT = its editor (caret at the end), else the cell itself (command mode: arrows, Enter, Shift+Enter). The cell or its editor may
  // not exist yet (just inserted, a text cell switching to its editor, an off-screen cell the browser skipped): retried for a moment.
  // Scrolling is done here, in the notebook's scroller, after the cell is laid out: focus() scrolled to the skipped cell's placeholder size.
  // The focus moves at once (inside the key handler) when the target exists: moving it a task later left the caret in the old cell for a moment,
  // and a quick second Shift+Enter (or a busy page) then ran the old cell again while only the highlight moved on.
  // CARET: "end" (default) or "start" (Shift+Enter: a long next cell shows its first lines, the caret must be there too)
  const focusCell = (k, edit = true, caret = "end", place = placeNear) => {
    if (!cellEl(k)) ensureMounted(k, false);
    const go = (n) => {
      const el = cellEl(k), t = el && edit ? el.querySelector(".nb-src textarea") : null, tgt = t || (!edit || n >= 12 ? el : null);
      if (!tgt) {                                                        // not there yet: the cell holds the focus meanwhile, never the cell we leave
        const a = document.activeElement;
        if (el) { if (a !== el && !el.contains(a)) el.focus({ preventScroll: true }); }
        else if (a && a.closest && a.closest(".nb-cells")) a.blur();
        if (n === 0) queueMicrotask(() => go(1));                         // after the render this change queued (Preact renders in a microtask)
        else if (n < 12) setTimeout(() => go(n + 1), 25);
        return;
      }
      tgt.focus({ preventScroll: true }); if (t) t.selectionStart = t.selectionEnd = caret === "start" ? 0 : t.value.length;
      scrollCell(k, place);
    };
    go(0);
  };
  // scroll the notebook to cell K (or the element K() returns): mounts the target if virtualized off-screen, then glides smoothly to it.
  const scrollCell = (k, place = placeNear, opts = {}) => {
    const sc = cellsEl.current; if (!sc) return;
    const getEl = typeof k === "function" ? k : () => cellEl(k);
    const run = (tries) => {
      const el0 = getEl();
      if (!el0) {
        if (typeof k === "string" && tries === 0) ensureMounted(k, true);
        if (tries < 10) requestAnimationFrame(() => run(tries + 1));
        return;
      }
      glide(sc, getEl, place, {
        ...opts,
        done: () => { setPinKey((p) => (p === k ? null : p)); opts.done && opts.done(); },
        onCancel: () => { setPinKey((p) => (p === k ? null : p)); opts.onCancel && opts.onCancel(); },
      });
    };
    run(0);
  };
  const select = (k) => { spyLock.current = null; setSel(k); setMdEdit((m) => (m && m !== k ? null : m)); };
  const selectEdit = (k, pos) => { caretRef.current = { key: k, pos }; select(k); };
  const focused = (k) => { if (selR.current !== k) select(k); };          // the focus entered a cell (its editor, a control): it is the selected one
  const editMd = (k) => { setSel(k); setMdEdit(k); focusCell(k, true); };
  // the folded headings that hide cell K (its ancestors: each heading before it with a lower level than every heading in between) are opened
  const unfoldTo = (k) => {
    const cs = cellsRef.current, i = cs.findIndex((c) => c.key === k); if (i < 0) return false;
    let need = headOf(cs[i]) || 7; const open = [];
    for (let j = i - 1; j >= 0 && need > 1; j--) { const lv = headOf(cs[j]); if (lv && lv < need) { if (foldedOf(cs[j])) open.push(cs[j].key); need = lv; } }
    if (open.length) { setDirty(true); setCells((xs) => xs.map((c) => (open.includes(c.key) ? { ...c, raw: withFolded(c, false) } : c))); return true; }
    return false;
  };
  const toggleFold = (k) => upd(k, (x) => ({ raw: withFolded(x, !foldedOf(x)) }));
  const foldAll = (collapse) => {
    const cs = cellsRef.current;
    if (!collapse) {
      if (!cs.some((c) => headOf(c) && foldedOf(c))) return;
      setDirty(true); setCells((xs) => xs.map((c) => (headOf(c) && foldedOf(c) ? { ...c, raw: withFolded(c, false) } : c)));
      return;
    }
    let minLv = 7;
    for (const c of cs) { const lv = headOf(c); if (lv && lv < minLv) minLv = lv; }
    if (minLv > 6) return;
    setDirty(true); setCells((xs) => xs.map((c) => (headOf(c) === minLv && !foldedOf(c) ? { ...c, raw: withFolded(c, true) } : c)));
  };
  // Contents / the chat / the running cell: unfolds ancestors, lands the cell (or exact heading inside a markdown cell) cleanly at the top, and pulses it
  const jumpTo = (k, opts = {}) => {
    const unfolded = unfoldTo(k);
    if (opts.follow) { setUserPaused(false); if (!followRunRef.current) setFollowRun(true); }
    if (opts.heading) setMdEdit(null);
    select(k);
    ensureMounted(k, true);
    if (opts.spyId && onSpy) {
      spyLock.current = { id: opts.spyId, until: Date.now() + 1200, sticky: true };
      lastSpy.current = opts.spyId;
      onSpy(path, opts.spyId);
    }
    const targetOf = () => {
      const el = cellEl(k); if (!el) return null;
      if (opts.hIdx > 0) {
        const hs = el.querySelectorAll(".nb-md h1,.nb-md h2,.nb-md h3,.nb-md h4,.nb-md h5,.nb-md h6");
        if (hs[opts.hIdx]) return hs[opts.hIdx];
      }
      return el;
    };
    const go = (n) => {
      const el = cellEl(k);
      if (!el) { if (n < 12) requestAnimationFrame(() => go(n + 1)); return; }
      el.focus({ preventScroll: true });
      scrollCell(targetOf, opts.place || placeTop, {
        done: () => {
          setPinKey((p) => (p === k ? null : p));
          flashCell(el);
          if (spyLock.current && !spyLock.current.sticky) spyLock.current = null;
        },
        onCancel: () => { setPinKey((p) => (p === k ? null : p)); spyLock.current = null; },
      });
    };
    if (unfolded || opts.heading || !cellEl(k)) requestAnimationFrame(() => go(0)); else queueMicrotask(() => go(0));
  };
  // Shift+Enter: run (code), then land on the next visible cell (the editor of a code cell, a text cell as rendered), or a new code cell after the last
  const advance = (k, runIt) => {
    const cs = cellsRef.current, i = cs.findIndex((x) => x.key === k), c = cs[i]; if (!c) return;
    const ran = !!(runIt && c.type === "code" && c.src.trim());
    if (runIt && c.type === "code") runCell(c.key, { fromAdvance: true });
    setMdEdit(null);
    const hid = hiddenRef.current; let j = i + 1;
    while (j < cs.length && hid[cs[j].key]) j++;
    if (j >= cs.length) {
      const n = insert(cs.length, "code", true);
      setTimeout(() => unfoldTo(n.key), 0);
      if (ran) follow.current = { kind: "afterRun", runKey: c.key, targetKey: n.key, doneAt: 0 };
      return;
    }
    const nx = cs[j]; setSel(nx.key); focusCell(nx.key, nx.type !== "markdown" || !nx.src.trim(), "start");
    if (ran) follow.current = { kind: "afterRun", runKey: c.key, targetKey: nx.key, doneAt: 0 };
  };
  const keepFollowed = () => {
    const f = follow.current; if (!f) return;
    const active = !!runRef.current[f.runKey];
    if (selR.current !== f.targetKey || (!active && f.doneAt && Date.now() - f.doneAt > 500)) { follow.current = null; return; }
    const el = cellEl(f.targetKey), sc = cellsEl.current; if (!el || !sc) return;
    const r = el.getBoundingClientRect(), v = sc.getBoundingClientRect();
    if (r.top > v.bottom - 56 || r.bottom < v.top + 16) scrollCell(f.targetKey, placeNear, { onCancel: () => { follow.current = null; } });
  };
  // Window update (with hysteresis & anchor capture) + scroll-spy + running-cell visibility (all rAF-throttled, passive)
  const checkWin = () => {
    const sc = cellsEl.current, list = visRef.current;
    if (!sc || list.length <= VIRT_MIN) return;
    const st = sc.scrollTop, vh = sc.clientHeight || 900, w = winRef.current;
    const needTop = w.s > 0 && st - w.topPx < OVERSCAN_TOP - WIN_HYST;
    const needBot = w.e < list.length - 1 && w.botPx - (st + vh) < OVERSCAN_BOT - WIN_HYST;
    const farOff = st > w.botPx || st + vh < w.topPx;
    if (!needTop && !needBot && !farOff) return;
    if (!farOff) {
      const vTop = sc.getBoundingClientRect().top;
      const cws = sc.children;
      anchorRef.current = null;
      for (let i = 0; i < cws.length; i++) {
        const el = cws[i], ck = el.dataset && el.dataset.cw;
        if (!ck) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > vTop + 4) { anchorRef.current = { key: ck, top: r.top - vTop }; break; }
      }
    } else {
      anchorRef.current = null;
    }
    const nw = calcWin(list, st, vh);
    if (nw.s !== w.s || nw.e !== w.e) { winRef.current = nw; setWin(nw); }
  };
  const checkWinRef = useRef(checkWin); checkWinRef.current = checkWin;
  const measureScroll = () => {
    const sc = cellsEl.current; if (!sc) return;
    const rmap = runRef.current, rk = Object.keys(rmap);
    const tocOn = !!(onSpy && (!isTocOpen || isTocOpen()));
    if (!rk.length && !tocOn) {
      setRunPos((p) => (p === "in" ? p : "in"));
      return;
    }
    const v = sc.getBoundingClientRect();
    // 1. Running cell viewport position (in / above / below) for RunFollowBar
    if (rk.length) {
      const ak = rk.find((k) => rmap[k] === "run") || rk[0];
      const rel = cellEl(ak);
      if (rel) {
        const rr = rel.getBoundingClientRect();
        const pos = rr.bottom < v.top + 16 ? "above" : rr.top > v.bottom - 16 ? "below" : "in";
        setRunPos((p) => (p === pos ? p : pos));
      } else {
        const y = cellOffset(ak);
        const pos = y < sc.scrollTop ? "above" : y > sc.scrollTop + sc.clientHeight ? "below" : "in";
        setRunPos((p) => (p === pos ? p : pos));
      }
    } else {
      setRunPos((p) => (p === "in" ? p : "in"));
    }
    // 2. TOC scroll-spy: active heading at the top reading line (only when Contents panel is open; arithmetic for unmounted cells)
    if (!tocOn) return;
    if (spyLock.current && (spyLock.current.sticky || Date.now() < spyLock.current.until)) return;
    const items = outlineRef.current;
    if (!items.length) { if (lastSpy.current) { lastSpy.current = ""; onSpy(path, ""); } return; }
    const cutoff = v.top + 72, hid = hiddenRef.current, st = sc.scrollTop;
    const atBottom = sc.scrollHeight - st - sc.clientHeight <= 6;
    const offMap = new Map();
    let accY = 0;
    for (const item of visRef.current) { offMap.set(item.c.key, accY); accY += heightOf(item.c); }
    let best = "";
    for (let i = 0; i < items.length; i++) {
      const h = items[i];
      if (hid[h.key]) continue;
      let top;
      const el = cellEl(h.key);
      if (el) {
        let tgt = el;
        if (h.hIdx > 0) {
          const hs = el.querySelectorAll(".nb-md h1,.nb-md h2,.nb-md h3,.nb-md h4,.nb-md h5,.nb-md h6");
          if (hs[h.hIdx]) tgt = hs[h.hIdx];
        }
        top = tgt.getBoundingClientRect().top;
      } else {
        const off = offMap.get(h.key);
        if (off == null) continue;
        top = v.top + (off - st);
      }
      if (top <= cutoff || (atBottom && top < v.bottom - 12)) best = h.id;
      else if (best || top > v.bottom) break;
    }
    if (!best && st <= 12) {
      const first = items.find((h) => !hid[h.key]);
      if (first) best = first.id;
    }
    if (best !== lastSpy.current) { lastSpy.current = best; onSpy(path, best); }
  };
  const measureScrollRef = useRef(measureScroll);
  measureScrollRef.current = measureScroll;
  useEffect(() => {
    const sc = cellsEl.current; if (!sc) return;
    let raf = 0;
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; checkWinRef.current(); measureScrollRef.current(); });
    };
    const onUserScroll = () => {
      follow.current = null;
      spyLock.current = null;
      if (Object.keys(runRef.current).length) setUserPaused(true);
    };
    const onDown = (e) => { if (e.target === sc) onUserScroll(); };
    sc.addEventListener("scroll", onScroll, { passive: true });
    sc.addEventListener("wheel", onUserScroll, { passive: true });
    sc.addEventListener("touchstart", onUserScroll, { passive: true });
    sc.addEventListener("pointerdown", onDown);
    onScroll();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      sc.removeEventListener("scroll", onScroll);
      sc.removeEventListener("wheel", onUserScroll);
      sc.removeEventListener("touchstart", onUserScroll);
      sc.removeEventListener("pointerdown", onDown);
    };
  }, [!!cells]);
  // after Shift+Enter, or while a running cell's output resizes (streaming text, tables, plots, iframes), keep followed target in view
  const activeRunKey = Object.keys(run).find((k) => run[k] === "run") || "";
  useEffect(() => {
    measureScrollRef.current();
    if (!activeRunKey || typeof ResizeObserver === "undefined") return;
    const el = cellEl(activeRunKey);
    const wrap = el && el.closest ? el.closest(".nb-cw") : el;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      keepFollowed();
      measureScrollRef.current();
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [activeRunKey]);
  useLayoutEffect(() => { keepFollowed(); }, [cells]);
  // keys on a selected cell outside its editor (command mode, like Jupyter): Enter edits, Shift+Enter / Ctrl+Enter run, arrows move, Esc in an editor comes here
  const cmdKey = (e) => {
    const t = e.target, sk = selR.current; if (!sk || t.closest("textarea,input,select,[contenteditable=true],.nbj-ai,.nbc")) return;
    const cs = cellsRef.current, i = cs.findIndex((x) => x.key === sk), c = cs[i]; if (!c) return;
    const onBtn = !!t.closest("button,a"), mod = e.metaKey || e.ctrlKey, lk = (e.key || "").toLowerCase();
    if (mod && !e.altKey && lk === "z") { e.preventDefault(); undoCells(e.shiftKey); return; }
    if (mod && !isMacJ && !e.altKey && lk === "y") { e.preventDefault(); undoCells(true); return; }
    if (!mod && !e.altKey && lk === "z" && !onBtn) { e.preventDefault(); undoCells(e.shiftKey); return; }      // Z / Shift+Z, like Jupyter
    if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); advance(sk, true); }
    else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (c.type === "code") runCell(sk); }
    else if (onBtn) return;
    else if (e.key === "Enter") { e.preventDefault(); if (c.type === "markdown") editMd(sk); else focusCell(sk, true); }
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "j" || e.key === "k") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const by = e.key === "ArrowDown" || e.key === "j" ? 1 : -1, hid = hiddenRef.current; let j = i + by;
      while (j >= 0 && j < cs.length && hid[cs[j].key]) j += by;
      if (j < 0 || j >= cs.length) return;
      e.preventDefault(); select(cs[j].key); focusCell(cs[j].key, false, "end", placeNear);
    }
  };
  const key = (k, e) => {
    const cs = cellsRef.current, i = cs.findIndex((x) => x.key === k), c = cs[i]; if (!c) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save(); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") { e.preventDefault(); openFind(); }
    else if (e.shiftKey && e.key === "Enter" && !e.isComposing) { e.preventDefault(); advance(c.key, true); }   // run, then the next cell (a new one after the last)
    else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); if (c.type === "code") runCell(c.key); else { setMdEdit(null); focusCell(c.key, false); } }
    else if (e.key === "Escape") { e.preventDefault(); setMdEdit(null); focusCell(c.key, false); }           // leave the editor: the cell stays selected
  };
  const fileExtra = () => [["Save", "check", isMacJ ? "⌘S" : "Ctrl+S", !dirty, save], ["Revert to saved", "refresh", "", !dirty, () => { setCells(null); load(); }],
    ["Download as Python (.py)", "download", "", !cellsRef.current.length, () => saveBlob(new Blob([toPy(cellsRef.current)], { type: "text/x-python" }), path.split("/").pop().replace(/\.ipynb$/i, "") + ".py")], "-"];
  // ---- what the chat window sees and does: short ids per cell (stable while the cell lives), the notebook as context, applying its blocks
  const idMap = () => { const m = new Map(), used = new Set(); for (const c of cellsRef.current) { const b = c.key.replace(/[^A-Za-z0-9]/g, "") || "c"; let n = 6, id = b.slice(0, n); while (used.has(id) && n < b.length) id = b.slice(0, ++n); if (used.has(id)) id = b + used.size; used.add(id); m.set(c.key, id); } return m; };
  const keyOf = (id) => { const cs = cellsRef.current, x = String(id || "").replace(/^#/, ""); if (/^\d+$/.test(x)) { const c = cs[+x - 1]; return c ? c.key : ""; } for (const [k, v] of idMap()) if (v === x || k === x) return k; return ""; };
  const numOf = (id) => { const k = keyOf(id), i = cellsRef.current.findIndex((c) => c.key === k); return i < 0 ? "" : i + 1; };
  const kName0 = () => (kern.specs.find((x) => x.name === kern.k.name) || {}).display || kern.k.name || "Kernel";
  const chatCtx = (withFocus) => {
    const ids = idMap(), cs = cellsRef.current, fi = withFocus ? cs.findIndex((c) => c.key === sel) : -1;
    return { lang, kernel: { name: kName0(), state: kern.k.state }, focus: fi < 0 ? "" : ids.get(sel), cells: cs.map((c, i) => { const near = fi < 0 ? i >= cs.length - 4 : Math.abs(i - fi) <= 6;
      return { id: ids.get(c.key), n: i + 1, type: sqlOf(c) ? "sql" : c.type, src: c.src.slice(0, near ? 4000 : 600), out: c.type === "code" ? outText(c, near ? 800 : 200) : "", err: c.type === "code" ? errText(c).slice(-(near ? 1500 : 300)) : "", ec: (c.raw && c.raw.execution_count) ?? null, run: run[c.key] || "" }; }) };
  };
  const chatApply = async (a) => {
    const cs = cellsRef.current; let key = "";
    if (a.op === "new") {
      const ak = a.after ? keyOf(a.after) : sel, ai = ak ? cs.findIndex((c) => c.key === ak) : -1;
      key = insert(ai < 0 ? cs.length : ai + 1, /^(markdown|md|text)$/.test(a.lang) ? "markdown" : a.lang === "sql" ? "sql" : "code", false, { src: a.src || "" }).key;
      if (a.lang === "sql" && (a.conn || a.var)) setSql(key, { ...(a.conn ? { conn: a.conn } : {}), ...(a.var ? { var: a.var.replace(/[^A-Za-z0-9_]/g, "") || "df" } : {}) });
    } else {
      key = keyOf(a.cell); if (!key) throw new Error("This notebook has no cell " + a.cell);
      if (a.op === "replace") updU(key, { src: a.src || "" });
      if (a.op === "replace" && a.lang === "sql" && a.conn) setSql(key, { conn: a.conn });
    }
    await sleep(40);                                                   // the new source reaches cellsRef (runCell reads it there)
    unfoldTo(key); setSel(key); setMdEdit(null);
    scrollCell(key, placeNear);
    const id = idMap().get(key) || "", n = cellsRef.current.findIndex((c) => c.key === key) + 1, c0 = cellsRef.current.find((c) => c.key === key);
    if (!a.run || !c0 || c0.type !== "code") return { ran: false, ok: true, id, n };
    const ok = await runCell(key); await sleep(40);
    const c = cellsRef.current.find((x) => x.key === key) || c0, er = errText(c);
    return { ran: true, ok: ok && !er, id, n, out: outText(c, 1500) || (ok ? "" : kern.k.err || "the cell did not run (kernel not ready?)"), err: er };
  };
  const cellInfo = (k) => { const c = cellsRef.current.find((x) => x.key === k); return c ? { type: sqlOf(c) ? "SQL" : c.type === "markdown" ? "text" : c.type, head: (c.src.split("\n").find((l) => l.trim()) || "(empty)").trim().slice(0, 60) } : null; };
  const kstate = () => kName0() + " · " + ({ idle: "idle", busy: "busy", starting: "starting", dead: "offline" }[kern.k.state] || kern.k.state);
  fx.current = { histOf, upd, insert, move, remove, retype, setSql, runCell, interrupt, setSel, select, selectEdit, takeCaret, focused, editMd, setMdEdit, toggleFold, foldAll, setFollowRun, jumpTo, setAiOpen, setAi, openCtx, aiApply, ctxFor, wordsFor, key, kern, post,
    sel, idMap, keyOf, numOf, chatCtx, chatApply, cellInfo, kstate };
  const chatNb = useMemo(() => ({ ctx: (f) => fx.current.chatCtx(f), kid: () => fx.current.kern.live().kid || "", focusId: () => (fx.current.sel ? fx.current.idMap().get(fx.current.sel) || "" : ""),
    apply: (a) => fx.current.chatApply(a), numOf: (id) => fx.current.numOf(id), idOf: (k) => fx.current.idMap().get(k) || "", show: (id) => { const k = fx.current.keyOf(id); if (k) fx.current.jumpTo(k); },
    cellInfo: (k) => fx.current.cellInfo(k), kstate: () => fx.current.kstate() }), []);
  const openChat = (on) => { setChat(on); LS.set("chat_" + server + "|" + path, on || null); };
  const setDock = (v) => { setDockS(v); LS.set("chatdock", v); };
  // collapsed headings -> the cells they hide (hiddenRef: for Shift+Enter and the arrows) and what each heading shows ("o", "c:N:R")
  const folds = useMemo(() => {
    const by = {}, info = {}; let reg = null;
    for (const c of cells || []) {
      const lv = headOf(c);
      if (reg && lv && lv <= reg.lv) reg = null;
      if (reg) { by[c.key] = reg.key; info[reg.key].n++; if (run[c.key]) info[reg.key].r++; continue; }
      if (lv) { const on = foldedOf(c); info[c.key] = { on, n: 0, r: 0 }; if (on) reg = { key: c.key, lv }; }
    }
    return { by, info };
  }, [cells, run]);
  hiddenRef.current = folds.by;
  const visList = useMemo(() => {
    const out = [];
    (cells || []).forEach((c, origIdx) => { if (!folds.by[c.key]) out.push({ c, origIdx }); });
    return out;
  }, [cells, folds]);
  visRef.current = visList;
  const cellByKeyRef = useRef(new Map());
  cellByKeyRef.current = useMemo(() => new Map((cells || []).map((c) => [c.key, c])), [cells]);
  // record real heights of mounted cells + pixel-lock scroll anchor when the virtual window shifts upward/downward
  useLayoutEffect(() => {
    const sc = cellsEl.current, list = visRef.current;
    if (!sc || !list.length) return;
    const byKey = cellByKeyRef.current, kids = sc.children;
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i], ck = el.dataset && el.dataset.cw;
      if (!ck) continue;
      const c = byKey.get(ck);
      if (c) recordH(c, el.offsetHeight);
    }
    if (anchorRef.current) {
      const a = anchorRef.current; anchorRef.current = null;
      const el = sc.querySelector('[data-cw="' + escAttr(a.key) + '"]');
      if (el) {
        const delta = (el.getBoundingClientRect().top - sc.getBoundingClientRect().top) - a.top;
        if (Math.abs(delta) >= 1) sc.scrollTop += delta;
      }
    }
    if (list.length > VIRT_MIN) {
      const w = winRef.current, s = Math.max(0, Math.min(w.s, list.length - 1)), e = Math.max(s, Math.min(w.e, list.length - 1));
      let y = 0, topPx = 0, botPx = 0;
      for (let k = 0; k < list.length; k++) {
        if (k === s) topPx = y;
        y += heightOf(list[k].c);
        if (k === e) { botPx = y; break; }
      }
      w.topPx = topPx; w.botPx = botPx || y;
    }
  }, [win, visList.length, pinKey]);
  // single shared ResizeObserver for mounted cells: silently updates heightsRef when code lines or outputs grow/shrink
  useEffect(() => {
    const sc = cellsEl.current;
    if (!sc || typeof ResizeObserver === "undefined" || visList.length <= VIRT_MIN) return;
    if (!cellRo.current) {
      cellRo.current = new ResizeObserver((entries) => {
        const byKey = cellByKeyRef.current;
        for (const en of entries) {
          const ck = en.target.dataset && en.target.dataset.cw;
          const c = ck && byKey.get(ck);
          if (c) recordH(c, en.target.offsetHeight);
        }
      });
    }
    const ro = cellRo.current;
    ro.disconnect();
    const kids = sc.children;
    for (let i = 0; i < kids.length; i++) { if (kids[i].dataset && kids[i].dataset.cw) ro.observe(kids[i]); }
    return () => ro.disconnect();
  }, [win, visList.length > VIRT_MIN]);
  useEffect(() => () => { if (cellRo.current) { cellRo.current.disconnect(); cellRo.current = null; } }, []);
  useEffect(() => { if (sel && folds.by[sel]) setSel(folds.by[sel]); }, [folds]);   // the selected cell was folded away: its heading takes the selection
  if (err) return html`<div class="empty"><div>${Ic("alert", 24)}<div>${err}</div></div></div>`;
  if (!cells) return html`<div class="empty"><div class="shine">Opening…</div></div>`;
  const st = kern.k.state, busy = Object.keys(run).length > 0, kOk = !!kern.k.id && st !== "dead", sugg = settings.suggest.on ? settings.suggest.delay : 0;
  // the kernel chip: name + state from the cells of THIS notebook (running / waiting), so autocomplete requests do not flash "Busy"
  const nRun = Object.values(run).filter((v) => v === "run").length, nWait = Object.values(run).filter((v) => v === "wait").length;
  const kName = (kern.specs.find((x) => x.name === kern.k.name) || {}).display || kern.k.name || "Kernel";
  const kSt = st === "dead" ? "dead" : st === "starting" ? "starting" : nRun ? "run" : nWait ? "wait" : st === "busy" ? "busy" : "idle";
  const kWord = { dead: "Offline", starting: "Starting", run: "Running", wait: "Waiting", busy: "Busy", idle: "Idle" }[kSt] + (nWait && kSt !== "dead" ? " · " + nWait + " waiting" : "");
  const kPick = (f) => () => { setKMenu(false); f(); };
  const stateTag = html`<${Pop} open=${kMenu} setOpen=${setKMenu} up=${false} align="right" width=${270} button=${html`<button class=${"nbj-kchip " + kSt} title=${kern.k.err || kName + ": " + kWord} aria-label=${"Kernel " + kName + ", " + kWord} onClick=${() => setKMenu(!kMenu)}>
      <i class="nbj-kdot" aria-hidden="true"></i><span class="nbj-kname sq-ell">${kName}</span><span class="nbj-kword">${kWord}</span>${Ic("down", 11)}</button>`}>
    <div class="nbj-kpop">
      <div class="nbj-khead"><i class=${"nbj-kdot " + kSt}></i><div class="grow"><b class="sq-ell">${kName}</b><small>${kWord}${kern.k.err && kSt === "dead" ? " · " + kern.k.err : ""}</small></div></div>
      ${kern.specs.length > 1 && html`<div class="nbj-ksec">Switch kernel</div>${kern.specs.map((x) => html`<button class=${"opt" + (x.name === kern.k.name ? " on" : "")} disabled=${busy} onClick=${kPick(() => x.name !== kern.k.name && kern.switchTo(x.name))}><span class="oi">${x.name === kern.k.name ? Ic("check", 14) : ""}</span><span class="grow"><b>${x.display}</b></span></button>`)}<div class="nbj-ksep"></div>`}
      ${kSt === "dead" ? html`<button class="opt" onClick=${kPick(kern.reconnect)}><span class="oi">${Ic("plug", 15)}</span><span class="grow"><b>Reconnect</b><span class="d">Start or attach a kernel again</span></span></button>`
        : html`<button class="opt" disabled=${!busy && st !== "busy"} onClick=${kPick(interrupt)}><span class="oi">${Ic("stop", 15)}</span><span class="grow"><b>Interrupt</b><span class="d">Stop the running cell and the waiting ones</span></span></button>
          <button class="opt" onClick=${kPick(() => restart(false))}><span class="oi">${Ic("refresh", 15)}</span><span class="grow"><b>Restart</b><span class="d">Clears all variables</span></span></button>
          <button class="opt" onClick=${kPick(() => restart(true))}><span class="oi">${Ic("play", 15)}</span><span class="grow"><b>Restart and run all</b></span></button>`}</div><//>`;
  const opts = (list, close) => html`<div class="optlist">${list.map(([n, i, d, off, f]) => html`<button class="opt" disabled=${off} onClick=${() => { close(); f(); }}><span class="oi">${Ic(i, 16)}</span><span class="grow"><b>${n}</b>${d && html`<span class="d">${d}</span>`}</span></button>`)}</div>`;
  const s = cells.find((c) => c.key === sel), so = s && hasOut(s), anyOut = cells.some(hasOut), selAt = cells.findIndex((c) => c.key === sel);
  const saveLabel = saveErr ? "Save failed" : busySave ? "Saving…" : dirty ? (auto ? "Saving soon" : "Save") : "Saved";
  return html`<div class="nb nbj" onKeyDown=${(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save(); } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") { e.preventDefault(); openFind(); } }}>
    <div class="nbj-bar nbj-colab">
      <div class="nbj-split"><button class="btn sm ghost" title="Add a code cell after the selected one" onClick=${() => addAfter("code")}>${Ic("plus", 14)} Code</button>
        <${Pop} open=${addMenu} setOpen=${setAddMenu} up=${false} width=${230} button=${html`<button class="btn sm ghost nbj-caret" aria-label="More cell types" onClick=${() => setAddMenu(!addMenu)}>${Ic("down", 12)}</button>`}>
          ${opts([["Code cell", "code", "Python or the kernel's language", false, () => addAfter("code")], ["Text cell", "note", "Markdown", false, () => addAfter("markdown")], ["SQL cell", "database", "Query a database into a DataFrame", false, () => addAfter("sql")], ["Cell written by AI", "sparkles", "Describe it, review the code", false, () => addAfter("ai")]], () => setAddMenu(false))}<//></div>
      <button class="btn sm ghost" title="Add a text cell after the selected one" onClick=${() => addAfter("markdown")}>${Ic("plus", 14)} Text</button><span class="nbj-vr"></span>
      <div class="nbj-split"><button class="btn sm ghost" disabled=${busy} title="Run every code cell" onClick=${() => runMany(codeKeys(cells))}>${Ic("play", 13)} Run all</button>
        <${Pop} open=${runMenu} setOpen=${setRunMenu} up=${false} width=${260} button=${html`<button class="btn sm ghost nbj-caret" aria-label="More run options" onClick=${() => setRunMenu(!runMenu)}>${Ic("down", 12)}</button>`}>
          ${opts([["Run selected cell", "play", "Shift+Enter", !sel || busy, () => sel && runCell(sel)], ["Run selected and below", "down", "", !sel || busy, () => runMany(codeKeys(cells.slice(selAt)))], ["Run all above", "up", "", !sel || busy, () => runMany(codeKeys(cells.slice(0, selAt)))], ["Follow running cell: " + (followRun ? "On" : "Off"), followRun ? "check" : "eye", "Scroll with Run all and queued runs", false, () => setFollowRun(!followRun)], ["Restart kernel", "refresh", "Clears all variables", false, () => restart(false)], ["Restart and run all", "refresh", "", false, () => restart(true)]], () => setRunMenu(false))}<//></div>
      ${busy && html`<button class="btn sm ghost bad" onClick=${interrupt}>${Ic("stop", 12)} Interrupt</button>`}
      <${Pop} open=${outMenu} setOpen=${setOutMenu} up=${false} width=${260} button=${html`<button class="btn sm ghost" title="Clear, hide or fold cell outputs" onClick=${() => setOutMenu(!outMenu)}>Output ${Ic("down", 11)}</button>`}>
        ${opts([["Clear selected output", "x", "", !so, () => clearOut(sel)], ["Clear all outputs", "trash", "", !anyOut, clearAll],
          [s && hiddenOf(s) ? "Show selected output" : "Hide selected output", "eye", "", !so, () => upd(sel, (x) => ({ raw: withHidden(x, !hiddenOf(x)) }))],
          ["Hide all outputs", "eye", "", !anyOut, () => allOut((c) => ({ raw: withHidden(c, true) }))], ["Show all outputs", "eye", "", !cells.some(hiddenOf), () => allOut((c) => ({ raw: withHidden(c, false) }))],
          ["Scroll long outputs", "shrink", "Each in a box with its own scroll", false, () => allOut((c) => ({ raw: withScroll(c, true) }))], ["Expand all outputs", "expand", "Full height", false, () => allOut((c) => ({ raw: withScroll(c, false) }))]], () => setOutMenu(false))}<//>
      <span class="grow"></span>
      <button class=${"btn sm ghost nbj-chatbtn" + (chat ? " on" : "")} title="Notebook chat: works on this notebook, keeps its history" aria-pressed=${chat} onClick=${() => openChat(!chat)}>${Ic("sparkles", 13)} Chat</button>
      <button class="ibtn sm" title=${"Undo cell change: insert, delete, move, convert, replace, clear (" + (isMacJ ? "⌘Z" : "Ctrl+Z") + " or Z outside the editor)"} aria-label="Undo cell change" disabled=${!ust.current.un.length} onClick=${() => undoCells(false)}>${Ic("undo", 15)}</button>
      <button class="ibtn sm" title=${"Redo cell change (" + (isMacJ ? "⇧⌘Z" : "Ctrl+Y") + " or Shift+Z outside the editor)"} aria-label="Redo cell change" disabled=${!ust.current.re.length} onClick=${() => undoCells(true)}>${Ic("redo", 15)}</button>
      <button class="ibtn sm" title="Find and replace (Ctrl/Cmd+F)" aria-label="Find and replace" onClick=${openFind}>${Ic("search", 15)}</button>
      ${stateTag}
      <button class=${"btn sm nbj-save" + (saveErr ? " bad" : "")} disabled=${!dirty && !saveErr} title=${saveErr || (isMacJ ? "⌘S" : "Ctrl+S")} onClick=${save}>${busySave ? html`<i class="spin"></i>` : !dirty && !saveErr ? Ic("check", 12) : ""} ${saveLabel}</button>
      <button class="ibtn sm" title="File: download, copy path, rename, use as a Works node…" aria-label="File actions" onClick=${(e) => onFileMenu(e, path, fileExtra())}>${Ic("more", 16)}</button></div>
    ${fnd && html`<div class="nbj-find" role="search" onKeyDown=${(e) => { if (e.key === "Escape") { e.stopPropagation(); closeFind(); } else if (e.key === "F3" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g")) { e.preventDefault(); goto(fnd.i + (e.shiftKey ? -1 : 1)); } }}>
      <div class="nbj-ff"><input ref=${findIn} placeholder="Find" value=${fnd.q} onInput=${(e) => setFnd({ ...fnd, q: e.target.value, i: 0 })} onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); goto(fnd.i + (e.shiftKey ? -1 : 1)); } }} aria-label="Find"/>
        <button class=${"nbj-tg" + (fnd.cs ? " on" : "")} title="Match case" aria-pressed=${fnd.cs} onClick=${() => setFnd({ ...fnd, cs: !fnd.cs })}>Aa</button><button class=${"nbj-tg" + (fnd.rx ? " on" : "")} title="Regular expression" aria-pressed=${fnd.rx} onClick=${() => setFnd({ ...fnd, rx: !fnd.rx })}>.*</button></div>
      <span class=${"small " + (fnd.q && !matches.length ? "nbj-bad" : "mute")}>${!fnd.q ? "" : findRe() === null ? "Invalid pattern" : matches.length ? (fnd.i + 1) + " of " + matches.length : "No results"}</span>
      <button class="ibtn sm" title="Previous (Shift+Enter)" aria-label="Previous match" disabled=${!matches.length} onClick=${() => goto(fnd.i - 1)}>${Ic("up", 14)}</button><button class="ibtn sm" title="Next (Enter)" aria-label="Next match" disabled=${!matches.length} onClick=${() => goto(fnd.i + 1)}>${Ic("down", 14)}</button>
      <div class="nbj-ff"><input placeholder="Replace with" value=${fnd.r} onInput=${(e) => setFnd({ ...fnd, r: e.target.value })} onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); if (e.metaKey || e.ctrlKey) replaceAll(); else replaceOne(); } }} aria-label="Replace with" title=${"Enter replaces this match, " + (isMacJ ? "⌘" : "Ctrl+") + "Enter all"}/></div>
      <button class="btn sm" disabled=${!matches.length} onClick=${replaceOne}>Replace</button><button class="btn sm" disabled=${!matches.length} onClick=${replaceAll}>Replace all</button>
      <span class="grow"></span><button class="ibtn sm" title="Close (Esc)" aria-label="Close find" onClick=${closeFind}>${Ic("x", 14)}</button></div>`}
    <div class=${"nbj-body" + (chat && dock ? " docked" : "")}><div class="nbj-canvas"><div class="nb-cells" ref=${cellsEl} onKeyDown=${cmdKey}>${!cells.length ? html`<div class="nbj-emptynb"><p class="mute">This notebook has no cells yet.</p><div class="nb-add"><button type="button" onClick=${() => insert(0, "code", true)}>${Ic("plus", 12)} Code</button><button type="button" onClick=${() => insert(0, "markdown")}>${Ic("plus", 12)} Text</button><button type="button" onClick=${() => insert(0, "sql", true)}>${Ic("plus", 12)} SQL</button></div></div>`
      : (() => {
          const mkCell = (c, i) => {
            const f = folds.info[c.key];
            return html`<${Cell} key=${c.key} c=${c} i=${i} last=${i === cells.length - 1} sel=${sel === c.key} edit=${mdEdit === c.key} fold=${f ? (f.on ? "c:" + f.n + ":" + f.r : "o") : ""} rs=${run[c.key] || ""} aiOpen=${aiOpen === c.key} marks=${marksOf(c.key)} lang=${lang} kOk=${kOk} sugg=${sugg} conns=${conns} fx=${fx}/>`;
          };
          const n = visList.length;
          if (n <= VIRT_MIN) return visList.map(({ c, origIdx }) => mkCell(c, origIdx));
          const s0 = Math.max(0, Math.min(win.s, n - 1)), e0 = Math.max(s0, Math.min(win.e, n - 1));
          const out = []; let spH = 0, spStart = -1;
          const flushSp = (endIdx) => {
            if (spH > 0) {
              const sk = spStart === 0 ? "sp-top" : endIdx === n ? "sp-bot" : "sp-m-" + spStart;
              out.push(html`<div key=${sk} class="nb-sp" style=${"height:" + Math.round(spH) + "px"} aria-hidden="true"></div>`);
            }
            spH = 0; spStart = -1;
          };
          for (let k = 0; k < n; k++) {
            const { c, origIdx } = visList[k];
            const keep = (k >= s0 && k <= e0) || c.key === sel || !!run[c.key] || c.key === aiOpen || c.key === pinKey;
            if (keep) { flushSp(k); out.push(mkCell(c, origIdx)); }
            else { if (spStart < 0) spStart = k; spH += heightOf(c); }
          }
          flushSp(n);
          return out;
        })()}</div>
      <${RunFollowBar} run=${run} runQueue=${runQueue} cells=${cells} followRun=${followRun} userPaused=${userPaused} runPos=${runPos}
        onFollow=${(k) => jumpTo(k, { follow: true, place: placeRun })} onPause=${() => setUserPaused(true)} onInterrupt=${interrupt}/></div>
      ${chat && html`<${NbChat} server=${server} path=${path} post=${post} nb=${chatNb} sel=${sel} run=${run} dock=${dock} setDock=${setDock} close=${() => openChat(false)}/>`}</div>
    ${ctx && html`<${CtxMenu} at=${ctx.at} items=${ctxItems(ctx.key)} close=${() => setCtx(null)}/>`}
    <div class="ebar"><span class=${saveErr ? "nbj-bad" : ""} title=${saveErr}>${saveErr ? "Auto-save failed: " + saveErr.slice(0, 80) : dirty ? "Unsaved changes" : "All changes saved"}</span><label class="nbj-auto" title="Save changes automatically"><input type="checkbox" checked=${auto} onChange=${(e) => { setAuto(e.target.checked); LS.set("auto", e.target.checked); }}/> Auto-save</label><span>${cells.length} cell${cells.length === 1 ? "" : "s"}</span><span class="grow"></span>
      ${settings.suggest.on && ai.s && ai.s !== "ok" && html`<span class=${ai.s === "err" ? "nbj-bad" : ""} title=${ai.m || "AI suggestions"}>${ai.s === "busy" ? "Suggesting…" : ai.s === "err" ? "Suggestions failed: " + ai.m.slice(0, 60) : ""}</span>`}
      <span class="hint"><kbd>Shift</kbd>+<kbd>Enter</kbd> run and next · right-click a cell for more${settings.suggest.on ? html` · <kbd>Tab</kbd> accepts a suggestion` : ""}</span></div></div>`;
}

// ---------- other files
const previewKind = (p) => { let e = (/\.([A-Za-z0-9]+)$/.exec(p) || [])[1]; e = (e || "").toLowerCase(); return e === "md" || e === "markdown" ? "md" : e === "html" || e === "htm" ? "html" : e === "csv" || e === "tsv" ? "csv" : e === "svg" ? "svg" : ""; };
function parseCsv(t, sep, max) {
  const rows = []; let r = [], f = "", q = false;
  for (let i = 0; i < t.length && rows.length <= max; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === sep) { r.push(f); f = ""; } else if (c === "\n") { r.push(f.replace(/\r$/, "")); rows.push(r); r = []; f = ""; } else f += c;
  }
  if (f || r.length) { r.push(f); rows.push(r); }
  return rows;
}
function CsvView({ text, sep }) {
  const rows = useMemo(() => parseCsv(text, sep, 501), [text, sep]);
  if (!rows.length) return html`<p class="mute" style="padding:16px">This file is empty.</p>`;
  const more = rows.length > 501, head = rows[0], body = rows.slice(1, 501);
  return html`<div class="nb-o html nbj-csv"><table><thead><tr>${head.map((c, i) => html`<th key=${i}>${c}</th>`)}</tr></thead><tbody>${body.map((r, i) => html`<tr key=${i}>${r.map((c, j) => html`<td key=${j}>${c}</td>`)}</tr>`)}</tbody></table>${more && html`<p class="mute small">Showing the first 500 rows. Edit to see the whole file.</p>`}</div>`;
}
function FileView({ server, path, post, dirtyRef, onFileMenu, settings }) {
  const [d, setD] = useState(null), [text, setText] = useState(""), [base, setBase] = useState(""), [mode, setMode] = useState(""), [frame, setFrame] = useState(""), h = useHl(), kind = previewKind(path);
  useEffect(() => { setD(null); post("jupyter/file/get", { server, path }).then((r) => { setD(r); setText(r.format === "text" ? r.content || "" : ""); setBase(r.format === "text" ? r.content || "" : ""); }).catch((e) => setD({ err: e.message })); }, [server, path]);
  const dirty = !!d && d.format === "text" && text !== base;
  const textRef = useRef(text); textRef.current = text;
  // completion without a kernel: the file's own names at once, then the UI's completer (jedi / stdlib members for .py, words otherwise)
  const fileWords = useCallback(() => new Set([...(/\.py$/i.test(path) ? KW : []), ...(textRef.current.length < 400000 ? textRef.current.match(IDENT) || [] : [])]), [path]);
  const fileComplete = useCallback((code, pos) => post("code/complete", { code, pos, path, lang: /\.py$/i.test(path) ? "python" : /\.(sh|bash|zsh)$/i.test(path) ? "sh" : "" }), [path]);
  dirtyRef.current = dirty;
  useEffect(() => () => { dirtyRef.current = false; }, []);
  const wr = (t) => post("jupyter/file/put", { server, path, type: "file", format: "text", content: t }).then(() => setBase(t));
  useEffect(() => { if (!dirty || !LS.get("auto", true)) return; const t = setTimeout(() => { wr(text).catch((e) => toast("Auto-save failed: " + e.message)); }, 1500); return () => clearTimeout(t); }, [text, dirty]);
  useEffect(() => { setMode(""); setFrame(""); }, [path]);
  const view = mode || (kind ? "preview" : "edit");
  useEffect(() => { if (kind === "html" && view === "preview" && d && d.format === "text") post("jupyter/frame", { html: text }).then((r) => setFrame("/nbframe/" + r.id)).catch(() => {}); }, [kind, view, d, base]);
  if (!d) return html`<div class="empty"><div class="shine">Opening…</div></div>`;
  if (d.err) return html`<div class="empty"><div>${Ic("alert", 24)}<div>${d.err}</div></div></div>`;
  const save = guard(async () => { await wr(text); toast("Saved " + path.split("/").pop()); });
  const more = html`<button class="ibtn sm" title="File: download, copy path, rename…" aria-label="File actions" onClick=${(e) => onFileMenu(e, path, d.format === "text" ? [["Save", "check", isMacJ ? "⌘S" : "Ctrl+S", !dirty, save], ["Revert to saved", "refresh", "", !dirty, () => setText(base)], ["Copy contents", "copy", "", !text, () => navigator.clipboard.writeText(text).then(() => toast("Copied"), () => toast("Could not copy"))], "-"] : [])}>${Ic("more", 16)}</button>`;
  const flang = langOf(h, path) || "";
  const bar = (extra) => html`<div class="nbj-pvbar">${extra}<span class="mute small grow sq-ell" title=${path}>${path}</span>${more}</div>`;
  if (d.format === "base64") return html`<div class="nb nbj">${bar("")}${/^image\//.test(d.mimetype || "") ? html`<div class="nbj-img"><img alt=${path} src=${"data:" + d.mimetype + ";base64," + d.content}/></div>` : html`<div class="empty"><div>${Ic("file", 24)}<div>${path.split("/").pop()} is a binary file (${d.mimetype || "unknown type"}). Use the file menu to download it.</div></div></div>`}</div>`;
  const seg = kind ? html`<span class="nbj-pv"><button class=${view === "preview" ? "on" : ""} onClick=${() => setMode("preview")}>${Ic("eye", 13)} Preview</button><button class=${view === "edit" ? "on" : ""} onClick=${() => setMode("edit")}>${Ic("edit", 13)} Edit</button></span>` : "";
  if (kind && view === "preview") return html`<div class="nb nbj">${bar(seg)}<div class="nbj-pvbody">${kind === "md" ? html`<div class="mdfile"><${Md} text=${text}/></div>`
      : kind === "html" ? (frame ? html`<iframe class="nbj-pvframe" sandbox="allow-scripts allow-popups" src=${frame} title=${path}></iframe>` : html`<div class="empty"><div class="shine">Rendering…</div></div>`)
      : kind === "svg" ? html`<div class="nbj-img"><img alt=${path} src=${"data:image/svg+xml;charset=utf-8," + encodeURIComponent(text)}/></div>`
      : html`<${CsvView} text=${text} sep=${/\.tsv$/i.test(path) ? "\t" : ","}/>`}</div></div>`;
  return html`<div class="nb nbj">${bar(seg)}<div class="nb-cells" style="padding:10px 14px"><${CodeBox} value=${text} lang=${flang} onChange=${setText} intel=${true} words=${fileWords} complete=${fileComplete} delay=${settings && settings.suggest.on ? settings.suggest.delay : 0}
    suggest=${(prefix, suffix) => post("jupyter/ai/suggest", { prefix, suffix, lang: flang, cells: [] }).then((r) => r.text || "")} onKey=${(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save(); } }} label="File text"/></div>
    <div class="ebar"><span class="grow">${dirty ? (LS.get("auto", true) ? "Saving soon" : "Unsaved changes") : "All changes saved"}</span><button class="btn sm" disabled=${!dirty} onClick=${() => setText(base)}>Revert</button><button class="btn sm" disabled=${!dirty} onClick=${save}>Save</button></div></div>`;
}

// ---------- remote terminal (xterm.js on one of the server's terminals). A tab attaches to a terminal by name; closing the tab leaves it running
// (like JupyterLab), the Running panel shuts it down. Re-attaching replays what the UI still buffers.
const TERM = "term:", termOf = (p) => (p.startsWith(TERM) ? p.slice(TERM.length) : "");
function RemoteTerm({ server, name, post, api, active, gone }) {
  const host = useRef(), tr = useRef(), wt = useRef(null), [msg, setMsg] = useState("Connecting…"), [dead, setDead] = useState(false), [hint, setHint] = useState(""), [sug, setSug] = useState(termSuggestOn), hintT = useRef(0);
  const note = (m) => { setHint(m); clearTimeout(hintT.current); hintT.current = setTimeout(() => setHint(""), 3000); };
  useEffect(() => { if (active && tr.current) setTimeout(() => tr.current && tr.current.focus(), 30); }, [active]);
  useEffect(() => {
    let stop = false, t, ro, unsub = null;
    (async () => {
      try {
        const [{ Terminal }, { FitAddon }] = await loadXterm();
        if (stop) return;
        t = new Terminal({ fontFamily: "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace", fontSize: 12.5, cursorBlink: true, scrollback: 5000, theme: termTheme() });
        tr.current = t;
        const fit = new FitAddon(); t.loadAddon(fit); t.open(host.current);
        let q = Promise.resolve();
        const send = (d) => { for (let i = 0; i < d.length; i += 4000) { const part = d.slice(i, i + 4000); q = q.then(() => post("jupyter/term/write", { server, name, data: part })).catch(() => {}); } };
        // copy / paste keys and the command assist (this terminal's history, AI); the server's PATH is not ours, so no command list
        const W = wireTerm(t, host.current, { send, kind: "jupyter:" + server, note, suggest: (prefix) => post("jupyter/ai/suggest", { prefix, suffix: "", lang: "bash", cells: [] }).then((x) => x.text || "") });
        wt.current = W;
        t.onData((d) => { W.onData(d); send(d); });
        const size = () => { try { if (!host.current || !host.current.offsetWidth) return; fit.fit(); post("jupyter/term/write", { server, name, rows: t.rows, cols: t.cols }).catch(() => {}); } catch (e) { /* hidden */ } };
        ro = new ResizeObserver(size); ro.observe(host.current); size();
        let after = 0, chid = 0, first = true;
        unsub = pollSub(api, { server, kind: "t", id: name }, (p) => {           // the page's shared long poll (see pollSub)
          if (stop) return after;
          if (p.error) { setDead(true); setMsg(p.error); unsub(); return after; }
          if (first) { setMsg(""); first = false; if (active) t.focus(); }
          if (chid && p.ch !== chid) after = 0;
          chid = p.ch;
          for (const ev of p.events) { after = ev.n; try { const m = JSON.parse(ev.d); if (m[0] === "stdout") t.write(m[1]); } catch (e) { /* not a terminal frame */ } }
          if (p.closed) { t.write("\r\n[terminal closed]\r\n"); setDead(true); setMsg("This terminal has ended."); unsub(); }
          return after;
        });
      } catch (e) { if (!stop) { setDead(true); setMsg(e.message); } }
    })();
    return () => { stop = true; if (unsub) unsub(); clearTimeout(hintT.current); if (ro) ro.disconnect(); if (wt.current) wt.current.dispose(); wt.current = null; if (t) t.dispose(); tr.current = null; };
  }, [server, name]);
  const tool = (label, title, f) => html`<button type="button" class="btn sm ghost" title=${title} onMouseDown=${(e) => e.preventDefault()} onClick=${f}>${label}</button>`;
  return html`<div class="nbj-termw">${msg && html`<div class=${"row nbj-termh" + (dead ? " bad" : "")}>${dead ? Ic("alert", 13) : html`<i class="spin"></i>`}<span class="small grow">${msg}</span>${dead && html`<button class="btn sm" onClick=${gone}>Close tab</button>`}</div>`}
    <div class="nbj-termbar"><span class="small mute grow">${hint || "↑↓ history · Ctrl+Space browse · → accepts grey text · # describe a command"}</span>
      ${tool("History", "Browse command history (↑↓ or Ctrl+Space)", () => wt.current && wt.current.history())}
      ${tool("Copy", "Copy the selection (" + (isMacJ ? "⌘C" : "Ctrl+Shift+C") + ")", () => { if (wt.current && !wt.current.copy()) note("Select text first"); else note("Copied"); })}
      ${tool("Paste", "Paste from the clipboard (" + (isMacJ ? "⌘V" : "Ctrl+V") + ")", () => wt.current && wt.current.paste())}
      ${tool("Clear", "Clear the screen" + (isMacJ ? " (⌘K)" : ""), () => { if (tr.current) { tr.current.clear(); tr.current.focus(); } })}
      <button type="button" class=${"btn sm ghost" + (sug ? " on" : "")} aria-pressed=${sug} title="AI suggestions as grey text after a pause" onMouseDown=${(e) => e.preventDefault()} onClick=${() => { setTermSuggest(!sug); setSug(!sug); }}>Suggest ${sug ? "on" : "off"}</button></div>
    <div class="nbj-term" ref=${host}></div></div>`;
}

// ---------- Running panel: kernels and terminals on the server (JupyterLab's "Running Terminals and Kernels")
function Running({ server, post, tabs, cur, open, closeTab, newTerm, onTermGone }) {
  const [d, setD] = useState(null), [err, setErr] = useState(""), [busy, setBusy] = useState({}), [specs, setSpecs] = useState({}), [fold, setFold] = useState(() => LS.get("runfold", {}));
  const load = useCallback(() => post("jupyter/running", { server }).then((r) => { setD(r); setErr(""); }).catch((e) => setErr(e.message)), [server]);
  useEffect(() => { load(); post("jupyter/kernelspecs", { server }).then((r) => setSpecs(Object.fromEntries(r.kernelspecs.map((x) => [x.name, x.display])))).catch(() => {});
    const vis = () => document.visibilityState === "visible" && load(), t = setInterval(vis, 5000);
    document.addEventListener("visibilitychange", vis); return () => { clearInterval(t); document.removeEventListener("visibilitychange", vis); }; }, [server]);
  useEffect(() => { LS.set("runfold", fold); }, [fold]);
  const act = (key, f) => guard(async () => { setBusy((b) => ({ ...b, [key]: 1 })); try { await f(); } finally { setBusy((b) => { const n = { ...b }; delete n[key]; return n; }); load(); } })();
  const tell = (kid, op) => dispatchEvent(new CustomEvent("nbj-kernel", { detail: { server, kid, op } }));
  const shut = (k) => act(k.id, async () => {
    const used = k.sessions.filter((s) => tabs.includes(s.path)).map((s) => s.path.split("/").pop());
    if (used.length && !(await confirmBox({ title: "Shut down this kernel?", text: used.join(", ") + " use" + (used.length === 1 ? "s" : "") + " it: its variables are lost. Reconnect in the notebook starts a new kernel.", ok: "Shut down", danger: true }))) return;
    await post("jupyter/kernel/shutdown", { server, kid: k.id }); tell(k.id, "shutdown");
  });
  const restart = (k) => act(k.id, async () => { if (!(await confirmBox({ title: "Restart this kernel?", text: "All its variables are lost.", ok: "Restart" }))) return; await post("jupyter/kernel/op", { server, kid: k.id, op: "restart" }); toast("Kernel restarting"); });
  const interrupt = (k) => act(k.id, () => post("jupyter/kernel/op", { server, kid: k.id, op: "interrupt" }));
  const killTerm = (t) => act("t" + t.name, async () => { await post("jupyter/term/close", { server, name: t.name }); onTermGone(t.name); });
  const allK = () => act("allk", async () => {
    if (!(await confirmBox({ title: "Shut down all " + d.kernels.length + " kernels?", text: "Every notebook on this server loses its variables.", ok: "Shut down all", danger: true }))) return;
    for (const k of d.kernels) { await post("jupyter/kernel/shutdown", { server, kid: k.id }).catch((e) => toast(e.message)); tell(k.id, "shutdown"); }
  });
  const allT = () => act("allt", async () => {
    if (!(await confirmBox({ title: "Shut down all " + d.terminals.length + " terminals?", text: "Programs running in them are stopped.", ok: "Shut down all", danger: true }))) return;
    for (const t of d.terminals) { await post("jupyter/term/close", { server, name: t.name }).catch((e) => toast(e.message)); onTermGone(t.name); }
  });
  const sec = (id, title, n, extra) => html`<div class="nbj-rsec"><button class="nbj-rsh" aria-expanded=${!fold[id]} onClick=${() => setFold((f) => ({ ...f, [id]: !f[id] }))}><span class=${"nbj-chev" + (fold[id] ? "" : " o")}>${Ic("right", 12)}</span><b>${title}</b><span class="nbj-ct">${n}</span></button><span class="grow"></span>${extra}</div>`;
  const spin = (k) => (busy[k] ? html`<i class="spin"></i>` : null);
  const kdot = (st) => "nbj-dot " + (st === "busy" ? "busy" : st === "idle" ? "ok" : st === "dead" ? "bad" : "off");
  const ks = (d && d.kernels) || [], ts = d && d.terminals, paths = tabs.filter((p) => !termOf(p));
  return html`<div class="nbj-list nbj-procs">
    ${err && html`<div class="sq-test bad small">${Ic("alert", 13)} <span>${err}</span></div>`}
    ${!d && !err && html`<p class="mute small" style="padding:6px 8px"><i class="spin"></i> Loading…</p>`}
    ${paths.length > 0 && html`${sec("tabs", "Open tabs", paths.length)}${!fold.tabs && paths.map((p) => html`<div key=${p} class=${"nbj-f nbj-ri" + (p === cur ? " on" : "")} role="button" tabindex="0" title=${p} onClick=${() => open(p)} onKeyDown=${(e) => e.key === "Enter" && open(p)}>
      <span class=${"nbj-fi " + (p.endsWith(".ipynb") ? "notebook" : "file")}>${Ic(p.endsWith(".ipynb") ? "book" : "file", 14)}</span><span class="nbj-fn"><span class="sq-ell">${p.split("/").pop()}</span></span>
      <span class="nbj-fa"><button class="ibtn sm" title="Close tab" aria-label="Close tab" onClick=${(e) => { e.stopPropagation(); closeTab(p); }}>${Ic("x", 12)}</button></span></div>`)}`}
    ${d && html`${sec("k", "Kernels", ks.length, ks.length > 1 && html`<button class="btn sm ghost bad" disabled=${!!busy.allk} onClick=${allK}>${spin("allk")} Shut down all</button>`)}
      ${!fold.k && (ks.length ? ks.map((k) => html`<div key=${k.id} class="nbj-ri nbj-kr">
        <div class="row" style="gap:8px"><span class=${kdot(k.state)} title=${k.state || "unknown"}></span><span class="nbj-fn"><span class="sq-ell"><b>${specs[k.name] || k.name || "Kernel"}</b></span><small>${k.state || "unknown"}${k.activity ? " · " + ago(k.activity) : ""}${k.connections ? " · " + k.connections + " connected" : ""}</small></span>${spin(k.id)}</div>
        ${k.sessions.length ? k.sessions.map((s) => html`<button key=${s.id} class="nbj-ks" title=${"Open " + s.path} onClick=${() => s.path && open(s.path)}>${Ic(s.path.endsWith(".ipynb") ? "book" : "file", 12)}<span class="sq-ell">${s.path || s.name || "(no file)"}</span></button>`) : html`<span class="mute small nbj-ks0">No notebook attached</span>`}
        <div class="nbj-kact"><button class="btn sm ghost" disabled=${!!busy[k.id]} title="Interrupt what runs" onClick=${() => interrupt(k)}>${Ic("stop", 12)} Interrupt</button><button class="btn sm ghost" disabled=${!!busy[k.id]} title="Restart: clears all variables" onClick=${() => restart(k)}>${Ic("refresh", 12)} Restart</button><button class="btn sm ghost bad" disabled=${!!busy[k.id]} onClick=${() => shut(k)}>${Ic("x", 12)} Shut down</button></div></div>`)
        : html`<p class="mute small nbj-r0">No kernel is running. Opening a notebook starts one.</p>`)}
      ${sec("t", "Terminals", ts ? ts.length : 0, html`${ts && ts.length > 1 && html`<button class="btn sm ghost bad" disabled=${!!busy.allt} onClick=${allT}>${spin("allt")} Shut down all</button>`}${ts && html`<button class="ibtn sm" title="New terminal" aria-label="New terminal" onClick=${newTerm}>${Ic("plus", 14)}</button>`}`)}
      ${!fold.t && (ts === null ? html`<p class="mute small nbj-r0">Terminals are turned off on this server.</p>` : ts.length ? ts.map((t) => html`<div key=${t.name} class=${"nbj-f nbj-ri" + (cur === TERM + t.name ? " on" : "")} role="button" tabindex="0" title="Open terminal" onClick=${() => open(TERM + t.name)} onKeyDown=${(e) => e.key === "Enter" && open(TERM + t.name)}>
        <span class="nbj-fi">${Ic("terminal", 14)}</span><span class="nbj-fn"><span class="sq-ell">Terminal ${t.name}</span><small>${tabs.includes(TERM + t.name) ? "open" : "running"}${t.activity ? " · " + ago(t.activity) : ""}</small></span>${spin("t" + t.name)}
        <span class="nbj-fa"><button class="ibtn sm bad" title="Shut down" aria-label="Shut down terminal" disabled=${!!busy["t" + t.name]} onClick=${(e) => { e.stopPropagation(); killTerm(t); }}>${Ic("x", 12)}</button></span></div>`)
        : html`<p class="mute small nbj-r0">No terminal. <button class="linkbtn" onClick=${newTerm}>Open one</button></p>`)}`}</div>`;
}

// ---------- editor panes: the open tabs in 1-4 panes side by side (row) or stacked (col). A tab lives in one pane; dragging it onto a tab bar moves it
// there, onto the edge of a pane splits it. Tab contents never move in the DOM (an iframe would reload, a notebook would re-open): they are all children
// of one grid and only their grid area changes.
const TABT = "application/x-nbj-tab", FILET = "application/x-nbj-file";
const loadLay = (sid) => { const l = LS.get("lay_" + sid, null); return normLay(l && Array.isArray(l.panes) ? l : { panes: [{ tabs: LS.get("tabs_" + sid, []), cur: LS.get("cur_" + sid, "") }] }); };

// ---------- Table of contents panel: live scroll-spy, quick filter, section status (running / waiting / error), fold controls
function TableOfContents({ path, heads, st, spyId, api }) {
  const [q, setQ] = useState(""), listRef = useRef(null), hovering = useRef(false);
  useEffect(() => { setQ(""); }, [path]);
  const rmap = (st && st.run) || {}, rk = Object.keys(rmap), running = rk.filter((k) => rmap[k] === "run"), nWait = rk.length - running.length;
  const activeRunKey = running[0] || rk[0] || "";
  const has = (h, k) => h.keys && h.keys.includes(k);
  const deep = new Set(running.map((k) => { let d = -1; heads.forEach((h, i) => { if (has(h, k)) d = i; }); return d; }));
  let runSec = "";
  if (activeRunKey) heads.forEach((h) => { if (has(h, activeRunKey)) runSec = h.text; });
  let activeId = spyId && heads.some((h) => h.id === spyId) ? spyId : "";
  if (!activeId && st && st.sel) { heads.forEach((h) => { if (has(h, st.sel)) activeId = h.id; }); }
  const needle = q.trim().toLowerCase();
  const minLv = heads.length ? Math.min(...heads.map((h) => h.level)) : 1;
  const shown = [];
  if (needle) {
    heads.forEach((h, i) => { if (h.text.toLowerCase().includes(needle)) shown.push([h, i]); });
  } else {
    let cut = 0;
    heads.forEach((h, i) => { if (cut && h.level > cut) return; cut = h.fold === "c" ? h.level : 0; shown.push([h, i]); });
  }
  useEffect(() => {
    if (!activeId || hovering.current || !listRef.current) return;
    const el = listRef.current.querySelector(".nbj-toci.here");
    if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeId]);
  const followOn = !st || st.followRun !== false;
  const jump = (h) => api && api.jumpTo(h.key, { hIdx: h.hIdx, heading: true, spyId: h.id, place: placeTop });
  return html`<div class="nbj-tocw">
    ${rk.length > 0 && html`<div class="nbj-toc-card">
      <button type="button" class="nbj-toc-cardmain" title="Jump to the running cell and follow" onClick=${() => api && api.jumpTo(activeRunKey, { follow: true, place: placeRun })}>
        <i class=${"nbj-kdot " + (running.length ? "run" : "wait")} aria-hidden="true"></i>
        <span class="nbj-toc-cardtxt"><b class="sq-ell">${running.length ? "Running" : "Waiting to run"}${nWait && running.length ? " · +" + nWait + " queued" : nWait > 1 ? " · " + nWait + " cells" : ""}</b>
          ${runSec && html`<small class="sq-ell">${runSec}</small>`}</span>
        ${Ic("right", 12)}
      </button>
      <div class="nbj-toc-cardact">
        <button type="button" class=${"nbj-toc-pill" + (followOn ? " on" : "")} aria-pressed=${followOn} title="Automatically scroll to follow running cells" onClick=${() => api && api.setFollowRun(!followOn)}>${Ic("eye", 12)} Follow ${followOn ? "on" : "off"}</button>
        <button type="button" class="nbj-toc-pill bad" title="Interrupt kernel" onClick=${() => api && api.interrupt()}>${Ic("stop", 10)} Stop</button>
      </div>
    </div>`}
    ${heads.length >= 5 && html`<div class="nbj-toc-filter">${Ic("search", 13)}
      <input placeholder="Filter headings…" value=${q} aria-label="Filter table of contents"
        onInput=${(e) => setQ(e.target.value)}
        onKeyDown=${(e) => { if (e.key === "Escape" && q) { e.stopPropagation(); setQ(""); } else if (e.key === "Enter" && shown.length) { e.preventDefault(); jump(shown[0][0]); } }}/>
      ${q && html`<button type="button" class="ibtn sm" aria-label="Clear filter" onClick=${() => setQ("")}>${Ic("x", 12)}</button>`}</div>`}
    <nav ref=${listRef} class="nbj-list nbj-toc" aria-label="Headings"
      onPointerEnter=${() => { hovering.current = true; }} onPointerLeave=${() => { hovering.current = false; }}>
      ${shown.length ? shown.map(([h, i]) => {
        const r = h.keys && h.keys.some((k) => rmap[k] === "run");
        const w = !r && h.keys && h.keys.some((k) => rmap[k] === "wait");
        const depth = Math.max(0, h.level - minLv);
        const isHere = h.id === activeId;
        return html`<div key=${h.id || i} class=${"nbj-toci" + (isHere ? " here" : "") + (h.fold === "c" ? " folded" : "")} style=${{ paddingLeft: 6 + depth * 13 + "px", "--d": depth }}>
          ${h.fold && !needle ? html`<button type="button" class=${"nbj-tfold" + (h.fold === "o" ? " o" : "")} title=${h.fold === "c" ? "Expand section" : "Collapse section"} aria-label=${h.fold === "c" ? "Expand section" : "Collapse section"} aria-expanded=${h.fold === "o"} onClick=${(e) => { e.stopPropagation(); api && api.toggleFold(h.key); }}>${Ic("right", 11)}</button>` : html`<span class="nbj-tfold none"></span>`}
          <button type="button" class="nbj-th2" title=${h.text} onClick=${() => jump(h)}><span class=${"sq-ell l" + Math.min(h.level, 3)}>${h.text}</span></button>
          ${h.fold === "c" && h.nCells > 0 && !needle && html`<span class="nbj-tcnt" title=${h.nCells + " hidden cell" + (h.nCells === 1 ? "" : "s")}>+${h.nCells}</span>`}
          ${r ? html`<i class=${"nbj-tst " + (deep.has(i) ? "run" : "sub")} title="A cell in this section is running"></i>` : w ? html`<i class="nbj-tst wait" title="Cells in this section wait to run"></i>` : h.bad ? html`<i class="nbj-tst bad" title="A cell in this section failed"></i>` : ""}
        </div>`;
      })
      : needle ? html`<p class="mute small nbj-toc-empty">No heading matches “${q}”.</p>`
      : html`<div class="nbj-toc-empty">${Ic("list", 18)}<div>No headings yet</div><p class="mute small">Start a text cell with <code>#</code> or <code>##</code> and sections appear here automatically.</p></div>`}
    </nav>
  </div>`;
}

// one tab's content (a notebook, a file, a terminal), memoized on shallow props
const shallow = (a, b) => { for (const k in a) if (a[k] !== b[k]) return false; for (const k in b) if (!(k in a)) return false; return true; };
const TabBody = memo(function TabBody({ p, active, sid, post, api, conns, settings, models, dirtyRef, hooks }) {
  return termOf(p) ? html`<${RemoteTerm} server=${sid} name=${termOf(p)} post=${post} api=${api} active=${active} gone=${() => hooks.gone(p)}/>`
    : p.endsWith(".ipynb") ? html`<${Notebook} server=${sid} path=${p} post=${post} api=${api} conns=${conns} settings=${settings} models=${models} dirtyRef=${dirtyRef} onExpose=${hooks.expose} onOutline=${hooks.onOutline} onFileMenu=${hooks.fileMenu} onRunState=${hooks.onRunState} onSpy=${hooks.onSpy} isTocOpen=${hooks.isTocOpen} regApi=${hooks.regApi}/>`
    : html`<${FileView} server=${sid} path=${p} post=${post} dirtyRef=${dirtyRef} onFileMenu=${hooks.fileMenu} settings=${settings}/>`;
}, shallow);

// ---------- workspace: file panel + tabs
function Workspace({ server, servers, conns, settings, models, post, api, go, use, setSettings, onManage, onLive }) {
  const sid = server.id;
  const [dir, setDir] = useState(LS.get("dir_" + sid, "")), [kids, setKids] = useState({}), [exp, setExp] = useState(() => LS.get("exp_" + sid, [])), [err, setErr] = useState(""), [loading, setLoading] = useState({});
  const [lay, setLay] = useState(() => loadLay(sid)), [panel, setPanel] = useState(() => LS.get("panel", "files")), [outline, setOutline] = useState({}), [nbst, setNbst] = useState({}), [spy, setSpy] = useState({}), apis = useRef({});
  const L = (f) => setLay((l) => normLay(f(l) || l));
  const tabs = lay.panes.flatMap((p) => p.tabs), cur = lay.panes[lay.act].cur;
  const [dnd, setDnd] = useState(null), [tdrop, setTdrop] = useState(null), [zone, setZone] = useState(null), panesEl = useRef(), seen = useRef(new Map());
  const [absRoot, setAbsRoot] = useState(server.abs_root || "");
  const [q, setQ] = useState(""), [newMenu, setNewMenu] = useState(false), dirties = useRef({}), fileIn = useRef();
  const [drop, setDrop] = useState(null), [upl, setUpl] = useState(null), uplStop = useRef(false), dragSrc = useRef("");
  const loadDir = (d) => { setLoading((l) => ({ ...l, [d]: 1 })); return post("jupyter/ls", { server: sid, path: d }).then((r) => { setKids((k) => ({ ...k, [r.path || ""]: r.items })); setErr(""); if (!d && server.kind === "local" && !server.running && onLive) onLive(); }).catch((e) => { setErr(e.message); setKids((k) => ({ ...k, [d]: k[d] || [] })); }).finally(() => setLoading((l) => { const n = { ...l }; delete n[d]; return n; })); };
  const refresh = () => { const ds = new Set(["", ...exp]); ds.forEach((d) => loadDir(d)); };
  useEffect(() => { setKids({}); setErr(""); setDir(LS.get("dir_" + sid, "")); const e = LS.get("exp_" + sid, []); setExp(e); ["", ...e].forEach((d) => loadDir(d)); setLay(loadLay(sid)); setAbsRoot(server.abs_root || "");
    post("jupyter/running", { server: sid }).then((r) => { const live = new Set((r.terminals || []).map((t) => TERM + t.name)); L((l) => filterLay(l, (p) => !termOf(p) || live.has(p))); }).catch(() => {});   // terminal tabs whose terminal ended while away
  }, [sid]);
  useEffect(() => { LS.set("lay_" + sid, lay); }, [lay, sid]);
  useEffect(() => { LS.set("exp_" + sid, exp); LS.set("dir_" + sid, dir); }, [exp, dir, sid]);
  useEffect(() => { LS.set("panel", panel); if (panel === "outline") requestAnimationFrame(() => apis.current[cur] && apis.current[cur].syncSpy && apis.current[cur].syncSpy()); }, [panel, cur]);
  const up = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const toggle = (x) => { setDir(x.path); if (exp.includes(x.path)) setExp(exp.filter((e) => e !== x.path)); else { setExp([...exp, x.path]); if (!kids[x.path]) loadDir(x.path); } };
  const open = (p, pane) => { L((l) => openLay(l, p, pane)); if (!termOf(p)) setDir(up(p)); };
  // a terminal; CWD (a folder of the server) starts it there. Used as a click handler too (then CWD is the event)
  const newTerm = guard(async (cwd, pane) => { const at = typeof cwd === "string" ? cwd : ""; const r = await post("jupyter/term/new", { server: sid, cwd: at }); open(TERM + r.name, pane); if (at) toast("Terminal " + r.name + " in " + at); });
  const dropTab = (p) => L((l) => filterLay(l, (x) => x !== p));
  const closeTab = async (p) => {
    if (dirties.current[p] && dirties.current[p].current && !(await confirmBox({ title: "Close without saving?", text: p.split("/").pop() + " has unsaved changes.", ok: "Close", danger: true }))) return;
    delete dirties.current[p]; dropTab(p);
    if (termOf(p)) toast("Terminal " + termOf(p) + " keeps running: shut it down in Running");
  };
  const dref = (p) => (dirties.current[p] ||= { current: false });
  const reveal = (d) => { if (d && !exp.includes(d)) setExp((e) => [...e, d]); };
  const mk = guard(async (type, at) => {
    const d = at == null ? dir : at;
    const v = await ask({ title: (type === "notebook" ? "New notebook" : type === "file" ? "New file" : "New folder") + (d ? " in " + d : ""), submit: "Create", fields: [{ name: "name", label: "Name", type: "text", value: type === "notebook" ? "Untitled.ipynb" : type === "file" ? "untitled.txt" : "new-folder" }] });
    if (!v || !v.name.trim()) return;
    const r = await post("jupyter/file/new", { server: sid, dir: d, type, name: v.name.trim() }); reveal(d); await loadDir(d); if (type !== "directory") open(r.path);
  });
  const rename = guard(async (it) => {
    const v = await ask({ title: "Rename", submit: "Rename", fields: [{ name: "name", label: "New name", type: "text", value: it.name }] });
    if (!v || !v.name.trim() || v.name === it.name) return;
    const to = (up(it.path) ? up(it.path) + "/" : "") + v.name.trim(); await post("jupyter/file/rename", { server: sid, path: it.path, to });
    moved(it.path, to); loadDir(up(it.path));
  });
  const del = guard(async (it) => {
    if (!(await confirmBox({ title: "Delete " + it.name + "?", text: "It is removed from the Jupyter server.", ok: "Delete", danger: true }))) return;
    await post("jupyter/file/delete", { server: sid, path: it.path }); L((l) => filterLay(l, (x) => x !== it.path && !x.startsWith(it.path + "/"))); loadDir(up(it.path));
  });
  // tabs (and the clipboard) follow a file or folder that was renamed / moved from A to B
  const moved = (a, b) => { const m = (x) => (x === a ? b : x.startsWith(a + "/") ? b + x.slice(a.length) : x); L((l) => mapLay(l, m)); if (nbClip && nbClip.sid === sid) nbClip = { ...nbClip, path: m(nbClip.path) }; };
  // ---- right-click menu of a file, a folder, an open tab or the empty list (paths are the server's; "" = its top folder)
  const [fctx, setFctx] = useState(null), [, setClipV] = useState(0);
  const openF = (e, it, extra) => { e.preventDefault(); e.stopPropagation(); setFctx({ at: menuAt(e), it, extra }); };
  const fileMenu = useCallback((e, p, extra) => openF(e, { path: p, name: p.split("/").pop(), type: p.endsWith(".ipynb") ? "notebook" : "file", tab: true }, extra), []);
  const copyText = async (t) => { try { await navigator.clipboard.writeText(t); toast("Copied " + t); } catch (e) { toast("Could not copy: " + t); } };
  const fClip = (it, cut) => { nbClip = { sid, path: it.path, name: it.name, type: it.type, cut }; setClipV((v) => v + 1); toast((cut ? "Cut " : "Copied ") + it.name + ": right-click a folder and Paste"); };
  const fPaste = guard(async (to) => {
    const c = nbClip; if (!c) return;
    if (c.sid !== sid) return toast("Paste works inside one server: download the file and upload it here");
    if (c.cut) {
      if (up(c.path) === to) { nbClip = null; setClipV((v) => v + 1); return; }
      if (c.type === "directory" && (to === c.path || to.startsWith(c.path + "/"))) return toast("Cannot move a folder into itself");
      const dest = (to ? to + "/" : "") + c.name;
      if ((kids[to] || []).some((x) => x.name === c.name)) return toast(c.name + " already exists in " + (to || "the top folder"));
      await post("jupyter/file/rename", { server: sid, path: c.path, to: dest }); moved(c.path, dest); nbClip = null; setClipV((v) => v + 1);
      reveal(to); loadDir(up(c.path)); loadDir(to); toast("Moved to " + dest); return;
    }
    const r = await post("jupyter/file/copy", { server: sid, path: c.path, to }); reveal(to); loadDir(to); toast("Pasted " + (r.path || c.name));
  });
  const fDup = guard(async (it) => { const r = await post("jupyter/file/copy", { server: sid, path: it.path, to: up(it.path) }); loadDir(up(it.path)); toast("Made " + (r.path || "a copy")); });
  const fDownload = guard(async (it) => {
    const dirty = dirties.current[it.path] && dirties.current[it.path].current; if (dirty) toast("Downloading the saved version (save first to include your changes)");
    const r = await post("jupyter/file/get", { server: sid, path: it.path });
    let blob;
    if (r.format === "base64") { const bin = atob(String(r.content || "").replace(/\s+/g, "")), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); blob = new Blob([u], { type: r.mimetype || "application/octet-stream" }); }
    else blob = new Blob([r.format === "json" || typeof r.content !== "string" ? JSON.stringify(r.content, null, 1) + "\n" : r.content], { type: r.mimetype || (it.type === "notebook" ? "application/x-ipynb+json" : "text/plain") });
    saveBlob(blob, it.name);
  });
  const uploadTo = (d) => { setDir(d); fileIn.current && fileIn.current.click(); };
  // the absolute path on the server's machine: a local server knows its folder, others are asked (a live kernel tells its working folder)
  const absOf = (r, p) => { const win = /^[A-Za-z]:\\/.test(r) || (r.includes("\\") && !r.includes("/")), sep = win ? "\\" : "/"; return p ? r.replace(/[\\/]+$/, "") + sep + p.split("/").join(sep) : r; };
  const copyAbs = guard(async (p) => {
    let r = absRoot;
    if (!r) { r = (await post("jupyter/root", { server: sid })).root || ""; if (r) setAbsRoot(r); }
    if (!r) return toast("The server's folder is not known yet: open a notebook on it (its kernel tells the folder), then copy again");
    copyText(absOf(r, p));
  });
  const paneItems = (p) => {
    const i = lay.panes.findIndex((x) => x.tabs.includes(p)), pn = lay.panes[i]; if (!pn) return [];
    const solo = pn.tabs.length < 2, n = lay.panes.length;
    return [["Split right", "splitr", "", solo || !canSplit(lay, "right"), () => L((l) => splitLay(l, p, i, "right"))], ["Split down", "splitd", "", solo || !canSplit(lay, "bottom"), () => L((l) => splitLay(l, p, i, "bottom"))],
      n > 1 && ["Move to the next pane", "right", "", false, () => L((l) => moveLay(l, p, (i + 1) % n))], n > 1 && ["Join all panes", "layers", "", false, () => L(joinLay)],
      ["Close other tabs", "x", "", solo, async () => { for (const x of pn.tabs) if (x !== p) await closeTab(x); }]];
  };
  const fItems = (it, tab, extra) => {
    const c = nbClip, mod = /Mac/.test(navigator.platform) ? "⌘" : "Ctrl+";
    if (!it) return [["New notebook", "book", "", false, () => mk("notebook", "")], ["New file", "file", "", false, () => mk("file", "")], ["New folder", "folder", "", false, () => mk("directory", "")], ["Upload files…", "upload", "", !!upl, () => uploadTo("")], "-",
      [c ? (c.cut ? "Paste (move " : "Paste (") + c.name + ")" : "Paste", "clip", mod + "V", !c, () => fPaste("")], "-", ["Open terminal in " + (dir ? dir.split("/").pop() : "the top folder"), "terminal", "", false, () => newTerm(dir)], ["Copy absolute path of " + (dir ? dir.split("/").pop() : "the top folder"), "link", "", false, () => copyAbs(dir)], "-", ["Refresh", "refresh", "", false, refresh]];
    if (it.type === "terminal") return [...paneItems(it.path), "-", ["Close tab", "x", "", false, () => closeTab(it.path)]];
    const isDir = it.type === "directory", here = isDir ? it.path : up(it.path);
    return [...(extra || []),
      ...(tab ? paneItems(it.path) : []),
      tab ? ["Close tab", "x", "", false, () => closeTab(it.path)] : isDir ? [exp.includes(it.path) ? "Collapse" : "Expand", "folder", "", false, () => toggle(it)] : ["Open", it.type === "notebook" ? "book" : "file", "", false, () => open(it.path)],
      "-",
      isDir && ["New notebook here", "book", "", false, () => mk("notebook", it.path)], isDir && ["New file here", "file", "", false, () => mk("file", it.path)], isDir && ["New folder here", "folder", "", false, () => mk("directory", it.path)], isDir && ["Upload files here…", "upload", "", !!upl, () => uploadTo(it.path)],
      "-",
      ["Cut", "shrink", mod + "X", false, () => fClip(it, true)], ["Copy", "copy", mod + "C", isDir, () => fClip(it, false)], [(c ? (c.cut ? "Paste (move " : "Paste (") + c.name + ")" : "Paste") + (isDir ? " into " + it.name : " here"), "clip", mod + "V", !c, () => fPaste(here)], ["Duplicate", "layers", mod + "D", isDir, () => fDup(it)],
      "-",
      ["Rename…", "edit", "F2", false, () => rename(it)],
      "-",
      ["Copy relative path", "link", "", false, () => copyText(it.path)], ["Copy absolute path", "link", "", false, () => copyAbs(it.path)], ["Copy name", "copy", "", false, () => copyText(it.name)],
      [isDir ? "Open terminal here" : "Open terminal in its folder", "terminal", "", false, () => newTerm(here)],
      ["Download", "download", "", isDir, () => fDownload(it)],
      it.type === "notebook" && ["Use as a Works node…", "flow", "", false, () => expose(it.path)],
      "-",
      ["Delete", "trash", "Del", false, () => del(it), true]];
  };
  const rowKey = (x) => (e) => {
    const m = /Mac/.test(navigator.platform) ? e.metaKey : e.ctrlKey, k = e.key.toLowerCase(), go = (f) => { e.preventDefault(); e.stopPropagation(); f(); };
    if (e.key === "F2") return go(() => rename(x));
    if (e.key === "Delete" || (m && e.key === "Backspace")) return go(() => del(x));
    if (m && k === "c" && x.type !== "directory") return go(() => fClip(x, false));
    if (m && k === "x") return go(() => fClip(x, true));
    if (m && k === "v" && nbClip) return go(() => fPaste(x.type === "directory" ? x.path : up(x.path)));
    if (m && k === "d" && x.type !== "directory") return go(() => fDup(x));
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) return go(() => setFctx({ at: menuAt(null, e.currentTarget), it: x }));
  };
  const CHUNK = 6 * 1024 * 1024, b64 = async (blob) => { const b = new Uint8Array(await blob.arrayBuffer()); let x = ""; for (let i = 0; i < b.length; i += 32768) x += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return btoa(x); };
  // items = [{rel: "a/b.txt", file}] plus folders to create (dropped folders); into folder TO
  const upload = guard(async (items, to = dir, dirs = []) => {
    if (!items.length && !dirs.length) return;
    const big = items.find((x) => x.file.size > 2e9); if (big) return toast(big.rel + " is over 2 GB");
    const there = new Set((kids[to] || []).map((x) => x.name)), clash = [...new Set([...items.map((x) => x.rel), ...dirs].map((r) => r.split("/")[0]))].filter((n) => there.has(n));
    if (clash.length && !(await confirmBox({ title: "Replace " + (clash.length === 1 ? clash[0] : clash.length + " items") + "?", text: (clash.length === 1 ? "It already exists" : clash.slice(0, 6).join(", ") + (clash.length > 6 ? " …" : "") + " already exist") + " in " + (to || "the top folder") + ". Files with the same name are overwritten; folders are merged.", ok: "Replace", danger: true }))) return;
    const at = (r) => (to ? to + "/" : "") + r, total = items.reduce((n, x) => n + x.file.size, 0);
    uplStop.current = false; let sent = 0, done = 0;
    setUpl({ n: 0, of: items.length, name: "", pct: 0 });
    try {
      for (const d of [...new Set(dirs)].sort((x, y) => x.split("/").length - y.split("/").length)) await post("jupyter/file/put", { server: sid, path: at(d), type: "directory" });
      for (const { rel, file } of items) {
        if (uplStop.current) break;
        setUpl({ n: done, of: items.length, name: rel, pct: total ? sent / total : 0 });
        if (file.size <= CHUNK) { await post("jupyter/file/put", { server: sid, path: at(rel), type: "file", format: "base64", content: await b64(file) }); sent += file.size; }
        else {                                                           // Jupyter appends numbered base64 parts (1, 2, ..., -1 = last)
          let r;
          for (let i = 0, n = 1; i < file.size; i += CHUNK, n++) {
            if (uplStop.current) throw new Error("Upload stopped: " + rel + " is incomplete");
            const last = i + CHUNK >= file.size;
            r = await post("jupyter/file/put", { server: sid, path: at(rel), type: "file", format: "base64", chunk: last ? -1 : n, content: await b64(file.slice(i, i + CHUNK)) });
            sent += Math.min(CHUNK, file.size - i); setUpl({ n: done, of: items.length, name: rel, pct: total ? sent / total : 1 });
          }
          if (r && r.size != null && r.size !== file.size) throw new Error("The server does not take files in parts: " + rel + " arrived broken (" + fmtSize(r.size) + " of " + fmtSize(file.size) + "). Upload files up to " + fmtSize(CHUNK) + " here.");
        }
        done++;
      }
      toast(uplStop.current ? "Upload stopped after " + done + " of " + items.length : done === 1 ? "Uploaded " + items[0].rel.split("/").pop() : "Uploaded " + done + " files" + (dirs.length ? " in " + new Set(dirs.map((d) => d.split("/")[0])).size + " folder(s)" : ""));
    } finally { setUpl(null); reveal(to); loadDir(to); dirs.filter((d) => !d.includes("/")).forEach((d) => kids[at(d)] && loadDir(at(d))); }
  });
  // what was dropped -> files + folders (folders are walked with the File System entries API; must be read inside the drop event)
  const collect = async (dt) => {
    const ents = [...(dt.items || [])].map((it) => (it.kind === "file" && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
    if (!ents.some((e) => e && e.isDirectory)) return { items: [...dt.files].map((f) => ({ rel: f.name, file: f })), dirs: [] };
    const items = [], dirs = [];
    const all = (rd) => new Promise((res, rej) => { const out = []; const more = () => rd.readEntries((b) => { if (!b.length) return res(out); out.push(...b); more(); }, rej); more(); });
    const walk = async (e, base) => {
      if (!e) return;
      if (e.isFile) { items.push({ rel: base + e.name, file: await new Promise((res, rej) => e.file(res, rej)) }); return; }
      if (/^(\.git|node_modules|__pycache__|\.DS_Store)$/.test(e.name)) return;
      dirs.push(base + e.name); for (const c of await all(e.createReader())) await walk(c, base + e.name + "/");
    };
    for (const e of ents) await walk(e, "");
    return { items: items.filter((x) => x.file.name !== ".DS_Store"), dirs };
  };
  const NBJ = "application/x-nbj-path";
  const dropDir = (e) => { const r = e.target.closest && e.target.closest("[data-drop]"); return r ? r.getAttribute("data-drop") : dir; };
  const canMove = (src, to) => src && up(src) !== to && to !== src && !to.startsWith(src + "/");
  const onDragOver = (e) => {
    const types = [...(e.dataTransfer.types || [])], files = types.includes("Files"), mine = types.includes(NBJ);
    if (!files && !mine) return;
    const to = dropDir(e);
    if (mine && !canMove(dragSrc.current, to)) { e.dataTransfer.dropEffect = "none"; setDrop(null); e.preventDefault(); return; }
    e.preventDefault(); e.dataTransfer.dropEffect = mine ? "move" : "copy";
    if (!drop || drop.to !== to || drop.move !== mine) setDrop({ to, move: mine });
  };
  const onDrop = guard(async (e) => {
    e.preventDefault(); const to = dropDir(e), src = e.dataTransfer.getData(NBJ); setDrop(null);
    if (src) { dragSrc.current = ""; if (!canMove(src, to)) return; const dest = (to ? to + "/" : "") + src.split("/").pop();
      if ((kids[to] || []).some((x) => x.name === src.split("/").pop())) return toast(src.split("/").pop() + " already exists in " + (to || "the top folder"));
      await post("jupyter/file/rename", { server: sid, path: src, to: dest });
      moved(src, dest);
      reveal(to); loadDir(up(src)); loadDir(to); return; }
    if (upl) return toast("An upload is already running");
    const { items, dirs } = await collect(e.dataTransfer);
    upload(items, to, dirs);
  });
  const expose = guard(async (path) => {
    if (!(await confirmBox({ title: "Use " + path.split("/").pop() + " as a node?", text: "A work is created (switched off) with a Jupyter notebook node. Parameters are read from the cell tagged `parameters` (or the first cell) and become the work's inputs. In chat you can also ask: run " + path + " on " + server.name + ".", ok: "Create work" }))) return;
    const r = await post("jupyter/expose", { server: sid, path }); toast("Work created"); location.hash = "#/works/" + r.id;
  });
  const ic = (x) => (x.type === "directory" ? "folder" : x.type === "notebook" ? "book" : "file");
  const rowOf = (x, depth) => {
    const isDir = x.type === "directory", on = isDir ? exp.includes(x.path) : false;
    return html`<div class=${"nbj-f" + (cur === x.path ? " on" : "") + (isDir && dir === x.path ? " tgt" : "") + (drop && isDir && drop.to === x.path ? " drop" : "")} key=${x.path} style=${{ paddingLeft: 6 + depth * 14 + "px", "--d": depth }} role="treeitem" aria-expanded=${isDir ? on : undefined} tabindex="0" title=${x.path}
      data-drop=${isDir ? x.path : up(x.path)} draggable="true" onDragStart=${(e) => { dragSrc.current = x.path; e.dataTransfer.setData(NBJ, x.path); if (!isDir) { e.dataTransfer.setData(FILET, x.path); setTimeout(() => setDnd({ kind: "file", p: x.path }), 0); } e.dataTransfer.effectAllowed = isDir ? "move" : "copyMove"; }} onDragEnd=${() => { dragSrc.current = ""; setDrop(null); endDnd(); }}
      onClick=${() => (isDir ? toggle(x) : open(x.path))} onContextMenu=${(e) => openF(e, x)} onKeyDown=${(e) => { if (e.key === "Enter") (isDir ? toggle(x) : open(x.path)); else rowKey(x)(e); }}>
      <span class=${"nbj-chev" + (on ? " o" : "") + (isDir ? "" : " none")}>${isDir ? Ic("right", 12) : ""}</span><span class=${"nbj-fi " + x.type}>${Ic(ic(x), 14)}</span>
      <span class=${"nbj-fn" + (isDir ? " dir" : "")}><span class="sq-ell">${x.name}</span></span>${isDir ? (kids[x.path] ? html`<span class="nbj-ct">${kids[x.path].length}</span>` : null) : (x.size != null ? html`<span class="nbj-ct">${x.size < 1024 ? x.size + "B" : x.size < 1048576 ? Math.round(x.size / 1024) + "K" : (x.size / 1048576).toFixed(1) + "M"}</span>` : null)}
      <span class="nbj-fa"><button class="ibtn sm" title="Download, copy path, rename, delete…" aria-label=${"Actions for " + x.name} onClick=${(e) => { e.stopPropagation(); setFctx({ at: menuAt(null, e.currentTarget), it: x }); }}>${Ic("more", 14)}</button></span></div>`;
  };
  const branch = (d, depth) => [...(kids[d] || [])].sort((a, b) => (a.type === "directory") !== (b.type === "directory") ? (a.type === "directory" ? -1 : 1) : String(a.name).localeCompare(String(b.name))).flatMap((x) => [rowOf(x, depth), x.type === "directory" && exp.includes(x.path) ? (kids[x.path] ? (kids[x.path].length ? branch(x.path, depth + 1) : html`<div class="nbj-none" style=${{ paddingLeft: 36 + (depth + 1) * 14 + "px" }}>Empty</div>`) : html`<div class="nbj-none" style=${{ paddingLeft: 36 + (depth + 1) * 14 + "px" }}><i class="spin"></i></div>`) : null]);
  const flat = q.trim() ? Object.values(kids).flat().filter((x) => x.name.toLowerCase().includes(q.toLowerCase())) : null;
  const rail = (id, icon, label, on, f) => html`<button class=${"nbj-rb" + (on ? " on" : "")} title=${label} aria-label=${label} aria-pressed=${on} onClick=${f}>${Ic(icon, 20)}</button>`;
  const filesOpen = panel === "files", outOpen = panel === "outline", setOpenP = panel === "settings", runOpen = panel === "running", anyPanel = filesOpen || outOpen || setOpenP || runOpen, heads = outline[cur] || [];
  const tocOpenRef = useRef(outOpen); tocOpenRef.current = outOpen;
  const nbstRef = useRef({});
  const onOutline = useCallback((p, l) => setOutline((o) => (JSON.stringify(o[p]) === JSON.stringify(l) ? o : { ...o, [p]: l })), []);
  const onRunState = useCallback((p, run, sel, followRun) => {
    const prev = nbstRef.current[p];
    const wasBusy = !!(prev && Object.values(prev.run || {}).includes("run"));
    const nowBusy = Object.values(run || {}).includes("run");
    nbstRef.current[p] = { run, sel, followRun };
    if (tocOpenRef.current || wasBusy !== nowBusy) {
      setNbst((o) => (o[p] && o[p].run === run && o[p].sel === sel && o[p].followRun === followRun ? o : { ...o, [p]: { run, sel, followRun } }));
    }
  }, []);
  const onSpy = useCallback((p, id) => setSpy((o) => (o[p] === id ? o : { ...o, [p]: id })), []);
  const regApi = useCallback((p, a) => { if (a) apis.current[p] = a; else delete apis.current[p]; }, []);
  // ---- panes: drag a tab (or a file from the list) onto a tab bar to move it there, onto a pane's edge to split, onto its middle to move it into it
  const endDnd = () => { setDnd(null); setTdrop(null); setZone(null); };
  const dragOk = (e) => { const t = [...(e.dataTransfer.types || [])]; return t.includes(TABT) || t.includes(FILET); };
  const barOver = (i) => (e) => {
    if (!dragOk(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "move";
    const idx = barIndex(e, e.currentTarget);
    if (!tdrop || tdrop.pane !== i || tdrop.idx !== idx) setTdrop({ pane: i, idx });
  };
  const barDrop = (i) => (e) => {
    const p = e.dataTransfer.getData(TABT) || e.dataTransfer.getData(FILET); if (!p) return;
    e.preventDefault(); const idx = tdrop && tdrop.pane === i ? tdrop.idx : null; L((l) => moveLay(l, p, i, idx)); if (!termOf(p)) setDir(up(p)); endDnd();
  };
  const zoneOver = (i) => (e) => {
    if (!dragOk(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "move";
    const side = zoneSide(e, e.currentTarget, lay);
    if (!zone || zone.pane !== i || zone.side !== side) setZone({ pane: i, side });
  };
  const zoneDrop = (i) => (e) => {
    const p = e.dataTransfer.getData(TABT) || e.dataTransfer.getData(FILET); if (!p) return;
    e.preventDefault(); const side = zone && zone.pane === i ? zone.side : "center";
    L((l) => (side === "center" ? moveLay(l, p, i) : splitLay(l, p, i, side) || moveLay(l, p, i))); if (!termOf(p)) setDir(up(p)); endDnd();
  };
  const G = layGrid(lay), row = G.row, NP = lay.panes.length, gridStyle = G.style, area = G.area, gripArea = G.gripArea;
  const dragGrip = (e, k) => gripDrag(e, panesEl.current, lay, k, (sizes) => L((l) => ({ ...l, sizes })));
  const paneIdx = {}; lay.panes.forEach((pn, i) => pn.tabs.forEach((p) => { paneIdx[p] = i; }));
  tabs.forEach((p) => { if (!seen.current.has(p)) seen.current.set(p, seen.current.size + 1); });
  const order = [...tabs].sort((a, b) => seen.current.get(a) - seen.current.get(b));        // DOM order of the tab contents: when each was opened, never the layout
  const tabItem = (p) => (termOf(p) ? { path: p, name: "Terminal " + termOf(p), type: "terminal", tab: true } : { path: p, name: p.split("/").pop(), type: p.endsWith(".ipynb") ? "notebook" : "file", tab: true });
  const tabEl = (p, i, ti) => {
    const t = termOf(p), on = lay.panes[i].cur === p, busy = nbst[p] && Object.values(nbst[p].run || {}).includes("run");
    return html`<div key=${p} role="tab" aria-selected=${on} draggable="true" class=${"sq-tab" + (on ? " on" : "") + (tdrop && tdrop.pane === i && tdrop.idx === ti ? " dropb" : tdrop && tdrop.pane === i && ti === lay.panes[i].tabs.length - 1 && tdrop.idx > ti ? " dropa" : "") + (dnd && dnd.p === p ? " dragged" : "")} title=${(t ? "Terminal " + t + " on " + server.name : p) + " · drag to move or split"}
      onDragStart=${(e) => { e.dataTransfer.setData(TABT, p); e.dataTransfer.effectAllowed = "move"; setTimeout(() => setDnd({ kind: "tab", p }), 0); }} onDragEnd=${endDnd}
      onClick=${() => L((l) => openLay(l, p))} onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); closeTab(p); } }} onContextMenu=${(e) => openF(e, tabItem(p))}>
      ${Ic(t ? "terminal" : p.endsWith(".ipynb") ? "book" : "file", 12)}<span class="sq-ell">${t ? "Terminal " + t : p.split("/").pop()}</span>${busy ? html`<i class="nbj-kdot run nbj-tabrun" title="A cell is running"></i>` : ""}
      <button class="ibtn sm" aria-label="Close tab" title=${t ? "Close the tab (the terminal keeps running)" : "Close"} onClick=${(e) => { e.stopPropagation(); closeTab(p); }}>${Ic("x", 11)}</button></div>`;
  };
  // the tab contents only re-render when their own props change: dragging a tab, a drop highlight or a split resize re-rendered every open notebook
  const hk = useRef({}); hk.current.dropTab = dropTab; hk.current.expose = expose;
  const hooks = useMemo(() => ({ onOutline, fileMenu, onRunState, onSpy, regApi, isTocOpen: () => tocOpenRef.current, gone: (p) => hk.current.dropTab(p), expose: (p) => hk.current.expose(p) }), []);
  const content = (p, active) => html`<${TabBody} p=${p} active=${active} sid=${sid} post=${post} api=${api} conns=${conns} settings=${settings} models=${models} dirtyRef=${dref(p)} hooks=${hooks}/>`;
  const [pw, setPw] = useState(() => LS.get("pw", 280));                // side panel width (drag the gap next to it)
  const dragPanel = (e) => { const w0 = pw; let w = w0; drag(e, "x", (dx) => setPw((w = Math.max(200, Math.min(Math.min(720, innerWidth * 0.55), w0 + dx)))), () => LS.set("pw", Math.round(w))); };
  return html`<div class=${"nbj-ws2 rsz" + (anyPanel ? "" : " nopanel")} style=${"--sq-pw:" + pw + "px"}>
    ${anyPanel && html`<div class="sq-vgrip" style=${"left:" + (77 + pw) + "px"} role="separator" aria-orientation="vertical" title="Drag to resize the panel (double-click to reset)" onPointerDown=${dragPanel} onDblClick=${() => { setPw(280); LS.set("pw", 280); }}></div>`}
    <div class="nbj-rail">${rail("files", "folder", "Files", filesOpen, () => setPanel(filesOpen ? "" : "files"))}${rail("outline", "list", "Table of contents", outOpen, () => setPanel(outOpen ? "" : "outline"))}${rail("running", "cpu", "Running kernels and terminals", runOpen, () => setPanel(runOpen ? "" : "running"))}${rail("term", "terminal", "New terminal on " + server.name, !!termOf(cur), newTerm)}<span class="nbj-rsep"></span>${rail("set", "sliders", "Settings: server and AI help", setOpenP, () => setPanel(setOpenP ? "" : "settings"))}</div>
    ${filesOpen && html`<aside class=${"nbj-panel" + (drop ? " dropping" : "")} aria-label="Files" onDragOver=${onDragOver} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDrop(null); }} onDrop=${onDrop}>
      <div class="nbj-ph"><b>Files</b><span class="nbj-srvname sq-ell" title=${server.name}>${server.name}</span><span class="grow"></span><button class="ibtn sm" title="Close panel" aria-label="Close panel" onClick=${() => setPanel("")}>${Ic("x", 14)}</button></div>
      <div class="nbj-pill">
        <${Pop} open=${newMenu} setOpen=${setNewMenu} up=${false} width=${220} button=${html`<button class="ibtn sm" title=${"New in " + (dir || "top folder")} aria-label="New" onClick=${() => setNewMenu(!newMenu)}>${Ic("plus", 16)}</button>`}>
          <div class="optlist"><h5>New in ${dir || "top folder"}</h5>${[["notebook", "book", "Notebook", ".ipynb with a live kernel"], ["file", "file", "Text file", "Python, CSV, Markdown …"], ["directory", "folder", "Folder", "Group files together"]].map(([t, i, n, d]) => html`<button class="opt" onClick=${() => { setNewMenu(false); mk(t); }}><span class="oi">${Ic(i, 16)}</span><span class="grow"><b>${n}</b><span class="d">${d}</span></span></button>`)}</div><//>
        <button class="ibtn sm" title=${"Upload files to " + (dir || "the top folder") + " (or drop files and folders on the list)"} aria-label="Upload" disabled=${!!upl} onClick=${() => fileIn.current.click()}>${Ic("upload", 16)}</button>
        <button class="ibtn sm" title="Refresh" aria-label="Refresh" onClick=${refresh}>${Ic("refresh", 16)}</button>
        <button class="ibtn sm" title="Top folder" aria-label="Top folder" onClick=${() => setDir("")}>${Ic("home", 16)}</button>
        <button class="ibtn sm" title=${"Open a terminal in " + (dir || "the top folder")} aria-label="Open a terminal in this folder" onClick=${() => newTerm(dir)}>${Ic("terminal", 16)}</button>
        <input class="nbj-q" placeholder="Filter" value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="Filter files"/><input type="file" multiple hidden ref=${fileIn} onChange=${(e) => { upload([...e.target.files].map((f) => ({ rel: f.name, file: f }))); e.target.value = ""; }}/></div>
      ${upl && html`<div class="nbj-upl" role="status"><div class="row" style="gap:6px"><i class="spin"></i><span class="small grow sq-ell">Uploading ${upl.of > 1 ? upl.n + 1 + " of " + upl.of + " · " : ""}${upl.name.split("/").pop()}</span><button class="ibtn sm" title="Stop the upload" aria-label="Stop the upload" onClick=${() => { uplStop.current = true; }}>${Ic("x", 12)}</button></div><div class="nbj-uplbar"><i style=${{ width: Math.round(upl.pct * 100) + "%" }}></i></div></div>`}
      ${drop && html`<div class="nbj-droph">${Ic(drop.move ? "folder" : "upload", 13)} ${drop.move ? "Move to " : "Drop to upload to "}<b>${drop.to || "top folder"}</b></div>`}
      <div class="nbj-list" role="tree" data-drop=${dir} onContextMenu=${(e) => { if (e.target.closest("input,a")) return; openF(e, null); }}>
        ${err && html`<div class="sq-test bad small">${Ic("alert", 13)} <span>${err}</span></div>`}
        ${!kids[""] && !err && html`<p class="mute small" style="padding:6px 8px"><i class="spin"></i> Connecting to ${server.name}…</p>`}
        ${flat ? (flat.length ? flat.map((x) => rowOf(x, 0)) : html`<p class="mute small" style="padding:10px 8px">No file matches.</p>`) : html`${dir && html`<div class="nbj-f up" role="button" tabindex="0" data-drop=${up(dir)} onClick=${() => setDir(up(dir))}><span class="nbj-chev none"></span><span class="nbj-fi">${Ic("folder", 17)}</span><span class="nbj-fn">..</span></div>`}${branch("", 0)}`}
        ${kids[""] && !kids[""].length && !err && !q && html`<p class="mute small" style="padding:10px 8px">This server has no files yet. Use +, or drop files here to upload.</p>`}</div></aside>`}
    ${fctx && html`<${CtxMenu} at=${fctx.at} items=${fItems(fctx.it, fctx.it && fctx.it.tab, fctx.extra)} close=${() => setFctx(null)}/>`}
    ${runOpen && html`<aside class="nbj-panel" aria-label="Running kernels and terminals">
      <div class="nbj-ph"><b>Running</b><span class="nbj-srvname sq-ell" title=${server.name}>${server.name}</span><span class="grow"></span><button class="ibtn sm" title="Close panel" aria-label="Close panel" onClick=${() => setPanel("")}>${Ic("x", 14)}</button></div>
      <${Running} server=${sid} post=${post} tabs=${tabs} cur=${cur} open=${open} closeTab=${closeTab} newTerm=${newTerm} onTermGone=${(n) => dropTab(TERM + n)}/></aside>`}
    ${outOpen && html`<aside class="nbj-panel" aria-label="Table of contents">
      <div class="nbj-ph"><b>Contents</b><span class="nbj-srvname sq-ell" title=${cur}>${cur ? cur.split("/").pop() : ""}</span><span class="grow"></span>
        ${cur.endsWith(".ipynb") && heads.some((h) => h.fold) && (() => {
          const anyFolded = heads.some((h) => h.fold === "c");
          return html`<button class="ibtn sm" title=${anyFolded ? "Expand all sections" : "Collapse all sections"} aria-label=${anyFolded ? "Expand all sections" : "Collapse all sections"} onClick=${() => apis.current[cur] && apis.current[cur].foldAll(!anyFolded)}>${Ic(anyFolded ? "expand" : "shrink", 13)}</button>`;
        })()}
        <button class="ibtn sm" title="Close panel" aria-label="Close panel" onClick=${() => setPanel("")}>${Ic("x", 14)}</button></div>
      ${!cur.endsWith(".ipynb") ? html`<div class="nbj-toc-empty">${Ic("book", 18)}<div>No notebook active</div><p class="mute small">Open a notebook to browse its sections.</p></div>`
        : html`<${TableOfContents} path=${cur} heads=${heads} st=${nbstRef.current[cur] || nbst[cur]} spyId=${spy[cur] || ""} api=${apis.current[cur]}/>`}</aside>`}
    ${setOpenP && html`<aside class="nbj-panel" aria-label="Settings">
      <div class="nbj-ph"><b>Settings</b><span class="grow"></span><button class="ibtn sm" title="Close panel" aria-label="Close panel" onClick=${() => setPanel("")}>${Ic("x", 14)}</button></div>
      <div class="nbj-list nbj-setbody">
        <h6 class="nbj-sec">Working server <span>${servers.length}</span></h6>
        ${servers.map((x) => html`<button key=${x.id} class=${"nbj-srow" + (x.id === server.id ? " on" : "")} onClick=${() => x.id !== server.id && use(x.id, true)} aria-pressed=${x.id === server.id}>
          <span class=${"nbj-dot" + (x.kind === "local" ? (x.running ? " ok" : " off") : " ok")}></span><span class="nbj-fn"><span class="sq-ell">${x.name}</span><small>${KIND[x.kind] || x.kind}${x.kind === "local" ? (x.running ? " · running" : " · stopped") : ""}</small></span>${x.id === server.id ? Ic("check", 14) : ""}</button>`)}
        <button class="btn sm nbj-manage" onClick=${onManage}>${Ic("plus", 12)} Add or edit servers</button>
        <h6 class="nbj-sec">AI help</h6>
        <${AiSettings} settings=${settings} models=${models} post=${post} setSettings=${setSettings}/>
      </div></aside>`}
    <section ref=${panesEl} class=${"nbj-main nbj-panes" + (NP > 1 ? " multi" : "") + (dnd ? " dnd" : "")} style=${gridStyle}>
      <div class="nbj-pchrome">${lay.panes.map((pn, i) => html`<div key=${"b" + i} class=${"sq-tabs nbj-tbar" + (NP > 1 && i === lay.act ? " act" : "") + (tdrop && tdrop.pane === i && tdrop.idx >= pn.tabs.length ? " dropend" : "")} style=${area(i, 1)} role="tablist"
          onDragOver=${barOver(i)} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTdrop(null); }} onDrop=${barDrop(i)}>
          ${pn.tabs.map((p, ti) => tabEl(p, i, ti))}${pn.tabs.length > 0 && html`<button class="ibtn sm nbj-newterm" title="New terminal" aria-label="New terminal" onClick=${() => newTerm("", i)}>${Ic("plus", 12)}</button>`}</div>`)}
        ${lay.panes.slice(1).map((_, k) => html`<div key=${"g" + k} class=${"nbj-pgrip " + lay.dir} style=${gripArea(k)} role="separator" aria-orientation=${row ? "vertical" : "horizontal"} title="Drag to resize (double-click: equal sizes)" onPointerDown=${(e) => dragGrip(e, k)} onDblClick=${() => L((l) => ({ ...l, sizes: l.sizes.map(() => 1) }))}></div>`)}
        ${!tabs.length && html`<div class="sq-empty big" style=${area(0, 2)}>${Ic("book", 28)}<div>Open a notebook from the file list</div><div class="mute small">Or create one with + — cells run on ${server.name}'s kernel. Terminals and kernels are under Running. Drag a tab onto the edge of the page to split it.</div></div>`}
        ${dnd && lay.panes.map((pn, i) => html`<div key=${"z" + i} class="nbj-dz" style=${area(i, 2)} onDragOver=${zoneOver(i)} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setZone(null); }} onDrop=${zoneDrop(i)}>${zone && zone.pane === i && html`<i class=${"nbj-dzh " + zone.side}></i>`}</div>`)}</div>
      <div class="nbj-pbody">${order.map((p) => { const i = paneIdx[p], on = lay.panes[i].cur === p;
        return html`<div key=${sid + p} class="nbj-tab" style=${area(i, 2)} hidden=${!on} onPointerDownCapture=${() => { if (lay.act !== i) L((l) => ({ ...l, act: i })); }}>${content(p, on && i === lay.act)}</div>`; })}</div>
</section></div>`;
}

// ---------- servers
function useJob(api, onDone) {
  const [job, setJob] = useState(null), t = useRef();
  useEffect(() => () => clearTimeout(t.current), []);
  const poll = (id, after = 0, lines = []) => api("works/env/job?id=" + id + "&after=" + after).then((r) => {
    const j = r.job, all = lines.concat(j.lines || []).slice(-300); setJob({ ...j, lines: all });
    if (j.state === "running") t.current = setTimeout(() => poll(id, j.next, all), 800); else onDone && onDone(j);
  }).catch((e) => setJob((x) => x && { ...x, state: "error", error: e.message }));
  return { job, watch: (j) => { setJob({ ...j, lines: [] }); poll(j.id); }, clear: () => setJob(null) };
}

function ServerForm({ init, post, api, close, saved, onOpen, onDelete, reload }) {
  const [f, setF] = useState(() => ({ kind: "hub", name: "", url: "", user: "", token: "", verify: true, kernel: "", env: "jupyter", root: "", ...init })), [busy, setBusy] = useState(false), [test, setTest] = useState(null), [pick, setPick] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target ? e.target.value : e })), [note, setNote] = useState(null);
  // Whatever was pasted from the browser bar (…/user/name/lab?token=…) becomes the real server address, user and token
  const tidy = async (raw) => {
    if (!raw || !raw.trim() || f.kind === "local") return;
    try {
      const n = await post("jupyter/normalize", { url: raw, kind: f.kind });
      setF((x) => ({ ...x, url: n.url, user: x.user || n.user, token: x.token || n.token }));
      setNote(n.url !== raw.trim() || n.token || n.user ? n : null);
    } catch (e) { /* keep what was typed */ }
  };
  const save = guard(async () => { setBusy(true); try { saved((await post("jupyter/save", { server: f })).server); } finally { setBusy(false); } });
  const check = guard(async () => { setBusy(true); setTest(null); try { const s = await post("jupyter/save", { server: f }); setF((x) => ({ ...x, id: s.server.id, token: "", has_secret: s.server.has_secret })); setTest(await post("jupyter/test", { server: s.server.id }).catch((e) => ({ ok: false, error: e.message }))); } finally { setBusy(false); } });
  const field = (label, k, ph, type = "text", help, extra = {}) => html`<label class="sq-f"><span>${label}</span><input type=${type} value=${f[k]} placeholder=${ph || ""} onInput=${set(k)} autocomplete="off" ...${extra}/>${help && html`<small class="mute">${help}</small>`}</label>`;
  const addr = (label, ph) => field(label, "url", ph, "text", "Paste the address from your browser as it is (…/user/you/lab is fine): it is cleaned up for you.", { onBlur: (e) => tidy(e.target.value), onPaste: (e) => { const t = (e.clipboardData || window.clipboardData).getData("text"); if (t) { e.preventDefault(); setF((x) => ({ ...x, url: t })); tidy(t); } } });
  const tokenUrl = note && note.hub ? note.hub + "/hub/token" : "";
  const local = f.kind === "local";
  return html`<div class="ms-edit"><div class="ms-hd"><h3 class="grow">${f.id ? f.name || "Edit server" : "New server"}</h3>${f.id && html`<button class="btn sm acc" onClick=${() => onOpen(f.id)}>${Ic("play", 12)} Open</button>`}</div>
    <div class="ms-sec"><h4>Type</h4><div class="sq-tiles">${Object.keys(KIND).map((k) => html`<button type="button" class=${"sq-tile" + (f.kind === k ? " on" : "")} onClick=${() => setF((x) => ({ ...x, kind: k }))}><span>${KSHORT[k]}</span></button>`)}</div></div>
    <div class="ms-sec"><h4>${local ? "Local server" : "Connection"}</h4>
      ${field("Name", "name", local ? "Local Jupyter" : "Team hub")}
      ${f.kind === "hub" && html`${addr("JupyterHub address", "https://hub.example.com")}<div class="sq-grid2">${field("Your user name", "user", "alice")}
        ${field("API token" + (f.has_secret && !f.token ? " (saved: leave blank to keep)" : ""), "token", "", "password", "Hub > Token > Request new API token.")}</div>`}
      ${f.kind === "server" && html`${addr("Server address", "https://host/user/you/lab   or   http://localhost:8888")}${field("Token" + (f.has_secret && !f.token ? " (saved: leave blank to keep)" : ""), "token", "", "password", "From the URL Jupyter prints on start (?token=…), or leave blank when the server has none.")}`}
      ${local && html`<div class="sq-grid2">${field("Python environment", "env", "jupyter", "text", "Created and filled by Set up.")}<label class="sq-f"><span>Notebook folder (optional)</span><div class="row" style="gap:6px"><input class="grow" type="text" value=${f.root} placeholder="~/notebooks" onInput=${set("root")} autocomplete="off"/><button class="btn" type="button" onClick=${() => setPick(true)}>${Ic("folder", 14)} Browse…</button></div></label></div>`}
      ${pick && html`<${FileBrowser} api=${api} post=${post} dirs=${true} title="Choose a notebook folder" start=${f.root} onPick=${(p) => { setPick(false); setF((x) => ({ ...x, root: p })); }} close=${() => setPick(false)}/>`}
      ${note && !local && html`<div class="sq-test ok">${Ic("check", 15)} <span>Using <code>${note.url}</code>${note.user ? html` · user <b>${note.user}</b>` : ""}${note.token ? " · token taken from the address" : ""}.${tokenUrl && !note.token && !f.token && !f.has_secret ? html` A JupyterHub server needs an API token: <a href=${tokenUrl} target="_blank" rel="noopener">create one</a>.` : ""}</span></div>`}</div>
    ${!local && html`<div class="ms-sec"><h4>Security</h4><div class="row sq-ro"><${Switch} on=${f.verify} onChange=${(v) => setF((x) => ({ ...x, verify: v }))} label="Verify TLS"/><div><b>Verify the TLS certificate</b><div class="mute small">Turn off only for a self-signed server you trust.</div></div></div></div>`}
    ${local && f.id && html`<div class="ms-sec"><h4>Install and run</h4><${LocalCard} s=${f} post=${post} api=${api} reload=${reload}/></div>`}
    ${test && html`<div class=${"sq-test " + (test.ok ? "ok" : "bad")}>${test.ok ? html`${Ic("check", 15)} Connected · Jupyter ${test.version} · kernels: ${(test.kernelspecs || []).map((s) => s.display).join(", ") || "none"}` : html`${Ic("alert", 15)} <span>${test.error}</span>`}</div>`}
    <div class="ms-bar">${!local && html`<button class="btn" disabled=${busy || !f.name.trim()} onClick=${check}>${busy ? html`<i class="spin"></i>` : Ic("bolt", 14)} Save and test</button>`}<span class="grow"></span>
      ${f.id && html`<button class="btn bad" onClick=${() => onDelete(f)}>${Ic("trash", 13)} Remove</button>`}<button class="btn" onClick=${close}>Revert</button><button class="btn acc" disabled=${busy || !f.name.trim()} onClick=${save}>Save</button></div></div>`;
}

function LocalCard({ s, post, api, reload }) {
  const [st, setSt] = useState(null), [extras, setExtras] = useState(["pandas", "matplotlib", "numpy"]), [busy, setBusy] = useState(false);
  const job = useJob(api, () => { refresh(); });
  const refresh = () => post("jupyter/local", { server: s.id, action: "status" }).then(setSt).catch((e) => setSt({ error: e.message, mods: {} }));
  useEffect(() => { refresh(); }, [s.id]);
  const act = guard(async (a) => { setBusy(true); try { const r = await post("jupyter/local", { server: s.id, action: a, extras }); if (r.job) job.watch(r.job); else setSt(r); reload(); } finally { setBusy(false); } });
  const m = (st && st.mods) || {}, ready = m.jupyter_server != null && m.ipykernel != null, running = job.job && job.job.state === "running";
  return html`<div class="nbj-local"><div class="row" style="gap:6px;flex-wrap:wrap">${["jupyter_server", "ipykernel", "pandas", "matplotlib", "numpy"].map((k) => html`<span class=${"tag " + (m[k] != null ? "good" : "")}>${m[k] != null ? Ic("check", 11) : ""} ${k}${m[k] ? " " + m[k] : ""}</span>`)}</div>
    ${st && st.error && html`<div class="sq-test bad small">${Ic("alert", 13)} ${st.error}</div>`}
    ${!ready && html`<div class="row" style="gap:10px;flex-wrap:wrap;margin-top:8px">${["pandas", "matplotlib", "numpy"].map((k) => html`<label class="small"><input type="checkbox" checked=${extras.includes(k)} onChange=${() => setExtras((x) => (x.includes(k) ? x.filter((y) => y !== k) : [...x, k]))}/> ${k}</label>`)}</div>`}
    <div class="row" style="gap:6px;margin-top:8px">${!ready ? html`<button class="btn acc" disabled=${busy || running} onClick=${() => act("setup")}>${running ? html`<i class="spin"></i>` : Ic("download", 14)} Set up (installs into ${(st && st.env) || s.env})</button>`
      : st && st.running ? html`<span class="tag good">${Ic("check", 11)} running on port ${st.port}</span><button class="btn sm" disabled=${busy} onClick=${() => act("stop")}>${Ic("stop", 12)} Stop</button>`
      : html`<button class="btn acc" disabled=${busy} onClick=${() => act("start")}>${busy ? html`<i class="spin"></i>` : Ic("play", 13)} Start</button>`}
      ${ready && html`<button class="btn sm" disabled=${busy || running} title="Install the chosen extra packages" onClick=${() => act("setup")}>Install extras</button>`}</div>
    ${job.job && html`<div class="sq-job"><div class="row"><span class=${"tag " + (running ? "acc" : job.job.state === "done" ? "good" : "bad")}>${running ? html`<i class="spin"></i>` : ""} ${running ? "Installing" : job.job.state === "done" ? "Installed" : "Failed"}</span><span class="grow"></span>${!running && html`<button class="ibtn" aria-label="Dismiss" onClick=${job.clear}>${Ic("x", 14)}</button>`}</div>
      <pre class="sq-log">${job.job.lines.join("\n") || "Starting…"}${job.job.error ? "\n" + job.job.error : ""}</pre></div>`}</div>`;
}

function Servers({ servers, post, api, reload, use, edit, setEdit }) {
  const [one, setOne] = useState(false);
  const oneClick = guard(async () => {
    setOne(true);
    try {
      let s = servers.find((x) => x.kind === "local");
      if (!s) s = (await post("jupyter/save", { server: { name: "Local Jupyter", kind: "local", env: "jupyter" } })).server;
      await reload();
      toast("Local server added: press Install, then Start.");
      setEdit(s);
    } finally { setOne(false); }
  });
  const remove = guard(async (s) => { if (await confirmBox({ title: "Remove " + s.name + "?", text: "Only the saved connection is removed; files on the server stay.", ok: "Remove", danger: true })) { await post("jupyter/delete", { id: s.id }); setEdit(null); reload(); } });
  const cur = edit || servers[0] || null, isNew = cur && !cur.id;
  return html`<div class="sq-pane"><div class="ms"><div class="ms-list ms-panel"><div class="ms-ph"><b>Servers</b><span>${servers.length}</span></div>
      ${servers.map((x) => html`<button key=${x.id} class=${"nbj-srow" + (cur && cur.id === x.id ? " on" : "")} onClick=${() => setEdit(x)}>
        <span class=${"nbj-dot" + (x.kind === "local" ? (x.running ? " ok" : " off") : " ok")}></span><span class="nbj-fn"><span class="sq-ell">${x.name}</span><small>${KIND[x.kind] || x.kind}${x.kind === "local" ? (x.running ? " · running" : " · stopped") : x.url ? " · " + x.url.replace(/^https?:\/\//, "") : ""}</small></span></button>`)}
      <button class=${"btn ms-add" + (isNew ? " on" : "")} onClick=${() => setEdit({})}>${Ic("plus", 14)} Add server</button>
      ${!servers.some((x) => x.kind === "local") && html`<button class="btn ms-add" disabled=${one} onClick=${oneClick}>${one ? html`<i class="spin"></i>` : Ic("zap", 14)} Set up a local server</button>`}<p class="mute small ms-note">Tokens are stored encrypted on this machine and never sent to the browser.</p></div>
      ${cur ? html`<${ServerForm} key=${cur.id || "new"} init=${cur} post=${post} api=${api} reload=${reload} onOpen=${(id) => use(id)} onDelete=${remove} close=${() => setEdit(null)} saved=${(s) => { setEdit(s); reload(); toast("Saved " + s.name); }}/>`
      : html`<div class="ms-empty">${Ic("book", 34)}<h3>Connect a Jupyter server</h3><p style="margin:0;max-width:46ch">Use your team's JupyterHub or any Jupyter server, or let AI Hub install and run one on this computer in one step.</p>
        <div class="row" style="gap:8px"><button class="btn acc" disabled=${one} onClick=${oneClick}>${one ? html`<i class="spin"></i>` : Ic("zap", 14)} Set up a local server</button><button class="btn" onClick=${() => setEdit({})}>${Ic("plus", 14)} Add a server</button></div></div>`}</div></div>`;
}

export function JupyterPage({ api, post, boot, arg }) {
  const [view, setView] = useState(() => (arg && ["work", "servers", "ai"].includes(arg.split("/")[0]) ? arg.split("/")[0] : LS.get("view", "work")));
  const [d, setD] = useState({ servers: [], settings: null }), [conns, setConns] = useState([]), [loaded, setLoaded] = useState(false), [sel, setSel] = useState(LS.get("server", "")), [edit, setEdit] = useState(null), [err, setErr] = useState("");
  const models = (boot && boot.models && boot.models.models) || [{ id: "", label: "Default", note: "" }];
  const reload = useCallback(() => Promise.all([api("jupyter/servers"), api("sql/connections").catch(() => ({ connections: [] }))]).then(([x, s]) => { setD(x); setConns(s.connections || []); setLoaded(true); setErr(""); }).catch((e) => { setErr(e.message); setLoaded(true); }), []);
  useEffect(() => { reload(); document.title = "Notebook"; }, []);
  const go = (v) => { setView(v); LS.set("view", v); };
  const server = d.servers.find((s) => s.id === sel) || d.servers[0] || null;
  const use = (id, stay) => { setSel(id); LS.set("server", id); if (!stay) go("work"); };
  const items = [{ id: "work", label: "Workspace", icon: "book" }, { id: "servers", label: "Servers", icon: "server" }, { id: "ai", label: "AI models", icon: "sparkles" }];
  const settingsOn = view === "servers" || view === "ai", noServer = loaded && view === "work" && !server;
  return html`<div class="sqs nbjp"><div class="sq-head">${(settingsOn || noServer) && server && html`<button class="btn sm ghost" onClick=${() => go("work")}>${Ic("left", 13)} Notebooks</button><span class="sq-sep"></span>`}<span class="sq-logo">${Ic("book", 18)}</span><h1>${settingsOn || noServer ? "Servers" : "Notebook"}</h1><span class="grow"></span></div>
    ${err && html`<div class="sq-test bad" style="margin:12px 20px">${Ic("alert", 15)} ${err}</div>`}
    ${!loaded ? html`<div class="sq-pane"><p class="mute">Loading…</p></div>`
    : view === "servers" || (view === "work" && !server) ? html`<${Servers} servers=${d.servers} post=${post} api=${api} reload=${reload} use=${use} edit=${edit} setEdit=${setEdit}/>`
    : view === "ai" ? html`<div class="sq-pane"><h2 style="margin:0 0 4px">AI models</h2><p class="mute small" style="margin:0 0 14px">Pick a model for each kind of help. They are used for every notebook.</p><${AiSettings} settings=${d.settings} models=${models} post=${post} setSettings=${(s) => setD((x) => ({ ...x, settings: s }))}/></div>`
    : html`<${Workspace} key=${server.id} server=${server} conns=${conns} settings=${d.settings} models=${models} post=${post} api=${api} go=${go} servers=${d.servers} use=${use} setSettings=${(x) => setD((y) => ({ ...y, settings: x }))} onManage=${() => go("servers")} onLive=${reload}/>`}</div>`;
}
