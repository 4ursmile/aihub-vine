// Built-in macOS Finder-style file & folder browser: fast, lightweight, zero OS dialogs (works on headless / non-UI servers too).
// Supports List + Miller Columns views, sidebar Favorites/Locations/Recent, breadcrumbs + Go-to-Path, instant filter + server-side Find,
// New Folder (supports nested paths), inline Rename, Hidden files toggle and full keyboard navigation.
import { html, useState, useEffect, useRef, useMemo, useCallback } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { Modal, toast } from "./ui.js";

const VIEW_KEY = "aihub_ui_fb_view";
const REC_KEY = "aihub_ui_fb_recent";
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
const loadRecent = () => { try { const a = JSON.parse(lsGet(REC_KEY, "[]")); return Array.isArray(a) ? a.slice(0, 6) : []; } catch (e) { return []; } };
const saveRecent = (path) => {
  if (!path) return;
  const clean = String(path).replace(/[\\/]+$/, "") || path;
  const name = clean.split(/[\\/]/).filter(Boolean).pop() || clean;
  const next = [{ path: clean, name }, ...loadRecent().filter((x) => x && x.path !== clean)].slice(0, 6);
  lsSet(REC_KEY, JSON.stringify(next));
};

const fmtSize = (n) => {
  if (!n || n < 0) return "—";
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
};
const fmtDate = (sec) => {
  if (!sec) return "";
  const d = new Date(sec * 1000), now = Date.now(), diff = (now - d.getTime()) / 1000;
  if (diff < 60 && diff >= -60) return "Just now";
  if (diff < 3600 && diff > 0) return Math.floor(diff / 60) + "m ago";
  const td = new Date();
  if (d.toDateString() === td.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yd = new Date(now - 86400000);
  if (d.toDateString() === yd.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], d.getFullYear() === td.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
};

const joinPath = (dir, name, sep) => {
  if (!dir) return name;
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
};
const parentOf = (p, sep) => {
  if (!p) return null;
  const s = p.length > 3 ? p.replace(/[\\/]+$/, "") : p;
  if (s === "/" || /^[A-Za-z]:\\?$/.test(s)) return null;
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (i < 0) return null;
  if (i === 0) return "/";
  const out = s.slice(0, i);
  return /^[A-Za-z]:$/.test(out) ? out + sep : out;
};
const baseName = (p) => {
  const s = String(p || "").replace(/[\\/]+$/, "");
  return s.split(/[\\/]/).filter(Boolean).pop() || p || "/";
};
const shortPath = (p, home) => {
  if (!p || !home) return p || "";
  if (p === home) return "~";
  if (p.toLowerCase().startsWith(home.toLowerCase()) && (p[home.length] === "/" || p[home.length] === "\\")) return "~" + p.slice(home.length);
  return p;
};

function hiText(text, q) {
  const s = String(text || ""), toks = String(q || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return s;
  const low = s.toLowerCase();
  let best = -1, len = 0;
  for (const t of toks) { const i = low.indexOf(t); if (i >= 0 && (best < 0 || i < best)) { best = i; len = t.length; } }
  if (best < 0) return s;
  return html`${s.slice(0, best)}<mark>${s.slice(best, best + len)}</mark>${s.slice(best + len)}`;
}

async function defaultApi(path, opts = {}) {
  const method = opts.method || "GET";
  const r = await fetch("/api/" + path, { method, headers: method === "GET" ? {} : { "Content-Type": "application/json", "X-AIHub-UI": "1" }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}

export function FileBrowser({ api = defaultApi, post, start = "", ext = "", dirs = false, title, onPick, close }) {
  const doPost = post || ((p, b) => api(p, { method: "POST", body: b || {} }));
  const [d, setD] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState("");                                          // selected item name (list/col) or full path (search)
  const [view, setView] = useState(() => (lsGet(VIEW_KEY, "list") === "columns" ? "columns" : "list"));
  const [hidden, setHidden] = useState(false);
  const [sort, setSort] = useState({ k: "name", dir: 1 });                     // k: name | mtime | size
  const [hist, setHist] = useState({ list: [], at: -1 });
  const [recent, setRecent] = useState(loadRecent);

  // Path bar direct jump
  const [editPath, setEditPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const pathIn = useRef(null);

  // Search / Find
  const [q, setQ] = useState("");
  const [scope, setScope] = useState("here");                                  // here | all
  const [found, setFound] = useState(null);                                    // { items, truncated, indexing }
  const [finding, setFinding] = useState(false);
  const searchIn = useRef(null);

  // Inline New Folder & Rename
  const [mkOpen, setMkOpen] = useState(false);
  const [mkName, setMkName] = useState("untitled folder");
  const [mkBusy, setMkBusy] = useState(false);
  const mkIn = useRef(null);
  const [ren, setRen] = useState(null);                                        // { old, val }
  const renIn = useRef(null);

  // Miller Columns cache + scroll ref
  const colCache = useRef(new Map());
  const [colTick, setColTick] = useState(0);
  const colWrap = useRef(null);
  const listWrap = useRef(null);
  const reqSeq = useRef(0);
  const findSeq = useRef(0);

  const listUrl = useCallback((p, hid) => "fs/list?ext=" + encodeURIComponent(ext) + (dirs ? "&dirs=1" : "") + (hid ? "&hidden=1" : "") + "&path=" + encodeURIComponent(p || ""), [ext, dirs]);

  const fetchDir = useCallback(async (p, { push = true, hid = hidden, selectName = "" } = {}) => {
    const seq = ++reqSeq.current;
    setLoading(true); setErr("");
    try {
      const r = await api(listUrl(p, hid));
      if (seq !== reqSeq.current) return;
      colCache.current.set(r.path, r);
      setD(r);
      setSel(selectName);
      setMkOpen(false);
      setRen(null);
      setEditPath(false);
      setColTick((x) => x + 1);
      if (push) {
        setHist((h) => {
          if (h.list[h.at] === r.path) return h;
          const next = h.list.slice(0, h.at + 1);
          next.push(r.path);
          return { list: next.slice(-50), at: Math.min(next.length - 1, 49) };
        });
      }
    } catch (x) {
      if (seq !== reqSeq.current) return;
      const msg = x.message || "Cannot read this folder";
      if (d) toast(msg, "bad"); else setErr(msg);
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [api, listUrl, hidden, d]);

  useEffect(() => { fetchDir(start, { push: true, hid: false }); }, []);

  // Re-fetch when hidden toggle changes
  const toggleHidden = () => {
    const nxt = !hidden;
    setHidden(nxt);
    colCache.current.clear();
    if (d) fetchDir(d.path, { push: false, hid: nxt, selectName: sel });
  };

  const setViewMode = (m) => { setView(m); lsSet(VIEW_KEY, m); };

  // Back / Forward / Up
  const canBack = hist.at > 0;
  const canFwd = hist.at >= 0 && hist.at < hist.list.length - 1;
  const goBack = () => { if (!canBack) return; const to = hist.at - 1; setHist((h) => ({ ...h, at: to })); setQ(""); fetchDir(hist.list[to], { push: false }); };
  const goFwd = () => { if (!canFwd) return; const to = hist.at + 1; setHist((h) => ({ ...h, at: to })); setQ(""); fetchDir(hist.list[to], { push: false }); };
  const goTo = (p, selectName = "") => { setQ(""); setFound(null); fetchDir(p, { push: true, selectName }); };
  const goUp = () => { if (d && d.parent) goTo(d.parent, baseName(d.path)); };

  // Deep search (debounced) when q is non-empty
  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) { setFound(null); setFinding(false); return; }
    const seq = ++findSeq.current;
    setFinding(true);
    const t = setTimeout(async () => {
      try {
        const u = "fs/find?q=" + encodeURIComponent(trimmed) + "&path=" + encodeURIComponent((d && d.path) || "") + "&scope=" + scope + (dirs ? "&dirs=1" : "") + (hidden ? "&hidden=1" : "") + (ext ? "&ext=" + encodeURIComponent(ext) : "");
        const r = await api(u);
        if (seq !== findSeq.current) return;
        setFound(r);
        setSel((cur) => (r.items.some((x) => x.path === cur) ? cur : r.items[0] ? r.items[0].path : ""));
      } catch (x) {
        if (seq !== findSeq.current) return;
        setFound({ items: [], truncated: false });
      } finally {
        if (seq === findSeq.current) setFinding(false);
      }
    }, 180);
    return () => clearTimeout(t);
  }, [q, scope, d && d.path, dirs, hidden, ext]);

  // Sorted list items (plus instant local filter while search is debouncing)
  const sep = (d && d.sep) || "/";
  const listItems = useMemo(() => {
    const raw = (d && d.items) || [];
    const arr = [...raw];
    arr.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      if (sort.k === "mtime") return ((a.mtime || 0) - (b.mtime || 0)) * sort.dir || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      if (sort.k === "size") return ((a.size || 0) - (b.size || 0)) * sort.dir || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) * sort.dir;
    });
    return arr;
  }, [d, sort]);

  // Search items: instant local matches before server result arrives, then server results
  const searching = q.trim().length > 0;
  const searchItems = useMemo(() => {
    if (!searching) return [];
    if (found) return found.items || [];
    const toks = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return listItems
      .filter((i) => toks.every((t) => i.name.toLowerCase().includes(t)))
      .map((i) => ({ ...i, path: joinPath(d.path, i.name, sep), rel: i.name }));
  }, [searching, found, q, listItems, d, sep]);

  // Miller columns: build chain of directories from a sensible root down to d.path (+ selected child folder)
  const colPaths = useMemo(() => {
    if (!d || view !== "columns") return [];
    const cur = d.path, home = d.home || "";
    const underHome = home && (cur === home || (cur.toLowerCase().startsWith(home.toLowerCase()) && (cur[home.length] === "/" || cur[home.length] === "\\")));
    const root = underHome ? home : (sep === "\\" ? (cur.slice(0, 3)) : "/");
    const rest = cur.slice(root.length).split(/[\\/]/).filter(Boolean);
    const chain = [root];
    let acc = root;
    for (const part of rest) { acc = joinPath(acc, part, sep); chain.push(acc); }
    return chain.slice(-5);                                                    // keep last 5 levels snappy & legible
  }, [d, view, sep]);

  // Populate any uncached ancestor columns for Miller view
  useEffect(() => {
    if (view !== "columns" || !colPaths.length) return;
    let alive = true;
    const missing = colPaths.filter((p) => !colCache.current.has(p));
    if (missing.length) {
      Promise.all(missing.map((p) => api(listUrl(p, hidden)).then((r) => colCache.current.set(p, r)).catch(() => {}))).then(() => { if (alive) setColTick((x) => x + 1); });
    }
    if (colWrap.current) colWrap.current.scrollLeft = colWrap.current.scrollWidth;
    return () => { alive = false; };
  }, [view, colPaths.join("|"), hidden, colTick]);

  // Focus helpers for inline inputs
  useEffect(() => { if (mkOpen && mkIn.current) { mkIn.current.focus(); mkIn.current.select(); } }, [mkOpen]);
  useEffect(() => { if (ren && renIn.current) { renIn.current.focus(); renIn.current.select(); } }, [ren && ren.old]);
  useEffect(() => { if (editPath && pathIn.current) { pathIn.current.focus(); pathIn.current.select(); } }, [editPath]);

  // Create new folder
  const openMkdir = () => { if (!d) return; setRen(null); setMkName("untitled folder"); setMkOpen(true); };
  const submitMkdir = async (e) => {
    if (e) e.preventDefault();
    const name = mkName.trim();
    if (!d || !name || mkBusy) return;
    setMkBusy(true);
    try {
      const r = await doPost("fs/mkdir", { path: d.path, name });
      colCache.current.delete(d.path);
      setMkOpen(false);
      toast("Created " + name);
      if (dirs) goTo(r.path); else fetchDir(d.path, { push: false, selectName: r.name });
    } catch (x) {
      toast(x.message || "Cannot create folder", "bad");
    } finally {
      setMkBusy(false);
    }
  };

  // Inline rename
  const startRename = (name) => { if (!d || !name) return; setMkOpen(false); setRen({ old: name, val: name }); };
  const submitRename = async (e) => {
    if (e) e.preventDefault();
    if (!d || !ren) return;
    const next = ren.val.trim();
    if (!next || next === ren.old) { setRen(null); return; }
    try {
      await doPost("fs/rename", { path: d.path, old: ren.old, name: next });
      colCache.current.delete(d.path);
      setRen(null);
      toast("Renamed to " + next);
      fetchDir(d.path, { push: false, selectName: next });
    } catch (x) {
      toast(x.message || "Cannot rename", "bad");
    }
  };

  // Jump to typed path
  const openPathEdit = () => { if (!d) return; setPathDraft(d.path); setEditPath(true); };
  const submitPathEdit = (e) => {
    e.preventDefault();
    const p = pathDraft.trim();
    setEditPath(false);
    if (p && (!d || p !== d.path)) goTo(p);
  };

  // What will be picked when clicking the primary button
  const pickedTarget = useMemo(() => {
    if (!d) return "";
    if (searching) {
      const hit = searchItems.find((x) => x.path === sel);
      if (hit) {
        if (dirs) return hit.dir ? hit.path : (parentOf(hit.path, sep) || d.path);
        return hit.dir ? "" : hit.path;
      }
      return dirs ? d.path : "";
    }
    const item = listItems.find((x) => x.name === sel);
    if (dirs) return item && item.dir ? joinPath(d.path, item.name, sep) : d.path;
    return item && !item.dir ? joinPath(d.path, item.name, sep) : "";
  }, [d, searching, searchItems, listItems, sel, dirs, sep]);

  const finishPick = (target) => {
    const p = target || pickedTarget;
    if (!p) return;
    saveRecent(dirs ? p : (parentOf(p, sep) || p));
    setRecent(loadRecent());
    onPick(p);
  };

  const toggleSort = (k) => setSort((s) => (s.k === k ? { k, dir: -s.dir } : { k, dir: k === "name" ? 1 : -1 }));

  // Keyboard navigation across the whole Finder dialog
  const onKeyDown = (e) => {
    const mod = e.metaKey || e.ctrlKey, k = e.key, low = k.toLowerCase();
    const inInput = /^(INPUT|TEXTAREA)$/.test((e.target || {}).tagName || "");
    if (k === "Escape") {
      if (mkOpen) { e.preventDefault(); e.stopPropagation(); setMkOpen(false); return; }
      if (ren) { e.preventDefault(); e.stopPropagation(); setRen(null); return; }
      if (editPath) { e.preventDefault(); e.stopPropagation(); setEditPath(false); return; }
      if (searching) { e.preventDefault(); e.stopPropagation(); setQ(""); setFound(null); return; }
      return;                                                                  // let Modal's escPush close the dialog
    }
    if (mod && low === "f") { e.preventDefault(); searchIn.current && searchIn.current.focus(); searchIn.current && searchIn.current.select(); return; }
    if ((mod && e.shiftKey && low === "g") || (e.ctrlKey && low === "l")) { e.preventDefault(); openPathEdit(); return; }
    if ((mod && e.shiftKey && low === "n") || (e.altKey && low === "n")) { e.preventDefault(); openMkdir(); return; }
    if (mod && e.shiftKey && (k === "." || k === ">")) { e.preventDefault(); toggleHidden(); return; }
    if (mod && k === "Enter" && pickedTarget) { e.preventDefault(); finishPick(pickedTarget); return; }
    const inSearch = e.target === searchIn.current;
    if (inInput && !(inSearch && (k === "ArrowDown" || k === "ArrowUp" || k === "Enter"))) return;

    const rows = searching ? searchItems : listItems;
    const keyOf = (x) => (searching ? x.path : x.name);
    const idx = rows.findIndex((x) => keyOf(x) === sel);

    if (k === "ArrowDown" || k === "ArrowUp") {
      if (!rows.length) return;
      e.preventDefault();
      const next = idx < 0 ? (k === "ArrowDown" ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, idx + (k === "ArrowDown" ? 1 : -1)));
      setSel(keyOf(rows[next]));
      const host = view === "columns" && !searching ? colWrap.current : listWrap.current;
      const el = host && host.querySelector('[data-fbi="' + CSS.escape(keyOf(rows[next])) + '"]');
      if (el) el.scrollIntoView({ block: "nearest" });
      return;
    }
    if (k === "Enter") {
      if (idx < 0) { if (dirs && pickedTarget) { e.preventDefault(); finishPick(pickedTarget); } return; }
      e.preventDefault();
      const it = rows[idx];
      if (it.dir) goTo(searching ? it.path : joinPath(d.path, it.name, sep));
      else finishPick(searching ? it.path : joinPath(d.path, it.name, sep));
      return;
    }
    if (k === "ArrowRight" && idx >= 0 && rows[idx].dir) {
      e.preventDefault();
      goTo(searching ? rows[idx].path : joinPath(d.path, rows[idx].name, sep));
      return;
    }
    if ((k === "ArrowLeft" || k === "Backspace") && !searching && d && d.parent) {
      e.preventDefault();
      goUp();
      return;
    }
    if (k === "F2" && !searching && sel) { e.preventDefault(); startRename(sel); }
  };

  // Breadcrumb segments
  const crumbs = useMemo(() => {
    if (!d) return [];
    const cur = d.path, home = d.home || "";
    const under = home && (cur === home || (cur.toLowerCase().startsWith(home.toLowerCase()) && (cur[home.length] === "/" || cur[home.length] === "\\")));
    const out = [];
    if (under) {
      out.push({ label: "Home", path: home, home: true });
      const parts = cur.slice(home.length).split(/[\\/]/).filter(Boolean);
      let acc = home;
      for (const p of parts) { acc = joinPath(acc, p, sep); out.push({ label: p, path: acc }); }
    } else if (sep === "\\") {
      const parts = cur.split("\\").filter(Boolean);
      let acc = "";
      for (const p of parts) { acc = acc ? acc + "\\" + p : p + "\\"; out.push({ label: p, path: acc }); }
    } else {
      out.push({ label: "/", path: "/" });
      const parts = cur.split("/").filter(Boolean);
      let acc = "";
      for (const p of parts) { acc += "/" + p; out.push({ label: p, path: acc }); }
    }
    return out;
  }, [d, sep]);

  const headTitle = title || (dirs ? "Choose a folder" : "Choose a file");
  const curName = d ? baseName(pickedTarget || d.path) : "";

  if (!d && err) {
    return html`<${Modal} wide=${true} close=${close}><h1>${headTitle}</h1>
      <p class="tag bad">${err}</p>
      <div class="row" style="margin-top:14px"><span class="grow"></span><button class="btn" onClick=${() => goTo("")}>Go to Home</button><button class="btn" onClick=${close}>Close</button></div><//>`;
  }

  return html`<${Modal} wide=${true} close=${close}>
    <div class="fbr" onKeyDown=${onKeyDown}>
      <div class="fbr-top">
        <div class="fbr-nav">
          <button type="button" class="ibtn sm" disabled=${!canBack} title="Back" aria-label="Back" onClick=${goBack}>${Ic("left", 15)}</button>
          <button type="button" class="ibtn sm" disabled=${!canFwd} title="Forward" aria-label="Forward" onClick=${goFwd}>${Ic("right", 15)}</button>
          <button type="button" class="ibtn sm" disabled=${!d || !d.parent} title="Parent folder (←)" aria-label="Parent folder" onClick=${goUp}>${Ic("up", 15)}</button>
        </div>
        <div class="fbr-title" title=${d ? d.path : ""}>${headTitle}</div>
        <div class="fbr-view" role="group" aria-label="View mode">
          <button type="button" class=${view === "list" ? "on" : ""} title="List view" aria-pressed=${view === "list"} onClick=${() => setViewMode("list")}>${Ic("list", 14)}</button>
          <button type="button" class=${view === "columns" ? "on" : ""} title="Column view (Miller columns)" aria-pressed=${view === "columns"} onClick=${() => setViewMode("columns")}>${Ic("splitr", 14)}</button>
        </div>
        <div class="fbr-search">
          ${Ic("search", 13)}
          <input ref=${searchIn} type="text" placeholder="Search…" value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="Search files and folders"/>
          ${q && html`<button type="button" class="fbr-clr" aria-label="Clear search" onClick=${() => { setQ(""); setFound(null); searchIn.current && searchIn.current.focus(); }}>${Ic("x", 12)}</button>`}
        </div>
        <button type="button" class="ibtn sm" title="Close (Esc)" aria-label="Close" onClick=${close}>${Ic("x", 15)}</button>
      </div>

      <div class="fbr-pathbar">
        ${editPath
          ? html`<form class="fbr-pathform" onSubmit=${submitPathEdit}>
              <input ref=${pathIn} class="mono" value=${pathDraft} placeholder="/path/to/folder or ~/…" onInput=${(e) => setPathDraft(e.target.value)} onBlur=${() => setEditPath(false)}/>
              <button type="submit" class="btn sm acc" onMouseDown=${(e) => e.preventDefault()}>Go</button>
            </form>`
          : html`<div class="fbr-crumbs" onClick=${(e) => { if (e.target === e.currentTarget) openPathEdit(); }} title="Click a folder, or click empty space / ⌘⇧G to type a path">
              ${crumbs.map((c, idx) => html`${idx > 0 && html`<span class="fbr-sep">${Ic("right", 11)}</span>`}<button type="button" class=${"fbr-crumb" + (idx === crumbs.length - 1 ? " cur" : "")} onClick=${() => goTo(c.path)}>${c.home && Ic("home", 12)}<span>${c.label}</span></button>`)}
            </div>
            <button type="button" class="ibtn sm" title="Go to path (⌘⇧G / Ctrl+L)" aria-label="Go to path" onClick=${openPathEdit}>${Ic("edit", 13)}</button>`}
      </div>

      <div class="fbr-body">
        <aside class="fbr-side" aria-label="Places">
          ${d && d.places && d.places.length > 0 && html`<div class="fbr-sec">Favorites</div>
            ${d.places.map((pl) => html`<button type="button" key=${pl.path} class=${"fbr-pl" + (d.path === pl.path && !searching ? " on" : "")} onClick=${() => goTo(pl.path)} title=${pl.path}>${Ic(pl.ic || "folder", 14)}<span>${pl.name}</span></button>`)}`}
          ${d && d.locations && d.locations.length > 0 && html`<div class="fbr-sec">Locations</div>
            ${d.locations.map((pl) => html`<button type="button" key=${pl.path} class=${"fbr-pl" + (d.path === pl.path && !searching ? " on" : "")} onClick=${() => goTo(pl.path)} title=${pl.path}>${Ic(pl.ic || "server", 14)}<span>${pl.name}</span></button>`)}`}
          ${recent.length > 0 && html`<div class="fbr-sec">Recent</div>
            ${recent.map((r) => html`<button type="button" key=${r.path} class=${"fbr-pl" + (d && d.path === r.path && !searching ? " on" : "")} onClick=${() => goTo(r.path)} title=${r.path}>${Ic("clock", 13)}<span>${r.name}</span></button>`)}`}
        </aside>

        <div class="fbr-main">
          ${searching && html`<div class="fbr-scope">
            <span class="small mute">Search:</span>
            <button type="button" class=${"fbr-sc" + (scope === "here" ? " on" : "")} onClick=${() => setScope("here")}>${d ? baseName(d.path) : "This folder"}</button>
            <button type="button" class=${"fbr-sc" + (scope === "all" ? " on" : "")} onClick=${() => setScope("all")}>Everywhere</button>
            <span class="grow"></span>
            <span class="small mute">${finding ? "Searching…" : searchItems.length + (found && found.truncated ? "+" : "") + " result" + (searchItems.length === 1 ? "" : "s")}${found && found.indexing ? " · indexing…" : ""}</span>
          </div>`}

          ${mkOpen && html`<form class="fbr-mk" onSubmit=${submitMkdir}>
            ${Ic("folderPlus", 15)}
            <input ref=${mkIn} value=${mkName} placeholder="New folder name (e.g. my-app or a/b)" onInput=${(e) => setMkName(e.target.value)} disabled=${mkBusy}/>
            <button type="submit" class="btn sm acc" disabled=${mkBusy || !mkName.trim()}>${mkBusy ? "Creating…" : "Create"}</button>
            <button type="button" class="btn sm" onClick=${() => setMkOpen(false)}>Cancel</button>
          </form>`}

          ${!d ? html`<div class="fbr-empty"><i class="spin"></i> Loading…</div>`
          : searching ? html`<div class="fbr-list" ref=${listWrap} role="listbox" aria-label="Search results">
              ${!searchItems.length && !finding && html`<div class="fbr-empty">${Ic("search", 22)}<span>No matching ${dirs ? "folders" : "items"} in ${scope === "all" ? "Home" : baseName(d.path)}</span>${scope === "here" && html`<button type="button" class="btn sm" onClick=${() => setScope("all")}>Search Everywhere</button>`}</div>`}
              ${searchItems.map((it) => html`<div key=${it.path} data-fbi=${it.path} role="option" aria-selected=${sel === it.path}
                class=${"fbr-row fbr-hit" + (sel === it.path ? " on" : "")}
                onClick=${() => setSel(it.path)}
                onDblClick=${() => (it.dir ? goTo(it.path) : finishPick(it.path))}>
                <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.dir ? "folder" : "file", 15)}</span>
                <span class="fbr-hitname"><b>${hiText(it.name, q)}</b><small class="mono mute">${hiText(it.rel || shortPath(it.path, d.home), q)}</small></span>
                ${it.dir ? html`<button type="button" class="btn sm fbr-go" title="Open this folder" onClick=${(e) => { e.stopPropagation(); goTo(it.path); }}>Open</button>` : html`<span class="fbr-sz mute small">${fmtSize(it.size)}</span>`}
              </div>`)}
            </div>`
          : view === "columns" ? html`<div class="fbr-cols" ref=${colWrap}>
              ${colPaths.map((cp, ci) => {
                const cd = colCache.current.get(cp);
                const isLast = ci === colPaths.length - 1;
                const nextChild = !isLast ? baseName(colPaths[ci + 1]) : "";
                return html`<div key=${cp} class="fbr-col" role="listbox" aria-label=${baseName(cp)}>
                  ${!cd ? html`<div class="fbr-empty small">Loading…</div>`
                  : !cd.items.length ? html`<div class="fbr-empty small mute">Empty folder</div>`
                  : cd.items.map((it) => {
                      const active = isLast ? sel === it.name : nextChild === it.name;
                      const full = joinPath(cp, it.name, sep);
                      return html`<div key=${it.name} data-fbi=${isLast ? it.name : ""} role="option" aria-selected=${active}
                        class=${"fbr-crow" + (active ? " on" : "") + (!isLast && active ? " trail" : "")}
                        onClick=${() => (it.dir ? goTo(full) : (isLast ? setSel(it.name) : fetchDir(cp, { push: true, selectName: it.name })))}
                        onDblClick=${() => (it.dir ? (dirs ? finishPick(full) : goTo(full)) : finishPick(full))}>
                        <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.dir ? "folder" : "file", 14)}</span>
                        <span class="fbr-cn">${it.name}</span>
                        ${it.dir && html`<span class="fbr-chv">${Ic("right", 12)}</span>`}
                      </div>`;
                    })}
                </div>`;
              })}
            </div>`
          : html`<div class="fbr-list" ref=${listWrap} role="listbox" aria-label="Folder contents">
              <div class="fbr-head">
                <button type="button" class="fbr-hname" onClick=${() => toggleSort("name")}>Name ${sort.k === "name" ? (sort.dir > 0 ? "▲" : "▼") : ""}</button>
                <button type="button" class="fbr-hdate" onClick=${() => toggleSort("mtime")}>Modified ${sort.k === "mtime" ? (sort.dir > 0 ? "▲" : "▼") : ""}</button>
                ${!dirs && html`<button type="button" class="fbr-hsz" onClick=${() => toggleSort("size")}>Size ${sort.k === "size" ? (sort.dir > 0 ? "▲" : "▼") : ""}</button>`}
              </div>
              ${d.parent && html`<div class="fbr-row fbr-up" onClick=${goUp}>
                <span class="fbr-ic">${Ic("up", 14)}</span><span class="fbr-nm mute">..</span>
              </div>`}
              ${listItems.map((it) => {
                const isRen = ren && ren.old === it.name;
                const full = joinPath(d.path, it.name, sep);
                return html`<div key=${it.name} data-fbi=${it.name} role="option" aria-selected=${sel === it.name}
                  class=${"fbr-row" + (sel === it.name ? " on" : "")}
                  onClick=${() => !isRen && setSel(it.name)}
                  onDblClick=${() => !isRen && (it.dir ? goTo(full) : finishPick(full))}>
                  <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.dir ? "folder" : "file", 15)}</span>
                  ${isRen
                    ? html`<form class="fbr-ren" onSubmit=${submitRename} onClick=${(e) => e.stopPropagation()}>
                        <input ref=${renIn} value=${ren.val} onInput=${(e) => setRen({ ...ren, val: e.target.value })} onBlur=${() => setRen(null)}/>
                      </form>`
                    : html`<span class="fbr-nm">${it.name}</span>`}
                  ${!isRen && html`<button type="button" class="ibtn sm fbr-act" title="Rename (F2)" aria-label=${"Rename " + it.name} onClick=${(e) => { e.stopPropagation(); setSel(it.name); startRename(it.name); }}>${Ic("edit", 12)}</button>`}
                  <span class="fbr-dt mute small">${fmtDate(it.mtime)}</span>
                  ${!dirs && html`<span class="fbr-sz mute small">${it.dir ? "—" : fmtSize(it.size)}</span>`}
                </div>`;
              })}
              ${!listItems.length && !loading && html`<div class="fbr-empty">${Ic("folder", 22)}<span>This folder is empty</span><button type="button" class="btn sm" onClick=${openMkdir}>${Ic("folderPlus", 13)} New Folder</button></div>`}
            </div>`}
        </div>
      </div>

      <div class="fbr-foot">
        <button type="button" class="btn sm" title="Create a new folder here (⌘⇧N)" onClick=${openMkdir} disabled=${!d}>${Ic("folderPlus", 14)} New Folder</button>
        <button type="button" class=${"btn sm" + (hidden ? " fbr-on" : "")} title="Show or hide dotfiles (⌘⇧.)" aria-pressed=${hidden} onClick=${toggleHidden}>${Ic("eye", 13)} ${hidden ? "Hidden on" : "Hidden"}</button>
        <span class="fbr-chosen mono small mute" title=${pickedTarget || (d && d.path) || ""}>${d ? shortPath(pickedTarget || d.path, d.home) : ""}${d && d.truncated ? " (first 1000)" : ""}</span>
        <button type="button" class="btn" onClick=${close}>Cancel</button>
        <button type="button" class="btn acc" disabled=${!pickedTarget} onClick=${() => finishPick(pickedTarget)}>${dirs ? (curName ? 'Choose "' + curName.slice(0, 22) + (curName.length > 22 ? "…" : "") + '"' : "Choose folder") : "Open"}</button>
      </div>
    </div>
  <//>`;
}
