/* AI Hub web app. Preact + htm from CDN (no build step, no eval -> strict CSP). All data from /api/v1. */
const { html, render, useState, useEffect, useRef, useCallback } = window.htmPreact;

// ---------- api / state
const BASE = ((document.getElementById("base") || {}).content || "").replace(/\/+$/, ""); // path prefix behind a reverse proxy ("" when served at the root)
const U = (p) => BASE + p;
const tok = () => { try { return localStorage.getItem("aihub_token") || sessionStorage.getItem("aihub_token"); } catch { return null; } };
const keepToken = (t, remember) => { try { sessionStorage.removeItem("aihub_token"); localStorage.removeItem("aihub_token"); (remember ? localStorage : sessionStorage).setItem("aihub_token", t); } catch {} };
async function api(path, opt = {}) {
  const h = { "Content-Type": "application/json" };
  if (tok()) h.Authorization = "Bearer " + tok();
  const r = await fetch(U("/api/v1" + path), { ...opt, headers: h, body: opt.body ? JSON.stringify(opt.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof j.detail === "string" ? j.detail : r.statusText || "Request failed");
  return j;
}
const subs = new Set();
const store = { me: null, route: location.hash.slice(1) || "/", toast: null };
const set = (p) => { Object.assign(store, p); subs.forEach((f) => f({})); };
const useStore = () => { const [, f] = useState({}); useEffect(() => { subs.add(f); return () => subs.delete(f); }, []); return store; };
addEventListener("hashchange", () => { const old = store.route.split("?")[0], now = location.hash.slice(1) || "/"; set({ route: now }); if (old !== now.split("?")[0]) scrollTo(0, 0); });   // a filter / tab / group click on the same page keeps the scroll position
let tt; const toast = (m, err) => { set({ toast: { m, err } }); clearTimeout(tt); tt = setTimeout(() => set({ toast: null }), 3200); };
const MARK = html`<svg class="mark" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="lg-a" pathLength="1" d="M4.5 20 10.2 7.6a2 2 0 0 1 3.6 0L19.5 20"/><circle class="lg-d" cx="12" cy="15.6" r="1.5" fill="currentColor" stroke="none"/></svg>`;
const FAVICON0 = (document.getElementById("favicon") || {}).href;
function setFavicon(url) {
  const l = document.getElementById("favicon"); if (!l) return;
  const put = (h, t) => { l.removeAttribute("type"); if (t) l.type = t; l.href = h; };
  if (!url) return put(FAVICON0);
  const im = new Image(); // fit the logo into a square canvas (keep ratio) so the tab does not squash it
  im.onload = () => { try {
    const w = im.naturalWidth || 1, h = im.naturalHeight || 1, S = 64, k = Math.min(S / w, S / h);
    const c = document.createElement("canvas"); c.width = c.height = S;
    c.getContext("2d").drawImage(im, (S - w * k) / 2, (S - h * k) / 2, w * k, h * k);
    put(c.toDataURL("image/png"), "image/png");
  } catch { put(url); } };
  im.onerror = () => put(FAVICON0);
  im.src = url;
}
async function loadBrand() { try { const m = await api("/meta"); set({ brand: m }); document.title = m.name; setFavicon(m.logo_url); document.documentElement.dataset.accent = m.theme || "blue"; } catch {} }
async function loadMe() { try { const me = tok() ? await api("/auth/me") : null; let showGroups = false; if (me) { try { showGroups = (await api("/groups/capabilities")).show_page; } catch {} } set({ me, showGroups }); } catch { try { localStorage.removeItem("aihub_token"); } catch {} set({ me: null }); } }
const initials = (n) => (String(n || "?").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("") || "?").toUpperCase();
const hue = (n) => { let h = 0; for (const c of String(n)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const shown = (p) => (p && (p.display_name || p.username)) || "";
const Avatar = ({ p, size = 32 }) => p && p.avatar_url ? html`<img decoding="async" class="av" src=${p.avatar_url} alt="" width=${size} height=${size} style=${`width:${size}px;height:${size}px`} loading="lazy" />`
  : html`<span class="av" aria-hidden="true" style=${`width:${size}px;height:${size}px;font-size:${Math.round(size * .4)}px;background:hsl(${hue(p && p.username)} 55% 45%)`}>${initials(shown(p))}</span>`;
const can = (perm) => !!(store.me ? store.me.permissions.includes(perm) : store.brand && (store.brand.anonymous_perms || []).includes(perm));
// Download through the API in parallel Range chunks (same idea as `aihub download`): the first request tells the size, the rest run 4 at a time.
async function fetchChunks(url, headers, onProgress, chunk = 4 << 20, workers = 4) {
  const bad = async (r) => { let m = r.statusText || "Download failed"; try { m = (await r.json()).detail || m; } catch (e) {} return new Error(m); };
  const first = await fetch(url, { headers: { ...headers, Range: `bytes=0-${chunk - 1}` } });
  if (!first.ok) throw await bad(first);
  const part0 = await first.blob(), cr = first.headers.get("Content-Range") || "", rev = first.headers.get("X-Aihub-Rev");
  const total = first.status === 206 && /\/(\d+)$/.test(cr) ? +cr.split("/")[1] : part0.size;
  if (first.status !== 206 || total <= part0.size) { onProgress && onProgress(1); return part0; }
  const n = Math.ceil(total / chunk), parts = new Array(n); parts[0] = part0; let done = part0.size, next = 1;
  onProgress && onProgress(done / total);
  const lane = async () => {
    while (next < n) {
      const i = next++, a = i * chunk, b = Math.min(total, a + chunk) - 1;
      for (let t = 0; ; t++) {
        try {
          const r = await fetch(url, { headers: { ...headers, Range: `bytes=${a}-${b}` } });
          if (r.status !== 206) throw await bad(r);
          if (rev && r.headers.get("X-Aihub-Rev") !== rev) throw new Error("The package changed while downloading; try again");
          const bl = await r.blob(); if (bl.size !== b - a + 1) throw new Error("Short chunk");
          parts[i] = bl; done += bl.size; onProgress && onProgress(done / total); break;
        } catch (e) { if (t >= 3) throw e; await new Promise((s) => setTimeout(s, 400 * 2 ** t)); }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workers, n - 1) }, lane));
  return new Blob(parts, { type: "application/gzip" });
}
function saveBlob(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }
const nav = (p) => (location.hash = "#" + p);
const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n || 0));
const ago = (t) => { const s = Date.now() / 1000 - t; return s < 3600 ? Math.max(1, s / 60 | 0) + "m ago" : s < 86400 ? (s / 3600 | 0) + "h ago" : s < 2592000 ? (s / 86400 | 0) + "d ago" : new Date(t * 1000).toLocaleDateString(); };
// navigator.clipboard only exists on HTTPS / localhost; on plain http (or a denied permission) fall back to a hidden textarea
const writeClip = async (t) => {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(t); return true; } } catch {}
  const a = document.createElement("textarea"); a.value = t; a.setAttribute("readonly", ""); a.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.appendChild(a); a.select(); a.setSelectionRange(0, t.length);
  let ok = false; try { ok = document.execCommand("copy"); } catch {} a.remove(); return ok;
};
const copy = async (t) => { const ok = await writeClip(t); ok ? toast("Copied") : toast("Copy failed", 1); return ok; };
function useLoad(fn, deps) {
  const [s, setS] = useState({ loading: true });
  // keep the previous data visible while a new request is in flight (no flash, controls keep their options)
  useEffect(() => { let on = 1; setS((p) => ({ d: p.d, loading: true })); fn().then((d) => on && setS({ d }), (e) => on && setS({ e: e.message })); return () => { on = 0; }; }, deps);
  return s;
}
const debounced = (v, ms = 250) => { const [x, setX] = useState(v); useEffect(() => { const t = setTimeout(() => setX(v), ms); return () => clearTimeout(t); }, [v]); return x; };

// ---------- small components
const Search = ({ value, onInput, ph = "Search skills, agents, MCP servers…" }) => html`<div class="search">
  <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="9" r="6"/><path d="M14 14l4 4"/></svg>
  <input class="field" type="search" value=${value} placeholder=${ph} aria-label="Search" aria-keyshortcuts="/" onInput=${(e) => onInput(e.target.value)} /></div>`;
const Cmd = ({ text }) => { const [ok, setOk] = useState(false); const go = async () => { if (await copy(text)) { setOk(true); setTimeout(() => setOk(false), 1600); } }; return html`<div class="cmd"><code>${text}</code><button class="btn sec sm" aria-live="polite" onClick=${go}>${ok ? "Copied ✓" : "Copy"}</button></div>`; };
const Empty = ({ t, d }) => html`<div class="empty"><h3>${t}</h3><p>${d}</p></div>`;
const Err = ({ e }) => html`<${Empty} t="Something went wrong" d=${e} />`;
const Skels = ({ n = 6 }) => html`<div class="grid">${Array.from({ length: n }, (_, i) => html`<div class="skel" key=${i}></div>`)}</div>`;
const Stars = ({ r }) => r ? html`<span>★ ${r}</span>` : null;
const TYPE = { skill: "blue", agent: "green", mcp: "orange", tool: "", setup: "red", bot: "blue", service: "green" };
const Pkg = ({ p, i = 0 }) => html`<a class="card pkg" style=${"--i:" + Math.min(i, 12)} href=${"#/package/" + p.name}>
  <div class="row"><h3>${p.name}</h3><span class="sp"></span>${p.visibility === "private" && html`<span class="badge orange" title="Only people you share it with can see this">private</span>`}<span class=${"badge " + (TYPE[p.type] || "")}>${p.type}</span></div>
  <p>${p.description || "No description"}</p>
  <div class="meta"><span>v${p.latest_version || "–"}</span><span>↓ ${fmt(p.downloads)}</span><${Stars} r=${p.rating && p.rating.avg} /></div></a>`;

// ---------- pages
// ---------- motion helpers (all JS-driven motion is skipped under prefers-reduced-motion)
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const revealIO = "IntersectionObserver" in window && !reduced ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); revealIO.unobserve(e.target); } }), { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }) : null;
// call once per page component: marks every .rv element visible as it scrolls into view
const useReveal = () => useEffect(() => { document.querySelectorAll(".rv:not(.in)").forEach((el) => (revealIO ? revealIO.observe(el) : el.classList.add("in"))); });

function Count({ to }) {
  const ref = useRef(), shown = useRef(null);       // shown = number on screen once revealed: a later change rolls from it, not from 0
  useEffect(() => {
    const el = ref.current, n = Number(to) || 0; if (!el) return;
    if (reduced || !("IntersectionObserver" in window)) { el.textContent = fmt(n); shown.current = n; return; }
    let raf; const roll = (a, ms) => { const t0 = performance.now(); el.classList.remove("bump"); if (shown.current !== null && n !== a) { void el.offsetWidth; el.classList.add("bump"); }
      const step = (t) => { const k = Math.min(1, (t - t0) / ms), x = Math.round(a + (n - a) * (1 - Math.pow(1 - k, 3))); el.textContent = fmt(x); shown.current = x; if (k < 1) raf = requestAnimationFrame(step); }; raf = requestAnimationFrame(step); };
    if (shown.current !== null) { roll(shown.current, 700); return () => cancelAnimationFrame(raf); }
    const ob = new IntersectionObserver((es) => { if (!es[0].isIntersecting) return; ob.disconnect(); roll(0, 900); });
    el.textContent = fmt(0); ob.observe(el); return () => { ob.disconnect(); cancelAnimationFrame(raf); };
  }, [to]);
  return html`<span ref=${ref}></span>`;           // no vdom children: the effect owns the text, so a re-render (e.g. the Copy toast) cannot touch it
}

const since = (t) => { const s = Date.now() / 1000 - t; return s < 45 ? "just now" : ago(t); };
const VERB = { install: "installed", use: "used", update: "updated", publish: "published" };
function Activity({ onNew }) {
  const [items, setItems] = useState(null), [err, setErr] = useState(null), [, tick] = useState(0); const seen = useRef(new Set());
  useEffect(() => {
    let on = 1;
    const load = async () => {
      if (document.hidden) return;
      try { const r = await api("/activity"); if (!on) return;
        const rows = r.items.map((i) => ({ ...i, k: i.package + i.kind + i.ts })); const first = seen.current.size === 0;
        const marked = rows.map((x) => ({ ...x, fresh: !first && !seen.current.has(x.k) })); setItems(marked); rows.forEach((x) => seen.current.add(x.k)); setErr(null);
        if (onNew && marked.some((x) => x.fresh)) onNew();
      } catch (e) { if (on) setErr(e.message); }
    };
    load(); const poll = setInterval(load, 20000), clock = setInterval(() => !document.hidden && tick((n) => n + 1), 30000);
    const vis = () => { if (!document.hidden) load(); }; document.addEventListener("visibilitychange", vis);
    return () => { on = 0; clearInterval(poll); clearInterval(clock); document.removeEventListener("visibilitychange", vis); };
  }, []);
  return html`<aside class="feed" aria-label="Live activity"><div class="feed-h"><h3>Happening now</h3><span class="live" title="Refreshes while this tab is open">live</span></div>
    ${err ? html`<p class="mut sm feed-e">Activity is unavailable right now.</p>` : !items ? html`<div class="feed-l">${[0, 1, 2, 3, 4].map((i) => html`<div class="skel line" key=${i}></div>`)}</div>` :
      !items.length ? html`<p class="mut sm feed-e">Nothing yet. Publishes, installs and usage show up here as they happen.</p>` :
      html`<ul class="feed-l">${items.slice(0, 6).map((x, n) => html`<li key=${x.k} class=${x.fresh ? "fresh" : ""} style=${"--i:" + n}>
        <span class=${"badge " + (TYPE[x.type] || "")}>${x.type}</span><a href=${"#/package/" + x.package}>${x.package}</a><span class="v">${VERB[x.kind] || x.kind}${x.kind === "publish" && x.version ? " " + x.version : ""}</span><time class="mut3">${since(x.ts)}</time></li>`)}</ul>`}</aside>`;
}

// pointer light on the carousel (fine pointers only): ONE listener, rAF-throttled, writes two CSS vars on the hovered .sheen
const fine = !reduced && matchMedia("(hover: hover) and (pointer: fine)").matches;
function useSheen() {
  const fn = useRef(null);
  if (fine && !fn.current) { let raf = 0, ev = null;
    fn.current = (e) => { ev = e; if (raf) return; raf = requestAnimationFrame(() => { raf = 0; const el = ev.target.closest && ev.target.closest(".sheen"); if (!el) return;
      const r = el.getBoundingClientRect(); el.style.setProperty("--mx", ((ev.clientX - r.left) / r.width * 100).toFixed(1) + "%"); el.style.setProperty("--my", ((ev.clientY - r.top) / r.height * 100).toFixed(1) + "%"); }); }; }
  return fn.current;
}
const TINT = { skill: "var(--blue)", agent: "var(--green)", mcp: "var(--orange)", tool: "var(--tint-d)", setup: "var(--red)", bot: "var(--tint-a)", service: "var(--tint-b)" };
const Glyph = ({ p, big }) => html`<span class=${"ft-ico" + (big ? " big" : "")} style=${"--tc:" + (TINT[p.type] || "var(--blue)")} aria-hidden="true">${(p.name || "?").replace(/^aihub-/, "").charAt(0).toUpperCase()}</span>`;
const FT_MS = 7000;
// featured packages (Admin > Settings > Home page): a snap-scroll carousel that advances when the active dot's fill animation ends,
// so pausing (hover, focus, hidden tab, off screen) is just animation-play-state; no timers. Older hubs without /highlights: nothing shown.
function Highlights() {
  const h = useLoad(() => api("/highlights").catch(() => null), []);
  const d = h.d, items = (d && d.items) || [];
  if (!items.length || d.style === "off") return null;
  const head = html`<div class="gap row rv"><h2>${d.pinned ? "Featured" : "Popular right now"}</h2><span class="sp"></span>${!d.pinned && html`<a href="#/browse?sort=downloads">See all</a>`}</div>`;
  if (d.style === "cards") return html`${head}<div class="ft-cards rv">${items.map((p, i) => html`<a key=${p.name} class="ft-card sheen" style=${"--i:" + i} href=${"#/package/" + p.name}>
    <${Glyph} p=${p} /><div class="ft-t"><b>${p.name}</b><span>${p.description || "No description"}</span></div><span class="mut3 xs">v${p.latest_version || "–"}</span></a>`)}</div>`;
  return html`${head}<${Slides} items=${items} />`;
}
function Slides({ items }) {
  const track = useRef(), box = useRef(), aim = useRef(-1); const [at, setAt] = useState(0), [hold, setHold] = useState(false), [off, setOff] = useState(false), [hid, setHid] = useState(document.hidden);
  const go = (i) => { const t = track.current; if (!t) return; const n = (i + items.length) % items.length, el = t.children[n]; if (el) { aim.current = n; t.scrollTo({ left: el.offsetLeft, behavior: reduced ? "auto" : "smooth" }); } setAt(n); };
  useEffect(() => {
    const t = track.current, b = box.current; if (!t || !("IntersectionObserver" in window)) return;
    // slides passed on the way to a target (go) are ignored until the target arrives; a swipe (no target) is followed as is
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (!e.isIntersecting) return; const i = +e.target.dataset.i;
      if (aim.current < 0 || aim.current === i) { aim.current = -1; setAt(i); } }), { root: t, threshold: 0.6 });
    [...t.children].forEach((c) => io.observe(c));
    const vis = new IntersectionObserver(([e]) => setOff(!e.isIntersecting)); vis.observe(b);
    const tab = () => setHid(document.hidden); tab(); document.addEventListener("visibilitychange", tab);
    return () => { io.disconnect(); vis.disconnect(); document.removeEventListener("visibilitychange", tab); };
  }, [items.length]);
  const key = (e) => { if (e.key === "ArrowRight") { e.preventDefault(); go(at + 1); } else if (e.key === "ArrowLeft") { e.preventDefault(); go(at - 1); } };
  const paused = hold || off || hid || items.length < 2, sheen = useSheen();
  return html`<section ref=${box} class="ft rv" data-paused=${paused ? "1" : null} role="region" aria-roledescription="carousel" aria-label="Featured packages" tabindex="0" onKeyDown=${key} onPointerMove=${sheen}
      onPointerEnter=${() => setHold(true)} onPointerLeave=${() => setHold(false)} onFocusIn=${() => setHold(true)} onFocusOut=${(e) => !e.currentTarget.contains(e.relatedTarget) && setHold(false)}>
    <div class="ft-track" ref=${track} onPointerDown=${() => (aim.current = -1)} onWheel=${() => (aim.current = -1)} onTouchStart=${() => (aim.current = -1)}>${items.map((p, i) => html`<article key=${p.name} class=${"ft-slide sheen" + (i === at ? " on" : "")} data-i=${i} aria-roledescription="slide" aria-label=${(i + 1) + " of " + items.length + ": " + p.name} inert=${i !== at} style=${"--tc:" + (TINT[p.type] || "var(--blue)") + ";cursor:pointer"} onClick=${(e) => { if (!e.target.closest("a,button,input,.ft-cmd")) location.hash = "#/package/" + p.name; }}>
      <div class="ft-copy"><div class="row ft-eye"><span class=${"badge " + (TYPE[p.type] || "")}>${p.type}</span>${p.category && html`<span class="mut3 xs">${p.category}</span>`}</div>
        <h3><a href=${"#/package/" + p.name}>${p.name}</a></h3><p>${p.description || "No description"}</p>
        <div class="meta"><span>v${p.latest_version || "–"}</span><span>↓ ${fmt(p.downloads)}</span><${Stars} r=${p.rating && p.rating.avg} />${p.updated && html`<span>updated ${ago(p.updated)}</span>`}</div>
        <div class="ft-cmd"><${Cmd} text=${"aihub install " + p.name} /></div></div>
      <${Glyph} p=${p} big=${1} /></article>`)}</div>
    ${items.length > 1 && html`<div class="ft-bar"><button class="ft-arw" aria-label="Previous" onClick=${() => go(at - 1)}><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 2 4 7l5 5"/></svg></button>
      <div class="ft-dots" role="group" aria-label="Choose slide">${items.map((p, i) => html`<button key=${p.name} class=${i === at ? "on" : ""} aria-label=${"Show " + p.name} aria-current=${i === at} onClick=${() => go(i)}>${i === at && html`<i style=${"animation-duration:" + FT_MS + "ms"} onAnimationEnd=${() => go(at + 1)}></i>`}</button>`)}</div>
      <button class="ft-arw" aria-label="Next" onClick=${() => go(at + 1)}><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m5 2 5 5-5 5"/></svg></button></div>`}</section>`;
}

const catClass = (n) => ["a", "b", "c", "d", "e", "f"][n] || "x";
function Home() {
  const [q, setQ] = useState("");
  const m = useLoad(() => api("/meta"), []);
  const top = useLoad(() => api("/packages?sort=downloads&per_page=6"), []);
  const recent = useLoad(() => api("/packages?sort=updated&per_page=8"), []);
  const spo = useLoad(() => api("/spaces/overview").catch(() => null), []);
  const [bump, setBump] = useState(0);            // new events in the feed -> refresh the numbers (at most once per feed poll)
  const ov = useLoad(() => bump ? api("/stats/overview").catch(() => null) : Promise.resolve(null), [bump]);
  const o = ov.d || (m.d && m.d.overview) || {}; const sps = ((spo.d && spo.d.top) || []).slice(0, 6);
  const onNew = useCallback(() => setBump((n) => n + 1), []);
  useReveal();
  return html`<div class="home">
    <section class="hero"><div class="hero-copy"><h1>Install what your AI needs.</h1>
      <p class="lead">Find skills, agents and MCP servers for Claude Code, Codex and OpenCode, then install them with one command.</p>
      <form class="search" onSubmit=${(e) => { e.preventDefault(); nav("/browse?q=" + encodeURIComponent(q)); }}><${Search} value=${q} onInput=${setQ} /></form></div>
      <${Activity} onNew=${onNew} /></section>
    <${Highlights} />
    <div class="stats3 rv"><div class="stat" style=${"--n:"+Math.max(3,fmt(Number(o.packages)||0).length)}><b><${Count} to=${o.packages} /></b><span>Packages</span></div><div class="stat" style=${"--n:"+Math.max(3,fmt(Number(o.versions)||0).length)}><b><${Count} to=${o.versions} /></b><span>Releases</span></div>
      <div class="stat" style=${"--n:"+Math.max(3,fmt(Number(o.downloads)||0).length)}><b><${Count} to=${o.downloads} /></b><span>Downloads</span></div><div class="stat" style=${"--n:"+Math.max(3,fmt(Number(o.users)||0).length)}><b><${Count} to=${o.users} /></b><span>People</span></div></div>
    ${sps.length ? html`<div class="gap row rv"><h2>Space highlights</h2><span class="sp"></span><a href="#/spaces">All spaces</a></div>
    <div class="bento">${sps.map((s, n) => html`<a key=${s.ref} href=${"#/s/" + s.ref} class=${"tile rv t-" + catClass(n)} style=${"--d:" + n * 70 + "ms"}>
      <div class="tile-in"><span class="badge">${SKIND[s.kind] || s.kind}</span><h3>${s.title}</h3><p>${s.description || s.ref}</p></div>
      <span class="tile-n"><b>${fmt(s.views)}</b> views</span></a>`)}</div>` : null}
    <div class="gap row rv"><h2>Trending</h2><span class="sp"></span><a href="#/browse?sort=downloads">See all</a></div>
    <div style="margin-top:20px">${top.loading && !top.d ? html`<${Skels} n=3 />` : top.e ? html`<${Err} e=${top.e} />` :
      top.d.items.length ? html`<div class="grid">${top.d.items.map((p, i) => html`<${Pkg} p=${p} i=${i} key=${p.name} />`)}</div>` :
      html`<${Empty} t="Nothing here yet" d="Publish the first package with aihub dev publish." />`}</div>
    ${recent.d && recent.d.items.length ? html`<div class="gap rv"><h2>Recently updated</h2></div>
      <div class="strip rv">${recent.d.items.map((p) => html`<a class="chip-pkg" key=${p.name} href=${"#/package/" + p.name}><b>${p.name}</b><span>v${p.latest_version || "-"} / ${ago(p.updated)}</span></a>`)}</div>` : null}</div>`;
}

function Browse() {
  const qs = new URLSearchParams((store.route.split("?")[1]) || "");
  const [q, setQ] = useState(qs.get("q") || ""); const [type, setType] = useState(qs.get("type") || ""); const [sort, setSort] = useState(qs.get("sort") || "");
  const [cat, setCat] = useState(qs.get("category") || ""); const [tag, setTag] = useState(qs.get("tag") || ""); const [page, setPage] = useState(1);
  const dq = debounced(q); useEffect(() => setPage(1), [dq, type, sort, cat, tag]);
  // keep the address bar in sync without remounting the page (replaceState fires no hashchange)
  useEffect(() => { const p = new URLSearchParams(); [["q", dq], ["category", cat], ["type", type], ["tag", tag], ["sort", sort]].forEach(([k, v]) => v && p.set(k, v)); const s = p.toString(); history.replaceState(null, "", "#/browse" + (s ? "?" + s : "")); }, [dq, cat, type, tag, sort]);
  const f = useLoad(() => api("/facets"), []);
  const r = useLoad(() => api(`/packages?q=${encodeURIComponent(dq)}&type=${type}&sort=${sort}&category=${cat}&tag=${encodeURIComponent(tag)}&page=${page}&per_page=18`), [dq, type, sort, cat, tag, page]);
  const types = ["", ...Object.keys((f.d && f.d.types) || {})]; const cats = (f.d && f.d.categories) || [];
  const clear = () => { setQ(""); setType(""); setCat(""); setTag(""); };
  useReveal();
  return html`<div class="stack"><h1>Browse</h1><${Search} value=${q} onInput=${setQ} />
    <div class="chips" role="group" aria-label="Categories"><button class=${"chip " + (cat === "" ? "on" : "")} aria-pressed=${cat === ""} onClick=${() => setCat("")}>All</button>
      ${cats.map((c) => html`<button key=${c.id} class=${"chip " + (cat === c.id ? "on" : "")} aria-pressed=${cat === c.id} onClick=${() => setCat(c.id)}>${c.label} <i>${c.count}</i></button>`)}
      ${tag && html`<button class="chip on" onClick=${() => setTag("")} title="Remove tag filter">#${tag} x</button>`}</div>
    <div class="row"><div class="seg" role="group" aria-label="Package type">${types.map((t) => html`<button key=${t} class=${type === t ? "on" : ""} aria-pressed=${type === t} onClick=${() => setType(t)}>${t || "All types"}</button>`)}</div>
      <span class="sp"></span><select class="field" aria-label="Sort" value=${sort} onChange=${(e) => setSort(e.target.value)}>
      <option value="">${dq ? "Relevance" : "Recently updated"}</option><option value="downloads">Most downloaded</option><option value="rating">Best reviewed</option><option value="reviews">Most reviewed</option><option value="name">Name</option><option value="created">Newest</option></select></div>
    ${r.e ? html`<${Err} e=${r.e} />` : !r.d ? html`<${Skels} />` : !r.d.items.length ? html`<div class="empty"><h3>No results</h3><p>${dq ? `Nothing matches “${dq}”.` : "No packages match these filters."}</p><button class="btn sec sm" style="margin-top:14px" onClick=${clear}>Clear filters</button></div>` :
      html`<div class=${"grid results " + (r.loading ? "busy" : "")}>${r.d.items.map((p, i) => html`<${Pkg} p=${p} i=${i} key=${p.name} />`)}</div>
      <div class="row" style="justify-content:center;margin-top:24px"><button class="btn sec sm" disabled=${page <= 1} onClick=${() => setPage(page - 1)}>Previous</button>
        <span class="mut sm">${r.d.total} results, page ${page}</span><button class="btn sec sm" disabled=${page * r.d.per_page >= r.d.total} onClick=${() => setPage(page + 1)}>Next</button></div>`}</div>`;
}

function Related({ name }) {
  const r = useLoad(() => api(`/packages/${name}/related`), [name]);
  useReveal();
  if (!r.d || !r.d.items.length) return null;
  return html`<section class="rv related"><h2 class="gap">Related</h2><div class="grid" style="margin-top:20px">${r.d.items.map((p, i) => html`<${Pkg} p=${p} i=${i} key=${p.name} />`)}</div></section>`;
}

const PKT = { skill: "var(--blue)", agent: "var(--green)", mcp: "var(--orange)", tool: "var(--fg-2)", setup: "var(--red)", bot: "var(--tint-d)", service: "var(--green)" };
const PKG_GLYPH = {
  skill: '<path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z"/><path d="M19 3v4M17 5h4"/>',
  agent: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.9 3.1-6.5 7-6.5s7 2.6 7 6.5"/>',
  mcp: '<path d="M9 3v5M15 3v5"/><path d="M6 8h12v4a6 6 0 0 1-12 0z"/><path d="M12 18v3"/>',
  tool: '<path d="M14.5 6.5a4 4 0 0 0 5 5L13 18l-3-3 6.5-6.5"/><path d="M10 15l-5 5"/>',
  setup: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  bot: '<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 4v4"/><circle cx="9" cy="13.5" r="1"/><circle cx="15" cy="13.5" r="1"/>',
  service: '<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 7h.01M8 17h.01"/>',
};
const PkgTile = ({ type, size = 72 }) => html`<span class="pk-tile" aria-hidden="true" style=${`--gt:${PKT[type] || "var(--blue)"};width:${size}px;height:${size}px`}><svg viewBox="0 0 24 24" width=${Math.round(size * 0.54)} height=${Math.round(size * 0.54)} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" dangerouslySetInnerHTML=${{ __html: PKG_GLYPH[type] || PKG_GLYPH.skill }}></svg></span>`;
const Authors = ({ list }) => list.map((a, i) => html`<span key=${i}>${i ? ", " : ""}${a.url && /^https?:\/\//i.test(a.url) ? html`<a href=${a.url} target="_blank" rel="noopener noreferrer">${a.name || a.email}</a>` : a.email ? html`<a href=${"mailto:" + a.email}>${a.name || a.email}</a>` : a.name}</span>`);
const Req = ({ req, dl }) => {
  const cmds = req.commands || [], pk = req.packages || [], os = req.os || [];
  const Row = ({ k, children }) => html`<div class="pk-req"><dt>${k}</dt><dd>${children}</dd></div>`;
  const body = html`<${Row} k="Required commands">${cmds.length ? cmds.map((c, i) => html`<span key=${i} class="pk-pill"><code>${c.name || c}</code>${c.hint ? html` <span class="mut">${c.hint}</span>` : ""}</span>`) : html`<span class="mut">None</span>`}<//>
    <${Row} k="Depends on">${pk.length ? pk.map((x) => html`<a key=${x} class="pk-pill" href=${"#/package/" + x.split(/[<>=!~]/)[0]}>${x}</a>`) : html`<span class="mut">No other packages</span>`}<//>
    <${Row} k="Supported systems">${os.length ? os.map((o) => html`<span key=${o} class="pk-pill">${o}</span>`) : html`<span class="mut">All</span>`}<//>`;
  return dl ? html`<dl class="pk-reqs">${body}</dl>` : body;
};
function Package({ name }) {
  const { me } = useStore(); const [tab, setTab] = useState("Overview"); const [tick, setTick] = useState(0); const [dlp, setDlp] = useState({});
  const p = useLoad(() => api("/packages/" + name), [name, tick]);
  const download = async (v) => {
    setDlp((x) => ({ ...x, [v]: 0 }));
    try {
      const t = tok(), blob = await fetchChunks(U(`/api/v1/index/packages/${encodeURIComponent(name)}/transfer/${encodeURIComponent(v)}`), t ? { Authorization: "Bearer " + t } : {}, (f) => setDlp((x) => ({ ...x, [v]: f })));
      saveBlob(blob, `${name}-${v}.tar.gz`);
    } catch (e) { toast(e.message, 1); }
    setDlp((x) => { const y = { ...x }; delete y[v]; return y; });
  };
  const mt = useLoad(() => api("/meta"), []); const meta = mt.d || {};
  if (p.loading) return html`<div class="skel" style="min-height:300px"></div>`;
  if (p.e) return html`<${Err} e=${p.e} />`;
  const d = p.d, req = d.requires || {}, tabs = ["Overview", "Install", "Versions", "Usage", "Reviews", ...(d.access === "admin" ? ["Sharing"] : [])];
  const latest = (d.versions || []).find((v) => v.version === d.latest_version) || (d.versions || [])[0];
  const rating = d.rating && d.rating.avg, nrev = (d.rating && d.rating.count) || 0;
  const facts = [["Version", "v" + d.latest_version], ["Downloads", fmt(d.downloads)], [nrev ? "Rating · " + nrev + (nrev === 1 ? " review" : " reviews") : "Rating", rating ? "★ " + rating : "No ratings yet"], ["Updated", ago(d.updated)]];
  return html`<div class="pk">
    <header class="pk-hero"><${PkgTile} type=${d.type} name=${d.name} size=${120} />
      <div class="pk-id"><div class="pk-title"><h1>${d.name}</h1></div>
        <p class="lead">${d.description}</p>
        <div class="pk-tags"><span class=${"badge " + (TYPE[d.type] || "")}>${d.type}</span>${d.visibility === "private" && html`<span class="badge orange">private</span>`}${d.license ? html`<span class="badge blue pk-lic" title="License"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>${d.license}</span>` : ""}${(d.tags || []).map((t) => html`<a class="badge tag" key=${t} href=${"#/browse?tag=" + encodeURIComponent(t)}>${t}</a>`)}</div>
        ${(d.authors || []).length ? html`<p class="pk-by sm mut">By <${Authors} list=${d.authors} /></p>` : ""}</div></header>
    <div class="pk-install"><div class="pk-install-h"><b>Install</b><span class="sm mut">Run this in a terminal</span></div><${Cmd} text=${"aihub install " + d.name} /></div>
    <dl class="pk-facts">${facts.map(([k, v]) => html`<div key=${k}><dd>${v}</dd><dt>${k}</dt></div>`)}</dl>
    <div class="pk-body">
      <div class="pk-main stack">
        <div class="seg" role="group" aria-label="Package sections">${tabs.map((t) => html`<button key=${t} class=${tab === t ? "on" : ""} aria-pressed=${tab === t} onClick=${() => setTab(t)}>${t}</button>`)}</div>
        ${tab === "Overview" && html`<${Readme} name=${name} />`}
        ${tab === "Install" && html`<div class="list">
          <div class="li"><div class="t"><b>Command</b><span class="mono">aihub install ${d.name}</span></div></div>
          <div class="li"><div class="t"><b>Required commands</b><span>${(req.commands || []).length ? (req.commands || []).map((c) => (c.name || c) + (c.hint ? ` - ${c.hint}` : "")).join(" · ") : "None"}</span></div></div>
          <div class="li"><div class="t"><b>Depends on</b><span>${(req.packages || []).length ? (req.packages || []).map((x) => html`<a href=${"#/package/" + x.split(/[<>=!~]/)[0]} style="margin-right:10px">${x}</a>`) : "No other packages"}</span></div></div>
          <div class="li"><div class="t"><b>Supported systems</b><span>${(req.os || []).length ? req.os.join(", ") : "All"}</span></div></div></div>`}
        ${tab === "Versions" && html`<div class="list tscroll"><table><thead><tr><th>Version</th><th>Released</th><th>Size</th><th>Downloads</th><th>SHA-256</th>${meta.allow_source_download || d.versions.some((v) => v.archive) ? html`<th></th>` : null}</tr></thead><tbody>
          ${d.versions.map((v) => html`<tr key=${v.version}><td>${v.version} ${v.yanked ? html`<span class="badge red">yanked</span>` : ""}</td><td>${ago(v.created)}</td><td>${(v.size / 1024).toFixed(1)} KB</td><td>${fmt(v.downloads)}</td><td class="mono">${(v.sha256 || "").slice(0, 12)}</td>${v.archive ? html`<td><button class="btn sec sm" disabled=${v.version in dlp} onClick=${() => download(v.version)} title="Download the package archive (.tar.gz) from this hub">${v.version in dlp ? "Downloading " + Math.round(dlp[v.version] * 100) + "%" : "Download"}</button></td>` : meta.allow_source_download ? html`<td>${v.source ? html`<a class="btn sec sm" href=${v.source} target="_blank" rel="noopener noreferrer">Source ↗</a>` : null}</td>` : d.versions.some((x) => x.archive) ? html`<td></td>` : null}</tr>`)}</tbody></table></div>`}
        ${tab === "Usage" && html`<${Usage} name=${name} />`}
        ${tab === "Sharing" && html`<${Sharing} name=${name} pkg=${d} onChange=${() => setTick(tick + 1)} />`}
        ${tab === "Reviews" && html`<${Reviews} name=${name} me=${me} onDone=${() => setTick(tick + 1)} />`}
      </div>
      <aside class="pk-side" aria-label="Package details"><section class="pk-card"><h3>Requirements</h3><${Req} req=${req} dl=${true} /></section>
        <section class="pk-card"><h3>Latest release</h3><dl class="pk-reqs"><div class="pk-req"><dt>Version</dt><dd><span class="pk-pill">v${d.latest_version}</span></dd></div>
          ${latest && latest.created ? html`<div class="pk-req"><dt>Released</dt><dd>${ago(latest.created)}</dd></div>` : ""}
          ${latest && latest.size ? html`<div class="pk-req"><dt>Size</dt><dd>${(latest.size / 1024).toFixed(1)} KB</dd></div>` : ""}
          <div class="pk-req"><dt>All versions</dt><dd>${(d.versions || []).length} <button type="button" class="pk-link" onClick=${() => setTab("Versions")}>view</button></dd></div></dl></section></aside></div>
    <${Related} name=${name} /></div>`;
}

function PrincipalPicker({ onPick, exclude = [], ph = "Add a person or group…" }) {
  const [q, setQ] = useState(""); const dq = debounced(q, 200); const [res, setRes] = useState(null);
  useEffect(() => { let on = 1; if (dq.trim().length < 1) { setRes(null); return; }
    api("/groups/lookup?q=" + encodeURIComponent(dq)).then((r) => on && setRes(r), () => on && setRes(null)); return () => { on = 0; }; }, [dq]);
  const has = (t, n) => exclude.includes(t + ":" + n);
  const pick = (t, n) => { setQ(""); setRes(null); onPick(t, n); };
  return html`<div style="position:relative;flex:1;min-width:220px"><input class="field" placeholder=${ph} value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="Find a person or group" />
    ${res && html`<div class="list pop" role="listbox">${res.groups.filter((g) => !has("group", g)).map((g) => html`<button type="button" class="li pick" key=${"g" + g} onClick=${() => pick("group", g)}><span class="av" style="width:28px;height:28px;background:var(--fg-3);font-size:12px">👥</span><div class="t"><b>${g}</b><span>group</span></div></button>`)}
      ${res.users.filter((x) => !has("user", x.username)).map((x) => html`<button type="button" class="li pick" key=${"u" + x.username} onClick=${() => pick("user", x.username)}><${Avatar} p=${x} size=${28} /><div class="t"><b>${shown(x)}</b><span>${x.display_name ? "@" + x.username : "person"}</span></div></button>`)}
      ${!res.groups.length && !res.users.length && html`<div class="li mut sm">No matches</div>`}</div>`}</div>`;
}
function Sharing({ name, pkg, onChange }) {
  const [tick, setTick] = useState(0); const a = useLoad(() => api(`/packages/${name}/access`), [name, tick]); const [lvl, setLvl] = useState("view");
  const meta = useLoad(() => api("/meta"), []); const allowPrivate = !meta.d || meta.d.allow_private;
  const refresh = () => { setTick(tick + 1); onChange(); };
  const setVis = async (v) => { try { await api(`/packages/${name}`, { method: "PATCH", body: { visibility: v } }); toast(v === "private" ? "Now private" : "Now public"); refresh(); } catch (e) { toast(e.message, 1); } };
  const grant = async (type, n, access) => { try { await api(`/packages/${name}/access`, { method: "PUT", body: { type, name: n, access } }); toast("Access updated"); refresh(); } catch (e) { toast(e.message, 1); } };
  const revoke = async (type, n) => { try { await api(`/packages/${name}/access/${type}/${encodeURIComponent(n)}`, { method: "DELETE" }); refresh(); } catch (e) { toast(e.message, 1); } };
  const addAdmin = async (type, n) => { if (type !== "user") return toast("Repo admins must be people, not groups", 1); try { await api(`/packages/${name}/maintainers`, { method: "POST", body: { username: n } }); toast("Repo admin added"); refresh(); } catch (e) { toast(e.message, 1); } };
  const rmAdmin = async (n) => { try { await api(`/packages/${name}/maintainers/${encodeURIComponent(n)}`, { method: "DELETE" }); refresh(); } catch (e) { toast(e.message, 1); } };
  if (a.loading) return html`<div class="skel"></div>`; if (a.e) return html`<${Err} e=${a.e} />`;
  const D = a.d, priv = D.visibility === "private";
  const taken = D.access.map((x) => x.type + ":" + x.name);
  return html`<div class="stack">
    <div class="list"><div class="li"><div class="t"><b>Visibility</b><span>${priv ? "Only repo admins and people or groups you share it with can find and install it." : "Anyone who can browse this hub can find and install it."}</span></div>
      <div class="seg"><button class=${!priv ? "on" : ""} onClick=${() => priv && setVis("public")}>Public</button><button class=${priv ? "on" : ""} disabled=${!allowPrivate && !priv} onClick=${() => !priv && setVis("private")}>Private</button></div></div></div>
    ${!allowPrivate && html`<p class="xs mut3">Private repositories are turned off by the administrator.</p>`}
    <h3>Share with people and groups</h3>
    <div class="row"><${PrincipalPicker} exclude=${taken} onPick=${(t, n) => grant(t, n, lvl)} />
      <div class="seg" role="group" aria-label="Access level"><button class=${lvl === "view" ? "on" : ""} aria-pressed=${lvl === "view"} onClick=${() => setLvl("view")}>Can view</button><button class=${lvl === "develop" ? "on" : ""} aria-pressed=${lvl === "develop"} onClick=${() => setLvl("develop")}>Can develop</button></div></div>
    <p class="xs mut3"><b>View</b>: find, read and install. <b>Develop</b>: also publish new versions. Repo admins can change visibility and sharing.</p>
    ${D.access.length ? html`<div class="list">${D.access.map((x) => html`<div class="li" key=${x.type + x.name}>
      ${x.type === "group" ? html`<span class="av" style="width:36px;height:36px;background:var(--fg-3)">👥</span>` : html`<${Avatar} p=${{ username: x.name, display_name: x.display_name, avatar_url: x.avatar_v ? U(`/api/v1/users/${x.name}/avatar?v=${x.avatar_v}`) : null }} size=${36} />`}
      <div class="t"><b>${x.type === "user" && x.display_name ? x.display_name : x.name}</b><span>${x.type === "group" ? `group · ${x.members} ${x.members === 1 ? "member" : "members"}` : "person"}</span></div>
      <select class="field" style="min-height:32px;font-size:14px" aria-label="Access" onChange=${(e) => grant(x.type, x.name, e.target.value)}><option value="view" selected=${x.access === "view"}>Can view</option><option value="develop" selected=${x.access === "develop"}>Can develop</option></select>
      <button class="btn danger sm" onClick=${() => revoke(x.type, x.name)}>Remove</button></div>`)}</div>` : html`<p class="mut sm">${priv ? "Not shared with anyone yet." : "Public repositories are visible to everyone; share only to grant develop access."}</p>`}
    <h3 class="gap">Repo admins</h3><p class="xs mut3">Full control of this repository, including sharing. The creator is a repo admin by default.</p>
    <div class="row"><${PrincipalPicker} ph="Add a repo admin…" exclude=${D.maintainers.map((m) => "user:" + m.username)} onPick=${addAdmin} /></div>
    <div class="list">${D.maintainers.map((m) => html`<div class="li" key=${m.username}><${Avatar} p=${m} size=${36} /><div class="t"><b>${shown(m)}</b><span>${m.role}</span></div>
      <button class="btn danger sm" disabled=${D.maintainers.length <= 1} onClick=${() => rmAdmin(m.username)}>Remove</button></div>`)}</div></div>`;
}

function Readme({ name }) {
  const r = useLoad(() => api(`/packages/${name}/readme`), [name]);
  if (r.loading) return html`<div class="skel"></div>`;
  return html`<div class="card md" dangerouslySetInnerHTML=${{ __html: (r.d && r.d.html) || "<p class='mut'>No README.</p>" }}></div>`;
}
function Usage({ name }) {
  const s = useLoad(() => api(`/packages/${name}/stats`), [name]);
  if (s.loading) return html`<div class="skel"></div>`; if (s.e) return html`<${Err} e=${s.e} />`;
  const k = s.d.by_kind, mx = Math.max(1, ...Object.values(k));
  return html`<div class="stack"><div class="card stats"><div class="stat"><b>${fmt(s.d.active_users)}</b><span>Active users · ${s.d.days}d</span></div>
    ${["install", "use", "update", "error"].map((x) => html`<div class="stat" key=${x}><b>${fmt(k[x] || 0)}</b><span>${x}s</span></div>`)}</div>
    ${!Object.keys(k).length && html`<p class="mut">No activity recorded yet.</p>`}</div>`;
}
function Reviews({ name, me, onDone }) {
  const [tick, setTick] = useState(0); const r = useLoad(() => api(`/packages/${name}/reviews`), [name, tick]);
  const [rating, setRating] = useState(5); const [body, setBody] = useState(""); const [who, setWho] = useState("");
  const mt = useLoad(() => api("/meta"), []); const anonOk = !me && !!(mt.d && mt.d.anonymous_review);
  const post = async () => { if (anonOk && who.trim().length < 2) return toast("Please enter your name", 1);
    try { await api(`/packages/${name}/reviews`, { method: "POST", body: { rating, body, name: who.trim() } }); toast("Thanks for your review"); setBody(""); setTick(tick + 1); onDone(); } catch (e) { toast(e.message, 1); } };
  return html`<div class="stack">${me || anonOk ? html`<div class="card stack">${anonOk && html`<input class="field" required maxlength="40" placeholder="Your name (required)" aria-label="Your name" value=${who} onInput=${(e) => setWho(e.target.value)} />`}<div class="row"><b>Your rating</b><div class="seg" role="group" aria-label="Rating">${[1, 2, 3, 4, 5].map((n) => html`<button key=${n} class=${rating === n ? "on" : ""} aria-pressed=${rating === n} aria-label=${n + (n === 1 ? " star" : " stars")} onClick=${() => setRating(n)}>${"★".repeat(n)}</button>`)}</div></div>
      <textarea class="field" rows="3" style="padding:12px;resize:vertical" placeholder="Share your experience (optional)" value=${body} onInput=${(e) => setBody(e.target.value)}></textarea>
      <button class="btn" disabled=${anonOk && who.trim().length < 2} onClick=${post}>Submit review</button></div>` : html`<p class="mut"><a href="#/login">Sign in</a> to leave a review.</p>`}
    ${r.d && (r.d.reviews.length ? html`<div class="list">${r.d.reviews.map((x) => html`<div class="li" key=${x.username || "anon:" + x.display_name}><${Avatar} p=${x.anonymous ? { username: x.display_name } : x} size=${36} /><div class="t"><b>${shown(x)} <span class="mut3">${"★".repeat(x.rating)}</span></b>${x.title && html`<span class="xs mut3" style="display:block">${x.title}</span>`}<span>${x.body}</span></div><span class="xs mut3">${ago(x.created)}</span></div>`)}</div>` : html`<p class="mut">No reviews yet.</p>`)}</div>`;
}

function Rankings() {
  const [tab, setTab] = useState("packages"); const r = useLoad(() => api("/rankings/" + tab), [tab]);
  const label = { packages: "Most used", reviews: "Top rated", reviewed: "Most reviewed", developers: "Top developers", users: "Most active users" };
  const items = (r.d && r.d.items) || [], mx = Math.max(1, ...items.map((i) => (tab === "reviews" ? i.score : i.count)));
  return html`<div class="stack"><h1>Rankings</h1><p class="lead">${tab === "reviews" || tab === "reviewed" ? "Based on all reviews, ever." : "Based on the last 30 days of real usage."}</p>
    <div class="seg">${Object.keys(label).map((t) => html`<button key=${t} class=${tab === t ? "on" : ""} aria-pressed=${tab === t} onClick=${() => setTab(t)}>${label[t]}</button>`)}</div>
    ${r.loading ? html`<div class="skel"></div>` : !items.length ? html`<${Empty} t="No data yet" d="Rankings appear once usage events arrive." />` :
      html`<div class="list">${items.map((i, n) => html`<div class="li" key=${i.name}><span class=${"rank " + (n < 3 ? "top" : "")}>${n + 1}</span>
        <div class="t"><b>${tab === "packages" || tab === "reviews" || tab === "reviewed" ? html`<a href=${"#/package/" + i.name}>${i.name}</a>` : i.name}</b><div class="bar"><i style=${"width:" + ((tab === "reviews" ? i.score : i.count) / mx * 100) + "%"}></i></div></div>
        ${tab === "reviews" || tab === "reviewed" ? html`<span class="n" title=${i.count + " reviews"}>★ ${i.avg} <span class="mut3">(${fmt(i.count)})</span></span>` : html`<span class="n">${fmt(i.count)}</span>`}</div>`)}</div>`}</div>`;
}

const detectOS = () => { const u = (navigator.userAgentData && navigator.userAgentData.platform || navigator.platform || "") + " " + navigator.userAgent; return /win/i.test(u) && !/darwin/i.test(u) ? "windows" : /mac|iphone|ipad/i.test(u) ? "mac" : "linux"; };

function Start() {
  const m = useLoad(() => api("/meta"), []); const o = ((m.d && m.d.public_url) || location.origin).replace(/\/+$/, ""); const auto = detectOS(); const [os, setOs] = useState(auto); const [alt, setAlt] = useState(false);
  const cfg = useLoad(() => fetch(U("/api/v1/client-config")).then((r) => r.ok ? r.json() : null).catch(() => null), []);
  const OS = { mac: "macOS", linux: "Linux", windows: "Windows" };
  const cmd = os === "windows" ? `irm ${o}/install.ps1 | iex` : `curl -fsSL ${o}/install.sh | sh`;
    const gitBranch = (m.d && m.d.cli_git_branch || "").trim(), gitSubdir = (m.d && m.d.cli_git_subdir || "").trim();
    const pip = `pip install "aihub-cli @ git+${(m.d && m.d.cli_git_url) || "<your-repo-url>"}${gitBranch ? "@" + gitBranch : ""}${gitSubdir ? "#subdirectory=" + gitSubdir : ""}"`;
  const note = os === "windows" ? "Run in PowerShell. Needs Python 3.9+ (python.org or `winget install Python.Python.3.12`). PATH is updated automatically; open a new terminal afterwards."
    : os === "mac" ? "Run in Terminal. Needs Python 3.9+ (preinstalled with Xcode tools, or `brew install python`). Then add it to PATH:"
    : "Run in your shell. Needs Python 3.9+ and curl (e.g. `sudo apt install python3 curl`). Then add it to PATH:";
  const path = os === "mac" ? `echo 'export PATH="$HOME/.aihub/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc` : os === "linux" ? `echo 'export PATH="$HOME/.aihub/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc` : null;
  const envs = os === "windows" ? `$env:AIHUB_INDEX_URL="https://…"` : `export AIHUB_INDEX_URL="https://…"`;
  const step = (n, t, d, c) => html`<div class="card stack"><div class="row"><span class="rank top">${n}</span><h3>${t}</h3></div><p class="mut">${d}</p>${c && html`<${Cmd} text=${c} />`}</div>`;
  if (m.loading) return html`<div class="skel"></div>`;
  const idx = cfg.d && cfg.d.index && cfg.d.index.url;
  return html`<div class="stack"><h1>Get started</h1><p class="lead">Up and running in under a minute. Python 3.9 or later, and git.</p>
    <div class="card stack"><div class="row"><span class="rank top">1</span><h3>Install the CLI</h3><span class="sp"></span>
      <div class="seg" role="group" aria-label="Operating system">${Object.keys(OS).map((k) => html`<button key=${k} class=${os === k ? "on" : ""} aria-pressed=${os === k} onClick=${() => setOs(k)}>${OS[k]}${k === auto ? " (detected)" : ""}</button>`)}</div></div>
      <p class="mut">Installs aihub and sets up usage reporting for Claude Code and OpenCode. ${note}</p>
      <${Cmd} text=${cmd} />${path && html`<${Cmd} text=${path} />`}
      <button class="btn sec sm" style="align-self:flex-start" onClick=${() => setAlt(!alt)} aria-expanded=${alt}>${alt ? "Hide" : "Can’t reach this server from your machine?"}</button>
      ${alt && html`<div class="stack"><p class="mut">Install straight from git instead. It needs only git and Python, not this website.</p><${Cmd} text=${pip} />
        <p class="mut">Then tell the CLI where the package index is. Export it (the CLI picks it up automatically), or run <code>aihub setup --manual</code> and it asks:</p><${Cmd} text=${envs} /><${Cmd} text="aihub setup --manual" />
        <p class="mut">${idx ? html`The package index is <code>${idx}</code>; ` : ""}if git asks for a login, enter your username and an access token once. <code>aihub setup</code> registers a small credential helper for this host (Keychain on macOS, DPAPI on Windows, Secret Service or a private file on Linux), so it is remembered and not asked again. If it is already set up, nothing changes.</p></div>`}</div>
    ${step(2, "Connect to the package index", "Pulls the index location and the usage inbox from this server, and makes sure git remembers your login (already set up? it just says so). Asks only for anything missing. Refreshes itself later.", "aihub setup")}
    ${step(3, "Install something", "You'll be asked which tools to connect it to. Everything is reversible.", "aihub install <package>")}
    ${step(4, "Publish your own", "Scaffold a manifest, then publish. aihub commits and pushes to your git repo for you.", "aihub dev init && aihub dev publish")}</div>`;
}

const pwScore = (p) => !p ? 0 : Math.min(4, (p.length >= 6) + (p.length >= 10) + (/[a-z]/.test(p) && /[A-Z]/.test(p)) + (/\d/.test(p) && /[^\w\s]/.test(p)));
const PW_WORD = ["", "Weak", "Fair", "Good", "Strong"];
const EyeIcon = ({ off }) => html`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />${off && html`<path d="M4 4l16 16" />`}</svg>`;
// one floating-label field; `children` = trailing control (show/hide button)
function AuField({ id, label, value, set, type = "text", invalid, children, ...rest }) {
  return html`<div class=${"au-f" + (invalid ? " bad" : "")}><input id=${id} class="au-in" type=${type} placeholder=" " value=${value} onInput=${(e) => set(e.target.value)} aria-invalid=${invalid ? "true" : "false"} ...${rest} />
    <label for=${id}>${label}</label>${children}</div>`;
}
function Auth({ mode }) {
  const [u, setU] = useState(""); const [p, setP] = useState(""); const [p2, setP2] = useState(""); const [rem, setRem] = useState(true); const [e, setE] = useState(""); const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false); const [caps, setCaps] = useState(false); const [done, setDone] = useState(false); const [shakes, setShakes] = useState(0);
  const reg = mode === "register", br = store.brand || {}, card = useRef(null);
  const mismatch = reg && p2 && p !== p2, score = pwScore(p);
  useEffect(() => { setE(""); setP2(""); }, [mode]);
  const fail = (m) => { setE(m); setShakes((n) => n + 1); };
  // specular light + slight tilt follow the pointer (fine pointers only; no re-render, CSS vars on the card)
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce), (pointer: coarse)").matches;
  const move = (ev) => { const c = card.current; if (!c || still) return; const r = c.getBoundingClientRect(), x = (ev.clientX - r.left) / r.width, y = (ev.clientY - r.top) / r.height;
    c.style.setProperty("--mx", (x * 100).toFixed(1) + "%"); c.style.setProperty("--my", (y * 100).toFixed(1) + "%");
    c.style.setProperty("--rx", (Math.max(-1, Math.min(1, 0.5 - y)) * 4).toFixed(2) + "deg"); c.style.setProperty("--ry", (Math.max(-1, Math.min(1, x - 0.5)) * 5).toFixed(2) + "deg"); };
  const leave = () => { const c = card.current; if (c) { c.style.setProperty("--rx", "0deg"); c.style.setProperty("--ry", "0deg"); } };
  const go = async (ev) => { ev.preventDefault(); if (busy || done) return; if (reg && p !== p2) return fail("The two passwords do not match"); setBusy(true); setE("");
    try { if (reg) { const r = await api("/auth/register", { method: "POST", body: { username: u, password: p } }); if (r.status === "pending") { toast("Account created - awaiting admin approval"); return nav("/login"); } }
      const r = await api("/auth/login", { method: "POST", body: { username: u, password: p, remember: rem } }); keepToken(r.token, rem); setDone(true);
      await Promise.all([loadMe(), new Promise((ok) => setTimeout(ok, 520))]); nav("/"); }
    catch (x) { fail(x.message); } finally { setBusy(false); } };
  const capsKey = (ev) => ev.getModifierState && setCaps(ev.getModifierState("CapsLock"));
  const eye = html`<button type="button" class="au-eye" onClick=${() => setShow(!show)} aria-label=${show ? "Hide password" : "Show password"} aria-pressed=${show}><${EyeIcon} off=${show} /></button>`;
  return html`<section class="au" onPointerMove=${move} onPointerLeave=${leave}>
    <div class="au-orbs" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
    <form ref=${card} class=${"au-card" + (done ? " ok" : "")} style=${shakes ? `animation-name:au-shake${shakes % 2}` : ""} onSubmit=${go}>
      <span class="au-sheen" aria-hidden="true"></span><span class="au-ring" aria-hidden="true"></span>
      <div class="au-brand">${br.logo_url ? html`<img decoding="async" class="logo" src=${br.logo_url} alt="" />` : html`<span class="au-mark" aria-hidden="true"></span>`}<span>${br.name || "AI Hub"}</span></div>
      <div class=${"au-seg" + (reg ? " r" : "")} role="tablist" aria-label="Account"><i class="au-pill" aria-hidden="true"></i>
        <a role="tab" href="#/login" aria-selected=${!reg}>Sign in</a><a role="tab" href="#/register" aria-selected=${reg}>Create account</a></div>
      <div class="au-head" key=${mode}><h1>${reg ? "Create your account" : "Welcome back"}</h1>
        <p class="mut">${reg ? "Publish and install skills, agents and MCP servers with your team." : "Sign in to install, publish and track your packages."}</p></div>
      <div class="au-fields">
        <${AuField} id="au-u" label="Username" value=${u} set=${setU} autocomplete="username" autocapitalize="none" spellcheck="false" required />
        <${AuField} id="au-p" label="Password" value=${p} set=${setP} type=${show ? "text" : "password"} autocomplete=${reg ? "new-password" : "current-password"} required minlength="6" onKeyUp=${capsKey} onKeyDown=${capsKey}>${eye}<//>
        <div class=${"au-more" + (reg ? " open" : "")} aria-hidden=${!reg}><div>
          <div class="au-meter" data-s=${score} aria-live="polite"><span><i></i><i></i><i></i><i></i></span><b class="xs">${p ? PW_WORD[score] : "At least 6 characters"}</b></div>
          <${AuField} id="au-p2" label="Re-enter password" value=${p2} set=${setP2} type=${show ? "text" : "password"} autocomplete="new-password" required=${reg} minlength="6" invalid=${mismatch} tabindex=${reg ? 0 : -1} disabled=${!reg}>
            ${reg && p2 && html`<span class=${"au-tick" + (mismatch ? " no" : "")} aria-hidden="true">${mismatch ? "✕" : "✓"}</span>`}<//>
        </div></div>
      </div>
      <div class="au-row">${caps ? html`<span class="au-caps xs">⇪ Caps Lock is on</span>` : html`<span></span>`}
        <label class="au-rem"><input type="checkbox" checked=${rem} onChange=${(x) => setRem(x.target.checked)} /><i aria-hidden="true"></i>Remember me</label></div>
      <button class=${"au-go" + (busy ? " busy" : "") + (done ? " done" : "")} disabled=${busy || mismatch || done}><span class="au-go-t">${reg ? "Create account" : "Sign in"}</span><span class="au-spin" aria-hidden="true"></span><span class="au-ok" aria-hidden="true">✓</span></button>
      <div class="msg" role="alert">${e}</div>
      <p class="au-alt sm mut">${reg ? html`Already have an account? <a href="#/login">Sign in</a>` : html`New here? <a href="#/register">Create an account</a>`}</p>
    </form></section>`;
}

async function toAvatarBlob(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Choose a PNG, JPEG or WebP image");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error("That image could not be read")); i.src = url; });
    const side = Math.min(img.width, img.height), S = 256, cv = document.createElement("canvas"); cv.width = cv.height = S;
    cv.getContext("2d").drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, S, S);   // centre-crop square
    return await new Promise((ok, no) => cv.toBlob((b) => (b ? ok(b) : no(new Error("Could not process image"))), "image/webp", 0.88));
  } finally { URL.revokeObjectURL(url); }
}
function ProfileCard({ me }) {
  const [dn, setDn] = useState(me.display_name || ""); const [ti, setTi] = useState(me.title || ""); const [busy, setBusy] = useState(false); const fileRef = useRef(null);
  const dirty = dn.trim() !== (me.display_name || "") || ti.trim() !== (me.title || "");
  const save = async (e) => { e.preventDefault(); setBusy(true); try { await api("/auth/me", { method: "PATCH", body: { display_name: dn, title: ti } }); await loadMe(); toast("Profile saved"); } catch (x) { toast(x.message, 1); } finally { setBusy(false); } };
  const pick = async (e) => { const f = e.target.files[0]; e.target.value = ""; if (!f) return; setBusy(true);
    try { const blob = await toAvatarBlob(f); const r = await fetch(U("/api/v1/auth/avatar"), { method: "POST", headers: { Authorization: "Bearer " + tok() }, body: blob });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "Upload failed"); await loadMe(); toast("Photo updated"); } catch (x) { toast(x.message, 1); } finally { setBusy(false); } };
  const remove = async () => { try { await api("/auth/avatar", { method: "DELETE" }); await loadMe(); toast("Photo removed"); } catch (x) { toast(x.message, 1); } };
  return html`<form class="card stack" onSubmit=${save}><div class="row" style="gap:20px"><${Avatar} p=${me} size=${84} />
      <div class="stack" style="flex:1;min-width:200px"><div class="row"><button type="button" class="btn sec sm" disabled=${busy} onClick=${() => fileRef.current.click()}>${me.avatar_url ? "Change photo" : "Upload photo"}</button>
        ${me.avatar_url && html`<button type="button" class="btn danger sm" onClick=${remove}>Remove</button>`}</div>
        <span class="xs mut3">PNG, JPEG or WebP. Resized to 256×256 in your browser.</span></div>
      <input ref=${fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange=${pick} aria-label="Profile photo" /></div>
    <label class="stack sm"><span class="mut">Display name</span><input class="field" maxlength="60" placeholder=${me.username} value=${dn} onInput=${(e) => setDn(e.target.value)} /></label>
    <label class="stack sm"><span class="mut">Job title</span><input class="field" maxlength="80" placeholder="e.g. Staff Engineer" value=${ti} onInput=${(e) => setTi(e.target.value)} /></label>
    <div class="row"><span class="xs mut3">Username <b>${me.username}</b> can’t be changed.</span><span class="sp"></span><button class="btn" disabled=${!dirty || busy}>Save changes</button></div></form>`;
}
function PasswordCard() {
  const [f, setF] = useState({ old: "", nw: "", again: "" }); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const set1 = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const strength = f.nw.length >= 12 ? 3 : f.nw.length >= 8 ? 2 : f.nw.length >= 6 ? 1 : 0;
  const submit = async (e) => { e.preventDefault(); setErr("");
    if (f.nw !== f.again) return setErr("The new passwords don’t match.");
    setBusy(true); try { await api("/auth/password", { method: "POST", body: { old: f.old, new: f.nw } }); setF({ old: "", nw: "", again: "" }); toast("Password changed - other devices were signed out"); }
    catch (x) { setErr(x.message); } finally { setBusy(false); } };
  return html`<form class="card stack" onSubmit=${submit}>
    <input type="text" autocomplete="username" value=${store.me && store.me.username} hidden readonly />
    <label class="stack sm"><span class="mut">Current password</span><input class="field" type="password" autocomplete="current-password" required value=${f.old} onInput=${set1("old")} /></label>
    <label class="stack sm"><span class="mut">New password</span><input class="field" type="password" autocomplete="new-password" required minlength="6" value=${f.nw} onInput=${set1("nw")} />
      <span class="meter" aria-hidden="true"><i class=${"s" + strength} style=${`width:${strength * 33.4}%`}></i></span></label>
    <label class="stack sm"><span class="mut">Confirm new password</span><input class="field" type="password" autocomplete="new-password" required value=${f.again} onInput=${set1("again")} /></label>
    <div class="msg" role="alert" style="text-align:left;margin:0">${err}</div>
    <div class="row"><span class="xs mut3">At least 6 characters. Changing it signs out your other devices.</span><span class="sp"></span><button class="btn" disabled=${busy || !f.old || !f.nw}>Change password</button></div></form>`;
}
function Account() {
  const { me } = useStore(); const [tick, setTick] = useState(0); const [name, setName] = useState(""); const [fresh, setFresh] = useState("");
  const t = useLoad(() => me ? api("/auth/tokens") : Promise.resolve({ tokens: [] }), [me && me.username, tick]);
  const mine = useLoad(() => me ? api("/me/packages") : Promise.resolve({ packages: [] }), [me && me.username]);
  if (!me) return html`<${Empty} t="Sign in required" d="Please sign in to view your account." />`;
  const mk = async () => { try { setFresh((await api("/auth/tokens", { method: "POST", body: { name } })).token); setName(""); setTick(tick + 1); } catch (e) { toast(e.message, 1); } };
  const rm = async (id) => { await api("/auth/tokens/" + id, { method: "DELETE" }); setTick(tick + 1); };
  return html`<div class="stack" style="max-width:640px;margin:0 auto"><div class="row" style="gap:16px"><${Avatar} p=${me} size=${56} /><div><h1 style="font-size:32px">${shown(me)}</h1>
      <div class="row sm mut" style="gap:8px">${me.title && html`<span>${me.title}</span><span>·</span>`}<span>@${me.username}</span><span class="badge blue">${me.role}</span></div></div></div>
    <h2 class="gap">Profile</h2><${ProfileCard} me=${me} key=${me.username + (me.avatar_url || "")} />
    <h2 class="gap">Password</h2><${PasswordCard} />
    <h2 class="gap">API tokens</h2><p class="mut">For CI or scripts. <code>aihub login</code> creates one automatically.</p>
    <div class="row"><input class="field" style="flex:1;min-width:200px" placeholder="Token name" value=${name} onInput=${(e) => setName(e.target.value)} /><button class="btn" onClick=${mk}>Create token</button></div>
    ${fresh && html`<div class="card stack"><b>Copy your token now - it won’t be shown again.</b><${Cmd} text=${fresh} /></div>`}
    ${t.d && t.d.tokens.length ? html`<div class="list">${t.d.tokens.map((k) => html`<div class="li" key=${k.id}><div class="t"><b>${k.name || k.kind}</b><span>${k.kind} · created ${ago(k.created)}</span></div><button class="btn danger sm" onClick=${() => rm(k.id)}>Revoke</button></div>`)}</div>` : null}
    <h2 class="gap">My packages</h2>${mine.d && mine.d.packages.length ? html`<div class="list">${mine.d.packages.map((x) => html`<a class="li" href=${"#/package/" + x.name} key=${x.name}><div class="t"><b>${x.name}</b><span>${x.type} · v${x.latest_version}</span></div></a>`)}</div>` : html`<p class="mut">You haven’t published anything yet.</p>`}</div>`;
}

const LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR"];
function AdminListen() {
  const [st, setSt] = useState({ listening: false, lines: [], seq: 0 }); const [busy, setBusy] = useState(false); const [lvl, setLvl] = useState("INFO"); const [q, setQ] = useState(""); const [follow, setFollow] = useState(true); const [paused, setPaused] = useState(false);
  const box = useRef(null); const seq = useRef(0); const lines = useRef([]);
  const merge = (r) => { if (r.seq < seq.current) { lines.current = []; seq.current = 0; } lines.current = lines.current.concat(r.lines).slice(-2000); seq.current = Math.max(seq.current, r.seq); setSt({ listening: r.listening, since: r.since, by: r.by, lines: lines.current, seq: r.seq }); };
  const poll = async () => { try { merge(await api("/admin/logs?after=" + seq.current)); } catch (e) { setSt((x) => ({ ...x, error: e.message })); } };
  useEffect(() => { poll(); }, []);
  useEffect(() => { if (!st.listening || paused) return; const t = setInterval(poll, 1500); return () => clearInterval(t); }, [st.listening, paused]);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [st.lines.length, follow]);
  const toggle = async (on) => { setBusy(true); try { merge(await api("/admin/logs/listen", { method: "POST", body: { on, after: seq.current } })); setPaused(false); } catch (e) { toast(e.message, 1); } finally { setBusy(false); } };
  const clear = async () => { try { await api("/admin/logs/listen", { method: "POST", body: { clear: true } }); } catch {} lines.current = []; setSt((x) => ({ ...x, lines: [] })); };
  const min = LOG_LEVELS.indexOf(lvl), f = q.trim().toLowerCase();
  const shown = st.lines.filter((l) => Math.max(0, LOG_LEVELS.indexOf(l.level)) >= min && (!f || (l.name + " " + l.msg).toLowerCase().includes(f)));
  const col = (l) => l.level === "ERROR" || l.level === "CRITICAL" ? "var(--red)" : l.level === "WARNING" ? "var(--orange)" : l.level === "DEBUG" ? "var(--fg-3)" : "inherit";
  const t = (ts) => new Date(ts * 1000).toLocaleTimeString();
  return html`<div class="stack"><div class="card stack"><div class="row" style="flex-wrap:wrap"><h3>Server log</h3><span class=${"badge " + (st.listening ? "green" : "")}>${st.listening ? (paused ? "paused" : "listening") : "off"}</span><span class="sp"></span>
      ${st.listening ? html`<button class="btn sec sm" onClick=${() => setPaused(!paused)}>${paused ? "Resume" : "Pause"}</button><button class="btn sm danger" disabled=${busy} onClick=${() => toggle(false)}>Stop listening</button>` : html`<button class="btn sm" disabled=${busy} onClick=${() => toggle(true)}>Start listening</button>`}
      <button class="btn sec sm" onClick=${clear}>Clear</button></div>
    <p class="mut sm">Shows what the server logs from the moment you start (sync, backup, git, updates, requests). Secrets are masked. Nothing is stored on disk; the last 2000 lines are kept in memory, and listening stops by itself 2 minutes after the last viewer leaves.${st.listening && st.by ? " Started by " + st.by + "." : ""}</p>
    <div class="row" style="flex-wrap:wrap"><div class="seg">${LOG_LEVELS.map((x) => html`<button key=${x} class=${lvl === x ? "on" : ""} onClick=${() => setLvl(x)}>${x === "DEBUG" ? "All" : x === "INFO" ? "Info+" : x === "WARNING" ? "Warnings+" : "Errors"}</button>`)}</div>
      <input class="field" style="flex:1;min-width:160px" placeholder="Filter text" aria-label="Filter log lines" value=${q} onInput=${(e) => setQ(e.target.value)} />
      <label class="row sm" style="gap:6px"><input type="checkbox" checked=${follow} onChange=${(e) => setFollow(e.target.checked)} /> Follow</label></div>
    ${st.error && html`<p class="sm" role="alert" style="color:var(--red)">${st.error}</p>`}
    <div ref=${box} class="mono xs vscroll" tabindex="0" role="log" aria-live="polite" aria-label="Server log" style="max-height:60vh;min-height:12rem;overflow:auto;white-space:pre-wrap;word-break:break-word;padding:8px;border-radius:8px;background:var(--fill)">
      ${shown.length ? shown.map((l) => html`<div key=${l.seq} style=${"color:" + col(l)}><span class="mut3">${t(l.ts)}</span> <b>${l.level}</b> <span class="mut3">${l.name}</span> ${l.msg}</div>`) : html`<span class="mut">${st.listening ? "Waiting for log lines…" : "Not listening. Press Start listening."}</span>`}</div>
    <p class="xs mut3">${shown.length} of ${st.lines.length} lines shown</p></div></div>`;
}
// Admin: a side nav with every tab; under the open tab, its sections (collapsible Folds, else card headings) to jump to.
const ADMIN_TABS = [["People", "Accounts, roles, passwords"], ["Roles", "Permission matrix"], ["Sync", "Index, inbox, load limits"], ["Backup", "Git backup, git login"], ["Updates", "Self-update, rollback"], ["Listen", "Live server log"], ["Settings", "Site, access, repositories"]];
function useAdminSections(box, tab) {
  const [secs, setSecs] = useState([]); const [cur, setCur] = useState("");
  useEffect(() => {
    const el = box.current; if (!el) return;
    const scan = () => {
      let found = [...el.querySelectorAll("section.fold[data-fold]")].map((x) => ({ id: x.id, t: x.dataset.fold, open: x.classList.contains("open") }));
      if (!found.length) found = [...el.querySelectorAll(".card h2, .card h3, :scope > div > h2")].filter((h) => h.textContent.trim()).slice(0, 12).map((h, i) => { if (!h.id) h.id = "adm-h-" + i; return { id: h.id, t: h.textContent.trim().slice(0, 40), open: true }; });
      setSecs((p) => (JSON.stringify(p) === JSON.stringify(found) ? p : found));
    };
    scan(); const mo = new MutationObserver(scan); mo.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    return () => mo.disconnect();
  }, [tab]);
  useEffect(() => {
    if (!secs.length || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver((es) => { const v = es.filter((e) => e.isIntersecting).sort((x, y) => x.boundingClientRect.top - y.boundingClientRect.top)[0]; if (v) setCur(v.target.id); }, { rootMargin: "-80px 0px -60% 0px" });
    secs.forEach((x) => { const n = document.getElementById(x.id); if (n) io.observe(n); }); return () => io.disconnect();
  }, [secs]);
  const go = (id) => { const n = document.getElementById(id); if (!n) return; if (n.matches("section.fold:not(.open)")) { const b = n.querySelector(".fold-h button"); if (b) b.click(); }
    setCur(id); requestAnimationFrame(() => n.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })); };
  return { secs, cur, go };
}
function Admin() {
  const { me } = useStore(); const [tick, setTick] = useState(0); const bump = () => setTick((x) => x + 1);
  const tabs = can("admin") ? ADMIN_TABS.map((x) => x[0]) : ["People"];
  const [tab0, setTab0] = useState(() => { try { return localStorage.getItem("aihub_admin_tab") || "People"; } catch { return "People"; } });
  const tab = tabs.includes(tab0) ? tab0 : "People";        // permissions arrive after the first render: keep the remembered tab until then
  const setTab = (t) => { setTab0(t); try { localStorage.setItem("aihub_admin_tab", t); } catch {} window.scrollTo({ top: 0 }); };
  const box = useRef(null); const sec = useAdminSections(box, tab);
  if (!can("admin") && !can("reset_password")) return html`<${Empty} t="Admins only" d="You don’t have access to this page." />`;
  const body = html`${tab === "People" && html`<${People} me=${me} tick=${tick} bump=${bump} />`}${tab === "Roles" && can("admin") && html`<${Roles} tick=${tick} bump=${bump} />`}
    ${tab === "Sync" && can("admin") && html`<${AdminSync} />`}${tab === "Backup" && can("admin") && html`<${AdminBackup} />`}${tab === "Updates" && can("admin") && html`<${AdminUpdates} />`}${tab === "Listen" && can("admin") && html`<${AdminListen} />`}${tab === "Settings" && can("admin") && html`<${AdminSettings} />`}`;
  if (tabs.length < 2) return html`<div class="stack"><h1>Admin</h1>${body}</div>`;
  const hint = Object.fromEntries(ADMIN_TABS);
  return html`<div class="stack"><h1>Admin</h1><div class="adm">
    <aside class="adm-nav" aria-label="Admin sections"><nav>${tabs.map((t) => html`<div key=${t} class="adm-g">
      <button type="button" class=${"adm-t" + (tab === t ? " on" : "")} aria-current=${tab === t ? "page" : null} onClick=${() => setTab(t)}><b>${t}</b><span>${hint[t]}</span></button>
      ${tab === t && sec.secs.length > 1 && html`<ul class="adm-s">${sec.secs.map((x) => html`<li key=${x.id}><button type="button" class=${sec.cur === x.id ? "on" : ""} onClick=${() => sec.go(x.id)}>${x.t}${!x.open && html`<i class="adm-closed" title="collapsed" aria-label="collapsed"></i>`}</button></li>`)}</ul>`}</div>`)}</nav></aside>
    <div class="adm-main" ref=${box}>${body}</div></div></div>`;
}

// ---------- Running: bots started with `aihub run` on people's machines. Commands are queued; the run takes them at its next report.
const RUN_BADGE = { running: "green", waiting: "orange", starting: "orange", failed: "red", offline: "red" };
const runDur = (n) => { n = Math.max(0, Math.round(n || 0)); return n >= 86400 ? (n / 86400 | 0) + "d " + (n % 86400 / 3600 | 0) + "h" : n >= 3600 ? (n / 3600 | 0) + "h " + (n % 3600 / 60 | 0) + "m" : n >= 60 ? (n / 60 | 0) + "m " + n % 60 + "s" : n + "s"; };
const splitArgs = (t) => [...String(t || "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const joinArgs = (a) => (a || []).map((x) => (/[\s"']/.test(x) || !x ? JSON.stringify(x) : x)).join(" ");
const RUN_PRESETS = [["None", ""], ["Every 5 min", "5m"], ["Hourly", "1h"], ["Daily 08:00", "0 8 * * *"], ["Weekdays 08:00", "0 8 * * 1-5"]];
function Running() {
  const { me } = useStore(); const [scope, setScope] = useState("mine"); const [d, setD] = useState(null); const [e, setE] = useState(""); const [open, setOpen] = useState(""); const [busy, setBusy] = useState(""); const [q, setQ] = useState("");
  const load = useCallback(async () => { try { setD(await api("/runs?scope=" + scope)); setE(""); } catch (x) { setE(x.message); } }, [scope]);
  useEffect(() => { load(); const t = setInterval(() => { if (!document.hidden) load(); }, 4000); return () => clearInterval(t); }, [load]);
  if (!me) return html`<${Empty} t="Sign in" d="Sign in to see the bots you run with aihub run." />`;
  if (!d) return e ? html`<${Err} e=${e} />` : html`<div class="skel"></div>`;
  const send = async (r, action, extra = {}) => { setBusy(r.key + action); try { await api("/runs/" + r.key + "/command", { method: "POST", body: { action, ...extra } }); toast(action === "set" ? "Change sent. It applies within seconds" : "Sent: " + action); load(); } catch (x) { toast(x.message, 1); } finally { setBusy(""); } };
  const forget = async (r) => { try { await api("/runs/" + r.key, { method: "DELETE" }); toast("Removed from the list"); load(); } catch (x) { toast(x.message, 1); } };
  const qq = q.trim().toLowerCase(); const items = d.items.filter((r) => !qq || [r.name, r.bot, r.host, r.owner, r.status].join(" ").toLowerCase().includes(qq));
  const n = (st) => d.items.filter((r) => r.status === st).length; const now = Date.now() / 1000;
  return html`<div class="stack"><div class="row" style="flex-wrap:wrap;align-items:flex-end"><div><h1>Running</h1><p class="mut">Bots started with <code>aihub run</code> and works run with <code>aihub work run</code> on your machines. Stop, start, restart or change them here; a change reaches the machine at its next report (a few seconds while this page is open).</p></div><span class="sp"></span>
      ${d.is_admin && html`<div class="seg" role="group" aria-label="Whose runs">${[["mine", "Mine"], ["all", "Everyone"]].map(([k, l]) => html`<button key=${k} class=${scope === k ? "on" : ""} aria-pressed=${scope === k} onClick=${() => setScope(k)}>${l}</button>`)}</div>`}</div>
    <div class="kpis"><div class="stat"><b>${n("running")}</b><span>running</span></div><div class="stat"><b>${n("waiting")}</b><span>waiting (schedule / restart)</span></div><div class="stat"><b>${n("stopped")}</b><span>stopped</span></div><div class="stat"><b>${d.items.filter((r) => !r.online).length}</b><span>not connected</span></div></div>
    ${d.items.length ? html`<input class="field" type="search" placeholder="Filter by name, bot, machine, person, status" aria-label="Filter runs" value=${q} onInput=${(x) => setQ(x.target.value)} />` : ""}
    ${!d.items.length ? html`<div class="card stack"><h3>Nothing running yet</h3><p class="mut">Start a bot on a machine signed in to this hub. It runs in the background and shows up here.</p><${Cmd} text="aihub run aihub-bot -- --cron" /><p class="xs mut3">Other forms: <code>aihub run BOT --fg</code> (this terminal) · <code>--schedule 1h</code> · <code>--name NAME</code> · <code>aihub run list</code> · <code>aihub run logs NAME -f</code></p></div>`
      : html`<div class="list">${items.map((r) => { const on = open === r.key; const B = (a) => busy === r.key + a;
        const live = r.online; const up = r.status === "running" && r.last_start ? "up " + runDur(now - r.last_start) : r.status === "waiting" && r.next_at ? "next in " + runDur(r.next_at - now) : r.last_end ? "ended " + ago(r.last_end) : "";
        return html`<div class="run" key=${r.key}><div class="li run-h">
          <span class=${"run-dot " + (RUN_BADGE[r.status] || "")} aria-hidden="true"></span>
          <div class="t"><b>${r.name}${r.name !== r.bot && html` <span class="mut sm">· ${r.bot}</span>`}</b><span>${r.host || "?"}${r.os ? " · " + r.os : ""}${d.scope === "all" ? " · " + (r.owner || "?") : ""}${r.mode === "fg" ? " · terminal" : ""}${r.schedule ? " · schedule " + r.schedule : ""} · restart ${r.restart || "no"}</span></div>
          <div class="run-m"><span class=${"badge " + (RUN_BADGE[r.status] || "")}>${r.status}${r.pending ? " · " + r.pending + " queued" : ""}</span><span class="xs mut3">${up}${r.runs ? " · " + r.runs + (r.runs === 1 ? " start" : " starts") : ""}${r.last_exit != null ? " · exit " + r.last_exit : ""}</span></div>
          <div class="row run-a">${live ? html`${["running", "waiting", "starting"].includes(r.status) ? html`<button class="btn sec sm" disabled=${B("stop")} onClick=${() => send(r, "stop")} title="Stop the bot; the supervisor waits so it can be started again from here">Stop</button>` : html`<button class="btn sm" disabled=${B("start")} onClick=${() => send(r, "start")}>Start</button>`}
            <button class="btn sec sm" disabled=${B("restart")} onClick=${() => send(r, "restart")}>Restart</button>` : html`<button class="btn sec sm" onClick=${() => forget(r)} title="Remove this entry; a run that reports again comes back">Remove</button>`}
            <button class="btn sec sm" aria-expanded=${on} onClick=${() => setOpen(on ? "" : r.key)}>${on ? "Close" : "Details"}</button></div></div>
          ${r.error && html`<p class="sm run-err" role="alert">${r.error}</p>`}
          ${on && html`<div class="run-b"><${RunEdit} r=${r} send=${send} busy=${busy} /><${RunLog} r=${r} /></div>`}</div>`; })}</div>`}
    ${d.items.length ? html`<p class="xs mut3">A run that has not reported for ${d.online_secs} s is shown as not connected (machine asleep, offline, or the run ended). Start it again there with <code>aihub run start NAME</code>.</p>` : ""}</div>`;
}
function RunEdit({ r, send, busy }) {
  const [sc, setSc] = useState(r.schedule || ""); const [rs, setRs] = useState(r.restart || "no"); const [ar, setAr] = useState(joinArgs(r.args));
  const changed = sc.trim() !== (r.schedule || "") || rs !== (r.restart || "no") || ar.trim() !== joinArgs(r.args);
  const save = () => { const b = {}; if (sc.trim() !== (r.schedule || "")) b.schedule = sc.trim(); if (rs !== (r.restart || "no")) b.restart = rs; if (ar.trim() !== joinArgs(r.args)) b.args = splitArgs(ar); send(r, "set", b); };
  return html`<div class="stack run-edit"><h3 class="sm">Behaviour</h3>
    <div class="li"><div class="t"><b>Schedule</b><span>Empty = run once (or keep running). Seconds, <code>30s</code> / <code>5m</code> / <code>2h</code> / <code>1d</code>, or cron (<code>0 8 * * 1-5</code> = weekdays 08:00, the machine's time).</span></div>
      <div class="stack"><input class="field" value=${sc} placeholder="none" aria-label="Schedule" onInput=${(x) => setSc(x.target.value)} />
      <div class="chips">${RUN_PRESETS.map(([l, v]) => html`<button type="button" key=${l} class=${"chip" + (sc.trim() === v ? " on" : "")} onClick=${() => setSc(v)}>${l}</button>`)}</div></div></div>
    <div class="li"><div class="t"><b>When it ends</b><span>Restart policy: on-failure restarts after a non-zero exit (2 s, doubling to 5 min).</span></div>
      <div class="seg">${["no", "on-failure", "always"].map((o) => html`<button key=${o} class=${rs === o ? "on" : ""} aria-pressed=${rs === o} onClick=${() => setRs(o)}>${o}</button>`)}</div></div>
    <div class="li"><div class="t"><b>Arguments</b><span>${r.mine ? "Passed to the bot at its next start (quote values with spaces)." : "Only the owner of a run can change its arguments."}</span></div><input class="field mono" value=${ar} placeholder="--cron" aria-label="Bot arguments" disabled=${!r.mine} onInput=${(x) => setAr(x.target.value)} /></div>
    <div class="row"><span class="sp"></span>${changed && html`<button class="btn sec sm" onClick=${() => { setSc(r.schedule || ""); setRs(r.restart || "no"); setAr(joinArgs(r.args)); }}>Reset</button>`}
      <button class="btn sm" disabled=${!changed || !r.online || busy === r.key + "set"} onClick=${save}>Apply</button>${r.online && html`<button class="btn danger sm" disabled=${busy === r.key + "quit"} onClick=${() => confirm("End " + r.name + " and its supervisor? It can only be started again on its machine.") && send(r, "quit")}>End run</button>`}</div></div>`;
}
function RunLog({ r }) {
  const [lines, setLines] = useState([]); const [follow, setFollow] = useState(true); const [q, setQ] = useState(""); const seq = useRef(0); const box = useRef(null); const all = useRef([]);
  useEffect(() => { let on = 1; seq.current = 0; all.current = [];
    const poll = async () => { try { const x = await api("/runs/" + r.key + "/log?after=" + seq.current); if (!on) return; if (x.seq < seq.current) all.current = []; all.current = all.current.concat(x.lines).slice(-1000); seq.current = x.seq; setLines(all.current); } catch {} };
    poll(); const t = setInterval(() => { if (!document.hidden) poll(); }, 2000); return () => { on = 0; clearInterval(t); }; }, [r.key]);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines.length, follow]);
  const qq = q.toLowerCase(); const shown = qq ? lines.filter((l) => l.line.toLowerCase().includes(qq)) : lines;
  return html`<div class="stack"><div class="row run-log-h" style="flex-wrap:wrap"><h3 class="sm">Output</h3><span class="xs mut3">live tail · memory only, last 1000 lines</span><span class="sp"></span>
      <input class="field" placeholder="Filter" aria-label="Filter output" value=${q} onInput=${(x) => setQ(x.target.value)} />
      <label class="row sm" style="gap:6px"><input type="checkbox" checked=${follow} onChange=${(x) => setFollow(x.target.checked)} /> Follow</label></div>
    <div ref=${box} class="mono xs vscroll run-log" tabindex="0" role="log" aria-live="polite" aria-label=${"Output of " + r.name}>
      ${shown.length ? shown.map((l) => html`<div key=${l.seq} class=${l.line.startsWith("[aihub") ? "run-sys" : ""}><span class="mut3">${new Date(l.ts * 1000).toLocaleTimeString()}</span> ${l.line}</div>`) : html`<span class="mut">${r.online ? "Waiting for output… (lines arrive with the next report)" : "No output kept on the hub. On the machine: aihub run logs " + r.name}</span>`}</div></div>`;
}
const SC = { active: "green", pending: "orange", disabled: "red" };
function People({ me, tick, bump }) {
  const d = useLoad(async () => ({ users: (await api("/admin/users")).users, roles: Object.keys((await api("/admin/roles")).roles).filter((x) => x !== "anonymous") }), [tick]);
  const [q, setQ] = useState(""); const [batch, setBatch] = useState(false); const [ask, setAsk] = useState(null); const [pw, setPw] = useState(null);
  if (d.loading) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const st = async (u, status) => { try { await api(`/admin/users/${u}/status`, { method: "POST", body: { status } }); bump(); } catch (e) { toast(e.message, 1); } };
  const role = async (u, r) => { try { await api(`/admin/users/${u}/role`, { method: "POST", body: { role: r } }); toast("Role updated"); bump(); } catch (e) { toast(e.message, 1); } };
  const users = d.d.users.filter((u) => u.username.toLowerCase().includes(q.toLowerCase()));
  const adm = can("admin"), canReset = can("reset_password");
  const reset = async (u) => { try { const r = await api(`/admin/users/${u}/reset-password`, { method: "POST" }); setPw(r); setAsk(null); bump(); } catch (e) { toast(e.message, 1); setAsk(null); } };
  return html`<div class="stack"><div class="row"><div style="flex:1;min-width:200px"><${Search} value=${q} onInput=${setQ} ph="Filter people" /></div>${adm && html`<button class="btn" onClick=${() => setBatch(!batch)}>${batch ? "Close" : "Create accounts in bulk"}</button>`}</div>
    ${pw && html`<div class="card stack" style="border:1px solid var(--orange)"><b>New password for ${pw.username}</b><div class="row"><code class="mono" style="font-size:18px;user-select:all">${pw.password}</code><span class="sp"></span>
      <button class="btn sec sm" onClick=${() => { copy(pw.password) }}>Copy</button><button class="btn sm" onClick=${() => setPw(null)}>Done</button></div>
      <span class="xs mut3">Shown once. ${pw.username} was signed out everywhere and should change it after signing in (Account → Password).</span></div>`}
    ${batch && adm && html`<${BatchImport} roles=${d.d.roles} done=${bump} />`}
    <div class="list">${users.map((u) => html`<div class="li" key=${u.username}><${Avatar} p=${u} size=${36} /><div class="t"><b>${shown(u)}</b><span>${u.display_name ? u.username + " · " : ""}${u.title ? u.title + " · " : ""}${u.created ? "joined " + ago(u.created) : ""}</span></div>
      ${adm ? html`<select class="field" style="min-height:32px;font-size:14px" aria-label="Role" disabled=${u.username === me.username} onChange=${(e) => role(u.username, e.target.value)}>${d.d.roles.map((r) => html`<option value=${r} key=${r} selected=${r === u.role}>${r}</option>`)}</select>` : html`<span class="badge">${u.role}</span>`}
      <span class=${"badge " + SC[u.status]}>${u.status}</span>${adm && (u.status !== "active" ? html`<button class="btn sec sm" onClick=${() => st(u.username, "active")}>Approve</button>` : u.username !== me.username ? html`<button class="btn danger sm" onClick=${() => st(u.username, "disabled")}>Disable</button>` : null)}
      ${canReset && u.username !== me.username && (ask === u.username ? html`<button class="btn danger sm" onClick=${() => reset(u.username)}>Confirm reset</button><button class="btn sec sm" onClick=${() => setAsk(null)}>Cancel</button>` : html`<button class="btn sec sm" onClick=${() => setAsk(u.username)}>Reset password</button>`)}</div>`)}
      ${!users.length && html`<div class="li mut">No matches.</div>`}</div></div>`;
}
function BatchImport({ roles, done }) {
  const [file, setFile] = useState(null); const [role, setRole] = useState("user"); const [busy, setBusy] = useState(false); const [res, setRes] = useState(null);
  const tpl = () => saveBlob(new Blob(["username,display_name,title,role,group\nalice,Alice Nguyen,Data Analyst,user,data-team\nbob,Bob Martin,Engineering Manager,publisher,data-team; platform\ncarol,Carol Diaz,,,\n"], { type: "text/csv" }), "accounts-template.csv");
  const go = async () => { if (!file) return; setBusy(true); setRes(null);
    try { const r = await fetch(U(`/api/v1/admin/users/batch?role=${encodeURIComponent(role)}`), { method: "POST", headers: { Authorization: "Bearer " + tok(), "X-Aihub-Filename": file.name }, body: await file.arrayBuffer() });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "Upload failed");
      const blob = await r.blob(); saveBlob(blob, "new-accounts.csv"); setRes({ created: +r.headers.get("X-Created"), skipped: +r.headers.get("X-Skipped") }); done();
    } catch (e) { toast(e.message, 1); } finally { setBusy(false); } };
  return html`<div class="card stack"><h3>Create accounts in bulk</h3>
    <p class="mut sm">Upload a <b>.csv</b> or <b>.xlsx</b> with a header row. Columns (any order): <code>username</code> (required), <code>display_name</code>, <code>title</code>, <code>role</code>, <code>group</code>. Put several groups in one cell separated by <code>;</code> or <code>,</code>. A group that does not exist yet is created, then the people are added. Without a header row it reads <code>username, role</code>. The default role below is used when the role cell is empty. Passwords are generated for you and returned as a downloadable sheet - <b>this is the only time they are shown</b>. Up to 300 accounts per upload.</p>
    <div class="row"><input type="file" class="field" style="padding:9px" accept=".csv,.tsv,.txt,.xlsx" onChange=${(e) => setFile(e.target.files[0] || null)} aria-label="Spreadsheet file" />
      <label class="sm mut">Default role <select class="field" value=${role} onChange=${(e) => setRole(e.target.value)}>${roles.map((r) => html`<option value=${r} key=${r} selected=${r === role}>${r}</option>`)}</select></label>
      <button class="btn sec sm" onClick=${tpl}>Download template</button><span class="sp"></span><button class="btn" disabled=${!file || busy} onClick=${go}>${busy ? "Creating…" : "Create & download passwords"}</button></div>
    ${res && html`<div class="row"><span class="badge green">${res.created} created</span>${res.skipped ? html`<span class="badge orange">${res.skipped} skipped - see the “status” column in the sheet</span>` : null}<span class="xs mut3">Keep the sheet safe and delete it after sharing passwords.</span></div>`}</div>`;
}
function Roles({ tick, bump }) {
  const d = useLoad(async () => ({ ...(await api("/admin/roles")), anon: (await api("/admin/settings")).values }), [tick]); const [nn, setNn] = useState(""); const [nd, setNd] = useState("");
  if (d.loading) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const roles = d.d.detail, perms = d.d.permissions, locked = d.d.anon_locked || [];
  const anon = d.d.anon, ANON = [["public_browse", "Browse public packages", "Signed-out visitors can browse packages, rankings and docs"], ["public_install", "Install public packages", "The CLI can install public packages without signing in"]];
  const toggleAnon = async (k) => { try { await api("/admin/settings", { method: "PUT", body: { [k]: anon[k] === "1" ? "0" : "1" } }); bump(); } catch (e) { toast(e.message, 1); } };
  const toggle = async (r, p) => { const cur = new Set(r.permissions); cur.has(p) ? cur.delete(p) : cur.add(p);
    try { await api("/admin/roles/" + r.name, { method: "PUT", body: { permissions: [...cur] } }); bump(); } catch (e) { toast(e.message, 1); } };
  const create = async () => { try { await api("/admin/roles", { method: "POST", body: { name: nn, description: nd, permissions: [] } }); setNn(""); setNd(""); toast("Role created - now grant it permissions"); bump(); } catch (e) { toast(e.message, 1); } };
  const del = async (r) => { try { await api("/admin/roles/" + r.name, { method: "DELETE" }); toast("Role deleted"); bump(); } catch (e) { toast(e.message, 1); } };
  return html`<div class="stack"><p class="mut">Tick what each role may do. The <code>anonymous</code> role is for visitors who are not signed in; it can never hold admin, manage all, reset password, audit or create groups. Changes apply immediately. The <code>admin</code> role always keeps full access.</p>
    <div class="list tscroll"><table class="matrix"><thead><tr><th>Permission</th>${roles.map((r) => html`<th key=${r.name} style="text-align:center"><div>${r.name}</div><div class="xs mut3" style="font-weight:400">${r.users} ${r.users === 1 ? "person" : "people"}</div></th>`)}</tr></thead><tbody>
      ${perms.map((p) => html`<tr key=${p.key}><td><b style="font-weight:500">${p.label}</b><div class="xs mut3 mono">${p.key}</div></td>${roles.map((r) => html`<td key=${r.name} style="text-align:center">
        <input type="checkbox" class="chk" aria-label=${`${r.name}: ${p.label}`} checked=${r.permissions.includes(p.key)} disabled=${r.name === "admin" || (r.name === "anonymous" && locked.includes(p.key))} title=${r.name === "anonymous" && locked.includes(p.key) ? "Never available without signing in" : ""} onChange=${() => toggle(r, p.key)} /></td>`)}</tr>`)}
      ${ANON.map(([k, label, help]) => html`<tr key=${k}><td><b style="font-weight:500">${label}</b><div class="xs mut3">${help}</div></td>${roles.map((r) => html`<td key=${r.name} style="text-align:center">${r.name === "anonymous" ? html`<input type="checkbox" class="chk" aria-label=${`anonymous: ${label}`} checked=${anon[k] === "1"} onChange=${() => toggleAnon(k)} />` : html`<input type="checkbox" class="chk" checked disabled title="Signed-in accounts always can" aria-label=${`${r.name}: ${label}`} />`}</td>`)}</tr>`)}
      <tr><td class="mut sm">Remove role</td>${roles.map((r) => html`<td key=${r.name} style="text-align:center">${r.builtin ? html`<span class="xs mut3">built-in</span>` : html`<button class="btn danger sm" onClick=${() => del(r)}>Delete</button>`}</td>`)}</tr></tbody></table></div>
    <div class="card stack"><h3>New role</h3><div class="row"><input class="field" style="flex:1;min-width:160px" placeholder="Name, e.g. analyst" value=${nn} onInput=${(e) => setNn(e.target.value)} />
      <input class="field" style="flex:2;min-width:200px" placeholder="Description (optional)" value=${nd} onInput=${(e) => setNd(e.target.value)} /><button class="btn" disabled=${!nn} onClick=${create}>Create role</button></div>
      <p class="xs mut3">Lowercase letters, digits, - or _. Create it, then tick its permissions in the table above.</p></div></div>`;
}
// Collapsible sections for long admin tabs. `init` lists every section key (false = closed by default); the choice is remembered per tab in this browser.
function useFolds(scope, init) {
  const key = "aihub_folds_" + scope, keys = Object.keys(init);
  const [st, setSt] = useState(() => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } });
  const open = (k) => (k in st ? !!st[k] : init[k] !== false);
  const put = (n) => { setSt(n); try { localStorage.setItem(key, JSON.stringify(n)); } catch {} };
  return { open, keys, openCount: keys.filter(open).length, toggle: (k) => put({ ...st, [k]: !open(k) }), all: (v) => put(Object.fromEntries(keys.map((k) => [k, v]))) };
}
function FoldBar({ f, children }) {
  return html`<div class="foldbar"><span class="xs mut3" aria-live="polite">${f.openCount} of ${f.keys.length} sections open</span><span class="sp"></span>${children}
    <button type="button" class="btn sec sm" disabled=${f.openCount === f.keys.length} onClick=${() => f.all(true)}>Expand all</button>
    <button type="button" class="btn sec sm" disabled=${f.openCount === 0} onClick=${() => f.all(false)}>Collapse all</button></div>`;
}
function Fold({ f, k, title, hint, badge, children }) {
  const on = f.open(k), id = "fold-" + k;
  return html`<section id=${"sec-" + k} data-fold=${typeof title === "string" ? title : k} class=${"fold" + (on ? " open" : "")}><h3 class="fold-h"><button type="button" aria-expanded=${on} aria-controls=${id} onClick=${() => f.toggle(k)}>
      <svg class="fold-chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2l4 4-4 4"/></svg>
      <span class="fold-t">${title}</span>${badge != null && badge !== "" && html`<span class="badge">${badge}</span>`}${hint && html`<span class="fold-s">${hint}</span>`}</button></h3>
    ${on && html`<div class="fold-b" id=${id}>${children}</div>`}</section>`;
}
function NumSetting({ x, v, busy, save }) {
  const [t, setT] = useState(v); const n = Number(t), ok = /^\d+$/.test(t) && n >= x.min && n <= x.max;
  return html`<div class="li"><div class="t"><b>${x.label}</b><span>${x.help}</span>${!ok && html`<span class="xs" style="color:var(--orange)">Enter a whole number from ${x.min} to ${x.max}.</span>`}</div>
    <div class="row"><input type="number" min=${x.min} max=${x.max} value=${t} aria-label=${x.label} style="width:7rem" onInput=${(e) => setT(e.target.value)} />
    <button class="btn sm" disabled=${busy || !ok || t === v} onClick=${() => save(n)}>Save</button></div></div>`;
}
function TextSetting({ x, v, busy, save, fromEnv, envName }) {
  const [t, setT] = useState(v || "");
  return html`<div class="li"><div class="t"><b>${x.label}</b><span>${x.help}</span>${fromEnv && html`<span class="mut sm" role="note">Set by environment (${envName}): that value is used, this saved setting is ignored.</span>`}</div>
    <div class="row">${x.kind === "html" ? html`<textarea class="field" rows="3" maxlength=${x.max} value=${t} aria-label=${x.label} style="width:min(32rem,100%)" onInput=${(e) => setT(e.target.value)} />` : html`<input class="field" type=${x.kind === "email" ? "email" : x.kind === "url" ? "url" : "text"} maxlength=${x.max} value=${t} aria-label=${x.label} style="width:min(16rem,100%)" onInput=${(e) => setT(e.target.value)} />`}
    <button class="btn sm" disabled=${busy || t.trim() === (v || "")} onClick=${() => save(t.trim())}>Save</button></div></div>`;
}
// Settings > Home page: ordered pinned list (saved as the comma text setting home_pinned), add by search
function PinnedSetting({ x, v, busy, save }) {
  const start = (v || "").split(/[,\s]+/).filter(Boolean); const [list, setList] = useState(start), [q, setQ] = useState(""); const dq = debounced(q);
  const r = useLoad(() => dq.trim() ? api("/packages?per_page=8&q=" + encodeURIComponent(dq.trim())) : Promise.resolve(null), [dq]);
  const opts = ((r.d && r.d.items) || []).filter((p) => !list.includes(p.name));
  const add = (n) => { n = (n || "").trim().toLowerCase(); if (n && !list.includes(n) && list.length < 12) setList([...list, n]); setQ(""); };
  const move = (i, d) => { const l = [...list], j = i + d; if (j < 0 || j >= l.length) return; [l[i], l[j]] = [l[j], l[i]]; setList(l); };
  const dirty = list.join(",") !== start.join(",");
  return html`<div class="li pin-set"><div class="t"><b>${x.label}</b><span>${x.help}</span></div>
    ${list.length ? html`<ol class="pin-l">${list.map((n, i) => html`<li key=${n}><span class="mut3 xs">${i + 1}</span><b>${n}</b><span class="sp"></span>
      <button class="btn sec sm" aria-label=${"Move " + n + " up"} disabled=${i === 0} onClick=${() => move(i, -1)}>↑</button><button class="btn sec sm" aria-label=${"Move " + n + " down"} disabled=${i === list.length - 1} onClick=${() => move(i, 1)}>↓</button>
      <button class="btn sec sm" aria-label=${"Remove " + n} onClick=${() => setList(list.filter((y) => y !== n))}>Remove</button></li>`)}</ol>` : html`<p class="mut sm">Nothing pinned: the home page shows the most downloaded packages.</p>`}
    <div class="row"><input class="field" list="pin-opts" placeholder="Add a package…" value=${q} aria-label="Add a pinned package" style="width:min(16rem,100%)" disabled=${list.length >= 12}
        onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === "Enter") { e.preventDefault(); add(q); } }} />
      <datalist id="pin-opts">${opts.map((p) => html`<option key=${p.name} value=${p.name}>${p.description || ""}</option>`)}</datalist>
      <button class="btn sec sm" disabled=${!q.trim()} onClick=${() => add(q)}>Add</button><span class="sp"></span>
      <button class="btn sm" disabled=${busy || !dirty} onClick=${() => save(list.join(", "))}>Save</button></div></div>`;
}
const ENV_NAME = { cli_git_url: "AIHUB_CLI_GIT_URL", cli_git_branch: "AIHUB_CLI_GIT_BRANCH", cli_git_subdir: "AIHUB_CLI_GIT_SUBDIR", telemetry_url: "AIHUB_TELEMETRY_URL", telemetry_branch: "AIHUB_TELEMETRY_BRANCH", telemetry_inbox_branch: "AIHUB_TELEMETRY_INBOX_BRANCH",
  index_url: "AIHUB_INDEX_URL", index_branch: "AIHUB_INDEX_BRANCH", index_path: "AIHUB_INDEX_PATH" };
function LogoSetting({ url, bump }) {
  const f = useRef(null); const [busy, setBusy] = useState(false);
  const pick = async (e) => { const file = e.target.files[0]; e.target.value = ""; if (!file) return; setBusy(true);
    try { const blob = file.type === "image/png" || file.type === "image/jpeg" || file.type === "image/webp" ? file : await toAvatarBlob(file);
      const r = await fetch(U("/api/v1/admin/logo"), { method: "POST", headers: { Authorization: "Bearer " + tok() }, body: blob });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "Upload failed"); toast("Logo updated"); await loadBrand(); bump(); } catch (x) { toast(x.message, 1); } finally { setBusy(false); } };
  const rm = async () => { try { await api("/admin/logo", { method: "DELETE" }); toast("Logo removed"); await loadBrand(); bump(); } catch (x) { toast(x.message, 1); } };
  return html`<div class="li"><div class="t"><b>Logo</b><span>PNG, JPEG or WebP, up to 256 KB and 1024 px. Shown beside the site name.</span></div>
    <div class="row">${url && html`<img decoding="async" class="logo" src=${url} alt="Current logo" />`}<button class="btn sec sm" disabled=${busy} onClick=${() => f.current.click()}>${url ? "Change" : "Upload"}</button>
    ${url && html`<button class="btn danger sm" onClick=${rm}>Remove</button>`}<input ref=${f} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange=${pick} /></div></div>`;
}
function AdminSettings() {
  const [tick, setTick] = useState(0); const d = useLoad(() => api("/admin/settings"), [tick]); const [busy, setBusy] = useState("");
  const f = useFolds("settings", { Site: true, "Home page": false, Access: true, Repositories: false, Groups: false });
  if (d.loading && !d.d) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const set1 = async (k, v) => { setBusy(k); if (k === "cli_endpoint" && v) toast("Checking endpoint…"); try { await api("/admin/settings", { method: "PUT", body: { [k]: v } }); toast("Saved"); if (k === "theme_color") loadBrand(); setTick(tick + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const sections = [["Site", ["site_name", "theme_color", "cli_endpoint", "contact_name", "contact_email", "contact_url", "contact_phone", "announcement"]], ["Home page", ["home_highlight", "home_pinned"]], ["Access", ["signup", "login_domains", "public_browse", "public_install"]], ["Repositories", ["allow_private", "default_visibility"]], ["Groups", ["allow_group_creation"]]];
  const by = Object.fromEntries(d.d.schema.map((x) => [x.key, x]));
  const warn = d.d.values.public_install === "1";
  return html`<div class="stack"><div class="card row"><b>Server version</b><span class="mono">v${d.d.server_version}</span><span class="sp"></span><span class="xs mut3">CLIs on this hub self-update to this version (<code>aihub upgrade</code>)</span></div><${FoldBar} f=${f} />${sections.map(([title, keys]) => html`<${Fold} key=${title} f=${f} k=${title} title=${title} badge=${keys.filter((k) => by[k]).length}><div class="list">${title === "Site" && html`<${LogoSetting} url=${d.d.logo_url} bump=${() => setTick(tick + 1)} />`}${keys.filter((k) => by[k]).map((k) => { const x = by[k], v = d.d.values[k]; if (k === "home_pinned") return html`<${PinnedSetting} key=${k} x=${x} v=${v} busy=${busy === k} save=${(n) => set1(k, n)} />`; if (x.type === "text") return html`<${TextSetting} key=${k} x=${x} v=${v} busy=${busy === k} save=${(n) => set1(k, n)} />`; if (x.type === "number") return html`<${NumSetting} key=${k} x=${x} v=${v} busy=${busy === k} save=${(n) => set1(k, n)} />`; const onoff = x.options.length === 2 && x.options[0] === "0";
      return html`<div class="li" key=${k}><div class="t"><b>${x.label}</b><span>${x.help}</span></div>
        ${onoff ? html`<label class="switch"><input type="checkbox" role="switch" checked=${v === "1"} disabled=${busy === k} onChange=${(e) => set1(k, e.target.checked ? "1" : "0")} aria-label=${x.label} /><i></i></label>`
        : html`<div class="seg">${x.options.map((o) => html`<button key=${o} class=${v === o ? "on" : ""} disabled=${busy === k} onClick=${() => v !== o && set1(k, o)}>${o}</button>`)}</div>`}</div>`; })}</div><//>`)}
    ${warn && html`<div class="card" style="border:1px solid var(--orange)"><b>Public install is on.</b> <span class="mut">Anyone who can reach this server can download <u>public</u> packages without signing in. Private packages always require access.</span></div>`}</div>`;
}

const SCHEDULES = [["Every minute", "60"], ["Every 5 min", "300"], ["Every 15 min", "*/15 * * * *"], ["Hourly", "0 * * * *"]];
function SecretField({ label, help, v, onSave }) {
  const [t, setT] = useState("");
  return html`<div class="li"><div class="t"><b>${label}</b><span>${help}</span></div><div class="row"><input class="field" type="password" autocomplete="off" placeholder=${v === "set" ? "•••••••• (set)" : "not set"} value=${t} aria-label=${label} style="width:min(16rem,100%)" onInput=${(e) => setT(e.target.value)} /><button class="btn sm" disabled=${!t} onClick=${async () => { await onSave(t); setT(""); }}>Save</button></div></div>`;
}
function AdminSync() {
  const [tick, setTick] = useState(0); const d = useLoad(() => api("/admin/sync"), [tick]); const [busy, setBusy] = useState("");
  const fd = useFolds("sync", { legacy: false, schedule: true, inbox: false, load: false, index: false, cli: false });
  if (d.loading) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const { config: c, status: st, from_env: env } = d.d; const ing = st.ingest;
  const dur = (n) => n >= 3600 ? Math.round(n / 360) / 10 + " h" : n >= 60 ? Math.round(n / 60) + " min" : n + " s";
  const save = async (k, v) => { setBusy(k); try { await api("/admin/sync", { method: "PUT", body: { [k]: v } }); toast("Saved"); setTick(tick + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const run = async (full) => { setBusy("run"); try { toast(full ? "Full re-sync…" : "Syncing…"); await api("/admin/sync/run" + (full ? "?full=true" : ""), { method: "POST" }); toast("Sync finished"); setTick(tick + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const T = (k, label, help, ph) => html`<${TextSetting} x=${{ label, help, kind: "text", max: 300 }} v=${c[k]} busy=${busy === k} save=${(n) => save(k, n)} key=${k} fromEnv=${env && env[k]} envName=${ENV_NAME[k]} />`;
  const when = (t) => t ? new Date(t * 1000).toLocaleString() : "never";
  return html`<div class="stack">
    <div class="card stack"><div class="row"><h3>Sync status</h3><span class="sp"></span><button class="btn sec sm" disabled=${busy === "run"} onClick=${() => run(false)}>Sync now</button><button class="btn sec sm" disabled=${busy === "run"} onClick=${() => run(true)} title="Forget the cursor and look back over everything; duplicates are skipped">Full re-sync</button></div>
      <div class="kpis"><div class="stat"><b>${st.events_total || 0}</b><span>events this run</span></div><div class="stat"><b>${st.index_packages || 0}</b><span>packages in index</span></div><div class="stat"><b>${st.next_in != null ? st.next_in + "s" : "-"}</b><span>next sync in</span></div></div>
      <p class="mut sm">Last run: ${when(st.last_run)}${st.last_error ? html` · <b style="color:var(--red)">${st.last_error}</b>` : html` · <span style="color:var(--green)">OK</span>`}</p>
      ${st.publish_error && html`<p class="sm"><b style="color:var(--red)">A published package is not in the index yet (retrying): ${st.publish_error}</b></p>`}
      <p class="mut sm">Archive: ${c.telemetry_archive === "0" ? "off" : html`${st.archive_last ? "last written " + when(st.archive_last) : "nothing written since the server started"}${st.archive_batches ? html` · ${st.archive_batches} batch(es) this run` : ""}${st.archive_files ? html` · ${st.archive_files} file(s) on <code>${c.telemetry_branch || "telemetry-archive"}</code>` : ""}${st.archive_commit ? html` · commit <code>${st.archive_commit}</code>` : ""}`}${st.inbox_pending ? html` · ${st.inbox_pending} batch(es) were waiting in the inbox` : ""}</p></div>
    <${FoldBar} f=${fd} /><${Fold} f=${fd} k="legacy" title="Legacy git sync" hint=${c.git_telemetry_sync === "1" || c.git_index_sync === "1" ? "in use" : "off"}><div class="list"><div class="li"><div class="t"><b>Git telemetry inbox sync</b><span>Legacy, off by default. Reads usage batches from the git inbox and archives events to git. Events sent to the hub over HTTP are unaffected.</span></div><label class="switch"><input type="checkbox" role="switch" checked=${c.git_telemetry_sync === "1"} disabled=${busy === "git_telemetry_sync"} onChange=${(e) => save("git_telemetry_sync", e.target.checked ? "1" : "0")} aria-label="Git telemetry inbox sync" /><i></i></label></div><div class="li"><div class="t"><b>Git index sync</b><span>Legacy, off by default. Reads the package index from git and pushes publishes back to it. Sync now runs both regardless.</span></div><label class="switch"><input type="checkbox" role="switch" checked=${c.git_index_sync === "1"} disabled=${busy === "git_index_sync"} onChange=${(e) => save("git_index_sync", e.target.checked ? "1" : "0")} aria-label="Git index sync" /><i></i></label></div></div><//>
    <${Fold} f=${fd} k="schedule" title="Schedule" hint=${/^\d+$/.test(c.sync_interval) ? "every " + dur(+c.sync_interval) : c.sync_interval}><div class="list"><div class="li"><div class="t"><b>Pull interval</b><span>Seconds (10-86400) or a cron expression: <code>*/5 * * * *</code> every 5 min, <code>0 3 * * *</code> daily at 03:00. Applies immediately.</span></div>
      <div class="row"><input class="field" id="sched" defaultValue=${c.sync_interval} style="width:11rem" aria-label="Pull interval" /><button class="btn sm" disabled=${busy === "sync_interval"} onClick=${() => save("sync_interval", document.getElementById("sched").value)}>Save</button></div></div>
      <div class="li"><div class="t"><b>Presets</b></div><div class="seg">${SCHEDULES.map(([n, v]) => html`<button key=${v} class=${c.sync_interval === v ? "on" : ""} onClick=${() => save("sync_interval", v)}>${n}</button>`)}</div></div></div><//>
    <${Fold} f=${fd} k="inbox" title="Usage inbox"><div class="list">${T("telemetry_url", "Git URL", "Repo CLIs push usage batches to (refs/telemetry/*). Empty = the default, then the package index repo")}${T("telemetry_inbox_branch", "Inbox branch", "default: telemetry-inbox. The one branch CLIs add usage files to; the server empties it")}${T("telemetry_branch", "Archive branch", "default: telemetry-archive")}
      <div class="li"><div class="t"><b>Archive batches to git</b><span>Before deleting an ingested batch, copy it to the archive branch so git keeps a durable copy of every event.</span></div><label class="switch"><input type="checkbox" role="switch" checked=${c.telemetry_archive !== "0"} disabled=${busy === "telemetry_archive"} onChange=${(e) => save("telemetry_archive", e.target.checked ? "1" : "0")} aria-label="Archive batches" /><i></i></label></div>
      <div class="li"><div class="t"><b>Home page “Happening now” shows</b><span>Which events appear in the live feed. None ticked = default (install, use, update, publish).</span></div><div class="seg">${DASH_KINDS.map((k) => { const cur = (c.live_kinds || "").split(",").filter(Boolean), on = cur.includes(k); return html`<button key=${k} class=${on ? "on" : ""} aria-pressed=${on} disabled=${busy === "live_kinds"} onClick=${() => save("live_kinds", (on ? cur.filter((x) => x !== k) : [...cur, k]).join(","))}>${k}</button>`; })}</div></div>
      <div class="li"><div class="t"><b>Localize user names for analysis</b><span>Count one person once, by name only: a signed-in account, an anonymous run on that person's machine (OS user) and an e-mail all merge into the same lowercase name in rankings, the dashboard and top developers.</span></div><label class="switch"><input type="checkbox" role="switch" checked=${c.localize_users !== "0"} disabled=${busy === "localize_users"} onChange=${(e) => save("localize_users", e.target.checked ? "1" : "0")} aria-label="Localize user names" /><i></i></label></div></div><//>
    <${Fold} f=${fd} k="load" title="Throughput and git load">
      <p class="mut sm">CLIs send usage to this hub first and read the package index from it; git is only their fallback. Events are held in memory and written in batches, and git is touched rarely and never at the same time as the backup. Blank = default.</p>
      <p class="mut sm">${ing ? html`In memory now: ${ing.buffered || 0} event(s) · ${ing.stored || 0} stored since start in ${ing.flushes || 0} write(s) · ${ing.duplicates || 0} repeat(s) skipped · ${ing.rate_limited || 0} × 429 · ${ing.busy || 0} × 503` : ""}${st.held_batches ? html` · ${st.held_batches} batch(es) waiting for the git push${st.git_flush_in != null ? " (in " + dur(st.git_flush_in) + ")" : ""}` : ""}${st.staged_publishes ? html` · ${st.staged_publishes} publish(es) served, waiting for the index push${st.index_push_in != null ? " (in " + dur(st.index_push_in) + ")" : ""}` : ""}${st.deferred ? html` · <b>${st.deferred}</b>` : ""}</p>
      <div class="list">${(d.d.limits || []).filter((x) => x.key !== "backup_jitter" && x.key !== "backup_jitter_max").map((x) => html`<${TextSetting} x=${{ label: x.label, help: "Allowed " + x.min + " to " + x.max + ", default " + x.default + ".", kind: "text", max: 7 }} v=${c[x.key]} busy=${busy === x.key} save=${(n) => save(x.key, n)} key=${x.key} />`)}</div><//>
    <${Fold} f=${fd} k="index" title="Package index"><div class="list">${T("index_url", "Git URL", "Repository holding the package index")}${T("index_branch", "Branch", "default: main")}${T("index_path", "Folder", "default: index (a folder index; an old index.json file also works)")}</div><//>
    <${Fold} f=${fd} k="cli" title="CLI setup"><div class="list">
      ${T("cli_git_url", "CLI git URL", "Where to pip install the CLI from when this server is unreachable")}${T("cli_git_branch", "Branch (optional)", "Leave empty to hide. Install from this branch instead of the default")}${T("cli_git_subdir", "Sub folder (optional)", "Leave empty to hide. Install from this folder of the repo")}${T("client_refresh_hours", "CLI refresh (hours)", "How often installed CLIs re-pull these settings (default 24)")}</div><//></div>`;
}

const UPD_STATE = { confirmed: ["green", "Updated"], probation: ["orange", "Watching"], applied: ["green", "Switched"], available: ["blue", "Available"], up_to_date: ["", "Up to date"],
  failed: ["red", "Failed"], rolled_back: ["red", "Rolled back"], rollback_failed: ["red", "Rollback failed"], skipped: ["", "Skipped"], running: ["blue", "Running"], conflict: ["orange", "Needs you"] };
const UPD_SCHEDULES = [["Hourly", "0 * * * *"], ["Every 6 hours", "0 */6 * * *"], ["Daily 04:00", "0 4 * * *"], ["Weekly (Sun 04:00)", "0 4 * * 0"]];
const STAGE_ICON = { done: "✓", failed: "✕", blocked: "!", warn: "!", skipped: "–" };
const UpdBadge = ({ s }) => { const [c, t] = UPD_STATE[s] || ["", s]; return html`<span class=${"badge " + c}>${t}</span>`; };
function UpdStages({ stages, compact }) {
  if (!stages || !stages.length) return null;
  return html`<ol class=${"stages" + (compact ? " compact" : "")} aria-label="Update progress">${stages.map((s) => {
    const pct = s.progress && s.progress[1] ? Math.min(100, Math.round(100 * s.progress[0] / s.progress[1])) : null;
    const secs = s.started && s.finished ? ((s.finished - s.started)).toFixed(1) + " s" : "";
    return html`<li key=${s.key} class=${"stg " + s.state} aria-current=${s.state === "running" ? "step" : null}>
      <span class="dot" aria-hidden="true">${STAGE_ICON[s.state] || ""}</span><span class="lbl">${s.label}</span>
      <span class="sub">${s.state === "running" && pct !== null ? pct + "%" : s.detail || (s.state === "pending" ? "waiting" : s.state)}${secs && s.state === "done" ? " · " + secs : ""}</span>
      ${s.state === "running" && pct !== null && html`<i class="bar"><b style=${"width:" + pct + "%"}></b></i>`}</li>`;
  })}</ol>`;
}
function UpdRun({ id }) {
  const [run, setRun] = useState(null);
  useEffect(() => { let on = 1, t; setRun(null); const go = async () => { try { const r = await api("/admin/update/runs/" + id); if (!on) return; setRun(r); if (r.state === "running" || r.state === "probation") t = setTimeout(go, 1500); } catch { if (on) t = setTimeout(go, 3000); } }; go(); return () => { on = 0; clearTimeout(t); }; }, [id]);
  if (!run) return html`<div class="skel"></div>`;
  return html`<div class="stack"><${UpdStages} stages=${run.stages} />
    <div class="updlog" role="log" aria-label="Update log">${run.log.map((e, i) => html`<div key=${i} class=${"ul " + e.l}><time>${new Date(e.t * 1000).toLocaleTimeString()}</time><span>${e.m}</span></div>`)}</div></div>`;
}
const blockPick = (v) => (v === undefined || v === null ? "" : typeof v === "object" ? "custom" : v);
function ConflictBlock({ b, val, set }) {
  const pick = blockPick(val);
  return html`<div class=${"cblk" + (pick ? " done" : "")}>
    <div class="cols"><div class=${"side" + (pick === "ours" || pick === "both" ? " sel" : "")}><b>Mine (this hub)</b><pre>${b.ours || "(empty)"}</pre></div>
      <div class=${"side" + (pick === "theirs" || pick === "both" ? " sel" : "")}><b>Incoming (update)</b><pre>${b.theirs || "(empty)"}</pre></div></div>
    ${pick === "custom" && html`<textarea class="field mono" rows="6" aria-label="Edit the result" value=${val.text} onInput=${(e) => set({ text: e.target.value })}></textarea>`}
    <div class="seg" role="group" aria-label="Choose for this block">${[["Keep mine", "ours"], ["Take incoming", "theirs"], ["Both", "both"]].map(([n, v]) => html`<button key=${v} class=${pick === v ? "on" : ""} aria-pressed=${pick === v} onClick=${() => set(v)}>${n}</button>`)}
      <button class=${pick === "custom" ? "on" : ""} aria-pressed=${pick === "custom"} onClick=${() => set({ text: pick === "custom" ? val.text : b.ours + b.theirs })}>Edit</button></div></div>`;
}
function Context({ text, first, last }) {
  const lines = text.replace(/\n$/, "").split("\n");
  let shown = lines, gap = 0;
  if (lines.length > 7) { const a = first ? 0 : 3, z = last ? 0 : 3; shown = [...lines.slice(0, a), null, ...lines.slice(lines.length - z)]; gap = lines.length - a - z; }
  return html`<pre class="ctx">${shown.map((l) => (l === null ? "⋯ " + gap + " unchanged lines ⋯" : l)).join("\n")}</pre>`;
}
const fileDone = (f, r) => !!r && (r.mode === "ours" || r.mode === "theirs" || (r.mode === "hunks" && r.choices.length === f.conflicts && r.choices.every((c) => c !== null && c !== undefined)));
function ConflictResolver({ busy, submit }) {
  const d = useLoad(() => api("/admin/update/conflict"), []); const [res, setRes] = useState({});
  if (d.loading) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const files = d.d.files; const left = files.filter((f) => !fileDone(f, res[f.path])).length;
  const put = (p, v) => setRes((r) => ({ ...r, [p]: v }));
  const setBlock = (f, bi, v) => { const cur = res[f.path]; const ch = cur && cur.mode === "hunks" ? cur.choices.slice() : Array(f.conflicts).fill(null); ch[bi] = v; put(f.path, { mode: "hunks", choices: ch }); };
  return html`<div class="stack resolver">${files.map((f) => {
    const r = res[f.path]; let bi = -1; const n = f.segments ? f.segments.length : 0;
    return html`<section class="cfile" key=${f.path} aria-label=${"Conflict in " + f.path}>
      <div class="row"><b class="mono">${f.path}</b><span class=${"badge " + (fileDone(f, r) ? "green" : "orange")}>${fileDone(f, r) ? "resolved" : f.kind === "text" ? f.conflicts + " block" + (f.conflicts === 1 ? "" : "s") : f.kind}</span><span class="sp"></span>
        <div class="seg" role="group" aria-label="Whole file"><button class=${r && r.mode === "ours" ? "on" : ""} aria-pressed=${!!r && r.mode === "ours"} onClick=${() => put(f.path, { mode: "ours" })}>Keep mine</button>
          <button class=${r && r.mode === "theirs" ? "on" : ""} aria-pressed=${!!r && r.mode === "theirs"} onClick=${() => put(f.path, { mode: "theirs" })}>Take incoming</button></div></div>
      ${f.note && html`<p class="mut sm">${f.note}</p>`}
      ${f.kind === "text" && f.segments.map((sg, si) => { if (sg.t === "text") return html`<${Context} key=${si} text=${sg.text} first=${si === 0} last=${si === n - 1} />`; bi += 1; const k = bi;
        return html`<${ConflictBlock} key=${si} b=${sg} val=${r && r.mode === "hunks" ? r.choices[k] : undefined} set=${(v) => setBlock(f, k, v)} />`; })}</section>`; })}
    <div class="row"><span class="mut sm">${left ? left + " file" + (left === 1 ? "" : "s") + " still to decide" : "All files decided."}</span><span class="sp"></span>
      <button class="btn" disabled=${left > 0 || busy} onClick=${() => submit(res)}>Apply and update</button></div></div>`;
}
function AdminUpdates() {
  const [d, setD] = useState(null); const [err, setErr] = useState(""); const [busy, setBusy] = useState(""); const [open, setOpen] = useState(""); const [tick, setTick] = useState(0);
  const [runs, setRuns] = useState([]); const [vers, setVers] = useState([]); const [down, setDown] = useState(false); const [resolve, setResolve] = useState(false);
  const fd = useFolds("updates", { auto: true, versions: true, history: true });
  const load = async () => { try { const [v, r] = await Promise.all([api("/admin/update"), api("/admin/update/runs")]); setD(v); setRuns(r.runs); setErr(""); setDown(false); if (v.git) setVers((await api("/admin/update/versions")).versions); } catch (e) { if (d) setDown(true); else setErr(e.message); } };
  useEffect(() => { load(); }, [tick]);
  const live = d && (d.status.running || (d.pending && d.pending.state === "probation")) || down;
  useEffect(() => { if (!live) return; const t = setInterval(() => setTick((x) => x + 1), 2500); return () => clearInterval(t); }, [live]);
  if (err) return html`<${Err} e=${err} />`; if (!d) return html`<div class="skel"></div>`;
  const { config: c, status: st, source: src, pending: pd, conflict: cf } = d;
  const on = c.update_enabled === "1"; const envLock = d.from_env.update_enabled;
  const act = async (k, path, opts, ok) => { setBusy(k); try { await api(path, Object.assign({ method: "POST" }, opts)); toast(ok); setTick((x) => x + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const save = async (k, v) => { setBusy(k); try { await api("/admin/update", { method: "PUT", body: { [k]: v } }); toast("Saved"); setTick((x) => x + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const back = (v) => { if (confirm("Roll back to " + v.short + " (" + v.subject + ")? The hub is verified, switched and restarted, then watched.")) act("rb-" + v.sha, "/admin/update/rollback", { body: { target: v.sha } }, "Rollback started"); };
  const sendResolution = async (files) => { setBusy("resolve"); try { await api("/admin/update/resolve", { method: "POST", body: { files } }); toast("Update started"); setResolve(false); setTick((x) => x + 1); } catch (e) { toast(e.message, 1); setTick((x) => x + 1); } finally { setBusy(""); } };
  const when = (t) => t ? new Date(t * 1000).toLocaleString() : "never";
  const next = st.next_in >= 3600 ? Math.round(st.next_in / 3600) + " h" : st.next_in >= 60 ? Math.round(st.next_in / 60) + " min" : st.next_in + " s";
  const av = st.available; const idle = !st.running && !(pd && pd.state === "probation");
  const liveId = st.running || (pd && pd.state === "probation" && pd.run) || "";
  const sw = (k, label, help) => html`<div class="li"><div class="t"><b>${label}</b><span>${help}</span></div><label class="switch"><input type="checkbox" role="switch" checked=${c[k] === "1"} disabled=${busy === k} onChange=${(e) => save(k, e.target.checked ? "1" : "0")} aria-label=${label} /><i></i></label></div>`;
  const sel = (k, label, help, opts) => html`<div class="li"><div class="t"><b>${label}</b><span>${help}</span></div><div class="seg">${opts.map(([n, v]) => html`<button key=${v} class=${c[k] === v ? "on" : ""} aria-pressed=${c[k] === v} disabled=${busy === k} onClick=${() => save(k, v)}>${n}</button>`)}</div></div>`;
  const mode = !on ? "Auto-update is off: nothing runs by itself. “Check now” and “Update now” still work."
    : c.update_auto_apply === "1" ? "Auto-update is on: it checks " + c.update_schedule + " and installs a version by itself once it passes verification. A conflict it cannot resolve waits for you here."
    : "Auto-update is on: it checks " + c.update_schedule + " and only tells you when a version is available. You press “Update now”.";
  const last = runs[0];
  return html`<div class="stack">
    ${down && html`<div class="card" role="status"><b>The hub is restarting…</b> <span class="mut sm">This page reconnects by itself.</span></div>`}
    ${cf && html`<div class="card stack conflict" role="alert"><div class="row"><h3>Manual update required</h3><span class="sp"></span><${UpdBadge} s="conflict" /></div>
      <p class="sm">${cf.files.length} file${cf.files.length === 1 ? "" : "s"} could not be merged automatically${cf.version ? " (incoming v" + cf.version + ")" : ""}. The hub keeps running <code>${src ? src.short : "the current version"}</code>; nothing was changed. Decide what to keep, and the update continues from there.</p>
      <div class="list">${cf.files.map((f) => html`<div class="li" key=${f.path}><div class="t"><b class="mono">${f.path}</b><span>${f.note || (f.kind === "text" ? f.conflicts + " conflicting block" + (f.conflicts === 1 ? "" : "s") : f.kind)}</span></div></div>`)}</div>
      <div class="row"><button class="btn" onClick=${() => setResolve(!resolve)} aria-expanded=${resolve}>${resolve ? "Hide resolver" : "Resolve conflicts"}</button>
        <button class="btn sec" disabled=${!idle} onClick=${() => act("dismiss", "/admin/update/conflict", { method: "DELETE" }, "Dismissed")} title="Forget this conflict; the next check looks again">Dismiss</button></div>
      ${resolve && html`<${ConflictResolver} busy=${busy === "resolve"} submit=${sendResolution} />`}</div>`}
    ${pd && pd.state === "probation" && html`<div class="card stack" role="status"><div class="row"><h3>Watching the new version</h3><span class="sp"></span><${UpdBadge} s="probation" /></div>
      <p class="mut sm">The hub switched to <code>${pd.to.slice(0, 8)}</code> and checks its own health for ${pd.probation} s. If it fails, it goes back to <code>${pd.from.slice(0, 8)}</code> on its own.</p></div>`}
    ${!d.git && html`<div class="card"><b>Self-update is not available</b><p class="mut sm">${d.why}. Run the hub from a git clone (<code>git clone … && python -m aihub.server</code>) to use it.</p></div>`}
    <div class="card stack"><div class="row wrap"><h3>Software update</h3><span class="sp"></span>
      <div class="row autosw" title=${envLock ? "Set by environment (AIHUB_UPDATE_ENABLED)" : "Turn scheduled automatic updates on or off"}><b id="au-l">Auto-update</b><span class=${"badge " + (on ? "green" : "")}>${on ? "On" : "Off"}</span>
        <label class="switch"><input type="checkbox" role="switch" aria-labelledby="au-l" checked=${on} disabled=${busy === "update_enabled" || envLock || !d.git} onChange=${(e) => save("update_enabled", e.target.checked ? "1" : "0")} /><i></i></label></div></div>
      <p class="mut sm" role="status">${mode}${envLock ? " Set by environment (AIHUB_UPDATE_ENABLED): that value is used and this switch is locked." : ""}</p>
      <div class="row wrap">
        <button class="btn sec sm" disabled=${!d.git || !idle || busy === "check"} onClick=${() => act("check", "/admin/update/check", {}, "Checking…")} title="Fetch and compare; nothing is changed">Check now</button>
        <button class="btn sm" disabled=${!d.git || !idle || busy === "run"} onClick=${() => act("run", "/admin/update/run", {}, "Update started")} title="Fetch, merge, verify, switch and restart">Update now</button>
        ${src && src.skip && av && av.tip === src.skip && html`<button class="btn sec sm" disabled=${!idle} onClick=${() => act("force", "/admin/update/run?force=1", {}, "Retrying…")} title="This commit failed before; try it again">Update anyway</button>`}</div>
      ${src && html`<div class="kpis"><div class="stat"><b>${src.short}</b><span>running commit${src.dirty ? " (local changes)" : ""}</span></div><div class="stat"><b>${av ? "+" + av.behind : "0"}</b><span>${av ? "commits to pull" + (av.version ? " · v" + av.version : "") : "up to date"}</span></div>
        <div class="stat"><b>${on ? next : "-"}</b><span>next automatic check</span></div><div class="stat"><b>${st.running ? "…" : st.last_check ? ago(st.last_check) : "-"}</b><span>last check</span></div></div>
      <p class="mut sm">Source: <code>${src.url || "(none)"}</code>, branch <code>${src.branch}</code>. Checkout: <code>${src.path}</code>.</p>`}
      ${av && av.subjects.length > 0 && html`<div class="list">${av.subjects.map((x, i) => html`<div class="li" key=${i}><div class="t mono">${x}</div></div>`)}</div>`}
      ${st.last_error && html`<p role="alert" class="sm" style="color:var(--red)">Last problem: ${st.last_error}</p>`}</div>
    ${(liveId || (last && last.stages)) && html`<div class="card stack"><div class="row"><h3>${liveId ? "Progress" : "Latest run"}</h3><span class="sp"></span>${!liveId && last && html`<${UpdBadge} s=${last.state} />`}</div>
      ${liveId ? html`<${UpdRun} id=${liveId} />` : html`<${UpdStages} stages=${last.stages} /><p class="mut sm">${last.title || ""} · ${when(last.ts)}</p>`}</div>`}
    <${FoldBar} f=${fd} />
    <${Fold} f=${fd} k="auto" title="Automatic update" hint=${on ? (c.update_auto_apply === "1" ? "installs by itself" : "reports only") : "off"}><div class="list">
      ${sw("update_auto_apply", "Apply automatically", "On: a new version that passes verification is switched in at once. Off: the schedule only looks and reports “available”.")}
      <div class="li"><div class="t"><b>Schedule</b><span>Seconds (10-86400) or a cron expression: <code>0 4 * * *</code> daily at 04:00.</span></div>
        <div class="row"><input class="field" id="up-sched" defaultValue=${c.update_schedule} style="width:11rem" aria-label="Update schedule" /><button class="btn sm" disabled=${busy === "update_schedule"} onClick=${() => save("update_schedule", document.getElementById("up-sched").value)}>Save</button></div></div>
      <div class="li"><div class="t"><b>Presets</b></div><div class="seg">${UPD_SCHEDULES.map(([n, v]) => html`<button key=${v} class=${c.update_schedule === v ? "on" : ""} onClick=${() => save("update_schedule", v)}>${n}</button>`)}</div></div>
      ${sel("update_conflict", "If local changes conflict", "Ask me: clean merges go through, a real conflict waits here for you to resolve it side by side. Remote wins: the new code replaces the clashing files. Local wins: your version stays. Stop: the update fails and nothing changes.", [["Ask me", "manual"], ["Remote wins", "remote"], ["Local wins", "local"], ["Stop", "abort"]])}
      ${sw("update_tests", "Run the test suite", "Slow (a few minutes), but the strictest check. The boot test always runs.")}
      ${sw("update_backup", "Back up the database first", "Only when scheduled backups are on.")}
      ${sw("update_pip", "Install dependencies", "If requirements changed, run pip install in the hub’s Python before the boot test.")}
      ${sel("update_restart", "Restart method", "Replace this process by itself, or exit and let systemd, Docker or another supervisor start it again.", [["Restart itself", "exec"], ["Exit (supervisor)", "exit"]])}
      <${TextSetting} x=${{ label: "Probation (seconds)", help: "After a switch the new version must stay healthy this long (10-900, default 60), or it is rolled back.", kind: "text", max: 3 }} v=${c.update_probation} busy=${busy === "update_probation"} save=${(n) => save("update_probation", n)} />
      <${TextSetting} x=${{ label: "Source URL", help: "Blank = this checkout’s origin. A different git URL to pull from (the server’s git login is used).", kind: "text", max: 300 }} v=${c.update_url} busy=${busy === "update_url"} save=${(n) => save("update_url", n)} />
      <${TextSetting} x=${{ label: "Source branch", help: "Blank = the checked-out branch’s upstream.", kind: "text", max: 100 }} v=${c.update_branch} busy=${busy === "update_branch"} save=${(n) => save("update_branch", n)} /></div><//>
    <${Fold} f=${fd} k="versions" title="Versions" badge=${vers.length || ""}>
      <p class="mut sm">Roll back to any commit of this checkout. It is verified like an update, switched, restarted and watched.</p>
      ${vers.length ? html`<div class="list vscroll" tabindex="0" role="region" aria-label="Versions, scrollable">${vers.map((v) => html`<div class="li" key=${v.sha}><div class="t"><b class="mono">${v.short} ${v.current ? html`<span class="badge green">running</span>` : null} ${v.deployed ? html`<span class="badge blue">deployed${v.deployed.version ? " v" + v.deployed.version : ""}</span>` : null}</b><span>${v.subject} · ${ago(v.ts)}${v.author ? " · " + v.author : ""}</span></div>
        ${!v.current && html`<button class="btn sec sm" disabled=${!d.git || !idle || busy === "rb-" + v.sha} onClick=${() => back(v)}>Roll back</button>`}</div>`)}</div>` : html`<p class="mut sm">No history available.</p>`}<//>
    <${Fold} f=${fd} k="history" title="History" badge=${runs.length || ""}>
      ${runs.length ? html`<div class="list vscroll" tabindex="0" role="region" aria-label="Update history, scrollable">${runs.map((r) => html`<div key=${r.id}><button class="li updrow" aria-expanded=${open === r.id} onClick=${() => setOpen(open === r.id ? "" : r.id)}><div class="t"><b>${r.kind === "rollback" ? "Rollback" : "Update"} <${UpdBadge} s=${r.state} /></b><span>${r.title || ""}${r.version_from || r.version_to ? " · " + (r.version_from || "?") + " → " + (r.version_to || "?") : ""} · ${when(r.ts)} · ${r.trigger}${r.user ? " by " + r.user : ""}</span>
        ${r.stages && open !== r.id && html`<${UpdStages} stages=${r.stages} compact=${true} />`}</div></button>
        ${open === r.id && html`<${UpdRun} id=${r.id} />`}</div>`)}</div>` : html`<p class="mut sm">Nothing yet. A scheduled check that finds no new commit is not recorded.</p>`}<//></div>`;
}

const BACKUP_SCHEDULES = [["Hourly", "0 * * * *"], ["Every 6 hours", "0 */6 * * *"], ["Daily 03:00", "0 3 * * *"], ["Weekly (Sun 03:00)", "0 3 * * 0"]];
function GitLogins() {
  const [tick, setTick] = useState(0); const d = useLoad(() => api("/admin/git-login"), [tick]); const [busy, setBusy] = useState(""); const [f, setF] = useState({ host: "", user: "", secret: "" });
  if (d.loading && !d.d) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const { logins, error, suggest } = d.d; const host = f.host || (suggest && suggest[0]) || "";
  const call = async (k, fn, ok) => { setBusy(k); try { const r = await fn(); if (r && r.message) toast(r.message, r.ok ? 0 : 1); else if (ok) toast(ok); setTick(tick + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const save = () => call("save", () => api("/admin/git-login", { method: "PUT", body: { host, user: f.user, secret: f.secret } }).then(() => setF({ host: "", user: "", secret: "" })), "Git login saved");
  const when = (t) => t ? new Date(t * 1000).toLocaleString() : "";
  return html`<div class="stack"><h3>Git login (fallback)</h3>
    <p class="mut sm">Used by backup, sync and installs only when the server’s usual git login (AIHUB_GIT_TOKEN, the vault, git’s own helpers) is missing or refused, so nothing changes while that works. Stored encrypted in the data folder, never in the database or a backup, and never shown again. Use a personal access token with read and write access to the backup repo.</p>
    ${error && html`<p class="sm" role="alert" style="color:var(--red)">Saved logins cannot be read: ${error}. Remove them and save again.</p>`}
    <div class="list">${logins.map((l) => html`<div class="li" key=${l.host}><div class="t"><b>${l.host}</b><span>user <code>${l.user}</code> · token saved${l.by ? " by " + l.by : ""}${l.ts ? " · " + when(l.ts) : ""}</span></div>
        <div class="row"><button class="btn sec sm" disabled=${!!busy} onClick=${() => call("test" + l.host, () => api("/admin/git-login/test", { method: "POST", body: { host: l.host } }))}>Test</button>
        <button class="btn sec sm" disabled=${!!busy} onClick=${() => call("rm" + l.host, () => api("/admin/git-login/" + encodeURIComponent(l.host), { method: "DELETE" }), "Removed")}>Remove</button></div></div>`)}
      <form class="li" onSubmit=${(e) => { e.preventDefault(); if (host && f.secret) save(); }}><div class="t"><b>${logins.some((l) => l.host === host) ? "Replace login" : "Add login"}</b><span>Host (or repo URL), user name (blank = oauth2; Bitbucket/Gitea want the real account), token.</span></div>
        <div class="row" style="flex-wrap:wrap"><input class="field" aria-label="Git host" placeholder="git.example.com" value=${host} onInput=${(e) => setF({ ...f, host: e.target.value })} style="width:13rem" />
          <input class="field" aria-label="User name" placeholder="user (optional)" autocomplete="off" value=${f.user} onInput=${(e) => setF({ ...f, user: e.target.value })} style="width:9rem" />
          <input class="field" type="password" aria-label="Token" placeholder="token" autocomplete="new-password" value=${f.secret} onInput=${(e) => setF({ ...f, secret: e.target.value })} style="width:13rem" />
          <button class="btn sm" type="submit" disabled=${busy === "save" || !host || !f.secret}>Save</button></div></form></div></div>`;
}
function AdminBackup() {
  const [tick, setTick] = useState(0); const d = useLoad(() => api("/admin/backup"), [tick]); const [busy, setBusy] = useState("");
  if (d.loading) return html`<div class="skel"></div>`; if (d.e) return html`<${Err} e=${d.e} />`;
  const { config: c, status: st, from_env: env, target: tg } = d.d;
  const on = c.backup_enabled === "1";
  const save = async (k, v) => { setBusy(k); try { await api("/admin/backup", { method: "PUT", body: { [k]: v } }); toast("Saved"); setTick(tick + 1); } catch (e) { toast(e.message, 1); } finally { setBusy(""); } };
  const run = async () => { setBusy("run"); try { toast("Backing up…"); await api("/admin/backup/run", { method: "POST" }); toast("Backup finished"); setTick(tick + 1); } catch (e) { toast(e.message, 1); setTick(tick + 1); } finally { setBusy(""); } };
  const when = (t) => t ? new Date(t * 1000).toLocaleString() : "never";
  const next = st.next_in != null ? (st.next_in >= 3600 ? Math.round(st.next_in / 3600) + " h" : st.next_in >= 60 ? Math.round(st.next_in / 60) + " min" : st.next_in + " s") : "-";
  return html`<div class="stack">
    <div class="card stack"><div class="row"><h3>Backup status</h3><span class="sp"></span><button class="btn sec sm" disabled=${busy === "run"} onClick=${run} title="Back up now, whether or not the schedule is on">Back up now</button></div>
      <div class="kpis"><div class="stat"><b>${on ? "On" : "Off"}</b><span>schedule</span></div><div class="stat"><b>${on ? next : "-"}</b><span>next backup in</span></div><div class="stat"><b>${st.rows || 0}</b><span>rows in last backup</span></div><div class="stat"><b>${st.files || 0}</b><span>files</span></div></div>
      <p class="mut sm">Last run: ${when(st.last_run)}${st.last_error ? html` · <b style="color:var(--red)">${st.last_error}</b>` : st.last_run ? html` · <span style="color:var(--green)">OK</span>` : ""}${st.last_commit ? html` · commit <code>${st.last_commit}</code>` : ""}</p>
      <p class="mut sm">Tables are exported as small gzipped files under <code>backups/</code> in the package index repo${tg && tg.url ? html` (<code>${tg.url}</code>, branch <code>${tg.branch}</code>)` : ""}. Passwords, tokens and secret settings are hashed first. If the database is ever lost, the server restores from this.</p></div>
    <div class="stack"><h3>Schedule</h3><div class="list">
      <div class="li"><div class="t"><b>Scheduled backups</b><span>${on ? "Runs on the schedule below." : "Off: nothing runs on a schedule. “Back up now” still works."}</span>${env && env.backup_enabled && html`<span class="mut sm" role="note">Set by environment (AIHUB_BACKUP_ENABLED): that value is used, this switch is ignored.</span>`}</div>
        <label class="switch"><input type="checkbox" role="switch" checked=${on} disabled=${busy === "backup_enabled" || (env && env.backup_enabled)} onChange=${(e) => save("backup_enabled", e.target.checked ? "1" : "0")} aria-label="Scheduled backups" /><i></i></label></div>
      <div class="li"><div class="t"><b>Backup schedule</b><span>Seconds (10-86400) or a cron expression: <code>0 3 * * *</code> daily at 03:00. Applies immediately.</span></div>
        <div class="row"><input class="field" id="bk-sched" defaultValue=${c.backup_schedule} style="width:11rem" aria-label="Backup schedule" /><button class="btn sm" disabled=${busy === "backup_schedule"} onClick=${() => save("backup_schedule", document.getElementById("bk-sched").value)}>Save</button></div></div>
      <div class="li"><div class="t"><b>Presets</b></div><div class="seg">${BACKUP_SCHEDULES.map(([n, v]) => html`<button key=${v} class=${c.backup_schedule === v ? "on" : ""} onClick=${() => save("backup_schedule", v)}>${n}</button>`)}</div></div>
      <${TextSetting} x=${{ label: "Rows per file", help: "Events and audit log are split into files of this many rows (1000-1000000, default 20000). Smaller files make smaller git diffs.", kind: "text", max: 7 }} v=${c.backup_events_chunk} busy=${busy === "backup_events_chunk"} save=${(n) => save("backup_events_chunk", n)} />
      <${TextSetting} x=${{ label: "Start time spread (%)", help: "Each run starts up to this percent of the wait earlier or later at random (0-50, default 10), so backups never form a fixed pattern on the git host.", kind: "text", max: 3 }} v=${c.backup_jitter} busy=${busy === "backup_jitter"} save=${(n) => save("backup_jitter", n)} />
      <${TextSetting} x=${{ label: "Spread limit (seconds)", help: "...but never by more than this (0-3600, default 600).", kind: "text", max: 5 }} v=${c.backup_jitter_max} busy=${busy === "backup_jitter_max"} save=${(n) => save("backup_jitter_max", n)} />
      <div class="li"><div class="t"><b>Gap between sync and backup</b><span>The backup and the event sync never use git within the set time of each other (Sync > Throughput and git load, “Minimum seconds between git work”). A job that has to wait just waits.${st.waiting ? " A backup is waiting for it right now." : ""}</span></div></div></div></div>
    <${GitLogins} /></div>`;
}
const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
function Groups() {
  const { me } = useStore(); const [tick, setTick] = useState(0); const bump = () => setTick((x) => x + 1);
  const caps = useLoad(() => me ? api("/groups/capabilities") : Promise.resolve(null), [me && me.username, tick]);
  const d = useLoad(() => me ? api("/groups") : Promise.resolve({ groups: [] }), [me && me.username, tick]);
  const [sel, setSel] = useState(null); const [nn, setNn] = useState(""); const [nd, setNd] = useState(""); const [q, setQ] = useState(""); const [pane, setPane] = useState("list"); const [mk, setMk] = useState(false);
  if (!me) return html`<${Empty} t="Sign in required" d="Sign in to see your groups." />`;
  if (!d.d) return d.e ? html`<${Err} e=${d.e} />` : html`<div class="skel"></div>`;
  const c = caps.d || {}; const all = d.d.groups;
  const create = async () => { try { await api("/groups", { method: "POST", body: { name: nn, description: nd } }); setSel(nn.trim().toLowerCase()); setPane("edit"); setNn(""); setNd(""); setMk(false); toast("Group created"); bump(); } catch (e) { toast(e.message, 1); } };
  const f = q.trim().toLowerCase(), list = all.filter((g) => !f || g.name.toLowerCase().includes(f));
  const pick = (n) => { setSel(n); setPane("edit"); };
  return html`<div class="stack"><div class="kn-head"><div><h1>Groups</h1><p class="lead">${c.is_admin ? "All groups on this hub." : "Groups you own or belong to."} A repository shared with a group is open to all of its members.</p></div>
      ${c.can_create && html`<button class="btn" aria-expanded=${mk} onClick=${() => { setMk(!mk); setPane("list"); }}>${mk ? "Close" : "New group"}</button>`}</div>
    <div class=${"kn gr pane-" + pane}>
      <aside class="kn-list" aria-label="Groups">
        ${mk && c.can_create && html`<form class="gr-new" onSubmit=${(e) => { e.preventDefault(); if (nn.trim()) create(); }}><input class="field" aria-label="Group name" placeholder="Name, e.g. data-team" value=${nn} onInput=${(e) => setNn(e.target.value)} /><input class="field" aria-label="Description" placeholder="Description (optional)" value=${nd} onInput=${(e) => setNd(e.target.value)} />
          <div class="row"><button class="btn sm" type="submit" disabled=${!nn.trim()}>Create group</button><button class="btn sec sm" type="button" onClick=${() => setMk(false)}>Cancel</button></div></form>`}
        ${all.length > 5 && html`<${Search} value=${q} onInput=${setQ} ph="Filter groups" />`}
        <div class="kn-sec"><span>${c.is_admin ? "All groups" : "Your groups"}</span><span>${all.length}</span></div>
        ${list.length ? list.map((g) => html`<button type="button" key=${g.name} class=${"kn-row gr-row" + (sel === g.name ? " on" : "")} aria-current=${sel === g.name ? "true" : "false"} onClick=${() => pick(g.name)}>
            <span class="gr-t"><b>${g.name}</b><span>${plural(g.members, "member")} · ${plural(g.packages, "repo")}</span></span>${g.can_manage ? (g.manager && !c.is_admin ? html`<span class="gr-role">Manager</span>` : "") : html`<span class="gr-role">Member</span>`}</button>`)
          : html`<p class="kn-none">${all.length ? "No group matches." : c.can_create ? "No groups yet. Use New group to make the first one." : "You are not in any groups."}</p>`}
      </aside>
      <section class="kn-ed gr-ed" aria-label="Group">${sel ? html`<${GroupDetail} name=${sel} repos=${(all.find((x) => x.name === sel) || {}).packages || 0} key=${sel} bump=${bump} onBack=${() => setPane("list")} onGone=${() => { setSel(null); setPane("list"); }} />` : html`<div class="gr-empty"><h3>No group selected</h3><p class="mut">Choose a group from the list to view and manage its members.</p></div>`}</section></div></div>`;
}
function GroupDetail({ name, repos, bump, onGone, onBack }) {
  const [tick, setTick] = useState(0); const g = useLoad(() => api("/groups/" + name), [name, tick]); const [asking, setAsking] = useState(false); const [typed, setTyped] = useState("");
  const [paste, setPaste] = useState(""); const [mf, setMf] = useState("");
  if (g.loading && !g.d) return html`<div class="gr-pad"><div class="skel line"></div><div class="skel line"></div></div>`;
  if (g.e) return html`<div class="gr-empty"><h3>Members only see their own membership</h3><p class="mut">Only the group’s owner, its managers or an admin can view and edit its member list.</p><button class="btn sec sm kn-back" onClick=${onBack}>All groups</button></div>`;
  const re = () => { setTick((n) => n + 1); bump(); };
  const add = async (names) => { try { const r = await api(`/groups/${name}/members`, { method: "POST", body: { usernames: names } }); toast(r.missing.length ? `Added; not found: ${r.missing.join(", ")}` : "Members added", r.missing.length ? 1 : 0); setPaste(""); re(); } catch (e) { toast(e.message, 1); } };
  const rm = async (u) => { try { await api(`/groups/${name}/members/${encodeURIComponent(u)}`, { method: "DELETE" }); re(); } catch (e) { toast(e.message, 1); } };
  const setMgr = async (u, flag) => { try { await api(`/groups/${name}/members/${encodeURIComponent(u)}/manager`, { method: "PUT", body: { manager: flag } }); toast(flag ? "Now a manager" : "No longer a manager"); re(); } catch (e) { toast(e.message, 1); } };
  const del = async () => { try { await api("/groups/" + name, { method: "DELETE" }); toast("Group deleted"); bump(); onGone(); } catch (e) { toast(e.message, 1); } };
  const members = g.d.members, mfl = mf.trim().toLowerCase(), mshown = members.filter((m) => !mfl || (shown(m) + " " + m.username).toLowerCase().includes(mfl));
  return html`<div class="gr-detail">
    <div class="kn-bar gr-bar"><button type="button" class="btn sec sm kn-back" onClick=${onBack}>All groups</button>
      <div class="kn-title" style="display:block"><h2>${name}</h2><p class="sm mut gr-meta">${plural(members.length, "member")} · ${repos + (repos === 1 ? " shared repository" : " shared repositories")}${g.d.description ? " · " + g.d.description : ""}</p></div></div>
    <div class="gr-sec"><div class="gr-sh"><h3>Members</h3>${members.length > 6 && html`<input class="field gr-find" aria-label="Filter members" placeholder="Filter members" value=${mf} onInput=${(e) => setMf(e.target.value)} />`}</div>
      <div class="gr-add"><${PrincipalPicker} ph="Add a person by name or username…" exclude=${members.map((m) => "user:" + m.username).concat(["group:*"])} onPick=${(t, n) => t === "user" ? add([n]) : toast("Pick a person", 1)} />
        <details class="kn-help"><summary>Add several by username</summary><div class="stack" style="margin-top:8px"><textarea class="field" rows="3" style="padding:12px;height:auto" aria-label="Usernames" placeholder="Separate usernames with commas, spaces or new lines" value=${paste} onInput=${(e) => setPaste(e.target.value)}></textarea>
          <button class="btn sec sm" style="width:fit-content" disabled=${!paste.trim()} onClick=${() => add(paste.split(/[\s,;]+/).filter(Boolean))}>Add</button></div></details></div>
      ${members.length ? html`<div class="tscroll"><table class="gr-tbl"><thead><tr><th>Member</th><th>Role</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
        ${mshown.map((m) => html`<tr key=${m.username}><td><div class="gr-who"><${Avatar} p=${m} size=${32} /><div class="t"><b>${shown(m)}</b><span>${m.title ? m.title + " · " : ""}@${m.username}</span></div></div></td>
          <td class=${m.manager ? "" : "mut"}>${m.manager ? "Manager" : "Member"}</td>
          <td class="gr-act"><button type="button" class="gr-link" aria-label=${(m.manager ? "Remove manager role from " : "Make manager: ") + shown(m)} onClick=${() => setMgr(m.username, !m.manager)}>${m.manager ? "Remove manager" : "Make manager"}</button><button type="button" class="gr-link bad" aria-label=${"Remove " + shown(m) + " from the group"} onClick=${() => rm(m.username)}>Remove</button></td></tr>`)}
        ${!mshown.length && html`<tr><td colspan="3" class="mut">No member matches “${mf}”.</td></tr>`}</tbody></table></div>` : html`<p class="mut sm">This group has no members yet.</p>`}</div>
    ${g.d.can_delete && html`<div class="gr-sec"><h3>Delete group</h3><p class="sm mut">Removes the group and every repository share that points to it. Members keep their accounts.</p>
      ${asking ? html`<div class="kn-add"><input class="field" style="flex:1;min-width:160px" aria-label=${"Type " + name + " to confirm"} placeholder=${"Type " + name + " to confirm"} value=${typed} onInput=${(e) => setTyped(e.target.value)} /><button class="btn danger sm" disabled=${typed.trim() !== name} onClick=${del}>Delete group</button><button class="btn sec sm" onClick=${() => { setAsking(false); setTyped(""); }}>Cancel</button></div>` : html`<button class="btn danger sm" style="width:fit-content" onClick=${() => setAsking(true)}>Delete this group…</button>`}</div>`}</div>`;
}
const KINDS = ["install", "update", "uninstall", "use", "error"];
const DAYS = [["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["0", "All time"]];
function Audit() {
  const [f, setF] = useState({ source: "tools", q: "", actor: "", action: "", package: "", kind: "", host: "", os: "", days: "7", page: 1 }); const [q, setQ] = useState(""); const [open, setOpen] = useState(null);
  useEffect(() => { const t = setTimeout(() => setF((x) => (x.q === q ? x : { ...x, q, page: 1 })), 300); return () => clearTimeout(t); }, [q]);
  const qs = (o) => Object.entries(o).filter(([, v]) => v !== "" && v != null).map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
  const d = useLoad(() => api("/audit?" + qs({ ...f, per_page: 50 })), [JSON.stringify(f)]);
  if (!can("audit")) return html`<${Empty} t="No access" d="You need the audit permission to view this page." />`;
  const up = (k, v) => setF((x) => ({ ...x, [k]: v, page: 1 })); const tools = f.source === "tools";
  const exportCsv = async () => { try { const r = await fetch(U("/api/v1/audit/export?" + qs(f)), { headers: { Authorization: "Bearer " + tok() } }); if (!r.ok) throw new Error("Export failed"); saveBlob(await r.blob(), `audit-${f.source}.csv`); } catch (e) { toast(e.message, 1); } };
  const rows = d.d ? d.d.items : [], total = d.d ? d.d.total : 0, pages = Math.max(1, Math.ceil(total / 50));
  const stamp = (t) => new Date(t * 1000).toLocaleString();
  return html`<div class="stack"><div class="row"><h1>Security audit</h1><span class="sp"></span><button class="btn sec sm" onClick=${exportCsv}>Export CSV</button></div>
    <div class="seg">${[["tools", "Tool calls & installs"], ["admin", "Admin actions"]].map(([k, l]) => html`<button key=${k} class=${f.source === k ? "on" : ""} onClick=${() => { setQ(""); setF({ source: k, q: "", actor: "", action: "", package: "", kind: "", host: "", os: "", days: f.days, page: 1 }); }}>${l}</button>`)}</div>
    <div class="card stack"><div class="row" style="flex-wrap:wrap;gap:10px"><div style="flex:2;min-width:220px"><${Search} value=${q} onInput=${setQ} ph=${tools ? "Search parameters, commands, paths, hosts, people" : "Search actor, action, target, detail"} /></div>
      <select class="field" aria-label="Time range" value=${f.days} onChange=${(e) => up("days", e.target.value)}>${DAYS.map(([v, l]) => html`<option value=${v} key=${v}>${l}</option>`)}</select>
      <select class="field" aria-label="Person" value=${f.actor} onChange=${(e) => up("actor", e.target.value)}><option value="">${tools ? "Anyone" : "Any actor"}</option>${(d.d ? d.d.actors : []).map((a) => html`<option value=${a} key=${a}>${a}</option>`)}</select>
      ${tools && html`<select class="field" aria-label="Event" value=${f.kind} onChange=${(e) => up("kind", e.target.value)}><option value="">Any event</option>${KINDS.map((k) => html`<option value=${k} key=${k}>${k}</option>`)}</select>
        <select class="field" aria-label="Device" value=${f.host} onChange=${(e) => up("host", e.target.value)}><option value="">Any device</option>${(d.d ? d.d.hosts || [] : []).map((a) => html`<option value=${a} key=${a}>${a}</option>`)}</select>
        <select class="field" aria-label="OS" value=${f.os} onChange=${(e) => up("os", e.target.value)}><option value="">Any OS</option>${(d.d ? d.d.oses || [] : []).map((a) => html`<option value=${a} key=${a}>${a}</option>`)}</select>
        <input class="field" style="max-width:170px" placeholder="Package" value=${f.package} onInput=${(e) => up("package", e.target.value.trim())} />`}
      <input class="field" style="max-width:190px" placeholder=${tools ? "Tool / component" : "Action, e.g. user.role"} value=${f.action} onInput=${(e) => up("action", e.target.value)} /></div>
      <span class="xs mut3">${d.loading && !d.d ? "Loading…" : `${fmt(total)} ${total === 1 ? "record" : "records"}`}${tools ? ". Parameters are scrubbed of passwords, tokens and keys before they leave the machine. “(local)” = not signed in; the name is the OS user on that device and is self-reported." : ""}</span></div>
    ${d.e ? html`<${Err} e=${d.e} />` : html`<div class="list tscroll"><table><thead><tr><th>When</th><th>${tools ? "Who" : "Actor"}</th><th>${tools ? "Event" : "Action"}</th><th>${tools ? "Tool call" : "Target"}</th><th></th></tr></thead><tbody>
      ${rows.map((x) => { const k = x.id + f.source; return html`<tr key=${k} style="cursor:pointer" onClick=${() => setOpen(open === k ? null : k)}>
        <td class="mut sm" title=${stamp(x.ts)}>${ago(x.ts)}</td><td>${x.actor}${tools && (x.host || x.os) ? html`<div class="xs mut3">${[x.host, x.os].filter(Boolean).join(" · ")}</div>` : ""}</td>
        <td>${tools ? html`<span class=${"badge " + (x.kind === "error" ? "red" : x.kind === "use" ? "" : "green")}>${x.kind}</span>` : html`<code>${x.action}</code>`}</td>
        <td class="mut">${tools ? html`<b style="font-weight:500">${x.package}</b>${x.component ? html` · <code>${x.component}</code>` : ""}${x.detail ? html`<div class="xs mono" style="max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${x.detail}</div>` : ""}` : `${x.target} ${x.detail}`}</td>
        <td class="mut3 xs">${open === k ? "▾" : "▸"}</td></tr>${open === k && html`<tr key=${k + "d"}><td colspan="5"><div class="stack" style="padding:6px 0"><div class="xs mut">${stamp(x.ts)}${tools ? ` · source ${x.source || "cli"} · ip ${x.ip || "?"} · client ${String(x.client_id || "").slice(0, 8)}${x.cwd ? " · cwd " + x.cwd : ""}${x.username ? "" : x.local_user ? ` · OS user ${x.local_user} (unverified)` : ""}` : ""}</div>
          <pre class="mono xs" style="white-space:pre-wrap;word-break:break-all;margin:0">${tools ? (x.detail ? x.detail : "No parameters recorded.") : x.detail || "—"}</pre></div></td></tr>`}`; })}
      ${!rows.length && !d.loading && html`<tr><td colspan="5" class="mut">Nothing matches these filters.</td></tr>`}</tbody></table></div>`}
    <div class="row"><button class="btn sec sm" disabled=${f.page <= 1} onClick=${() => setF((x) => ({ ...x, page: x.page - 1 }))}>Previous</button><span class="xs mut3">Page ${f.page} of ${pages}</span><button class="btn sec sm" disabled=${f.page >= pages} onClick=${() => setF((x) => ({ ...x, page: x.page + 1 }))}>Next</button></div></div>`;
}

function Docs({ slug }) {
  const list = useLoad(() => api("/docs"), []); const cur = slug || (list.d && list.d.docs[0] && list.d.docs[0].slug);
  const d = useLoad(() => cur ? api("/docs/" + cur) : Promise.resolve(null), [cur]);
  return html`<div class="stack"><h1>Docs</h1><div class="row" style="align-items:flex-start;gap:28px">
    <nav class="list" style="min-width:200px;flex:0 0 220px" aria-label="Docs">${(list.d ? list.d.docs : []).map((x) => html`<a class="li" key=${x.slug} href=${"#/docs/" + x.slug} style=${x.slug === cur ? "font-weight:600" : ""}>${x.title}</a>`)}</nav>
    <div class="card md" style="flex:1;min-width:280px" dangerouslySetInnerHTML=${{ __html: (d.d && d.d.html) || (d.loading ? "" : "<p class='mut'>No documentation found.</p>") }}></div></div></div>`;
}


// ---------- personal knowledge (private notes + the bot soul; `aihub knowledge pull` mirrors them). Notes can be shared with a user or group.
const SOUL0 = "# Soul\n\nWho the assistant is for me: tone, language, what to always / never do.\n";
const knSize = (t) => { const w = (t.trim().match(/\S+/g) || []).length; return w + (w === 1 ? " word" : " words") + " · " + t.length + " characters"; };
const KnRow = ({ on, onClick, title, sub, badge, pin }) => html`<button type="button" class=${"kn-row" + (pin ? " pin" : "") + (on ? " on" : "")} aria-current=${on ? "true" : "false"} onClick=${onClick}><span class="kn-t">${title}</span>${sub ? html`<span class="kn-s">${sub}</span>` : ""}${badge ? html`<span class="badge">${badge}</span>` : ""}</button>`;
function Knowledge() {
  const { me } = useStore(); const [tick, setTick] = useState(0); const [cur, setCur] = useState("soul"); const [owner, setOwner] = useState(null);
  const [text, setText] = useState(""); const [orig, setOrig] = useState(""); const [nn, setNn] = useState(""); const [q, setQ] = useState(""); const [pane, setPane] = useState("list");
  const [access, setAccess] = useState("read"); const [kind, setKind] = useState("user"); const [who, setWho] = useState("");
  const list = useLoad(() => me ? api("/me/knowledge") : Promise.resolve({ items: [] }), [me && me.username, tick]);
  const shared = useLoad(() => me ? api("/knowledge/shared") : Promise.resolve({ items: [] }), [me && me.username, tick]);
  const shares = useLoad(() => me && !owner && cur !== "soul" ? api("/me/knowledge/" + cur + "/shares").catch(() => ({ items: [] })) : Promise.resolve({ items: [] }), [me && me.username, cur, owner, tick]);
  const url = owner ? "/knowledge/shared/" + owner + "/" + cur : "/me/knowledge/" + cur;
  const sharedItem = owner && shared.d ? shared.d.items.find((i) => i.owner === owner && i.name === cur) : null;
  const readOnly = !!owner && !(sharedItem && sharedItem.access === "write");
  useEffect(() => { if (!me) return; let on = 1; api(url).then((d) => { if (on) { setText(d.body); setOrig(d.body); } }, () => { if (on) { setText(!owner && cur === "soul" ? SOUL0 : ""); setOrig(""); } }); return () => { on = 0; }; }, [cur, owner, me && me.username]);
  const dirty = !readOnly && text !== orig;
  const save = async () => { if (readOnly || !dirty) return; try { await api(url, { method: "PUT", body: { body: text } }); setOrig(text); toast("Saved"); setTick((n) => n + 1); } catch (e) { toast(e.message, 1); } };
  const saveRef = useRef(); saveRef.current = save;
  useEffect(() => { const k = (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (saveRef.current) saveRef.current(); } }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, []);
  useEffect(() => { if (!dirty) return; const b = (e) => { e.preventDefault(); e.returnValue = ""; }; addEventListener("beforeunload", b); return () => removeEventListener("beforeunload", b); }, [dirty]);
  if (!me) return html`<${Empty} t="Sign in required" d="Your notes are private to your account." />`;
  const open = (n, o) => { if (dirty && !confirm("Discard unsaved changes to " + cur + "?")) return; setCur(n); setOwner(o || null); setPane("edit"); };
  const del = async () => { if (!confirm("Delete " + cur + "? Everyone it is shared with loses it.")) return; try { await api("/me/knowledge/" + cur, { method: "DELETE" }); setCur("soul"); setOwner(null); setPane("list"); setTick((n) => n + 1); } catch (e) { toast(e.message, 1); } };
  const add = () => { const n = nn.trim().toLowerCase(); if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(n)) return toast("Use lowercase letters, digits, . _ -", 1); setNn(""); open(n); };
  const share = async () => { const w = who.trim(); if (!w) return toast("Enter a " + kind + " name", 1);
    try { await api("/me/knowledge/" + cur + "/shares", { method: "PUT", body: { [kind]: w, access } }); toast("Shared with " + w); setWho(""); setTick((n) => n + 1); } catch (e) { toast(e.message, 1); } };
  const unshare = async (sh) => { try { await api("/me/knowledge/" + cur + "/shares", { method: "DELETE", body: { [sh.type]: sh.name } }); setTick((n) => n + 1); } catch (e) { toast(e.message, 1); } };
  const mine = list.d && list.d.items.some((i) => i.name === cur);
  const f = q.trim().toLowerCase(), hit = (s) => !f || s.toLowerCase().includes(f);
  const names = (list.d ? list.d.items.map((i) => i.name) : []).filter((n) => n !== "soul");
  const shown = names.filter(hit), sharedItems = (shared.d ? shared.d.items : []).filter((i) => hit(i.owner + "/" + i.name));
  const X = html`<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8"/></svg>`;
  return html`<div class="stack"><div class="kn-head"><div><h1>Knowledge</h1><p class="lead">Notes your bots and assistants read.</p></div>
      <details class="kn-help"><summary>How notes reach your tools</summary><p><b>soul</b> is the persona a bot loads first and is always private. Other notes can be shared with a person or a group. <code>aihub knowledge pull</code> mirrors them to <code>~/.aihub/knowledge</code> (shared notes under <code>shared/</code>); edit there and run <code>aihub knowledge push</code>. <a href="#/docs/bots">How to build a bot</a>.</p></details></div>
    <div class=${"kn pane-" + pane}>
      <aside class="kn-list" aria-label="Notes">
        <form class="kn-new" onSubmit=${(e) => { e.preventDefault(); add(); }}><input class="field" aria-label="New note name" placeholder="New note name" value=${nn} onInput=${(e) => setNn(e.target.value)} /><button class="btn sm" type="submit">Add</button></form>
        <${Search} value=${q} onInput=${setQ} ph="Filter notes" />
        ${hit("soul") && html`<div class="kn-sec"><span>Persona</span></div><${KnRow} pin=${true} on=${!owner && cur === "soul"} onClick=${() => open("soul")} title="soul" badge="private" />`}
        <div class="kn-sec"><span>Your notes</span><span>${names.length}</span></div>
        ${shown.length ? shown.map((n) => html`<${KnRow} key=${n} on=${!owner && n === cur} onClick=${() => open(n)} title=${n} />`) : html`<p class="kn-none">${names.length ? "No note matches." : "No notes yet. Name one above to start."}</p>`}
        ${sharedItems.length ? html`<div class="kn-sec"><span>Shared with me</span><span>${sharedItems.length}</span></div>${sharedItems.map((i) => html`<${KnRow} key=${i.owner + "/" + i.name} on=${owner === i.owner && cur === i.name} onClick=${() => open(i.name, i.owner)} title=${i.name} sub=${i.owner} badge=${i.access === "write" ? "can edit" : "read"} />`)}` : ""}
      </aside>
      <section class="kn-ed" aria-label="Editor">
        <div class="kn-bar"><button type="button" class="btn sec sm kn-back" onClick=${() => setPane("list")}>All notes</button>
          <div class="kn-title"><h2>${owner ? owner + " / " : ""}${cur}.md</h2>${owner ? html`<span class="badge">${readOnly ? "read-only" : "you can edit"}</span>` : cur === "soul" ? html`<span class="badge blue">persona</span>` : ""}</div>
          <span class=${"kn-state" + (dirty ? " dirty" : "")} aria-live="polite">${readOnly ? "" : dirty ? "Unsaved changes" : "Saved"}</span>
          ${!owner && cur !== "soul" && mine && html`<button class="btn sec sm danger" onClick=${del}>Delete</button>`}${!readOnly && html`<button class="btn sm" disabled=${!dirty} onClick=${save}>Save</button>`}</div>
        <textarea class="field mono kn-text" aria-label="Note text" readOnly=${readOnly} value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
        <div class="kn-foot"><span>${knSize(text)}</span><span>${readOnly ? "Read-only" : "Ctrl+S or ⌘S saves"}</span></div>
        ${!owner && cur !== "soul" ? html`<div class="kn-share"><h3>Sharing</h3>
          ${!mine ? html`<p class="mut sm">Save this note first, then you can share it.</p>` : html`
          ${shares.d && shares.d.items.length ? html`<div class="kn-chips">${shares.d.items.map((sh) => html`<span class="kn-chip" key=${sh.type + sh.name}><span class="kn-av" aria-hidden="true">${(sh.name[0] || "?").toUpperCase()}</span><span>${sh.type === "group" ? "group " : ""}<b>${sh.name}</b></span><span class="badge">${sh.access}</span><button type="button" class="kn-x" aria-label=${"Stop sharing with " + sh.name} onClick=${() => unshare(sh)}>${X}</button></span>`)}</div>` : html`<p class="mut sm">Private. Only you can see this note.</p>`}
          <div class="kn-add"><select class="field" aria-label="Share with" value=${kind} onChange=${(e) => setKind(e.target.value)}><option value="user">User</option><option value="group">Group</option></select>
            <input class="field" style="flex:1;min-width:140px" aria-label="Name" placeholder=${kind === "group" ? "group name" : "username"} value=${who} onInput=${(e) => setWho(e.target.value)} />
            <select class="field" aria-label="Access" value=${access} onChange=${(e) => setAccess(e.target.value)}><option value="read">Can read</option><option value="write">Can edit</option></select>
            <button class="btn sm" onClick=${share}>Share</button></div>
          <p class="xs mut">Do not put secrets in a shared note. Editors overwrite the whole note.</p>`}</div>` : ""}
        ${!owner && cur === "soul" ? html`<p class="kn-share xs mut">soul is your persona and cannot be shared.</p>` : ""}
      </section></div></div>`;
}

// ---------- dashboard (charts are plain SVG: no library, theme-aware)
const KC = { use: "var(--blue)", install: "var(--green)", update: "var(--orange)", error: "var(--red)", uninstall: "var(--fg-3)", publish: "var(--fg-2)" };
const delta = (a, b) => { if (!b) return a ? { t: "new", c: "green" } : null; const p = Math.round((a - b) / b * 100); return { t: (p >= 0 ? "▲ " : "▼ ") + Math.abs(p) + "%", c: p >= 0 ? "green" : "red" }; };
const Kpi = ({ label, value, prev, invert }) => { const d = delta(value, prev);
  return html`<div class="card stat"><span>${label}</span><b>${fmt(value)}</b>${d ? html`<span class=${"badge " + (invert ? (d.c === "green" ? "red" : "green") : d.c)}>${d.t} vs prior</span>` : html`<span class="xs mut3">no prior data</span>`}</div>`; };

function LineChart({ daily, series, colors = KC, f = fmt, labels = {} }) {
  const W = 760, H = 220, P = { l: 34, r: 10, t: 10, b: 24 }, n = daily.length;
  const mx = Math.max(1, ...daily.map((d) => Math.max(...series.map((k) => d[k] || 0))));
  const nice = Math.ceil(mx / 4) * 4 || 4, x = (i) => P.l + (n < 2 ? 0 : i * (W - P.l - P.r) / (n - 1)), y = (v) => P.t + (H - P.t - P.b) * (1 - v / nice);
  const [hv, setHv] = useState(null);
  const move = (e) => { const r = e.currentTarget.getBoundingClientRect(); const px = (e.clientX - r.left) / r.width * W; setHv(Math.max(0, Math.min(n - 1, Math.round((px - P.l) / ((W - P.l - P.r) / Math.max(1, n - 1)))))); };
  const step = Math.ceil(n / 6);
  return html`<div style="position:relative"><svg viewBox=${`0 0 ${W} ${H}`} style="width:100%;height:auto;display:block" role="img" aria-label="Daily activity chart" onMouseMove=${move} onMouseLeave=${() => setHv(null)}>
    ${[0, 1, 2, 3, 4].map((i) => html`<g key=${i}><line x1=${P.l} x2=${W - P.r} y1=${y(nice * i / 4)} y2=${y(nice * i / 4)} stroke="var(--sep)" stroke-width="1"/><text x=${P.l - 6} y=${y(nice * i / 4) + 4} text-anchor="end" font-size="11" fill="var(--fg-3)">${f(nice * i / 4)}</text></g>`)}
    ${daily.map((d, i) => i % step === 0 ? html`<text key=${i} x=${x(i)} y=${H - 6} text-anchor="middle" font-size="11" fill="var(--fg-3)">${d.date.slice(5)}</text>` : null)}
    ${series.map((k) => html`<g key=${k}><path d=${daily.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d[k] || 0).toFixed(1)}`).join("")} fill="none" stroke=${colors[k]} stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
      ${n < 3 && daily.map((d, i) => html`<circle key=${i} cx=${x(i)} cy=${y(d[k] || 0)} r="3.5" fill=${colors[k]}/>`)}${hv !== null && html`<circle cx=${x(hv)} cy=${y(daily[hv][k] || 0)} r="4" fill=${colors[k]} stroke="var(--surface)" stroke-width="2"/>`}</g>`)}
    ${hv !== null && html`<line x1=${x(hv)} x2=${x(hv)} y1=${P.t} y2=${H - P.b} stroke="var(--fg-3)" stroke-dasharray="3 3"/>`}</svg>
    ${hv !== null && html`<div class="tip" style=${`left:${Math.min(78, Math.max(2, x(hv) / W * 100))}%`}><b>${daily[hv].date}</b>${series.map((k) => html`<div key=${k}><i style=${"background:" + colors[k]}></i>${labels[k] || k} <b>${f(daily[hv][k] || 0)}</b></div>`)}</div>`}
    <div class="row xs mut" style="gap:16px;margin-top:6px">${series.map((k) => html`<span key=${k}><i class="dot" style=${"background:" + colors[k]}></i>${labels[k] || k}</span>`)}</div></div>`;
}
const Bars = ({ items, color = "var(--blue)", link, f = fmt }) => { const mx = Math.max(1, ...items.map((i) => i.count));
  return items.length ? html`<div>${items.map((i) => html`<div class="hb" key=${i.name}><span class="hl">${link ? html`<a href=${"#/package/" + i.name}>${i.name}</a>` : i.name}</span><span class="ht"><i style=${`width:${i.count / mx * 100}%;background:${color}`}></i></span><span class="hn">${f(i.count)}</span></div>`)}</div>` : html`<p class="mut sm">No data in this period.</p>`; };
const Donut = ({ items, f = fmt }) => { const tot = items.reduce((a, b) => a + b.count, 0); if (!tot) return html`<p class="mut sm">No data in this period.</p>`;
  const pal = ["var(--blue)", "var(--green)", "var(--orange)", "var(--red)", "var(--fg-3)"]; let acc = 0, R = 42, C = 2 * Math.PI * R;
  return html`<div class="row" style="gap:20px;flex-wrap:nowrap"><svg viewBox="0 0 100 100" width="120" height="120" style="flex:none;transform:rotate(-90deg)" role="img" aria-label="Breakdown">
    ${items.map((it, i) => { const len = it.count / tot * C, el = html`<circle key=${it.name} cx="50" cy="50" r=${R} fill="none" stroke=${pal[i % 5]} stroke-width="14" stroke-dasharray=${`${len} ${C - len}`} stroke-dashoffset=${-acc}/>`; acc += len; return el; })}</svg>
    <div class="sm" style="min-width:0">${items.map((it, i) => html`<div key=${it.name}><i class="dot" style=${"background:" + pal[i % 5]}></i>${it.name} <b>${Math.round(it.count / tot * 100)}%</b> <span class="mut3">${f(it.count)}</span></div>`)}</div></div>`; };

const OS_PAL = ["var(--blue)", "var(--green)", "var(--orange)", "var(--red)", "var(--fg-3)"];
const osColors = (names) => Object.fromEntries(names.map((n, i) => [n, OS_PAL[i % 5]]));
const DASH_KEYS = ["group", "package", "type", "user", "source", "kind", "identity", "host", "os", "q"];      // all but identity / q take a comma list
const DASH_LABEL = { group: "Group", package: "Package", type: "Type", user: "Person", source: "Tool", kind: "Event", identity: "Identity", host: "Device", os: "OS", q: "Search" };
const DASH_KINDS = ["use", "install", "update", "uninstall", "error", "publish"];
const dashParams = () => { const q = new URLSearchParams((store.route.split("?")[1]) || ""); const o = { days: +q.get("days") || 30, from: q.get("from") || "", to: q.get("to") || "", tab: q.get("tab") || "overview", page: +q.get("page") || 1 }; DASH_KEYS.forEach((k) => (o[k] = q.get(k) || "")); return o; };
const dashHash = (o) => { const q = new URLSearchParams(); if (o.from || o.to) { if (o.from) q.set("from", o.from); if (o.to) q.set("to", o.to); } else if (o.days !== 30) q.set("days", o.days); DASH_KEYS.forEach((k) => o[k] && q.set(k, o[k])); if (o.tab !== "overview") q.set("tab", o.tab); if (o.page > 1) q.set("page", o.page); const t = q.toString(); return "/dashboard" + (t ? "?" + t : ""); };

function Heatmap({ grid }) {
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], mx = Math.max(1, ...grid.flat());
  const cells = [];                                   // flat list (no fragments): label, then 24 hour cells per weekday
  grid.forEach((row, d) => { cells.push(html`<span key=${"l" + d} class="xs mut3">${days[d]}</span>`); row.forEach((v, h) => cells.push(html`<i key=${d + "-" + h} title=${`${days[d]} ${String(h).padStart(2, "0")}:00 UTC: ${v}`} style=${`background:color-mix(in srgb,var(--blue) ${v ? 14 + Math.round(v / mx * 76) : 0}%,var(--fill))`}></i>`)); });
  return html`<div class="heat" role="img" aria-label="Activity by weekday and hour, UTC"><span></span>${[0, 6, 12, 18].map((h) => html`<span key=${h} class="xs mut3" style=${`grid-column:${h + 2} / span 6`}>${String(h).padStart(2, "0")}:00</span>`)}${cells}</div>`;
}

// ---------- multi-select filter: a dropdown of checkboxes (filter, select shown, clear, invert, only), applied once. picked [] = any value.
function MultiPick({ label, items, picked, onApply }) {
  const ref = useRef(null), id = useRef("mp" + Math.random().toString(36).slice(2, 8)).current;
  const all = [...items, ...picked.filter((p) => !items.some((i) => i.id === p)).map((p) => ({ id: p, name: p }))];   // a value from the link stays pickable
  const [open, setOpen] = useState(false); const [q, setQ] = useState(""); const [draft, setDraft] = useState(() => new Set(picked)); const [right, setRight] = useState(false);
  useEffect(() => { setDraft(new Set(picked)); }, [picked.join(","), open]);
  useEffect(() => { if (!open) return; const k = (e) => { if (e.key === "Escape") setOpen(false); }; const m = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    addEventListener("keydown", k); document.addEventListener("mousedown", m); return () => { removeEventListener("keydown", k); document.removeEventListener("mousedown", m); }; }, [open]);
  const fl = q.trim().toLowerCase(), rows = all.filter((i) => !fl || String(i.name).toLowerCase().includes(fl) || String(i.id).toLowerCase().includes(fl));
  const change = (fn) => setDraft((d) => { const n = new Set(d); fn(n); return n; });
  const flip = (v) => change((n) => (n.has(v) ? n.delete(v) : n.add(v)));
  const names = all.filter((i) => picked.includes(i.id)).map((i) => i.name);
  const same = draft.size === picked.length && picked.every((x) => draft.has(x));
  const apply = () => { onApply(all.filter((i) => draft.has(i.id)).map((i) => i.id).join(",")); setOpen(false); };
  return html`<div class=${"mp" + (right ? " mp-r" : "")} ref=${ref}><button type="button" class=${"btn sec sm gp-open" + (picked.length ? " mp-on" : "")} aria-expanded=${open} aria-controls=${id} onClick=${(e) => { setRight(e.currentTarget.getBoundingClientRect().left + 436 > innerWidth); setOpen(!open); }}>${label}<b>${!picked.length ? "Any" : picked.length === 1 ? names[0] || picked[0] : picked.length + " selected"}</b><svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style=${open ? "transform:rotate(180deg)" : ""}><path d="M2 4l4 4 4-4"/></svg></button>
    ${open && html`<div class="gp-panel" id=${id} role="group" aria-label=${"Choose " + label.toLowerCase()}>
      <div class="gp-tools"><div class="gp-find"><${Search} value=${q} onInput=${setQ} ph=${"Filter " + all.length + " " + (all.length === 1 ? "value" : "values")} /></div>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((i) => n.add(i.id)))}>Select${fl ? " shown" : " all"}</button>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((i) => n.delete(i.id)))}>Clear${fl ? " shown" : ""}</button>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((i) => (n.has(i.id) ? n.delete(i.id) : n.add(i.id))))}>Invert</button></div>
      <div class="gp-list" tabindex="0" role="region" aria-label=${label + ", scrollable"}>${rows.map((i) => html`<label class=${"gp-row" + (draft.has(i.id) ? " on" : "")} key=${i.id}>
          <input type="checkbox" class="chk" checked=${draft.has(i.id)} onChange=${() => flip(i.id)} /><span class="gp-n">${i.name}</span>${i.sub ? html`<span class="xs mut3">${i.sub}</span>` : ""}
          <button type="button" class="gp-only" title=${"Only " + i.name} onClick=${(e) => { e.preventDefault(); setDraft(new Set([i.id])); }}>Only</button></label>`)}
        ${!rows.length && html`<p class="kn-none">${all.length ? `Nothing matches “${q}”.` : "No values in this period."}</p>`}</div>
      <div class="gp-foot"><span class="sm mut" aria-live="polite">${draft.size ? draft.size + " of " + all.length + " selected" : "None selected = any"}</span><span class="sp"></span>
        <button type="button" class="btn sec sm" onClick=${() => setOpen(false)}>Cancel</button><button type="button" class="btn sm" disabled=${same} onClick=${apply}>Apply</button></div></div>`}</div>`;
}

// a full ranking: every row (no top-N cut), scrollable with a sticky header, ranked by any number column, filterable by name
const nfull = (v) => Number(v || 0).toLocaleString();
function RankTable({ rows, cols, label, name, cell, sub, empty = "No data in this period.", color = "var(--blue)", h = 420 }) {
  const [by, setBy] = useState(cols[0].k); const [q, setQ] = useState("");
  const all = rows || [], col = cols.find((c) => c.k === by) || cols[0], fl = q.trim().toLowerCase();
  if (!all.length) return html`<p class="mut sm">${empty}</p>`;
  const ranked = [...all].sort((a, b) => (+b[by] || 0) - (+a[by] || 0) || String(name(a)).localeCompare(String(name(b)))).map((r, i) => [r, i + 1]);
  const shown = ranked.filter(([r]) => !fl || String(name(r)).toLowerCase().includes(fl) || (sub && String(sub(r) || "").toLowerCase().includes(fl)));
  const tot = all.reduce((a, r) => a + (+r[by] || 0), 0), mx = Math.max(1e-9, ...all.map((r) => +r[by] || 0)), share = col.share !== false;
  return html`<div class="stack" style="gap:8px"><div class="row" style="gap:8px">${all.length > 8 && html`<input class="field rt-find" type="search" placeholder=${"Filter " + all.length + " rows"} aria-label=${"Filter " + label} value=${q} onInput=${(e) => setQ(e.target.value)} />`}
      <span class="xs mut3">${fl ? shown.length + " of " + all.length : plural(all.length, "row")} · ranked by ${col.l.toLowerCase()} · click a column to re-rank</span></div>
    <div class="tscroll rt" style=${"max-height:" + h + "px"} tabindex="0" role="region" aria-label=${label + " ranking, scrollable"}><table><thead><tr><th>#</th><th>${label}</th>
      ${cols.map((c) => html`<th key=${c.k} style="text-align:right"><button class=${"chip" + (by === c.k ? " on" : "")} aria-pressed=${by === c.k} onClick=${() => setBy(c.k)}>${c.l}${by === c.k ? " ↓" : ""}</button></th>`)}<th style="min-width:7rem">${share ? "Share" : ""}</th></tr></thead>
      <tbody>${shown.map(([r, i]) => html`<tr key=${String(name(r)) + "|" + (r.package || "")}><td class="mut sm">${i}</td><td>${cell ? cell(r) : name(r)}${sub && sub(r) ? html`<div class="xs mut3 rt-sub">${sub(r)}</div>` : ""}</td>
        ${cols.map((c) => html`<td key=${c.k} class=${c.k === by ? "" : "mut"} style="text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap">${(c.f || nfull)(r[c.k], r)}</td>`)}
        <td>${share ? html`<div class="row" style="gap:6px;flex-wrap:nowrap"><span class="ht" style="flex:1;min-width:3rem"><i style=${`width:${Math.max(2, (+r[by] || 0) / mx * 100)}%;background:${color}`}></i></span><span class="xs mut3" style="width:3rem;text-align:right">${tot ? ((+r[by] || 0) / tot * 100).toFixed(1) + "%" : "–"}</span></div>` : ""}</td></tr>`)}</tbody></table>
      ${!shown.length && html`<p class="kn-none">Nothing matches “${q}”.</p>`}</div></div>`;
}

// ---------- PDF reports (dashboard and usage): a static HTML string (inline SVG, literal colours) printed from a hidden iframe, so the
// browser's "Save as PDF" produces it; no library, no network, nothing leaves the page. Every table is the full list: nothing is cut.
const rEsc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const RC = { use: "#0a64d6", install: "#1a8f43", update: "#c26a00", error: "#c9302c", uninstall: "#6b7280", publish: "#7c3aed" };
const rN = (v) => Number(v || 0).toLocaleString("en-US");
const rPc = (a, b) => (b ? (a / b * 100).toFixed(1) + "%" : "–");
const rTs = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") : "–");
// head: labels; a leading ">" right-aligns that column (numbers)
const rTable = (head, rows, cls = "") => rows.length ? `<table class="${cls}"><thead><tr>${head.map((h) => `<th${h[0] === ">" ? ' class="r"' : ""}>${rEsc(h.replace(/^>/, ""))}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>` : `<p class="mut">No data in this view.</p>`;
const rRow = (cells) => `<tr>${cells.map((c) => (Array.isArray(c) ? `<td class="r">${c[0]}</td>` : `<td>${c}</td>`)).join("")}</tr>`;    // [x] = a number cell
const rBar = (pc, color = "#0a64d6") => `<div class="bar"><i style="width:${Math.max(1.5, pc * 100).toFixed(1)}%;background:${color}"></i></div>`;
function rLine(days, ks, colors, axis = (v) => fmt(v), labels = {}) {
  if (!days.length || !ks.length || !days.some((d) => ks.some((k) => d[k]))) return `<p class="mut">No activity in this period.</p>`;
  const W = 700, H = 200, P = { l: 44, r: 8, t: 8, b: 22 }, c = days.length, mx = Math.max(1e-9, ...days.map((d) => Math.max(...ks.map((k) => +d[k] || 0)))), top = mx >= 4 ? Math.ceil(mx / 4) * 4 : mx;
  const x = (i) => P.l + (c < 2 ? 0 : i * (W - P.l - P.r) / (c - 1)), y = (v) => P.t + (H - P.t - P.b) * (1 - v / top), step = Math.ceil(c / 8);
  return `<svg viewBox="0 0 ${W} ${H}" width="100%">${[0, 1, 2, 3, 4].map((i) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(top * i / 4)}" y2="${y(top * i / 4)}" stroke="#e5e7eb"/><text x="${P.l - 5}" y="${y(top * i / 4) + 3}" text-anchor="end" font-size="9" fill="#6b7280">${rEsc(axis(top * i / 4))}</text>`).join("")}`
    + days.map((d, i) => i % step === 0 ? `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" font-size="9" fill="#6b7280">${rEsc(d.date.slice(5))}</text>` : "").join("")
    + ks.map((k) => `<path d="${days.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(+d[k] || 0).toFixed(1)}`).join("")}" fill="none" stroke="${colors[k]}" stroke-width="1.8" stroke-linejoin="round"/>${c < 3 ? days.map((d, i) => `<circle cx="${x(i)}" cy="${y(+d[k] || 0)}" r="3" fill="${colors[k]}"/>`).join("") : ""}`).join("")
    + `</svg><div class="legend">${ks.map((k) => `<span><i style="background:${colors[k]}"></i>${rEsc(labels[k] || k)}</span>`).join("")}</div>`;
}
const REPORT_CSS = `@page{size:A4;margin:14mm 12mm}*{box-sizing:border-box}body{font:11.5px/1.5 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:#111827;margin:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
header{border-bottom:3px solid #0a64d6;padding-bottom:10px;margin-bottom:14px}h1{font-size:24px;margin:0}h2{font-size:15px;margin:22px 0 8px;padding-bottom:4px;border-bottom:1px solid #d1d5db;break-after:avoid}h2 b{color:#0a64d6;margin-right:6px}h3{font-size:12px;margin:14px 0 6px;break-after:avoid}
.meta{color:#6b7280;font-size:11px;margin-top:4px}.mut{color:#6b7280}.small{font-size:10px}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin:10px 0}.kpi{border:1px solid #d1d5db;border-radius:6px;padding:8px;break-inside:avoid}
.kpi span{display:block;font-size:9.5px;color:#6b7280;text-transform:uppercase;letter-spacing:.04em}.kpi b{display:block;font-size:18px}.kpi em{font-style:normal;font-size:10px;color:#6b7280}.up{color:#1a8f43!important}.down{color:#c9302c!important}
ul{margin:6px 0;padding-left:18px}li{margin:3px 0}table{width:100%;border-collapse:collapse;margin:4px 0;break-inside:auto}thead{display:table-header-group}tr{break-inside:avoid}
th,td{padding:3px 5px;border-bottom:1px solid #e5e7eb;text-align:left;vertical-align:top;overflow-wrap:anywhere;word-break:break-word}th{font-size:9px;color:#6b7280;text-transform:uppercase;background:#f3f4f6}td{font-size:10.5px}.r{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.bar{height:4px;background:#e5e7eb;border-radius:2px;margin-top:3px}.bar i{display:block;height:4px;border-radius:2px}.legend{display:flex;gap:14px;font-size:10px;color:#6b7280}.legend i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:18px}.heat td{height:13px;padding:0;border:1px solid #fff;background:#f3f4f6}.heat th{padding:1px 2px;font-size:8px;background:none;border:0}
.list{font-size:9.5px;color:#374151}.hint{border-left:3px solid #c26a00;padding:4px 10px;margin:6px 0;break-inside:avoid}.hint.info{border-color:#0a64d6}.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9.5px}
.flag{display:inline-block;border-radius:3px;padding:0 4px;margin-right:3px;font-size:9px;background:#f3f4f6}footer{margin-top:22px;border-top:1px solid #d1d5db;padding-top:6px;color:#6b7280;font-size:10px}.pb{break-before:page}`;
const rDoc = (title, head, body, brand, now) => `<!doctype html><html><head><meta charset="utf-8"><title>${rEsc(title)}</title><style>${REPORT_CSS}</style></head><body>${head}${body}<footer>${rEsc(brand.name || "AI Hub")} · generated on ${now}</footer></body></html>`;
const rNow = () => new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
const rFindings = (F) => `<h3>Key findings</h3><ul>${F.map((x) => `<li>${rEsc(x)}</li>`).join("")}</ul>`;
function printHtml(doc) {
  const fr = document.createElement("iframe"); fr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0"; fr.setAttribute("aria-hidden", "true");
  fr.onload = () => { try { fr.contentWindow.focus(); fr.contentWindow.print(); } finally { setTimeout(() => fr.remove(), 60000); } };
  fr.srcdoc = doc; document.body.appendChild(fr);
}

// dashboard report: summary -> trend -> tools -> people -> packages -> components -> other breakdowns -> daily appendix -> notes
function reportHtml(D, f, brand, filterText) {
  const t = D.totals || {}, pv = D.previous || {}, sum = (o) => Object.values(o).reduce((a, b) => a + (+b || 0), 0), n = rN;
  const total = sum(t), prevTotal = sum(pv), errRate = total ? (t.error || 0) / total : 0;
  const pct = (a, b) => (b ? Math.round((a - b) / b * 100) : null);
  const chg = (a, b) => { const p = pct(a, b); return p === null ? (a ? "new" : "–") : (p >= 0 ? "▲ " : "▼ ") + Math.abs(p) + "%"; };
  const cls = (a, b, inv) => { const p = pct(a, b); return p === null || p === 0 ? "" : ((p > 0) !== !!inv) ? "up" : "down"; };
  const share = (items, k = "count") => { const s = items.reduce((a, b) => a + (+b[k] || 0), 0); return items.map((i) => ({ ...i, pc: s ? (+i[k] || 0) / s : 0 })); };
  const split = (items, label) => rTable([label, ">Events", ">People", ">Share"], share(items).map((i) => rRow([rEsc(i.name), [n(i.count)], [i.users == null ? "–" : n(i.users)], [(i.pc * 100).toFixed(1) + "%"]])));
  const days = D.daily || [], ks = ["use", "install", "update", "error", "publish"].filter((k) => days.some((d) => d[k]));
  const WD = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], grid = D.heatmap || [], gmx = Math.max(1, ...grid.flat());
  const heat = grid.length ? `<table class="heat"><thead><tr><th></th>${Array.from({ length: 24 }, (_, h) => `<th>${h % 3 ? "" : String(h).padStart(2, "0")}</th>`).join("")}</tr></thead><tbody>${grid.map((row, d) => `<tr><th>${WD[d].slice(0, 3)}</th>${row.map((v) => `<td style="background:rgba(10,100,214,${v ? (0.12 + 0.8 * v / gmx).toFixed(2) : 0})"></td>`).join("")}</tr>`).join("")}</tbody></table><p class="mut small">Weekday by hour, UTC. Darker means more events.</p>` : "";
  const dayTotal = (d) => Object.entries(d).reduce((a, [k, v]) => (k === "date" ? a : a + (+v || 0)), 0);
  const peak = days.reduce((a, d) => (dayTotal(d) > (a.v || 0) ? { d: d.date, v: dayTotal(d) } : a), {});
  let pd = 0, ph = 0, pvv = 0; grid.forEach((row, d) => row.forEach((v, h) => { if (v > pvv) { pvv = v; pd = d; ph = h; } }));
  const tp = share(D.top_packages || []), top3 = tp.slice(0, 3).reduce((a, b) => a + b.pc, 0), os = share(D.by_os || []), idn = share(D.by_identity || []);
  const users = share(D.users || []), tools = share(D.by_source || []), comps = share(D.top_components || []);
  const top5 = users.slice(0, 5).reduce((a, b) => a + b.pc, 0), calls = [...users].map((u) => +u.uses || 0).sort((a, b) => a - b), med = calls.length ? calls[calls.length >> 1] : 0;
  const F = [];
  F.push(`${n(total)} events were recorded (${chg(total, prevTotal)} vs the previous period of the same length), from ${n(D.active_users)} active people on ${n(D.clients)} devices across ${n(D.active_packages)} packages and ${n(tools.length)} tools.`);
  if (t.use) F.push(`Tools were called ${n(t.use)} times${pv.use !== undefined ? ` (${chg(t.use, pv.use || 0)})` : ""}; ${n(t.install || 0)} installs and ${n(t.publish || 0)} publishes.`);
  if (total) F.push(`Errors make up ${(errRate * 100).toFixed(1)}% of events (${n(t.error || 0)}, ${chg(t.error || 0, pv.error || 0)} vs prior)${errRate > 0.05 ? ", above the 5% level worth investigating" : ", within a healthy range"}.`);
  if (tools.length) F.push(`The most used tool is ${tools[0].name}: ${n(tools[0].count)} events (${(tools[0].pc * 100).toFixed(0)}%), ${n(tools[0].uses)} calls by ${n(tools[0].users)} people.${tools.length > 1 ? ` ${tools.slice(1).map((x) => `${x.name}: ${n(x.users)} people, ${n(x.uses)} calls`).join("; ")}.` : ""}`);
  if (users.length) F.push(`${users[0].name} is the most active person (${n(users[0].count)} events, ${(users[0].pc * 100).toFixed(0)}% of all); the top ${Math.min(5, users.length)} people account for ${(top5 * 100).toFixed(0)}%. The median person made ${n(med)} calls.`);
  const withErr = users.filter((u) => u.errors > 0).length; if (withErr) F.push(`${n(withErr)} of ${n(users.length)} people hit at least one error.`);
  if (peak.d) F.push(`Busiest day: ${peak.d} with ${n(peak.v)} events.${pvv ? ` Busiest slot: ${WD[pd]} around ${String(ph).padStart(2, "0")}:00 UTC.` : ""}`);
  if (tp.length) { const reach = [...tp].sort((a, b) => (b.users || 0) - (a.users || 0))[0]; F.push(`The most used package is ${tp[0].name} (${(tp[0].pc * 100).toFixed(0)}% of package events); the top ${Math.min(3, tp.length)} account for ${(top3 * 100).toFixed(0)}%${top3 > 0.8 && tp.length > 3 ? ", so usage is concentrated" : ""}. Widest reach: ${reach.name} (${n(reach.users)} people).`); }
  if (os.length) F.push(`Most common OS: ${os[0].name} (${(os[0].pc * 100).toFixed(0)}%).`);
  const anon = idn.find((i) => /anon/i.test(i.name)); if (anon) F.push(`${(anon.pc * 100).toFixed(0)}% of events come from anonymous (not signed-in) users.`);
  const kpi = (l, a, b, inv) => `<div class="kpi"><span>${l}</span><b>${n(a)}</b><em class="${cls(a, b, inv)}">${chg(a, b)} vs prior</em></div>`;
  const kpi0 = (l, v, s) => `<div class="kpi"><span>${l}</span><b>${n(v)}</b><em>${rEsc(s)}</em></div>`;
  const list = (xs) => `<span class="list">${xs.map((x) => `${rEsc(x.name)} <b>${n(x.count)}</b>`).join(" · ")}</span>`;
  const now = rNow();
  const head = `<header><div class="meta">${rEsc(brand.name || "AI Hub")}</div><h1>Usage dashboard report</h1><div class="meta">Period ${rEsc(D.filters.from)} to ${rEsc(D.filters.to)} (UTC) · Generated ${now}</div><div class="meta">${filterText.length ? "Filters: " + rEsc(filterText.join(" · ")) : "No filters (all activity)"}</div></header>`;
  const body = `<section><h2><b>1</b>Executive summary</h2>
<div class="kpis">${kpi("Tool calls", t.use || 0, pv.use || 0)}${kpi("Active people", D.active_users, D.active_users_prev)}${kpi("Installs", t.install || 0, pv.install || 0)}${kpi("Publishes", t.publish || 0, pv.publish || 0)}${kpi("Errors", t.error || 0, pv.error || 0, true)}</div>
<div class="kpis">${kpi0("Events", total, "all kinds")}${kpi0("Tools", tools.length, "clients in use")}${kpi0("Packages", D.active_packages, "with activity")}${kpi0("Components", comps.length, "skills, MCP, …")}${kpi0("Devices", D.clients, "distinct clients")}</div>
${rFindings(F)}</section>
<section><h2><b>2</b>Activity over time</h2>${rLine(days, ks, RC)}
<h3>Totals by event kind</h3>${rTable(["Event", ">This period", ">Previous", ">Change"], Object.keys(RC).map((k) => `<tr><td>${k}</td><td class="r">${n(t[k])}</td><td class="r">${n(pv[k])}</td><td class="r ${cls(t[k] || 0, pv[k] || 0, k === "error")}">${chg(t[k] || 0, pv[k] || 0)}</td></tr>`))}
<h3>When people work</h3>${heat}</section>
<section class="pb"><h2><b>3</b>Tools</h2><p class="mut small">Every tool (client) that sent events: how many people use it and how often it was called.</p>
${rTable(["#", "Tool", ">Events", ">Calls", ">People", ">Packages", ">Devices", ">Installs", ">Errors", ">Share"], tools.map((x, i) => rRow([[i + 1], rEsc(x.name) + rBar(x.pc), [n(x.count)], [n(x.uses)], [n(x.users)], [n(x.packages)], [n(x.devices)], [n(x.installs)], [n(x.errors)], [(x.pc * 100).toFixed(1) + "%"]])))}</section>
<section class="pb"><h2><b>4</b>People</h2><p class="mut small">All ${n(users.length)} people in this view, ranked by events. Calls = tool / skill uses.</p>
${rTable(["#", "Person", ">Events", ">Calls", ">Installs", ">Errors", ">Packages", ">Tools", ">Devices", "First seen", "Last seen", ">Share"], users.map((u, i) => rRow([[i + 1], rEsc(u.name) + (u.signed_in ? "" : ' <span class="mut small">(anonymous)</span>') + rBar(u.pc, "#1a8f43"), [n(u.count)], [n(u.uses)], [n(u.installs)], [n(u.errors)], [n(u.packages)], [n(u.tools)], [n(u.devices)], rTs(u.first), rTs(u.last), [(u.pc * 100).toFixed(1) + "%"]])))}
<h3>What each person uses</h3>${rTable(["Person", "Tools (events)", "Packages (events)"], users.map((u) => rRow([rEsc(u.name), list(u.tool_list || []), list(u.package_list || [])])))}</section>
<section class="pb"><h2><b>5</b>Packages</h2>
${rTable(["#", "Package", ">Events", ">Calls", ">People", ">Tools", ">Installs", ">Updates", ">Errors", "Last used", ">Share"], tp.map((x, i) => rRow([[i + 1], rEsc(x.name) + rBar(x.pc), [n(x.count)], [n(x.uses)], [n(x.users)], [n(x.tools)], [n(x.installs)], [n(x.updates)], [n(x.errors)], rTs(x.last), [(x.pc * 100).toFixed(1) + "%"]])))}</section>
<section><h2><b>6</b>Components</h2>
${rTable(["#", "Component", "Package", ">Events", ">Calls", ">People", ">Errors", ">Share"], comps.map((x, i) => rRow([[i + 1], `<span class="mono">${rEsc(x.name)}</span>` + rBar(x.pc, "#1a8f43"), rEsc(x.package), [n(x.count)], [n(x.uses)], [n(x.users)], [n(x.errors)], [(x.pc * 100).toFixed(1) + "%"]])))}</section>
<section class="pb"><h2><b>7</b>Other breakdowns</h2>
<h3>Developers (package authors credited with usage)</h3>${rTable(["#", "Developer", ">Events", ">Share"], share(D.top_developers || []).map((x, i) => rRow([[i + 1], rEsc(x.name), [n(x.count)], [(x.pc * 100).toFixed(1) + "%"]])))}
<h3>Devices</h3>${rTable(["#", "Device", ">Events", ">People", ">Share"], share(D.by_host || []).map((x, i) => rRow([[i + 1], rEsc(x.name), [n(x.count)], [n(x.users)], [(x.pc * 100).toFixed(1) + "%"]])))}
<div class="cols"><div><h3>Operating system</h3>${split(D.by_os || [], "OS")}</div><div><h3>Signed in vs anonymous</h3>${split(D.by_identity || [], "Identity")}</div></div>
<h3>Package type</h3>${split(D.by_type || [], "Type")}
<h3>Top rated packages (all time)</h3>${rTable(["Package", ">Reviews", ">Average"], (D.top_reviewed || []).map((x) => rRow([rEsc(x.name), [n(x.reviews)], [rEsc(x.avg)]])))}</section>
<section class="pb"><h2><b>8</b>Appendix: every day</h2>${rTable(["Date", ">Calls", ">Installs", ">Updates", ">Uninstalls", ">Errors", ">Publishes", ">Total"], days.map((d) => rRow([d.date, [n(d.use)], [n(d.install)], [n(d.update)], [n(d.uninstall)], [n(d.error)], [n(d.publish)], [n(dayTotal(d))]])))}</section>
<section><h2><b>9</b>Notes</h2><ul class="small"><li>Counts are events received by the hub in the period; "previous" is the preceding period of equal length.</li><li>All times are UTC. Percent changes against a zero baseline are shown as "new".</li><li>People merge one person across accounts when "localize users" is on in Admin settings; a group filter counts the events of its members.</li><li>Every list is complete for the filters above: nothing is cut to a top N.</li></ul></section>`;
  return rDoc((brand.name || "AI Hub") + " usage report " + D.filters.from + " to " + D.filters.to, head, body, brand, now);
}

function Dashboard() {
  const { me } = useStore(); const f = dashParams(); const [tick, setTick] = useState(0); const [open, setOpen] = useState(false);
  const go = (patch) => nav(dashHash({ ...f, page: 1, ...patch }));
  const ser = new URLSearchParams(); if (f.from || f.to) { f.from && ser.set("from", f.from); f.to && ser.set("to", f.to); } ser.set("days", f.days); DASH_KEYS.forEach((k) => f[k] && ser.set(k, f[k]));
  const qs = ser.toString();
  const d = useLoad(() => can("view_dashboard") ? api("/dashboard?" + qs) : Promise.resolve(null), [me, qs, tick, store.brand]);
  const log = useLoad(() => can("view_dashboard") && f.tab === "activity" ? api("/dashboard/events?per_page=25&page=" + f.page + "&" + qs) : Promise.resolve(null), [me, qs, f.tab, f.page, tick, store.brand]);
  const pk = useLoad(() => api("/packages?per_page=100&sort=name"), []);
  const [series, setSeries] = useState({ use: true, install: true, error: true, update: false, publish: false });
  const [qd, setQd] = useState(f.q); useEffect(() => setQd(f.q), [f.q]);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 60000); return () => clearInterval(t); }, []);
  if (!can("view_dashboard")) return html`<${Empty} t="No access" d="Your role doesn’t include the usage dashboard. Ask an admin to grant “View the usage dashboard”." />`;
  const D = d.d, t = (D && D.totals) || {}, pv = (D && D.previous) || {}, o = (D && D.options) || {};
  const custom = !!(f.from || f.to), active = DASH_KEYS.filter((k) => f[k]);
  const vals = (k) => (f[k] ? f[k].split(",").filter(Boolean) : []);
  const gname = (id) => ((o.groups || []).find((g) => String(g.id) === id) || {}).name || "group " + id;
  const shown = (k) => (k === "group" ? vals(k).map(gname) : vals(k)).join(", ");
  const filterText = active.map((k) => DASH_LABEL[k] + ": " + shown(k));
  const mp = (k, label, items) => html`<${MultiPick} key=${k} label=${label} items=${items} picked=${vals(k)} onApply=${(v) => go({ [k]: v })} />`;
  const plain = (xs) => (xs || []).map((x) => ({ id: x, name: x }));
  const pkgs = [...new Set([...(pk.d ? pk.d.items.map((p) => p.name) : []), ...((D && D.top_packages) || []).map((p) => p.name)])].sort();
  const exportCsv = () => { const ks = ["install", "use", "update", "uninstall", "error", "publish"]; saveBlob(new Blob([["date," + ks.join(","), ...D.daily.map((x) => [x.date, ...ks.map((k) => x[k] || 0)].join(","))].join("\n")], { type: "text/csv" }), `usage-${D.filters.from}_${D.filters.to}.csv`); };
  const seriesOn = Object.keys(series).filter((k) => series[k]);
  const pick = (k, v, txt) => html`<a href=${"#" + dashHash({ ...f, page: 1, [k]: v })} title=${"Filter the dashboard to " + v}>${txt || v}</a>`;
  const list = (xs) => (xs || []).map((x) => x.name + " " + nfull(x.count)).join(" · ");
  return html`<div class="stack"><div class="row"><h1>Dashboard</h1><span class="sp"></span>
      <div class="seg" role="group" aria-label="Period">${[7, 30, 90, 365].map((n) => html`<button key=${n} class=${!custom && f.days === n ? "on" : ""} onClick=${() => go({ days: n, from: "", to: "" })}>${n === 365 ? "1y" : n + "d"}</button>`)}<button class=${custom ? "on" : ""} onClick=${() => setOpen(!open)} aria-expanded=${open}>Custom</button></div>
      <button class="btn sec sm" onClick=${() => setTick(tick + 1)} title="Reload now">Refresh</button><button class="btn sec sm" onClick=${exportCsv} disabled=${!D}>Export CSV</button><button class="btn sec sm" onClick=${() => printHtml(reportHtml(D, f, store.brand || {}, filterText))} disabled=${!D} title="Full report of this view: open the print dialog and choose Save as PDF">Export PDF</button></div>
    ${(open || custom) && html`<div class="row filters" role="group" aria-label="Date range"><label class="sm mut" for="df">From</label><input id="df" class="field" type="date" value=${f.from || (D && D.filters.from) || ""} max=${D && D.filters.to} onChange=${(e) => go({ from: e.target.value, to: f.to || (D && D.filters.to) || "" })} /><label class="sm mut" for="dt">To</label><input id="dt" class="field" type="date" value=${f.to || (D && D.filters.to) || ""} onChange=${(e) => go({ to: e.target.value, from: f.from || (D && D.filters.from) || "" })} />${custom && html`<button class="btn sec sm" onClick=${() => go({ from: "", to: "" })}>Back to presets</button>`}</div>`}
    <div class="row filters" role="group" aria-label="Filters">
      <form class="row" style="gap:6px" onSubmit=${(e) => { e.preventDefault(); go({ q: qd.trim() }); }}><input class="field" type="search" placeholder="Search package or component" aria-label="Search package or component" value=${qd} onInput=${(e) => setQd(e.target.value)} style="width:15rem" /></form>
      ${mp("group", "Group", (o.groups || []).map((g) => ({ id: String(g.id), name: g.name, sub: plural(g.members, "member") })))}
      ${mp("package", "Package", plain(pkgs))}${mp("type", "Type", plain(o.types))}${mp("source", "Tool", plain(o.sources))}
      ${mp("user", "Person", plain(o.users))}${mp("host", "Device", plain(o.hosts))}${mp("os", "OS", plain(o.oses))}
      <select class="field" aria-label="Identity" value=${f.identity} onChange=${(e) => go({ identity: e.target.value })}><option value="">Anyone</option><option value="signed-in" selected=${f.identity === "signed-in"}>Signed-in only</option><option value="anonymous" selected=${f.identity === "anonymous"}>Anonymous only</option></select></div>
    <div class="row" role="group" aria-label="Event kinds" style="gap:6px"><span class="sm mut">Events</span><button class=${!f.kind ? "chip on" : "chip"} onClick=${() => go({ kind: "" })} aria-pressed=${!f.kind}>All</button>${DASH_KINDS.map((k) => { const on = f.kind.split(",").includes(k); return html`<button key=${k} class=${on ? "chip on" : "chip"} aria-pressed=${on} onClick=${() => go({ kind: (on ? f.kind.split(",").filter((x) => x && x !== k) : [...f.kind.split(",").filter(Boolean), k]).join(",") })}>${k}</button>`; })}</div>
    ${active.length > 0 && html`<div class="row" style="gap:8px" aria-label="Active filters">${active.map((k) => html`<button key=${k} class="chip" onClick=${() => go({ [k]: "" })} aria-label=${`Remove ${DASH_LABEL[k]} filter`}>${DASH_LABEL[k]}: <b>${shown(k)}</b> ✕</button>`)}<button class="btn sec sm" onClick=${() => go(Object.fromEntries(DASH_KEYS.map((k) => [k, ""])))}>Clear all</button></div>`}
    <div class="seg" role="tablist" style="align-self:flex-start">${[["overview", "Overview"], ["activity", "Activity"]].map(([k, l]) => html`<button key=${k} role="tab" aria-selected=${f.tab === k} class=${f.tab === k ? "on" : ""} onClick=${() => go({ tab: k })}>${l}</button>`)}</div>
    ${d.loading && !D ? html`<${Skels} n=4 />` : d.e ? html`<${Err} e=${d.e} />` : D && f.tab === "overview" && html`<div class="stack">
      <div class="kpis"><${Kpi} label="Tool calls" value=${t.use || 0} prev=${pv.use || 0} /><${Kpi} label="Active people" value=${D.active_users} prev=${D.active_users_prev} />
        <${Kpi} label="Installs" value=${t.install || 0} prev=${pv.install || 0} /><${Kpi} label="Publishes" value=${t.publish || 0} prev=${pv.publish || 0} /><${Kpi} label="Errors" value=${t.error || 0} prev=${pv.error || 0} invert=${true} /></div>
      <div class="card stack"><div class="row"><h3>Activity</h3><span class="sp"></span>
        <div class="row" style="gap:6px">${Object.keys(series).map((k) => html`<button key=${k} class=${"chip" + (series[k] ? " on" : "")} aria-pressed=${series[k]} onClick=${() => setSeries({ ...series, [k]: !series[k] })}><i class="dot" style=${`background:${KC[k]}`}></i>${k}</button>`)}</div></div>
        <p class="xs mut3">${D.filters.from} to ${D.filters.to} · ${D.active_packages} active packages · ${(D.by_source || []).length} tools · ${D.clients} devices · UTC</p>
        ${Object.values(t).some((v) => v) && seriesOn.length ? html`<${LineChart} daily=${D.daily} series=${seriesOn} />` : html`<${Empty} t=${seriesOn.length ? "No activity in this view" : "Pick a series"} d=${seriesOn.length ? "Widen the period or clear a filter." : "Turn on at least one series above."} />`}</div>
      <div class="card stack"><div class="row"><h3>Tools</h3><span class="sp"></span><span class="xs mut3">every tool, with how many people use it and how often it was called</span></div>
        <${RankTable} rows=${D.by_source} label="Tool" name=${(r) => r.name} cell=${(r) => pick("source", r.name)} color="var(--blue)" h=${360}
          cols=${[{ k: "uses", l: "Calls" }, { k: "users", l: "People" }, { k: "count", l: "Events" }, { k: "packages", l: "Packages" }, { k: "devices", l: "Devices" }, { k: "errors", l: "Errors" }]} /></div>
      <div class="card stack"><div class="row"><h3>People</h3><span class="sp"></span><span class="xs mut3">everyone in this view · click a name to filter to that person</span></div>
        <${RankTable} rows=${D.users} label="Person" name=${(r) => r.name} cell=${(r) => html`${pick("user", r.name)}${r.signed_in ? "" : html` <span class="badge">anonymous</span>`}`} sub=${(r) => list(r.tool_list)} color="var(--green)" h=${480}
          cols=${[{ k: "uses", l: "Calls" }, { k: "count", l: "Events" }, { k: "packages", l: "Packages" }, { k: "tools", l: "Tools" }, { k: "devices", l: "Devices" }, { k: "errors", l: "Errors" }, { k: "last", l: "Last seen", share: false, f: (v) => (v ? ago(v) : "–") }]} /></div>
      <div class="card stack"><div class="row"><h3>Packages</h3><span class="sp"></span><span class="xs mut3">every package used in this view</span></div>
        <${RankTable} rows=${D.top_packages} label="Package" name=${(r) => r.name} cell=${(r) => html`<a href=${"#/package/" + r.name}>${r.name}</a>`}
          cols=${[{ k: "uses", l: "Calls" }, { k: "users", l: "People" }, { k: "count", l: "Events" }, { k: "installs", l: "Installs" }, { k: "tools", l: "Tools" }, { k: "errors", l: "Errors" }]} /></div>
      <div class="card stack"><div class="row"><h3>Components</h3><span class="sp"></span><span class="xs mut3">skills, MCP servers, agents and other parts, each with its package</span></div>
        <${RankTable} rows=${D.top_components} label="Component" name=${(r) => r.name} cell=${(r) => html`<span class="mono sm">${r.name}</span>`} sub=${(r) => r.package} color="var(--green)"
          cols=${[{ k: "uses", l: "Calls" }, { k: "users", l: "People" }, { k: "count", l: "Events" }, { k: "errors", l: "Errors" }]} /></div>
      <div class="card stack"><div class="row"><h3>When people work</h3><span class="sp"></span><span class="xs mut3">weekday by hour, UTC</span></div><${Heatmap} grid=${D.heatmap} /></div>
      <div class="two"><div class="card stack"><h3>Developers</h3><${RankTable} rows=${D.top_developers || []} label="Developer" name=${(r) => r.name} h=${360} cols=${[{ k: "count", l: "Events" }]} /></div>
        <div class="card stack"><h3>Devices</h3><${RankTable} rows=${D.by_host || []} label="Device" name=${(r) => r.name} cell=${(r) => pick("host", r.name)} color="var(--orange)" h=${360} cols=${[{ k: "count", l: "Events" }, { k: "users", l: "People" }]} /></div></div>
      <div class="two"><div class="card stack"><h3>By OS</h3><${Donut} items=${D.by_os || []} /></div><div class="card stack"><h3>Signed in vs anonymous</h3><${Donut} items=${D.by_identity || []} /></div></div>
      ${(D.by_os_daily && D.by_os_daily.series.length > 0) && html`<div class="card stack"><div class="row"><h3>Activity by OS</h3><span class="sp"></span><span class="xs mut3">all events per day, UTC</span></div><${LineChart} daily=${D.by_os_daily.daily} series=${D.by_os_daily.series} colors=${osColors(D.by_os_daily.series)} /></div>`}
      <div class="two"><div class="card stack"><h3>By type</h3><${Donut} items=${D.by_type} /></div><div class="card stack"><h3>By tool</h3><${Donut} items=${D.by_source} /></div></div>
      <div class="card stack"><div class="row"><h3>Top rated</h3><span class="sp"></span><span class="xs mut3">all time</span></div>${D.top_reviewed.length ? html`<div>${D.top_reviewed.map((x) => html`<div class="hb" key=${x.name}><span class="hl"><a href=${"#/package/" + x.name}>${x.name}</a></span><span class="mut sm">${x.reviews} ${x.reviews === 1 ? "review" : "reviews"}</span><b>${x.avg}</b></div>`)}</div>` : html`<p class="mut sm">No reviews yet.</p>`}</div></div>`}
    ${f.tab === "activity" && (log.loading && !log.d ? html`<${Skels} n=2 />` : log.e ? html`<${Err} e=${log.e} /> ` : log.d && html`<div class="card stack"><div class="row"><h3>Activity log</h3><span class="sp"></span><span class="xs mut3">${log.d.total} events</span></div>
      ${log.d.items.length ? html`<div class="tscroll"><table><thead><tr><th>When</th><th>Who</th><th>Event</th><th>Package</th><th>Component</th><th>Tool</th><th>Device</th><th>OS</th></tr></thead><tbody>
        ${log.d.items.map((e, i) => html`<tr key=${i}><td class="mut sm" title=${new Date(e.ts * 1000).toISOString()}>${ago(e.ts)}</td><td>${e.actor}</td><td><span class=${"badge " + ({ use: "blue", install: "green", error: "red", update: "orange" }[e.kind] || "")}>${e.kind}</span></td><td><a href=${"#/package/" + e.package}>${e.package}</a>${e.version ? html` <span class="mut sm">${e.version}</span>` : ""}</td><td class="mono sm">${e.component || ""}</td><td class="sm">${e.source}</td><td class="sm mut">${e.host || ""}</td><td class="sm mut">${e.os || ""}</td></tr>`)}</tbody></table></div>
        <div class="row"><button class="btn sec sm" disabled=${f.page <= 1} onClick=${() => nav(dashHash({ ...f, page: f.page - 1 }))}>Previous</button><span class="sm mut">Page ${log.d.page} of ${Math.max(1, Math.ceil(log.d.total / log.d.per_page))}</span><button class="btn sec sm" disabled=${f.page * log.d.per_page >= log.d.total} onClick=${() => nav(dashHash({ ...f, page: f.page + 1 }))}>Next</button></div>`
        : html`<${Empty} t="No events match" d="Widen the period or clear a filter." />`}</div>`)}</div>`;
}

// ---------- usage (tokens and estimated cost, per person and per group; uploaded by the CLI after each answer turn)
const USAGE_KEYS = ["scope", "group", "tool", "model", "user"];
const usageParams = () => { const q = new URLSearchParams((store.route.split("?")[1]) || ""); const o = { days: +q.get("days") || 30, from: q.get("from") || "", to: q.get("to") || "", tab: q.get("tab") || "summary", rank: q.get("rank") || "cost", range: ["today", "month"].includes(q.get("range")) ? q.get("range") : "" }; USAGE_KEYS.forEach((k) => (o[k] = q.get(k) || "")); o.scope = o.scope === "groups" ? "groups" : "me"; return o; };
const usageHash = (o) => { const q = new URLSearchParams(); if (o.range) q.set("range", o.range); else if (o.from || o.to) { o.from && q.set("from", o.from); o.to && q.set("to", o.to); } else if (o.days !== 30) q.set("days", o.days); USAGE_KEYS.forEach((k) => o[k] && !(k === "scope" && o[k] === "me") && q.set(k, o[k])); if (o.tab !== "summary") q.set("tab", o.tab); if (o.rank !== "cost") q.set("rank", o.rank); const t = q.toString(); return "/usage" + (t ? "?" + t : ""); };
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);
const RANGES = { today: () => [utcDay(), utcDay()], month: () => [utcDay().slice(0, 8) + "01", utcDay()] };   // resolved on every load, so a saved link keeps meaning "today"
const usd = (v) => "$" + (v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(3));
const RANKS = [["cost", "Cost"], ["tokens", "Tokens"], ["requests", "Requests"], ["inp", "Input"], ["outp", "Output"], ["cache_write", "Cache write"], ["cache_read", "Cache read"], ["cache_hit", "Cache rate"]];
const UCOL = { cost: "var(--orange)", tokens: "var(--blue)", requests: "var(--green)", inp: "var(--blue)", outp: "var(--blue)", cache_write: "var(--orange)", cache_read: "var(--green)", cache_hit: "var(--green)" };
const usdAxis = (v) => "$" + (v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(0) : v.toFixed(1));
const ufmt = (k) => (k === "cost" ? usd : k === "cache_hit" ? (v) => Math.round(v * 100) + "%" : fmt);
const uval = (r, k) => (k === "cost" ? usd(r.cost || 0) : k === "cache_hit" ? Math.round((r.cache_hit || 0) * 100) + "%" : fmt(r[k] || 0));

// a tiny trend line for a KPI card: one value per day, newest on the right
function Spark({ vals, color }) {
  const n = vals.length; if (!n) return null; const W = 120, H = 34, mx = Math.max(1e-9, ...vals), x = (i) => (n < 2 ? W - 4 : 3 + i * (W - 7) / (n - 1)), y = (v) => H - 4 - (H - 8) * v / mx;
  const line = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  return html`<svg class="spark" viewBox=${`0 0 ${W} ${H}`} aria-hidden="true" style="width:100%;height:auto;display:block;margin-top:6px">${n > 1 && html`<path d=${line + `L${x(n - 1)},${H}L${x(0)},${H}Z`} fill=${color} fill-opacity=".14"/>`}${n > 1 && html`<path d=${line} fill="none" stroke=${color} stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`}<circle cx=${x(n - 1)} cy=${y(vals[n - 1])} r="2.6" fill=${color}/></svg>`;
}

function UsageTable({ rows, name, sub, rank, onRank, empty }) {
  const sorted = [...(rows || [])].sort((a, b) => (b[rank] || 0) - (a[rank] || 0)), mx = Math.max(1e-9, ...sorted.map((r) => r[rank]));
  if (!sorted.length) return html`<p class="mut sm">${empty || "No usage in this view."}</p>`;
  return html`<div class="tscroll"><table><thead><tr><th>#</th><th>${name.label}</th>${RANKS.map(([k, l]) => html`<th key=${k} style="text-align:right"><button class=${"chip" + (rank === k ? " on" : "")} aria-pressed=${rank === k} onClick=${() => onRank(k)} title=${"Rank by " + l.toLowerCase()}>${l}${rank === k ? " ↓" : ""}</button></th>`)}<th style="width:22%"></th></tr></thead>
    <tbody>${sorted.map((r, i) => html`<tr key=${name.key(r)}><td class="mut sm">${i + 1}</td><td>${name.cell(r)}${sub ? html`<div class="xs mut3">${sub(r)}</div>` : ""}</td>${RANKS.map(([k]) => html`<td key=${k} class=${k === rank ? "" : "mut"} style="text-align:right;font-variant-numeric:tabular-nums">${uval(r, k)}</td>`)}<td><span class="ht"><i style=${`width:${Math.max(2, r[rank] / mx * 100)}%;background:${UCOL[rank]}`}></i></span></td></tr>`)}</tbody></table></div>`;
}


const pk = (n) => (n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n || 0));
const dur = (m) => (m < 1 ? "<1m" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0") + "m" : Math.floor(m / 1440) + "d");
const HINT_ICON = { warn: "var(--orange)", info: "var(--blue)" };

function UsageHints({ hints, onOpen }) {
  if (!hints.length) return html`<p class="mut sm">No hints: nothing stands out in this view.</p>`;
  return html`<div class="stack" style="gap:10px">${hints.map((h) => html`<div class="card" key=${h.id} style=${`border-left:4px solid ${HINT_ICON[h.level]};padding:14px 16px`}>
    <div class="row" style="gap:10px"><b>${h.title}</b><span class="sp"></span>${h.amount ? html`<span class="badge">${usd(h.amount)} affected</span>` : ""}<span class="xs mut3">${h.count} ${h.count === 1 ? "session" : "sessions"}</span></div>
    <p class="sm mut" style="margin:6px 0 0">${h.detail}</p></div>`)}</div>`;
}

function UsageSessions({ qs, rank, f, go, who }) {
  const [tick] = useState(0); const [by, setBy] = useState("cost");
  const d = useLoad(() => api("/usage/sessions?" + qs + "&limit=100"), [qs, tick]);
  if (d.loading && !d.d) return html`<${Skels} n=3 />`; if (d.e) return html`<${Err} e=${d.e} />`;
  const D = d.d, t = D.totals || {}, rows = [...D.sessions].sort((a, b) => b[by] - a[by]), mx = Math.max(1, ...rows.map((r) => r.peak));
  const col = (k, l) => html`<th style="text-align:right"><button class=${"chip" + (by === k ? " on" : "")} aria-pressed=${by === k} onClick=${() => setBy(k)}>${l}${by === k ? " ↓" : ""}</button></th>`;
  return html`<div class="stack">
    <div class="kpis">${[["Sessions", fmt(t.sessions || 0), "in this view"], ["Peak context", pk(t.peak || 0), `median ${pk(t.median_peak || 0)}`], ["Over 150k context", String(t.big_sessions || 0), "sessions to compact"], ["Avg requests", String(t.avg_requests || 0), "per session"]]
      .map(([l, v, n]) => html`<div class="card stat" key=${l}><span>${l}</span><b>${v}</b><span class="xs mut3">${n}</span></div>`)}</div>
    <div class="card stack"><div class="row"><h3>Usage hints</h3><span class="sp"></span><span class="xs mut3">from the numbers of the sessions below</span></div><${UsageHints} hints=${D.hints || []} /></div>
    <div class="card stack"><div class="row"><h3>Sessions</h3><span class="sp"></span><span class="xs mut3">${D.truncated ? "top 100 shown · " : ""}no titles or folders leave a machine, a session is its short id</span></div>
      ${rows.length ? html`<div class="tscroll"><table><thead><tr><th>Session</th>${f.scope === "groups" ? html`<th>Person</th>` : ""}<th>Model</th>${col("cost", "Cost")}${col("peak", "Peak context")}${col("requests", "Requests")}${col("cache_hit", "Cache hit")}${col("minutes", "Length")}<th>Flags</th></tr></thead>
        <tbody>${rows.map((r) => html`<tr key=${r.sid}><td><span class="mono sm">${r.id}</span><div class="xs mut3">${r.day} · ${r.tool}</div></td>${f.scope === "groups" ? html`<td>${who(r)}</td>` : ""}<td class="mono xs" style="max-width:9rem;overflow-wrap:anywhere">${r.model}</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${usd(r.cost)}</td>
          <td style="text-align:right"><div class="row" style="gap:6px;justify-content:flex-end;flex-wrap:nowrap"><span class="ht" style="width:3.2rem"><i style=${`width:${Math.max(2, r.peak / mx * 100)}%;background:${r.peak > 150000 ? "var(--red)" : "var(--blue)"}`}></i></span><b class=${r.peak > 150000 ? "" : "mut"} style="font-variant-numeric:tabular-nums">${pk(r.peak)}</b></div></td>
          <td style="text-align:right">${r.requests}</td><td style="text-align:right" class=${r.cache_hit < 0.5 ? "" : "mut"}>${Math.round(r.cache_hit * 100)}%</td><td style="text-align:right" class="mut">${dur(r.minutes)}</td>
          <td class="xs" style="white-space:nowrap">${r.big ? html`<span class="badge red" title=${r.big + " requests over 150k tokens of context"}>big ${r.big}</span>` : ""}${r.cold ? html` <span class="badge orange" title=${r.cold + " cache rebuilds after an idle gap"}>cold ${r.cold}</span>` : ""}${r.compact ? html` <span class="badge green" title="context was compacted">compact</span>` : ""}</td></tr>`)}</tbody></table></div>`
        : html`<${Empty} t="No sessions yet" d="Sessions appear after the next answer turn of Claude Code, or run “aihub usage-sync” on your machine." />`}</div></div>`;
}

// Group scope for the usage page. Empty selection in the URL = every group of mine; edits are drafted here and applied once.
function GroupPicker({ groups, picked, onApply }) {
  const ids = groups.map((g) => String(g.id)), key = picked.join(",") + "|" + ids.join(",");
  const base = () => new Set(picked.length ? picked.filter((x) => ids.includes(x)) : ids);
  const [open, setOpen] = useState(false); const [q, setQ] = useState(""); const [draft, setDraft] = useState(base);
  useEffect(() => { setDraft(base()); }, [key]);
  useEffect(() => { if (!open) return; const k = (e) => { if (e.key === "Escape") setOpen(false); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [open]);
  const cur = base(), fl = q.trim().toLowerCase(), rows = groups.filter((g) => !fl || g.name.toLowerCase().includes(fl));
  const change = (fn) => setDraft((d) => { const n = new Set(d); fn(n); return n; });
  const on = (g) => draft.has(String(g.id));
  const same = draft.size === cur.size && [...draft].every((x) => cur.has(x));
  const emit = (set) => onApply(set.size === ids.length ? "" : ids.filter((x) => set.has(x)).join(","));
  const names = groups.filter((g) => cur.has(String(g.id))).map((g) => g.name), all = cur.size === ids.length;
  const apply = () => { emit(draft); setOpen(false); };
  return html`<div class="gp"><div class="row gp-bar">
      <button type="button" class="btn sec sm gp-open" aria-expanded=${open} aria-controls="gp-panel" onClick=${() => setOpen(!open)}>Groups<b>${all ? "All " + ids.length : cur.size + " of " + ids.length}</b><svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style=${open ? "transform:rotate(180deg)" : ""}><path d="M2 4l4 4 4-4"/></svg></button>
      ${!all && names.slice(0, 4).map((n) => { const g = groups.find((x) => x.name === n); return html`<button type="button" key=${g.id} class="chip" title="Remove from the selection" onClick=${() => { const s2 = new Set(cur); s2.delete(String(g.id)); emit(s2.size ? s2 : new Set(ids)); }}>${n} <span aria-hidden="true">✕</span><span class="sr">remove ${n}</span></button>`; })}
      ${!all && names.length > 4 && html`<span class="xs mut3">+${names.length - 4} more</span>`}
      ${!all && html`<button type="button" class="chip" onClick=${() => onApply("")}>Reset to all</button>`}</div>
    ${open && html`<div class="gp-panel" id="gp-panel" role="group" aria-label="Choose groups">
      <div class="gp-tools"><div class="gp-find"><${Search} value=${q} onInput=${setQ} ph=${"Filter " + ids.length + " groups"} /></div>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((g) => n.add(String(g.id))))}>Select all${fl ? " shown" : ""}</button>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((g) => n.delete(String(g.id))))}>Clear${fl ? " shown" : ""}</button>
        <button type="button" class="btn sec sm" onClick=${() => change((n) => rows.forEach((g) => { const i = String(g.id); n.has(i) ? n.delete(i) : n.add(i); }))}>Invert</button></div>
      <div class="gp-list" tabindex="0" role="region" aria-label="Groups, scrollable">${rows.map((g) => html`<label class=${"gp-row" + (on(g) ? " on" : "")} key=${g.id}>
          <input type="checkbox" class="chk" checked=${on(g)} onChange=${() => change((n) => { const i = String(g.id); n.has(i) ? n.delete(i) : n.add(i); })} />
          <span class="gp-n">${g.name}</span><span class="xs mut3">${plural(g.members, "member")}</span>
          <button type="button" class="gp-only" title=${"Only " + g.name} onClick=${() => setDraft(new Set([String(g.id)]))}>Only</button></label>`)}
        ${!rows.length && html`<p class="kn-none">No group matches “${q}”.</p>`}</div>
      <div class="gp-foot"><span class="sm mut" aria-live="polite">${draft.size} of ${ids.length} selected${draft.size === 0 ? " · pick at least one" : ""}</span><span class="sp"></span>
        <button type="button" class="btn sec sm" onClick=${() => { setDraft(base()); setOpen(false); }}>Cancel</button>
        <button type="button" class="btn sm" disabled=${same || draft.size === 0} onClick=${apply}>Apply</button></div></div>`}</div>`;
}

// usage report: summary + analysis -> over time -> tools -> models -> people (full, with tools per person) -> groups -> sessions + hints -> daily
function usageReportHtml(D, S, f, scopeText, filterText, brand) {
  const t = D.totals || {}, n = rN, S0 = S || { sessions: [], hints: [], totals: {} }, st = S0.totals || {};
  const have = Object.fromEntries((D.daily || []).map((d) => [d.date, d])), days = [];     // the server sends only days with usage: fill the gaps with zeros
  for (let x = new Date(D.filters.from + "T00:00:00Z"), end = new Date(D.filters.to + "T00:00:00Z"); x <= end && days.length < 400; x.setUTCDate(x.getUTCDate() + 1)) {
    const k = x.toISOString().slice(0, 10); days.push(have[k] || { date: k, requests: 0, inp: 0, outp: 0, cache_write: 0, cache_read: 0, tokens: 0, cost: 0, cache_hit: 0 }); }
  const m$ = (v) => "$" + (+v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(+v || 0) < 1 ? 4 : 2 });
  const hit = (r) => ((r.cache_hit || 0) * 100).toFixed(0) + "%", per = (r) => (r.requests ? m$(r.cost / r.requests) : "–");
  const who = (r) => (r.display_name && r.display_name !== r.username ? `${r.display_name} (${r.username})` : r.username);
  const byCost = (xs) => [...(xs || [])].sort((a, b) => (b.cost || 0) - (a.cost || 0) || (b.tokens || 0) - (a.tokens || 0));
  const tools = byCost(D.by_tool), models = byCost(D.by_model), people = byCost(D.by_user), groups = byCost(D.by_group), ut = D.by_user_tool || [];
  const sess = S0.sessions || [], sessBy = (k) => sess.reduce((m, s) => ((m[s[k]] = (m[s[k]] || 0) + 1), m), {});
  const sessUser = sessBy("username"), sessTool = sessBy("tool");
  const toolPeople = ut.reduce((m, r) => ((m[r.tool] = (m[r.tool] || new Set()).add(r.username)), m), {});
  const active = days.filter((d) => d.requests), half = Math.floor(days.length / 2);
  const sumK = (xs, k) => xs.reduce((a, b) => a + (+b[k] || 0), 0);
  const F = [];
  F.push(`Estimated cost ${m$(t.cost)} for ${n(t.requests)} requests and ${n(t.tokens)} tokens over ${days.length} days (${active.length} with usage)${active.length ? `: ${m$(t.cost / active.length)} per active day` : ""}${t.requests ? `, ${m$(t.cost / t.requests)} and ${n(Math.round(t.tokens / t.requests))} tokens per request` : ""}.`);
  if (half >= 2) { const a = sumK(days.slice(0, half), "cost"), b = sumK(days.slice(half), "cost"); if (a || b) F.push(`Spend is ${!a ? "new in the second half" : b > a * 1.1 ? "rising" : b < a * 0.9 ? "falling" : "steady"}: ${m$(b)} in the second half of the period vs ${m$(a)} in the first${a ? ` (${b >= a ? "+" : "−"}${Math.abs(Math.round((b - a) / a * 100))}%)` : ""}.`); }
  const peak = days.reduce((a, d) => ((+d.cost || 0) > (a.cost || 0) ? d : a), {}); if (peak.date) F.push(`Most expensive day: ${peak.date} with ${m$(peak.cost)} (${n(peak.requests)} requests).`);
  if (t.tokens) F.push(`Token mix: input ${rPc(t.inp, t.tokens)}, output ${rPc(t.outp, t.tokens)}, cache write ${rPc(t.cache_write, t.tokens)}, cache read ${rPc(t.cache_read, t.tokens)}. Cache rate ${hit(t)}: ${t.cache_hit >= 0.7 ? "healthy, most input is served from the cache" : t.cache_hit >= 0.5 ? "moderate, some sessions rebuild their cache" : "low, sessions often rebuild the prompt cache (see the hints below)"}.`);
  if (tools.length) F.push(`${n(tools.length)} ${tools.length === 1 ? "tool" : "tools"} in use. ${tools.map((x) => `${x.tool}: ${m$(x.cost)} (${rPc(x.cost, t.cost)} of cost), ${n(x.requests)} requests${toolPeople[x.tool] ? `, ${n(toolPeople[x.tool].size)} ${toolPeople[x.tool].size === 1 ? "person" : "people"}` : ""}`).join("; ")}.`);
  if (models.length) { const prem = models.filter((m) => /opus/i.test(m.model)), pc = sumK(prem, "cost"); F.push(`${n(models.length)} models; the costliest is ${models[0].model} (${rPc(models[0].cost, t.cost)} of cost, ${n(models[0].requests)} requests).${prem.length ? ` Opus-class models account for ${rPc(pc, t.cost)} of cost.` : ""}`); }
  if (f.scope === "groups" && people.length) { const top3 = sumK(people.slice(0, 3), "cost"), costs = people.map((p) => p.cost || 0).sort((a, b) => a - b);
    F.push(`${n(people.length)} people with usage${D.members ? ` of ${n(D.members.length)} members` : ""}. ${who(people[0])} spent the most (${m$(people[0].cost)}, ${rPc(people[0].cost, t.cost)}); the top ${Math.min(3, people.length)} account for ${rPc(top3, t.cost)}. Average ${m$(t.cost / people.length)} per person, median ${m$(costs[costs.length >> 1])}.`); }
  if (st.sessions) F.push(`${n(st.sessions)} sessions, ${m$((st.cost || 0) / st.sessions)} each on average, ${st.avg_requests} requests per session; ${n(st.big_sessions || 0)} went over 150k tokens of context (median peak ${n(st.median_peak || 0)}), ${n(st.cold || 0)} cache rebuilds after idle gaps.`);
  if ((S0.hints || []).length) F.push(`${S0.hints.length} usage ${S0.hints.length === 1 ? "hint applies" : "hints apply"}, touching ${m$(sumK(S0.hints, "amount"))} of cost: ${S0.hints.map((h) => h.title.toLowerCase()).join(", ")}.`);
  if (t.unpriced) F.push(`${n(t.unpriced)} requests use a model with no known price and are not in the cost.`);
  const kpi = (l, v, s) => `<div class="kpi"><span>${l}</span><b>${v}</b><em>${rEsc(s)}</em></div>`;
  const tokCells = (r) => [[n(r.requests)], [n(r.inp)], [n(r.outp)], [n(r.cache_write)], [n(r.cache_read)], [n(r.tokens)], [hit(r)], [m$(r.cost)], [rPc(r.cost, t.cost)], [per(r)]];
  const tokHead = [">Requests", ">Input", ">Output", ">Cache write", ">Cache read", ">Tokens", ">Cache hit", ">Cost", ">Share", ">Per request"];
  const now = rNow(), trunc = S0.truncated ? ` (the ${n(sess.length)} costliest of ${n(st.sessions)})` : "";
  const head = `<header><div class="meta">${rEsc(brand.name || "AI Hub")}</div><h1>Token usage report</h1><div class="meta">${rEsc(scopeText)} · Period ${rEsc(D.filters.from)} to ${rEsc(D.filters.to)} (UTC days) · Generated ${now}</div><div class="meta">${filterText.length ? "Filters: " + rEsc(filterText.join(" · ")) : "No filters"} · cost is an estimate from list prices</div></header>`;
  const body = `<section><h2><b>1</b>Summary and analysis</h2>
<div class="kpis">${kpi("Est. cost", m$(t.cost), "list-price estimate")}${kpi("Tokens", n(t.tokens), "input + output + cache")}${kpi("Requests", n(t.requests), "model calls")}${kpi("Sessions", n(st.sessions || 0), "in this view")}${f.scope === "groups" ? kpi("People", n(D.people || 0), "with usage") : kpi("Per request", per(t), "average")}</div>
<div class="kpis">${kpi("Input", n(t.inp), rPc(t.inp, t.tokens) + " of tokens")}${kpi("Output", n(t.outp), rPc(t.outp, t.tokens) + " of tokens")}${kpi("Cache write", n(t.cache_write), rPc(t.cache_write, t.tokens) + " of tokens")}${kpi("Cache read", n(t.cache_read), rPc(t.cache_read, t.tokens) + " of tokens")}${kpi("Cache rate", hit(t), "cache read ÷ all input")}</div>
${rFindings(F)}</section>
<section><h2><b>2</b>Over time</h2><h3>Estimated cost per day</h3>${rLine(days, ["cost"], { cost: "#c26a00" }, (v) => "$" + (v >= 10 ? Math.round(v) : v.toFixed(2)), { cost: "Est. cost" })}
<h3>Tokens per day</h3>${rLine(days, ["inp", "outp", "cache_write", "cache_read"], { inp: "#0a64d6", outp: "#c9302c", cache_write: "#c26a00", cache_read: "#1a8f43" }, (v) => fmt(v), { inp: "Input", outp: "Output", cache_write: "Cache write", cache_read: "Cache read" })}</section>
<section class="pb"><h2><b>3</b>Tools analysis</h2>${rTable(["Tool", ...tokHead, ">People", ">Sessions"], tools.map((x) => rRow([rEsc(x.tool) + rBar(t.cost ? x.cost / t.cost : 0, "#c26a00"), ...tokCells(x), [toolPeople[x.tool] ? n(toolPeople[x.tool].size) : "–"], [n(sessTool[x.tool] || 0)]])), "tight")}
<h3>Models</h3>${rTable(["Tool", "Model", ...tokHead], models.map((x) => rRow([rEsc(x.tool), `<span class="mono">${rEsc(x.model)}</span>`, ...tokCells(x)])), "tight")}</section>
<section class="pb"><h2><b>4</b>People</h2><p class="mut small">${f.scope === "groups" ? `Everyone with usage in the chosen groups and filters (${n(people.length)}), each person once, ranked by cost.` : "Your own usage on all your devices."}</p>
${rTable(["#", "Person", ...tokHead, ">Sessions"], people.map((x, i) => rRow([[i + 1], rEsc(who(x)) + rBar(t.cost ? x.cost / t.cost : 0, "#1a8f43"), ...tokCells(x), [n(sessUser[x.username] || 0)]])), "tight")}
<h3>Tools per person</h3>${rTable(["Person", "Tool", ">Requests", ">Tokens", ">Cache hit", ">Cost", ">Share of person"], people.flatMap((p) => byCost(ut.filter((r) => r.username === p.username)).map((r, i) => rRow([i ? "" : rEsc(who(p)), rEsc(r.tool), [n(r.requests)], [n(r.tokens)], [hit(r)], [m$(r.cost)], [rPc(r.cost, p.cost)]]))), "tight")}
${groups.length ? `<h3>Groups</h3><p class="mut small">A person in two groups counts in both rows, once in the totals.</p>${rTable(["Group", ">Members", ">Requests", ">Tokens", ">Cache hit", ">Cost", ">Share", ">Per request"], groups.map((g) => rRow([rEsc(g.name), [n(g.members)], [n(g.requests)], [n(g.tokens)], [hit(g)], [m$(g.cost)], [rPc(g.cost, t.cost)], [per(g)]])), "tight")}` : ""}</section>
<section class="pb"><h2><b>5</b>Sessions and hints</h2>
<div class="kpis">${kpi("Sessions", n(st.sessions || 0), "in this view")}${kpi("Peak context", n(st.peak || 0), "median " + n(st.median_peak || 0))}${kpi("Over 150k context", n(st.big_sessions || 0), "sessions to compact")}${kpi("Avg requests", String(st.avg_requests || 0), "per session")}${kpi("Cold rebuilds", n(st.cold || 0), "after idle gaps")}</div>
<h3>Usage hints</h3>${(S0.hints || []).length ? S0.hints.map((h) => `<div class="hint ${h.level === "warn" ? "" : "info"}"><b>${rEsc(h.title)}</b> <span class="mut small">· ${n(h.count)} ${h.count === 1 ? "session" : "sessions"}${h.amount ? " · " + m$(h.amount) + " affected" : ""}</span><div>${rEsc(h.detail)}</div>${(h.sessions || []).length ? `<div class="mono mut">${h.sessions.map(rEsc).join(" ")}</div>` : ""}</div>`).join("") : `<p class="mut">No hints: nothing stands out in this view.</p>`}
<h3>Every session${trunc}</h3>${rTable(["Session", "Day", ...(f.scope === "groups" ? ["Person"] : []), "Tool", "Model", ">Requests", ">Peak context", ">Cache hit", ">Length", ">Cost", "Flags"], sess.map((r) => rRow([`<span class="mono">${rEsc(r.id)}</span>`, r.day, ...(f.scope === "groups" ? [rEsc(who(r))] : []), rEsc(r.tool), `<span class="mono">${rEsc(r.model)}</span>`, [n(r.requests)], [n(r.peak)], [hit(r)], [dur(r.minutes)], [m$(r.cost)], [r.big ? `<span class="flag">big ${r.big}</span>` : "", r.cold ? `<span class="flag">cold ${r.cold}</span>` : "", r.compact ? `<span class="flag">compact</span>` : ""].join("")])), "tight")}</section>
<section class="pb"><h2><b>6</b>Appendix: every day</h2>${rTable(["Date", ">Requests", ">Input", ">Output", ">Cache write", ">Cache read", ">Tokens", ">Cache hit", ">Cost"], days.map((d) => rRow([d.date, [n(d.requests)], [n(d.inp)], [n(d.outp)], [n(d.cache_write)], [n(d.cache_read)], [n(d.tokens)], [hit(d)], [m$(d.cost)]])), "tight")}</section>
<section><h2><b>7</b>Notes</h2><ul class="small"><li>Usage is uploaded by the CLI after each answer turn (or by “aihub usage-sync”); days are UTC.</li><li>Cost is an estimate from list prices; requests on a model with no known price are counted but not priced.</li><li>Cache rate = cache read ÷ (input + cache write + cache read). Sessions carry no titles or folders: a session is its short id.</li><li>Every table is complete for the filters above${S0.truncated ? `, except the session list, which holds the ${n(sess.length)} costliest sessions (totals and hints use all ${n(st.sessions)})` : ""}.</li></ul></section>`;
  return rDoc((brand.name || "AI Hub") + " token usage " + D.filters.from + " to " + D.filters.to, head, body, brand, now);
}

function UsageHub() {
  const { me } = useStore(); const f = usageParams(); const [tick, setTick] = useState(0); const [open, setOpen] = useState(false); const [nd, setNd] = useState(String(f.days)); const [pdf, setPdf] = useState(false);
  const go = (patch) => nav(usageHash({ ...f, ...patch }));
  useEffect(() => setNd(String(f.days)), [f.days]);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 60000); return () => clearInterval(t); }, []);
  const signed = !!(me || tok());                          // the token is there at once; `me` arrives a round trip later and must not delay the first request
  const allowed = can("view_usage");                       // brand / account arrive after the first render: a load that decided "no" must run again once it flips
  const gl = useLoad(() => signed && allowed ? api("/usage/groups") : Promise.resolve(null), [signed, allowed]);
  const ser = new URLSearchParams(); ser.set("scope", f.scope); if (f.range) { const [a, b] = RANGES[f.range](); ser.set("from", a); ser.set("to", b); } else if (f.from || f.to) { f.from && ser.set("from", f.from); f.to && ser.set("to", f.to); } else ser.set("days", f.days); USAGE_KEYS.slice(1).forEach((k) => f[k] && ser.set(k, f[k]));
  const qs = ser.toString();
  const d = useLoad(() => signed && allowed ? api("/usage?" + qs) : Promise.resolve(null), [signed, allowed, qs, tick]);
  const one = f.range === "today" || (!!f.from && f.from === f.to);                   // a single day has no trend: the sparklines then show the last 7 days
  const q7 = new URLSearchParams(ser); q7.delete("from"); q7.delete("to"); q7.set("days", 7);
  const wk = useLoad(() => signed && allowed && one ? api("/usage?" + q7.toString()) : Promise.resolve(null), [signed, allowed, one, q7.toString(), tick]);
  if (!can("view_usage")) return html`<${Empty} t="No access" d="Your role doesn’t include token usage. Ask an admin to grant “Token usage” in Admin → Roles." />`;
  if (!signed) return html`<${Empty} t="Sign in to see usage" d="Usage is tied to your account. Sign in, then run “aihub login” on your machine." />`;
  const D = d.d && (d.d.scope || f.scope) === f.scope ? d.d : null;       // the answer for the OTHER scope (Me <-> My groups) lacks by_group etc.: wait for the new one instead of crashing
  const t = (D && D.totals) || {}, o = (D && D.options) || {}, groups = (gl.d && gl.d.groups) || [], custom = !f.range && !!(f.from || f.to), preset = !f.range && !custom && [7, 30, 90, 365].includes(f.days);
  const picked = f.group ? f.group.split(",").filter(Boolean) : [];
  const toggle = (id) => { const s = String(id); go({ group: (picked.includes(s) ? picked.filter((x) => x !== s) : [...picked, s]).join(",") }); };
  const sel = (k, label, opts, any) => html`<select class="field" aria-label=${label} value=${f[k]} onChange=${(e) => go({ [k]: e.target.value })}><option value="">${any}</option>${opts.map((x) => html`<option value=${x} key=${x} selected=${x === f[k]}>${x}</option>`)}</select>`;
  const who = (r) => r.display_name && r.display_name !== r.username ? r.display_name : r.username;
  const exportPdf = async () => {                         // the report also lists every session: fetched now, under the same scope and filters
    setPdf(true);
    try {
      const S = await api("/usage/sessions?" + qs + "&limit=5000");
      const gn = groups.filter((g) => !picked.length || picked.includes(String(g.id))).map((g) => g.name);
      const scopeText = f.scope === "groups" ? (picked.length ? "Groups: " : "All my groups: ") + gn.join(", ") : "My usage (" + ((me && me.username) || "me") + ")";
      printHtml(usageReportHtml(D, S, f, scopeText, USAGE_KEYS.slice(2).filter((k) => f[k]).map((k) => ({ tool: "Tool", model: "Model", user: "Person" })[k] + ": " + f[k]), store.brand || {}));
    } catch (e) { toast(e.message, 1); } finally { setPdf(false); }
  };
  const exportCsv = () => saveBlob(new Blob([["date,requests,input,output,cache_write,cache_read,cost", ...D.daily.map((x) => [x.date, x.requests, x.inp, x.outp, x.cache_write, x.cache_read, x.cost].join(","))].join("\n")], { type: "text/csv" }), `token-usage-${D.filters.from}_${D.filters.to}.csv`);
  const active = USAGE_KEYS.slice(2).filter((k) => f[k]);
  const days = D && D.daily ? D.daily : [], last = days[days.length - 1], td = last && D.filters.to === utcDay() && last.date === D.filters.to ? last : null;
  const trend = one && wk.d && wk.d.daily ? wk.d.daily : days, yd = one && trend.length > 1 ? trend[trend.length - 2] : null;
  const tabs = f.scope === "groups" ? [["summary", "Summary"], ["sessions", "Sessions & hints"], ["models", "Models"], ["people", "People"], ["groups", "Groups"]] : [["summary", "Summary"], ["sessions", "Sessions & hints"], ["models", "Models"]];
  const tab = tabs.some(([k]) => k === f.tab) ? f.tab : "summary";
  const modelRows = (D ? D.by_model : []).map((m) => ({ ...m, key: m.tool + "/" + m.model }));
  return html`<div class="stack"><div class="row"><h1>Usage</h1><span class="sp"></span>
      <div class="seg" role="group" aria-label="Whose usage"><button class=${f.scope === "me" ? "on" : ""} onClick=${() => go({ scope: "me", group: "", user: "", tab: "summary" })}>Me</button><button class=${f.scope === "groups" ? "on" : ""} onClick=${() => go({ scope: "groups", tab: "summary" })} disabled=${!groups.length && !gl.loading} title=${groups.length ? "" : "You are not in a group"}>My groups</button></div></div>
    <div class="row"><div class="seg" role="group" aria-label="Period"><button class=${f.range === "today" ? "on" : ""} onClick=${() => go({ range: "today", from: "", to: "" })}>Today</button><button class=${f.range === "month" ? "on" : ""} onClick=${() => go({ range: "month", from: "", to: "" })}>This month</button>${[7, 30, 90, 365].map((n) => html`<button key=${n} class=${preset && f.days === n ? "on" : ""} onClick=${() => go({ days: n, range: "", from: "", to: "" })}>${n === 365 ? "1y" : n + "d"}</button>`)}<button class=${!f.range && !preset ? "on" : ""} onClick=${() => setOpen(!open)} aria-expanded=${open}>Custom</button></div>
      ${!f.range && (open || !preset) && html`<form class="row" style="gap:6px" onSubmit=${(e) => { e.preventDefault(); const n = parseInt(nd, 10); if (n >= 1 && n <= 366) go({ days: n, range: "", from: "", to: "" }); }}><label class="sm mut" for="ud">Last</label><input id="ud" class="field" type="number" min="1" max="366" value=${nd} onInput=${(e) => setNd(e.target.value)} style="width:5.5rem" /><span class="sm mut">days</span><button class="btn sec sm" type="submit">Apply</button>
        <label class="sm mut" for="uf">or from</label><input id="uf" class="field" type="date" value=${f.from || (D && D.filters.from) || ""} max=${D && D.filters.to} onChange=${(e) => go({ from: e.target.value, range: "", to: f.to || (D && D.filters.to) || "" })} /><label class="sm mut" for="ut">to</label><input id="ut" class="field" type="date" value=${f.to || (D && D.filters.to) || ""} onChange=${(e) => go({ to: e.target.value, range: "", from: f.from || (D && D.filters.from) || "" })} /></form>`}
      <span class="sp"></span><button class="btn sec sm" onClick=${() => setTick(tick + 1)}>Refresh</button><button class="btn sec sm" onClick=${exportCsv} disabled=${!D || !D.daily}>Export CSV</button><button class="btn sec sm" onClick=${exportPdf} disabled=${!D || !D.daily || pdf} title="Full report of this view (summary, analysis, tools, models, every person and session): open the print dialog and choose Save as PDF">${pdf ? "Preparing…" : "Export PDF"}</button></div>
    ${f.scope === "groups" && groups.length > 0 && html`<${GroupPicker} groups=${groups} picked=${picked} onApply=${(g) => go({ group: g })} />`}
    <div class="row filters" role="group" aria-label="Filters">${sel("tool", "Tool", o.tools || [], "Any tool")}${sel("model", "Model", o.models || [], "Any model")}${f.scope === "groups" && sel("user", "Person", ((D && D.members) || []).map((m) => m.username), "Anyone")}</div>
    ${active.length > 0 && html`<div class="row" style="gap:8px" aria-label="Active filters">${active.map((k) => html`<button key=${k} class="chip" onClick=${() => go({ [k]: "" })}>${k}: <b>${f[k]}</b> ✕</button>`)}</div>`}
    ${d.loading && D && html`<div class="ubar" role="progressbar" aria-label="Loading"></div>`}
    ${!D && !d.e ? html`<${Skels} n=4 />` : d.e ? html`<${Err} e=${d.e} />` : D && D.empty ? html`<${Empty} t="No groups yet" d="You are not in a group. Ask a group owner to add you, or look at your own usage with “Me”." />` : D && html`<div class="stack" style=${d.loading ? "opacity:.55;transition:opacity .15s" : "transition:opacity .15s"} aria-busy=${!!d.loading}>
      <div class="kpis">${[["Est. cost", usd(t.cost || 0), td && days.length > 1 ? `today ${usd(td.cost)}` : yd ? `yesterday ${usd(yd.cost)}` : "list-price estimate", "cost", "var(--orange)"], ["Tokens", fmt(t.tokens || 0), "input + output + cache", "tokens", "var(--blue)"], ["Requests", fmt(t.requests || 0), td && days.length > 1 ? `today ${fmt(td.requests)}` : yd ? `yesterday ${fmt(yd.requests)}` : "model calls", "requests", "var(--green)"],
        f.scope === "groups" ? ["Active people", String(D.people || 0), "with usage in this view", null] : ["Per request", t.requests ? usd(t.cost / t.requests) : "–", t.requests ? `${fmt(Math.round(t.tokens / t.requests))} tokens each` : "no requests", null]].map(([l, v, n, k, c]) => html`<div class="card stat" key=${l}><span>${l}</span><b>${v}</b><span class="xs mut3">${n}</span>${k && html`<${Spark} vals=${trend.map((x) => x[k] || 0)} color=${c} />`}</div>`)}</div>
      <div class="kpis" aria-label="Token breakdown">${[["Input", "inp", "var(--blue)", "fresh input tokens"], ["Output", "outp", "var(--blue)", "generated tokens"], ["Cache write", "cache_write", "var(--orange)", "input stored in the cache"], ["Cache read", "cache_read", "var(--green)", "input served from the cache"], ["Cache rate", "cache_hit", "var(--green)", "cache read ÷ all input"]]
        .map(([l, k, c, n]) => html`<div class="card stat" key=${k}><span>${l}</span><b>${uval(t, k)}</b><span class="xs mut3">${k === "cache_hit" ? n : `${t.tokens ? Math.round((t[k] || 0) / t.tokens * 100) : 0}% of tokens · ${n}`}</span><${Spark} vals=${trend.map((x) => x[k] || 0)} color=${c} /></div>`)}</div>
      <p class="xs mut3">${D.filters.from} to ${D.filters.to} · UTC days · cost is an estimate from list prices${t.unpriced ? ` · ${fmt(t.unpriced)} requests use a model with no known price` : ""}</p>
      <div class="seg" role="tablist" style="align-self:flex-start">${tabs.map(([k, l]) => html`<button key=${k} role="tab" aria-selected=${tab === k} class=${tab === k ? "on" : ""} onClick=${() => go({ tab: k })}>${l}</button>`)}</div>
      ${tab === "summary" && html`<div class="stack"><div class="card stack"><div class="row"><h3>Per day</h3><span class="sp"></span><span class="xs mut3">estimated cost</span></div>${days.length && t.requests ? html`<${LineChart} daily=${days} series=${["cost"]} colors=${{ cost: "var(--orange)" }} f=${usdAxis} labels=${{ cost: "Est. cost" }} />` : html`<${Empty} t="No usage in this view" d="Widen the period, clear a filter, or run “aihub usage-sync” on your machine." />`}</div>
        <div class="card stack"><h3>Tokens per day</h3>${days.length && t.requests ? html`<${LineChart} daily=${days} series=${["inp", "outp", "cache_write", "cache_read"]} colors=${{ inp: "var(--blue)", outp: "var(--red)", cache_write: "var(--orange)", cache_read: "var(--green)" }} labels=${{ inp: "Input", outp: "Output", cache_write: "Cache write", cache_read: "Cache read" }} />` : html`<p class="mut sm">No data.</p>`}</div>
        <div class="two"><div class="card stack"><h3>Top models</h3><${Bars} items=${[...modelRows].sort((a, b) => b[f.rank] - a[f.rank]).slice(0, 6).map((m) => ({ name: m.model, count: m[f.rank] }))} color=${UCOL[f.rank]} f=${ufmt(f.rank)} /></div>
          <div class="card stack"><h3>By tool</h3><${Donut} items=${(D.by_tool || []).map((x) => ({ name: x.tool, count: x[f.rank === "cache_hit" ? "cost" : f.rank] || 0 }))} f=${ufmt(f.rank === "cache_hit" ? "cost" : f.rank)} /></div></div>
        ${f.scope === "groups" && html`<div class="two"><div class="card stack"><h3>Top people</h3><${Bars} items=${[...(D.by_user || [])].sort((a, b) => b[f.rank] - a[f.rank]).slice(0, 6).map((u) => ({ name: who(u), count: u[f.rank] }))} color="var(--green)" f=${ufmt(f.rank)} /></div>
          <div class="card stack"><h3>Groups</h3><${Bars} items=${[...(D.by_group || [])].sort((a, b) => b[f.rank] - a[f.rank]).slice(0, 6).map((g) => ({ name: g.name, count: g[f.rank] }))} color="var(--blue)" f=${ufmt(f.rank)} /></div></div>`}
        <div class="row" style="gap:6px"><span class="sm mut">Rank by</span>${RANKS.map(([k, l]) => html`<button key=${k} class=${f.rank === k ? "chip on" : "chip"} aria-pressed=${f.rank === k} onClick=${() => go({ rank: k })}>${l}</button>`)}</div></div>`}
      ${tab === "sessions" && html`<${UsageSessions} qs=${qs} rank=${f.rank} f=${f} go=${go} who=${who} />`}
      ${tab === "models" && html`<div class="card stack"><div class="row"><h3>Model breakdown</h3><span class="sp"></span><span class="xs mut3">click a column to rank</span></div><${UsageTable} rows=${modelRows} rank=${f.rank} onRank=${(k) => go({ rank: k })} name=${{ label: "Model", key: (r) => r.key, cell: (r) => html`<span class="mono sm">${r.model}</span>` }} sub=${(r) => r.tool} /></div>`}
      ${tab === "people" && html`<div class="card stack"><div class="row"><h3>People</h3><span class="sp"></span><span class="xs mut3">ranked within the chosen groups, each person once</span></div><${UsageTable} rows=${D.by_user || []} rank=${f.rank} onRank=${(k) => go({ rank: k })} name=${{ label: "Person", key: (r) => r.username, cell: (r) => html`<a href=${"#" + usageHash({ ...f, user: r.username, tab: "summary" })}>${who(r)}</a>` }} sub=${(r) => (r.display_name && r.display_name !== r.username ? r.username : "")} /></div>`}
      ${tab === "groups" && html`<div class="card stack"><div class="row"><h3>Groups</h3><span class="sp"></span><span class="xs mut3">a person in two groups counts in both rows, once in the totals</span></div><${UsageTable} rows=${D.by_group || []} rank=${f.rank} onRank=${(k) => go({ rank: k })} name=${{ label: "Group", key: (r) => r.id, cell: (r) => html`<a href=${"#" + usageHash({ ...f, group: String(r.id), tab: "people" })}>${r.name}</a>` }} sub=${(r) => r.members + " members"} /></div>`}
    </div>`}</div>`;
}

// Top-right menu: a trigger plus a small panel of links. On phones the panel is always open inside the burger menu (CSS).
// ---------- spaces: documents, slides, reports, PDFs, sheets, dashboards. Address author@space-name, link #/s/author@space-name
const SKIND = { doc: "Doc", slides: "Slides", report: "Report", pdf: "PDF", sheet: "Sheet", dashboard: "Dashboard", html: "HTML page" };
const SK_ORDER = ["slides", "doc", "report", "dashboard", "sheet", "pdf", "html"];
const SK_HELP = ".pptx or an .html deck · .docx .md .txt · .html report or dashboard (or a .zip site) · .xlsx .csv · .pdf";
const hashQ = () => new URLSearchParams((location.hash.split("?")[1] || ""));
const setHashQ = (k, v) => { const [p, q] = location.hash.split("?"), ps = new URLSearchParams(q || ""); v == null ? ps.delete(k) : ps.set(k, v); history.replaceState(null, "", (p || "#/") + (ps.toString() ? "?" + ps : "")); };
const sendFile = (method, path, file, onProg) => new Promise((ok, no) => {          // raw body with upload progress
  const x = new XMLHttpRequest(); x.open(method, U("/api/v1" + path)); if (tok()) x.setRequestHeader("Authorization", "Bearer " + tok());
  x.setRequestHeader("Content-Type", "application/octet-stream");
  x.upload.onprogress = (e) => e.lengthComputable && onProg && onProg(e.loaded / e.total);
  x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} x.status < 300 ? ok(j) : no(new Error(typeof j.detail === "string" ? j.detail : x.statusText || "Upload failed")); };
  x.onerror = () => no(new Error("Network error")); x.send(file);
});
const slugOf = (n) => String(n || "").replace(/\.(tar\.gz|[^.]+)$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 64);
const SK_SHORT = { doc: "DOC", slides: "PPT", report: "RPT", pdf: "PDF", sheet: "XLS", dashboard: "DSH", html: "WEB" };
const SpCard = ({ s, i = 0, onTag }) => html`<div class="card sp-card" style=${"--i:" + Math.min(i, 12) + ";--h:" + hue(s.slug)}>
  <a class="sp-tile" href=${"#/s/" + s.ref}><b>${SKIND[s.kind] || s.kind}</b>${s.visibility === "private" && html`<span class="badge orange">private</span>`}</a>
  <div class="sp-body"><h3><a href=${"#/s/" + s.ref}>${s.title || s.slug}</a></h3><p class="sp-ref">${s.ref}</p><p class="sp-desc">${s.description || ""}</p>
    ${(s.tags || []).length > 0 && html`<p class="sp-tags">${s.tags.slice(0, 4).map((t) => html`<button type="button" key=${t} onClick=${() => onTag && onTag(t)}>#${t}</button>`)}</p>`}
    <div class="meta"><span>${fmt(s.views)} views</span><span>${ago(s.updated)}</span></div></div></div>`;
// One dense row: the whole row opens the space (the title link stretches over it), tag and author are buttons above that layer.
const SpRow = ({ s, onTag, onOwner }) => html`<div class="sp-row" style=${"--h:" + hue(s.slug)}>
  <span class="sp-ico" aria-hidden="true">${SK_SHORT[s.kind] || "SP"}</span>
  <div class="sp-rm"><a class="sp-rt" href=${"#/s/" + s.ref}>${s.title || s.slug}</a>${s.visibility === "private" && html`<span class="badge orange">private</span>`}${s.comments > 0 && html`<span class="sp-cm-n" title="Comments">${s.comments} ${s.comments === 1 ? "comment" : "comments"}</span>`}
    <div class="sp-rs"><button type="button" class="sp-by" onClick=${() => onOwner(s.owner)}>${s.owner_name || s.owner}</button><span>${SKIND[s.kind] || s.kind}</span>${s.description && html`<span class="sp-rd">${s.description}</span>`}</div></div>
  <div class="sp-rtags">${(s.tags || []).filter((t) => t !== "aihub-chat").slice(0, 3).map((t) => html`<button type="button" key=${t} onClick=${() => onTag(t)}>#${t}</button>`)}</div>
  <span class="sp-rn" title="Views">${fmt(s.views)}</span><span class="sp-rt2" title=${new Date(s.updated * 1000).toLocaleString()}>${ago(s.updated)}</span></div>`;
const cleanTag = (t) => String(t || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const useTagHints = () => { const x = useLoad(() => api("/spaces/facets").catch(() => null), []); return ((x.d && x.d.tags) || []).filter((h) => h.tag !== "aihub-chat"); };
function TagInput({ value, onChange, hints = [], max = 12 }) {          // chips + a text box; the tags already used on this hub are offered below as you type
  const [t, setT] = useState("");
  const add = (x) => { const v = cleanTag(x); if (v && !value.includes(v) && value.length < max) onChange([...value, v]); setT(""); };
  const q = cleanTag(t), sug = hints.filter((h) => !value.includes(h.tag) && (!q || h.tag.includes(q))).slice(0, 8);
  return html`<div class="tg"><div class="tg-box">${value.map((x) => html`<span class="tg-c" key=${x}>#${x}<button type="button" aria-label=${"Remove tag " + x} onClick=${() => onChange(value.filter((y) => y !== x))}>×</button></span>`)}
      <input class="tg-in" value=${t} aria-label="Add a tag" placeholder=${value.length ? "" : "Type a tag, press Enter"} disabled=${value.length >= max}
        onInput=${(e) => { const v = e.target.value; if (/[,\s]$/.test(v) && cleanTag(v)) add(v); else setT(v); }}
        onKeyDown=${(e) => { if ((e.key === "Enter" || e.key === ",") && t.trim()) { e.preventDefault(); add(t); } else if (e.key === "Backspace" && !t && value.length) onChange(value.slice(0, -1)); }}
        onBlur=${() => t.trim() && add(t)} /></div>
    ${sug.length > 0 && html`<div class="tg-s" role="group" aria-label="Suggested tags"><span>${q ? "Matching" : "Suggested"}</span>${sug.map((h) => html`<button type="button" class="chip sm" key=${h.tag} onClick=${() => add(h.tag)}>#${h.tag}<i>${h.n}</i></button>`)}</div>`}</div>`;
}
function SpaceForm({ onDone, space, bare }) {         // create a space (or, with `space`, send a new version of it) from the browser
  const [file, setFile] = useState(null), [name, setName] = useState(""), [title, setTitle] = useState(""), [kind, setKind] = useState("auto"), [vis, setVis] = useState("public");
  const [view, setView] = useState("fit"), [pct, setPct] = useState(null), [drag, setDrag] = useState(false), [desc, setDesc] = useState(""), [note, setNote] = useState(""), [tags, setTags] = useState([]), hints = useTagHints();
  const pick = (f) => { if (!f) return; setFile(f); if (!space && !name) setName(slugOf(f.name)); if (!space && !title) setTitle(f.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ")); };
  const go = async (e) => {
    e.preventDefault(); if (!file) return toast("Choose a file first", 1);
    const q = new URLSearchParams({ filename: encodeURIComponent(file.name) });
    if (kind !== "auto") q.set("kind", kind);
    if (note.trim()) q.set("note", note.trim());
    if (!space) { if (name) q.set("name", name); if (title) q.set("title", title); if (desc) q.set("description", desc); if (tags.length) q.set("tags", tags.join(",")); q.set("visibility", vis); q.set("view", view); }
    setPct(0);
    try { const r = space ? await sendFile("PUT", "/spaces/" + space + "/content?" + q, file, setPct) : await sendFile("POST", "/spaces?" + q, file, setPct); toast(r.created ? "Space published" : "Space updated"); onDone(r.space); }
    catch (er) { toast(er.message, 1); setPct(null); }
  };
  return html`<form class=${"sp-form" + (bare ? "" : " card")} onSubmit=${go}>
    <label class=${"sp-drop" + (drag ? " on" : "")} onDragOver=${(e) => { e.preventDefault(); setDrag(true); }} onDragLeave=${() => setDrag(false)} onDrop=${(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files[0]); }}>
      <input type="file" onChange=${(e) => pick(e.target.files[0])} />
      <b>${file ? file.name : "Drop a file here or click to choose"}</b><span>${file ? (file.size / 1048576).toFixed(1) + " MB" : SK_HELP}</span></label>
    ${!space && html`<div class="sp-grid2">
      <label>Name<input class="field" value=${name} placeholder="q3-review" onInput=${(e) => setName(slugOf(e.target.value))} /><small>Your link will be <code>${(store.me && store.me.username) || "you"}@${name || "name"}</code></small></label>
      <label>Title<input class="field" value=${title} onInput=${(e) => setTitle(e.target.value)} /></label></div>
      <label>Description<input class="field" value=${desc} placeholder="One line shown on cards" onInput=${(e) => setDesc(e.target.value)} /></label>
      <div class="sp-f"><span>Tags</span><${TagInput} value=${tags} onChange=${setTags} hints=${hints} /></div>`}
    <div class="sp-grid2"><label>Kind<select class="field" value=${kind} onChange=${(e) => setKind(e.target.value)}><option value="auto">Detect from the file</option>${SK_ORDER.map((k) => html`<option value=${k}>${SKIND[k]}</option>`)}</select></label>
      ${!space && html`<label>Opens as<select class="field" value=${view} onChange=${(e) => setView(e.target.value)}><option value="fit">Fit the screen</option><option value="canvas">Canvas (inside the page)</option><option value="full">Full screen</option></select></label>`}</div>
    ${!space && html`<div class="row"><div class="seg" role="group" aria-label="Who can see it">${["public", "private"].map((v) => html`<button type="button" class=${vis === v ? "on" : ""} onClick=${() => setVis(v)}>${v === "public" ? "Public link" : "Private"}</button>`)}</div>
      <span class="sp-hint">${vis === "public" ? "Anyone with the link, signed in or not." : "Only you, plus people and groups you share it with."}</span></div>`}
    ${space && html`<label>Note for the version history<input class="field" value=${note} maxlength="500" placeholder="What changed (optional)" onInput=${(e) => setNote(e.target.value)} /></label>`}
    ${pct != null && html`<div class="ubar" style="position:static"><i style=${"width:" + Math.round(pct * 100) + "%"}></i></div>`}
    <div class="row"><button class="btn" disabled=${pct != null}>${pct != null ? "Uploading…" : space ? "Upload new version" : "Publish space"}</button><span class="sp-hint">or from a terminal: <code>aihub space publish ${file ? file.name : "FILE"}</code></span></div></form>`;
}
// A facet list in the filter rail: counts, an inline filter box once it is long, "Show all" past `cap` rows. `items` = [{id, label, n}].
function Facet({ title, items, sel, onPick, cap = 8, find }) {
  const [more, setMore] = useState(false), [f, setF] = useState("");
  if (!items.length && !sel) return null;
  const q = f.trim().toLowerCase(), list = q ? items.filter((x) => (x.label + " " + x.id).toLowerCase().includes(q)) : items;
  const shown = more || q ? list : list.slice(0, cap);
  const cur = sel && !shown.some((x) => x.id === sel) ? items.find((x) => x.id === sel) || { id: sel, label: sel, n: 0 } : null;
  return html`<section class="spf"><h3>${title}</h3>
    ${find && items.length > cap && html`<input class="field sm" type="search" placeholder=${"Filter " + title.toLowerCase() + "…"} value=${f} onInput=${(e) => setF(e.target.value)} aria-label=${"Filter " + title.toLowerCase()} />`}
    <ul class=${more || q ? "spf-l open" : "spf-l"}>${(cur ? [cur, ...shown] : shown).map((x) => html`<li key=${x.id}><button type="button" class=${sel === x.id ? "on" : ""} aria-pressed=${sel === x.id} onClick=${() => onPick(sel === x.id ? "" : x.id)}><span>${x.label}</span><i>${x.n}</i></button></li>`)}
      ${!list.length && html`<li class="spf-none">No match</li>`}</ul>
    ${!q && list.length > cap && html`<button type="button" class="spf-more" onClick=${() => setMore(!more)}>${more ? "Show less" : "Show all " + list.length}</button>`}</section>`;
}
const SP_DEF = { sort: "new", group: "date", view: "list", scope: "all" };
const SP_GROUPS = { date: "Date updated", kind: "Type", owner: "Author", none: "No grouping" };
const SP_SORTS = { new: "Recently updated", top: "Most viewed", name: "Name A–Z", old: "Oldest first" };
const DAY_BUCKETS = [["Today", 86400], ["Last 7 days", 7 * 86400], ["Last 30 days", 30 * 86400], ["Last 90 days", 90 * 86400]];
function dateGroup(t) {                              // bucket by age; older than a quarter = the year
  const age = Date.now() / 1000 - t;
  for (const [n, sec] of DAY_BUCKETS) if (age < sec) return n;
  return String(new Date(t * 1000).getFullYear());
}
function SpShowcase({ items }) {          // a row of suggested spaces (most viewed) that scrolls sideways
  const r = useRef(), by = (d) => { const el = r.current; if (el) el.scrollBy({ left: d * Math.max(240, el.clientWidth * 0.8), behavior: reduced ? "auto" : "smooth" }); };
  return html`<section class="sp-show" aria-label="Suggested spaces"><div class="sp-show-h"><h2>Suggested for you</h2><span class="sp"></span>
      <button type="button" class="ft-arw" aria-label="Scroll left" onClick=${() => by(-1)}><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 2 4 7l5 5"/></svg></button>
      <button type="button" class="ft-arw" aria-label="Scroll right" onClick=${() => by(1)}><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m5 2 5 5-5 5"/></svg></button></div>
    <div class="sp-show-t" ref=${r} tabindex="0" role="list">${items.map((s) => html`<a key=${s.ref} role="listitem" class="sp-sc" href=${"#/s/" + s.ref} style=${"--h:" + hue(s.slug)}>
        <span class="sp-sc-t"><b>${SKIND[s.kind] || s.kind}</b>${s.visibility === "private" && html`<span class="badge orange">private</span>`}</span>
        <span class="sp-sc-b"><strong>${s.title || s.slug}</strong><small>${s.owner_name || s.owner}</small><span class="sp-sc-m">${fmt(s.views)} views · ${ago(s.updated)}</span></span></a>`)}</div></section>`;
}
function Spaces() {
  const { me } = useStore(); const qs = hashQ(), pref = (k) => { try { return localStorage.getItem("aihub_sp_" + k); } catch { return null; } };
  const init = { q: qs.get("q") || "", kind: qs.get("kind") || "", tag: qs.get("tag") || "", owner: qs.get("owner") || "", scope: qs.get("tab") || SP_DEF.scope,
    sort: qs.get("sort") || SP_DEF.sort, group: qs.get("group") || pref("group") || SP_DEF.group, view: qs.get("view") || pref("view") || SP_DEF.view };
  const [f, setF] = useState(init), [mk, setMk] = useState(qs.get("new") === "1"), [rail, setRail] = useState(false);
  const [items, setItems] = useState([]), [total, setTotal] = useState(null), [busy, setBusy] = useState(true), [err, setErr] = useState(null);
  const set = (o) => setF((x) => ({ ...x, ...o }));
  const dq = debounced(f.q), scope = me ? f.scope : "all", group = f.group === "none" ? "" : f.group;
  const sort = group === "date" ? "new" : f.sort;                                  // grouping by date is the date order
  const pg = (extra = {}) => new URLSearchParams({ q: dq, kind: f.kind, tag: f.tag, owner: f.owner, sort, limit: 50, ...(group === "kind" || group === "owner" ? { group } : {}),
    ...(scope === "mine" ? { mine: "true" } : scope === "shared" ? { shared: "true" } : {}), ...extra });
  const key = pg().toString(), who = me && me.username;
  useEffect(() => {                                                                // filters changed: reload from the top, keep the old rows (dimmed) meanwhile
    let dead = false; setBusy(true); setErr(null);
    api("/spaces?" + key).then((r) => { if (!dead) { setItems(r.items); setTotal(r.total); } }).catch((e) => { if (!dead) setErr(e); }).finally(() => { if (!dead) setBusy(false); });
    return () => { dead = true; };
  }, [key, who]);
  const [more, setMore] = useState(false);
  const keyRef = useRef(key); keyRef.current = key;
  const loadMore = async () => {
    if (busy || more || items.length >= total) return; setMore(true);
    try { const r = await api("/spaces?" + key + "&offset=" + items.length); if (keyRef.current !== key) return; setItems((x) => { const seen = new Set(x.map((y) => y.ref)); return [...x, ...r.items.filter((y) => !seen.has(y.ref))]; }); setTotal(r.total); }
    catch (e) { toast(e.message, 1); } finally { setMore(false); }
  };
  const sentinel = useRef(); const lm = useRef(); lm.current = loadMore;
  useEffect(() => {                                                                // reaching the end of the list loads the next page
    const el = sentinel.current; if (!el || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver((e) => e[0].isIntersecting && lm.current(), { rootMargin: "400px" }); io.observe(el); return () => io.disconnect();
  }, [items.length, total]);
  useEffect(() => {                                                                // the address always says what you see, so a link can be shared
    const h = location.hash.split("?")[0], p = new URLSearchParams();
    for (const [k, v, d] of [["q", dq, ""], ["kind", f.kind, ""], ["tag", f.tag, ""], ["owner", f.owner, ""], ["tab", scope, "all"], ["sort", f.sort, SP_DEF.sort], ["group", f.group, SP_DEF.group], ["view", f.view, SP_DEF.view]]) if (v && v !== d) p.set(k, v);
    history.replaceState(null, "", h + (p.toString() ? "?" + p : ""));
    try { localStorage.setItem("aihub_sp_group", f.group); localStorage.setItem("aihub_sp_view", f.view); } catch {}
  }, [dq, f.kind, f.tag, f.owner, scope, f.sort, f.group, f.view]);
  const fx = useLoad(() => api("/spaces/facets?" + new URLSearchParams({ q: dq, kind: f.kind, tag: f.tag, owner: f.owner, ...(scope === "mine" ? { mine: "true" } : scope === "shared" ? { shared: "true" } : {}) })).catch(() => null), [dq, f.kind, f.tag, f.owner, scope, who]);
  const X = fx.d || { kinds: {}, owners: [], tags: [], scopes: {} }, nameOf = Object.fromEntries(X.owners.map((o) => [o.username, o.name || o.username]));
  useReveal();
  const active = [f.kind && ["Type", SKIND[f.kind] || f.kind, () => set({ kind: "" })], f.tag && ["Tag", "#" + f.tag, () => set({ tag: "" })], f.owner && ["Author", nameOf[f.owner] || f.owner, () => set({ owner: "" })], dq && ["Search", dq, () => set({ q: "" })]].filter(Boolean);
  const clear = () => set({ q: "", kind: "", tag: "", owner: "", scope: "all" });
  const filtered = active.length > 0 || scope !== "all";
  const ov = useLoad(() => api("/spaces/overview").catch(() => null), [who]), showcase = ((ov.d && ov.d.top) || []).slice(0, 10);
  const kinds = SK_ORDER.filter((k) => X.kinds[k] || f.kind === k).map((k) => ({ id: k, label: SKIND[k], n: X.kinds[k] || 0 }));
  const gkey = (s) => group === "date" ? dateGroup(s.updated) : group === "kind" ? SKIND[s.kind] || s.kind : group === "owner" ? s.owner_name || s.owner : "";
  const gcount = (s) => group === "kind" ? X.kinds[s.kind] : group === "owner" ? (X.owners.find((o) => o.username === s.owner) || {}).n : null;
  const groups = [];                                                               // consecutive rows with the same key share a header
  for (const s of items) { const k = gkey(s), g = groups[groups.length - 1]; if (g && g.k === k) g.items.push(s); else groups.push({ k, s, items: [s] }); }
  const onTag = (t) => set({ tag: t }), onOwner = (o) => set({ owner: o });
  const body = err ? html`<${Err} e=${err} />` : total == null ? html`<${Skels} n=${6} />`
    : !items.length ? html`<${Empty} t=${filtered ? "No spaces match" : "No spaces yet"} d=${filtered ? "Try other words or remove a filter." : me ? "Publish the first one with New space, or: aihub space publish deck.pptx" : "Sign in to publish the first one."} />`
    : html`<div class=${"sp-res" + (busy ? " busy" : "")}>${groups.map((g, gi) => html`<section class="sp-grp" key=${gi + g.k}>
        ${g.k && html`<h2 class="sp-gh"><span>${g.k}</span>${gcount(g.s) != null && html`<i>${gcount(g.s)}</i>`}</h2>`}
        ${f.view === "grid" ? html`<div class="grid">${g.items.map((s, i) => html`<${SpCard} key=${s.ref} s=${s} i=${i} onTag=${onTag} />`)}</div>`
          : html`<div class="sp-list">${g.items.map((s) => html`<${SpRow} key=${s.ref} s=${s} onTag=${onTag} onOwner=${onOwner} />`)}</div>`}</section>`)}
      <div ref=${sentinel} class="sp-end">${items.length < total ? html`<button class="btn sec" disabled=${more} onClick=${loadMore}>${more ? "Loading…" : "Show " + Math.min(50, total - items.length) + " more"}</button>` : total > 50 ? html`<span class="sp-hint">That is all ${total.toLocaleString()} spaces.</span>` : null}</div></div>`;
  return html`<div class="stack"><div class="kn-head"><div><h1>Spaces</h1><p class="lead">Slides, docs, reports, sheets and dashboards your team can open straight from a link.</p></div>
      ${me && can("create_spaces") && html`<button class="btn" aria-haspopup="dialog" onClick=${() => setMk(true)}>New space</button>`}</div>
    ${mk && html`<${Dlg} title="New space" cls="sp-new" onClose=${() => setMk(false)}><${SpaceForm} bare onDone=${(s) => nav("/s/" + s.ref)} /><//>`}
    ${!filtered && showcase.length > 0 && html`<${SpShowcase} items=${showcase} />`}
    <div class="spx"><aside class=${"spx-rail" + (rail ? " open" : "")} aria-label="Filters">
        ${me && html`<section class="spf"><h3>Show</h3><div class="seg spf-seg" role="group" aria-label="Scope">${[["all", "All"], ["mine", "Mine"], ["shared", "Shared"]].map(([v, l]) => html`<button type="button" key=${v} class=${scope === v ? "on" : ""} onClick=${() => set({ scope: v })}>${l}${X.scopes[v] != null && html` <i>${X.scopes[v]}</i>`}</button>`)}</div></section>`}
        <${Facet} title="Type" items=${kinds} sel=${f.kind} onPick=${(v) => set({ kind: v })} cap=${8} />
        <${Facet} title="Tags" items=${X.tags.filter((t) => t.tag !== "aihub-chat").map((t) => ({ id: t.tag, label: "#" + t.tag, n: t.n }))} sel=${f.tag} onPick=${(v) => set({ tag: v })} cap=${10} find=${true} />
        <${Facet} title="Authors" items=${X.owners.map((o) => ({ id: o.username, label: o.name || o.username, n: o.n }))} sel=${f.owner} onPick=${(v) => set({ owner: v })} cap=${8} find=${true} /></aside>
      <div class="spx-main">
        <div class="spx-bar"><${Search} value=${f.q} onInput=${(v) => set({ q: v })} ph="Search title, author, tag, description…" />
          <button type="button" class="btn sec spx-ft" aria-expanded=${rail} onClick=${() => setRail(!rail)}>Filters${filtered ? " ·" + (active.length + (scope !== "all" ? 1 : 0)) : ""}</button></div>
        <div class="spx-tools"><span class="spx-n" aria-live="polite">${total == null ? "Loading…" : total.toLocaleString() + (total === 1 ? " space" : " spaces") + (items.length < total ? " · showing " + items.length : "")}</span>
          <label>Group<select class="field sm" value=${f.group} onChange=${(e) => set({ group: e.target.value })}>${Object.entries(SP_GROUPS).map(([k, l]) => html`<option value=${k}>${l}</option>`)}</select></label>
          <label>Sort<select class="field sm" value=${group === "date" ? "new" : f.sort} disabled=${group === "date"} title=${group === "date" ? "Grouped by date, so newest first" : ""} onChange=${(e) => set({ sort: e.target.value })}>${Object.entries(SP_SORTS).map(([k, l]) => html`<option value=${k}>${l}</option>`)}</select></label>
          <div class="seg spx-view" role="group" aria-label="Layout">${[["list", "List"], ["grid", "Cards"]].map(([v, l]) => html`<button type="button" key=${v} class=${f.view === v ? "on" : ""} aria-pressed=${f.view === v} onClick=${() => set({ view: v })}>${l}</button>`)}</div></div>
        ${filtered && html`<div class="spx-act">${active.map(([k, v, rm]) => html`<button type="button" class="chip on" key=${k} onClick=${rm} title=${"Remove " + k.toLowerCase() + " filter"}>${k}: ${v} <span aria-hidden="true">×</span></button>`)}
          ${scope !== "all" && html`<button type="button" class="chip on" onClick=${() => set({ scope: "all" })}>${scope === "mine" ? "Mine" : "Shared with me"} <span aria-hidden="true">×</span></button>`}
          <button type="button" class="spx-clear" onClick=${clear}>Clear all</button></div>`}
        ${body}</div></div></div>`;
}
// ---- viewers
const SI = { canvas: "M3 5h14v10H3zM6 17.5h8", fit: "M3 10h14M6 7l-3 3 3 3M14 7l3 3-3 3", full: "M4 8V4h4M16 8V4h-4M4 12v4h4M16 12v4h-4", link: "M8.5 11.5l3-3M7.5 9L6 10.5a2.8 2.8 0 004 4L11.5 13M12.5 11L14 9.5a2.8 2.8 0 00-4-4L8.5 7", expand: "M11 4h5v5M16 4l-6 6M8 5H4v11h11v-4", down: "M10 3v9M6 9l4 4 4-4M4 16h12", gear: "M10 7a3 3 0 100 6 3 3 0 000-6zM10 2v2M10 16v2M2 10h2M16 10h2M4.6 4.6l1.4 1.4M14 14l1.4 1.4M4.6 15.4L6 14M14 6l1.4-1.4", share: "M15 5.5a2 2 0 100-.01M5 10a2 2 0 100-.01M15 14.5a2 2 0 100-.01M6.8 9l6.4-3M6.8 11l6.4 3", trash: "M4 6h12M8 6V4h4v2M6 6l1 10h8l1-10", chat: "M4 5h12v8H9l-4 3v-3H4z", clock: "M10 3a7 7 0 100 14 7 7 0 000-14zM10 6v4l3 2", cal: "M4 5h12v11H4zM4 8.5h12M7.5 3v3M12.5 3v3" };
const SIc = ({ d }) => html`<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${d} /></svg>`;
const TRN = ["fade", "slide", "zoom", "flip"];
// One slide = one sandboxed iframe on a fixed-size stage, keyed by slide number so a frame is never remounted; the neighbours load in the background.
// Kept deliberately plain: switching slides only flips which frame is visible (a 150 ms fade, or none).
function SpFrame({ d, idx, k, on }) {
  const s = d.slides[idx], body = d.source === "html" ? s.html.replace(/^<section class="/, '<section class="active present is-active current ') : s.html;
  return html`<div class=${"sp-fr " + (on ? "cur" : "off")}><div class="sp-fr-in" style=${`width:${d.w}px;height:${d.h}px;transform:translate(-50%,-50%) scale(${k})`}>
    <iframe sandbox="" scrolling="no" tabindex="-1" title=${"Slide " + (idx + 1)} width=${d.w} height=${d.h} srcdoc=${`<!doctype html><meta charset="utf-8"><base target="_blank"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;position:relative;font-family:sans-serif}${d.css}</style><body>${body}</body>`}></iframe></div></div>`;
}
function SlidePlayer({ d, st, mode, onSlide, jump }) {
  const n = d.slides.length, wrap = useRef(), [k, setK] = useState(1), [i, setI] = useState(() => Math.min(n - 1, Math.max(0, (+hashQ().get("slide") || 1) - 1)));
  const [play, setPlay] = useState(+st.autoplay > 0), down = useRef(null), last = useRef(0), swiped = useRef(false);
  useEffect(() => { const el = wrap.current; if (!el) return; let raf = 0; const f = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { const r = el.getBoundingClientRect(); if (r.width) setK(mode === "canvas" ? 1 : Math.min(r.width / d.w, r.height / d.h)); }); };
    f(); const ro = new ResizeObserver(f); ro.observe(el); return () => { cancelAnimationFrame(raf); ro.disconnect(); }; }, [d, mode]);
  const [hid, setHid] = useState(() => document.hidden);
  useEffect(() => { const f = () => setHid(document.hidden); document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);
  const go = useCallback((to, auto) => {
    if (!auto) setPlay(false);                                               // any manual move stops auto-advance (it used to keep running over the user's choice)
    const now = Date.now(); if (now - last.current < 160) return;            // one step per gesture: a held key or a long swipe cannot run through the deck
    const t = st.loop ? (to + n) % n : Math.max(0, Math.min(n - 1, to)); if (t === i) return;
    last.current = now; setI(t); setHashQ("slide", t ? t + 1 : null);
  }, [i, n, st.loop]);
  useEffect(() => { onSlide && onSlide(i + 1); }, [i]);                       // the comments panel anchors a new comment to the slide on screen
  useEffect(() => { if (jump && jump.n >= 1 && jump.n <= n) { setPlay(false); setI(jump.n - 1); setHashQ("slide", jump.n > 1 ? jump.n : null); } }, [jump]);
  useEffect(() => { if (!play || hid || !(+st.autoplay > 0)) return; const t = setTimeout(() => { if (i >= n - 1 && !st.loop) setPlay(false); else go(i + 1, true); }, st.autoplay * 1000); return () => clearTimeout(t); }, [play, hid, i, st.autoplay, go]);
  useEffect(() => {
    const key = (e) => { if (e.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target || {}).tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
      const m = { ArrowRight: 1, ArrowDown: 1, PageDown: 1, " ": 1, ArrowLeft: -1, ArrowUp: -1, PageUp: -1 }[e.key];
      if (m) { e.preventDefault(); go(i + m); } else if (e.key === "Home") go(0); else if (e.key === "End") go(n - 1); };
    addEventListener("keydown", key); return () => removeEventListener("keydown", key);
  }, [go, i, n]);
  const up = (e) => { const dx = e.clientX - (down.current ?? e.clientX); down.current = null; swiped.current = Math.abs(dx) > 40; if (swiped.current) go(i + (dx < 0 ? 1 : -1)); };
  const hit = (e) => { if (swiped.current) { swiped.current = false; return; } const r = e.currentTarget.getBoundingClientRect(), left = e.clientX - r.left < r.width / 3; go(i + (left ? -1 : 1)); };
  const shown = [...new Set([i - 1, i, i + 1].map((x) => (st.loop ? (x + n) % n : x)).filter((x) => x >= 0 && x < n))];
  const sty = mode === "canvas" ? `width:${d.w}px;height:${d.h}px` : mode === "fit" ? `aspect-ratio:${d.w}/${d.h};width:min(100%,calc((100vh - 140px) * ${d.w / d.h}));margin:0 auto` : "";
  return html`<div class=${"sp-player sp-p-" + mode}><div class="sp-cv"><div class=${"sp-slides sp-r-" + mode + (reduced || st.transition === "none" ? " nofx" : "")} ref=${wrap} style=${sty}>
      ${shown.map((x) => html`<${SpFrame} key=${x} d=${d} idx=${x} k=${k} on=${x === i} />`)}
      <div class="sp-hit" onClick=${hit} onPointerDown=${(e) => { down.current = e.clientX; }} onPointerUp=${up} onPointerCancel=${() => { down.current = null; }}></div>
      <div class="sp-pill" role="group" aria-label="Slide controls"><button aria-label="Previous slide" disabled=${i === 0 && !st.loop} onClick=${() => go(i - 1)}>‹</button><span aria-live="polite">${i + 1} <i>/</i> ${n}</span>
        <button aria-label="Next slide" disabled=${i === n - 1 && !st.loop} onClick=${() => go(i + 1)}>›</button>
        ${+st.autoplay > 0 && html`<button class="pp" aria-label=${play ? "Pause" : "Play"} onClick=${() => setPlay(!play)}>${play ? "❚❚" : "▶"}</button>`}</div>
      <div class="sp-prog"><i style=${"width:" + ((i + 1) / n) * 100 + "%"}></i></div></div></div></div>`;
}
function SheetView({ d }) {
  const [t, setT] = useState(0), [f, setF] = useState(""), [lim, setLim] = useState(300); const sh = d.sheets[t] || { rows: [] }, fl = f.trim().toLowerCase();
  const head = sh.rows[0] || [], body = sh.rows.slice(1).filter((r) => !fl || r.some((c) => String(c).toLowerCase().includes(fl))), w = Math.max(head.length, ...body.slice(0, 50).map((r) => r.length));
  return html`<div class="sp-sheet"><div class="row">${d.sheets.length > 1 && html`<div class="seg">${d.sheets.map((s, i) => html`<button key=${i} class=${t === i ? "on" : ""} onClick=${() => { setT(i); setLim(300); }}>${s.name}</button>`)}</div>`}
      <input class="field" type="search" style="max-width:260px" placeholder="Filter rows" value=${f} onInput=${(e) => { setF(e.target.value); setLim(300); }} /><span class="sp-hint">${body.length} rows${sh.cut ? ` (first ${sh.rows.length} of ${sh.total})` : ""}</span></div>
    <div class="sp-tw"><table><thead><tr><th class="n">#</th>${Array.from({ length: w }, (_, c) => html`<th key=${c}>${head[c] || ""}</th>`)}</tr></thead>
      <tbody>${body.slice(0, lim).map((r, ri) => html`<tr key=${ri}><td class="n">${ri + 2}</td>${Array.from({ length: w }, (_, c) => html`<td key=${c}>${r[c] || ""}</td>`)}</tr>`)}</tbody></table>
      ${body.length > lim && html`<button class="btn sec sm" onClick=${() => setLim(lim + 500)}>Show more</button>`}</div></div>`;
}
function FrameView({ s, rev }) {
  const u = useLoad(() => api("/spaces/" + s.ref + "/viewurl" + (rev ? "?rev=" + rev : "")), [s.ref, s.rev, rev]);
  if (!u.d) return u.e ? html`<${Err} e=${u.e} />` : html`<div class="skel" style="height:60vh"></div>`;
  return html`<iframe class="sp-frame" title=${s.title} src=${u.d.url} allow="fullscreen" allowfullscreen sandbox=${s.kind === "pdf" ? null : "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads allow-modals"}></iframe>`;
}
function Av({ n, t }) { return html`<span class=${"sp-av " + t} style=${"--h:" + hue(n)} aria-hidden="true">${t === "group" ? "#" : (n[0] || "?").toUpperCase()}</span>`; }
function Dlg({ title, onClose, cls = "", children }) {
  const r = useRef();
  useEffect(() => { const d = r.current; if (d && !d.open) d.showModal(); return () => { if (d && d.open) d.close(); }; }, []);   // native modal: top layer, so the page's transformed ancestors cannot trap it
  return html`<dialog class=${"dlg " + cls} ref=${r} aria-label=${title} onCancel=${(e) => { e.preventDefault(); onClose(); }} onClick=${(e) => { if (e.target === r.current) onClose(); }}>
    <div class="dlg-h"><h3>${title}</h3><button type="button" class="btn sec sm" onClick=${onClose} aria-label="Close">Close</button></div><div class="dlg-b">${children}</div></dialog>`;
}
const ACCESS = [["view", "can view"], ["comment", "can comment"], ["edit", "can edit"]];
const AccessOpts = () => ACCESS.map(([v, l]) => html`<option key=${v} value=${v}>${l}</option>`);
function SpaceShare({ s, onClose, onSaved }) {
  const [tick, setTick] = useState(0), [pick, setPick] = useState({}), [flt, setFlt] = useState(""), [type, setType] = useState(""), [acc, setAcc] = useState("view"), [busy, setBusy] = useState(false);
  const a = useLoad(() => api("/spaces/" + s.ref + "/access"), [s.ref, tick]);
  const all = useLoad(() => api("/groups/lookup?limit=500"), [s.ref]);
  const have = new Set(((a.d && a.d.access) || []).map((x) => x.type + ":" + x.name)), q = flt.trim().toLowerCase();
  const cand = [...((all.d && all.d.groups) || []).map((n) => ({ type: "group", name: n, label: n })), ...((all.d && all.d.users) || []).map((u) => ({ type: "user", name: u.username, label: u.display_name ? u.display_name + " (" + u.username + ")" : u.username }))]
    .filter((c) => c.name !== s.owner && !have.has(c.type + ":" + c.name) && (!q || c.label.toLowerCase().includes(q)));
  const key = (c) => c.type + ":" + c.name, chosen = Object.keys(pick).filter((k) => pick[k]);
  const toggle = (c) => setPick({ ...pick, [key(c)]: !pick[key(c)] });
  const share = async () => { setBusy(true);
    try { const items = chosen.map((k) => { const [type, ...r] = k.split(":"); return { type, name: r.join(":") }; });
      try { await api("/spaces/" + s.ref + "/access", { method: "PUT", body: { items, access: acc } }); }
      catch (er) { if (!/type must be/.test(er.message)) throw er;            // an older hub only knows {type, name}: share one by one
        for (const it of items) await api("/spaces/" + s.ref + "/access", { method: "PUT", body: { ...it, access: acc } }); }
      toast("Shared with " + items.length); setPick({}); setTick(tick + 1); }
    catch (er) { toast(er.message, 1); } setBusy(false); };
  const rm = async (x) => { try { await api("/spaces/" + s.ref + "/access/" + x.type + "/" + encodeURIComponent(x.name), { method: "DELETE" }); setTick(tick + 1); } catch (er) { toast(er.message, 1); } };
  const setLevel = async (x, access) => { try { await api("/spaces/" + s.ref + "/access", { method: "PUT", body: { type: x.type, name: x.name, access } }); setTick(tick + 1); } catch (er) { toast(er.message, 1); } };
  const shown = type ? cand.filter((c) => c.type === type) : cand, mine = (a.d && a.d.access) || [];
  const setPublic = async (v) => { try { onSaved && onSaved(await api("/spaces/" + s.ref, { method: "PATCH", body: { public_access: v } })); toast(v === "comment" ? "Signed-in people can comment now" : "The public can only view now"); } catch (er) { toast(er.message, 1); } };
  return html`<${Dlg} title="Who can open it" cls="sp-share" onClose=${onClose}><p class="sp-hint">${s.visibility === "public" ? "Public: anyone with the link can view it. Sharing below gives people more than that (comment or edit), and matters for viewing only if you make it private." : "Private: you, plus these people and groups."}</p>
    ${s.visibility === "public" && html`<div class="sp-prow sp-pubacc"><${Av} n="everyone" t="group" /><span class="sp-pn"><b>Signed-in visitors</b><small>Visitors who are not signed in can only view</small></span>
      <select class="field sm" value=${s.public_access || "view"} onChange=${(e) => setPublic(e.target.value)} aria-label="What signed-in visitors may do"><option value="view">can view</option><option value="comment">can comment</option></select></div>`}
    <div class="sp-tools"><input class="field" type="search" placeholder="Filter people and groups" value=${flt} onInput=${(e) => setFlt(e.target.value)} />
      <div class="sp-chips">${[["", "All"], ["user", "People"], ["group", "Groups"]].map(([k, l]) => html`<button type="button" key=${k} class=${"chip" + (type === k ? " on" : "")} onClick=${() => setType(k)}>${l}</button>`)}
        <button class="chip" type="button" onClick=${() => { const n = { ...pick }; shown.forEach((c) => { n[key(c)] = !shown.every((x) => pick[key(x)]); }); setPick(n); }} disabled=${!shown.length}>${shown.length && shown.every((c) => pick[key(c)]) ? "Clear" : "Select all"}</button></div></div>
    <ul class="sp-pick">${all.d ? shown.map((c) => html`<li key=${key(c)}><label class=${"sp-prow" + (pick[key(c)] ? " on" : "")}><input type="checkbox" checked=${!!pick[key(c)]} onChange=${() => toggle(c)} /><${Av} n=${c.name} t=${c.type} /><span class="sp-pn"><b>${c.label}</b></span><span class="badge">${c.type === "group" ? "group" : "person"}</span></label></li>`) : html`<li class="sp-hint">Loading…</li>`}${all.d && !shown.length && html`<li class="sp-hint">Nobody left to pick.</li>`}</ul>
    <div class="sp-bar"><select class="field sm" value=${acc} onChange=${(e) => setAcc(e.target.value)} aria-label="Access level"><${AccessOpts} /></select>
      <button class="btn sm" onClick=${share} disabled=${!chosen.length || busy}>${busy ? "Sharing…" : chosen.length ? "Share with " + chosen.length : "Share"}</button></div>
    <h3 style="margin-top:12px">Already shared <span class="mute">${mine.length || ""}</span></h3>
    <ul class="sp-pick">${mine.map((x) => html`<li key=${x.type + x.name}><div class="sp-prow"><${Av} n=${x.name} t=${x.type} /><span class="sp-pn"><b>${x.name}</b><small>${x.type === "group" ? "group" : "person"}</small></span>
      <select class="field sm" value=${x.access} onChange=${(e) => setLevel(x, e.target.value)} aria-label=${"Access for " + x.name}><${AccessOpts} /></select>
      <button class="btn sec sm" onClick=${() => rm(x)} aria-label=${"Remove " + x.name}>Remove</button></div></li>`)}${a.d && !mine.length && html`<li class="sp-hint">Not shared with anyone yet.</li>`}</ul><//>`;
}
function SpaceSettings({ s, onSaved, onClose }) {
  const st = s.settings || {}, [f, setF] = useState({ title: s.title, description: s.description, tags: s.tags.slice(), view: st.view || "fit", transition: st.transition || "auto", autoplay: st.autoplay || 0, loop: !!st.loop, visibility: s.visibility });
  const [nv, setNv] = useState(false), hints = useTagHints(); const up = (k) => (e) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async (e) => { e.preventDefault(); try { const b = { ...f, tags: f.tags.join(","), autoplay: +f.autoplay || 0 }; if (!s.can_manage) delete b.visibility; onSaved(await api("/spaces/" + s.ref, { method: "PATCH", body: b })); toast("Saved"); } catch (er) { toast(er.message, 1); } };
  return html`<${Dlg} title="Space settings" cls="sp-set" onClose=${onClose}><div class="sp-panel"><form class="stack" onSubmit=${save}>
    <label>Title<input class="field" value=${f.title} onInput=${up("title")} /></label>
    <label>Description<input class="field" value=${f.description} onInput=${up("description")} /></label>
    <div class="sp-f"><span>Tags</span><${TagInput} value=${f.tags} onChange=${(t) => setF({ ...f, tags: t })} hints=${hints} /></div>
    <div class="sp-grid2"><label>Default size when opened<select class="field" value=${f.view} onChange=${up("view")}><option value="fit">Fit the screen</option><option value="canvas">Canvas (inside the page)</option><option value="full">Full screen</option></select></label>
      ${s.can_manage && html`<label>Visibility<select class="field" value=${f.visibility} onChange=${up("visibility")}><option value="public">Public link</option><option value="private">Private</option></select></label>`}</div>
    ${s.kind === "slides" && html`<div class="sp-grid2"><label>Transition<select class="field" value=${f.transition} onChange=${up("transition")}><option value="auto">As in the file</option><option value="none">None</option><option value="fade">Fade</option><option value="slide">Slide</option><option value="zoom">Zoom</option><option value="flip">Flip</option></select></label>
      <label>Auto-advance (seconds, 0 = off)<input class="field" type="number" min="0" max="3600" value=${f.autoplay} onInput=${up("autoplay")} /></label></div>
      <label class="sp-check"><input type="checkbox" checked=${f.loop} onChange=${up("loop")} /> Start over after the last slide</label>`}
    <div class="row"><button class="btn">Save</button><button type="button" class="btn sec" onClick=${() => setNv(!nv)}>${nv ? "Cancel" : "Upload a new version"}</button></div></form>
    ${nv && html`<${SpaceForm} bare space=${s.ref} onDone=${(x) => { setNv(false); onSaved(x); }} />`}
    ${s.can_grant_net && ["report", "dashboard", "html"].includes(s.kind) && html`<${SpaceNet} s=${s} onSaved=${onSaved} />`}</div><//>`;
}
// Hub admins only: origins the sandboxed html page may embed (iframe), fetch / WebSocket and post forms to. Without any it is cut off from the network.
function SpaceNet({ s, onSaved }) {
  const [v, setV] = useState((s.net_origins || []).join("\n")), [busy, setBusy] = useState(false);
  const save = async (list) => { setBusy(true); try { const x = await api("/spaces/" + s.ref, { method: "PATCH", body: { net_origins: list } }); onSaved(x); setV((x.net_origins || []).join("\n")); toast(x.net_origins && x.net_origins.length ? "This page may load " + x.net_origins.length + " site(s)" : "This page is cut off from other sites"); } catch (er) { toast(er.message, 1); } setBusy(false); };
  return html`<div class="stack" style="margin-top:14px"><h3>Other sites this page may load <span class="badge orange">admin</span></h3>
    <p class="sp-hint">One origin per line, e.g. <span class="mono">https://grafana.example.com</span>, <span class="mono">https://*.example.com</span>, or <span class="mono">https:</span> for any https site. The page may then show them in an iframe, fetch from them and post forms to them. It still never sees the hub sign-in.</p>
    <textarea class="field mono" rows="4" value=${v} onInput=${(e) => setV(e.target.value)} placeholder="https://example.com"></textarea>
    <div class="row"><button type="button" class="btn" disabled=${busy} onClick=${() => save(v.split(/[\s,]+/).filter(Boolean))}>Save sites</button>
      ${(s.net_origins || []).length > 0 && html`<button type="button" class="btn sec" disabled=${busy} onClick=${() => save([])}>Block all</button>`}</div></div>`;
}
// ---- comments, @mentions and version history share ONE side panel next to the space (tabs Comments | History). The revision being previewed
// is always shown at the top of the panel, comments are written about it, and every alert links to the revision it is about.
const anchorLabel = (a) => !a ? "" : a.slide ? "Slide " + a.slide : a.page ? "Page " + a.page : a.cell ? (a.sheet ? a.sheet + " · " : "") + a.cell : Object.entries(a).map(([k, v]) => k + " " + v).join(", ");
const MENTION_RE = /(^|[^\w@.+\/-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;     // the server's rule (routers_spaces.MENTION) without a lookbehind, which old Safari cannot parse
const meMentioned = (me, ms) => !!me && (ms || []).some((m) => m.type === "user" ? m.name === me.username : (me.groups || []).includes(m.name));
// Date and space chips: the @ picker writes `[date:2026-11-05]` and `[space:author@name|Title]` into the comment text, CmText draws them.
// Plain text on purpose (older hubs just show the brackets); the server turns them into readable words for alerts (`_snippet`).
const TOKEN_RE = /\[(date|space):([^\]\n]{1,160})\]/g;
const SPACE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isoDay = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const parseDay = (s) => { const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s); if (!m) return null; const d = new Date(+m[1], +m[2] - 1, +m[3]); return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null; };
const dayLabel = (d) => {
  const t = new Date(); t.setHours(0, 0, 0, 0); const diff = Math.round((d - t) / 864e5), rel = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" : "";
  const txt = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(d.getFullYear() !== t.getFullYear() ? { year: "numeric" } : {}) });
  return rel ? rel + " · " + txt : txt;
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
function dateOptions(q) {                                                        // what `@<q>` can mean as a date (no spaces in q: `next-week`, `nov5`, `5nov`, `2026-11-05`)
  const t = new Date(); t.setHours(0, 0, 0, 0); const at = (n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d; };
  const k = q.toLowerCase().replace(/[-._]/g, ""), out = [], seen = new Set(), put = (d) => { const n = isoDay(d); if (d && !seen.has(n)) { seen.add(n); out.push({ type: "date", name: n, label: dayLabel(d) }); } };
  for (const [w, n] of [["today", 0], ["tomorrow", 1], ["yesterday", -1], ["nextweek", 7]]) if (w.startsWith(k) && (k || n >= 0 && n < 2)) put(at(n));
  if (k.length >= 2) WEEKDAYS.forEach((w, i) => { if (w.startsWith(k)) put(at(((i - t.getDay() + 6) % 7) + 1)); });          // the next one, never today
  const raw = q.toLowerCase();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (m) { const d = parseDay(m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0")); if (d) put(d); }
  m = /^([a-z]{3,9})-?(\d{1,2})$/.exec(raw) || (m = /^(\d{1,2})-?([a-z]{3,9})$/.exec(raw)) && [m[0], m[2], m[1]];
  if (m && MONTHS.includes(m[1].slice(0, 3))) { const d = new Date(t.getFullYear(), MONTHS.indexOf(m[1].slice(0, 3)), +m[2]); if (d.getDate() === +m[2]) put(d); }
  if (!k || "date".startsWith(k) || "pick".startsWith(k)) out.push({ type: "pick", name: "pick", label: "Pick a date…" });
  return out.slice(0, 5);
}
function chipOf(kind, val) {
  if (kind === "date") { const d = parseDay(val); return d && html`<span class="mn date" title=${d.toLocaleDateString(undefined, { dateStyle: "full" })}>${dayLabel(d)}</span>`; }
  const [ref, ...rest] = val.split("|"), title = rest.join("|").trim();
  return SPACE_REF.test(ref) && html`<a class="mn space" href=${"#/s/" + ref} title=${ref}>${title || ref}</a>`;
}
// Hover card of an @mention: the chip shows the display name; a mini card (top-layer popover, so neither the scrolling panel nor the `.page`
// transform clips or traps it) tells who they are and whether they can open this space. Fetched once a minute per name, only for signed-in viewers.
const mnCards = new Map();
const mnLoad = (sref, type, name) => {
  const k = sref + "|" + type + "|" + name.toLowerCase(), c = mnCards.get(k); if (c && Date.now() - c.t < 6e4) return c.p;
  const p = api("/spaces/" + sref + "/mention-card/" + type + "/" + encodeURIComponent(name)); mnCards.set(k, { t: Date.now(), p }); p.catch(() => mnCards.delete(k)); return p;
};
function MnCard({ c }) {
  if (!c) return html`<p class="mut sm mn-load">Loading…</p>`;
  const access = c.access ? html`<p class="mn-ok">Can open this space</p>` : html`<p class="mn-no">Cannot open this space yet, so they get no alert. Share it with them first.</p>`;
  if (c.type === "group") return html`<div class="mn-card-h"><${Av} n=${c.name} t="group" /><div class="mn-card-w"><b>${c.name}</b><small>Group · ${c.members} ${c.members === 1 ? "person" : "people"}</small></div></div>
    ${c.description && html`<p class="mn-desc">${c.description}</p>`}
    ${c.people.length > 0 && html`<dl><dt>Members</dt><dd>${c.people.map(shown).join(", ")}${c.members > c.people.length ? " +" + (c.members - c.people.length) : ""}</dd></dl>`}${access}`;
  return html`<div class="mn-card-h"><${Avatar} p=${c} size=${44} /><div class="mn-card-w"><b>${c.display_name || c.name}</b><small>@${c.name}</small></div></div>
    ${c.title && html`<p class="mn-desc">${c.title}</p>`}
    <dl>${c.role && html`<dt>Role</dt><dd><span class="badge">${c.role}</span></dd>`}
      ${c.groups.length > 0 && html`<dt>Groups</dt><dd>${c.groups.join(", ")}</dd>`}
      ${c.since && html`<dt>Joined</dt><dd>${new Date(c.since * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short" })}</dd>`}</dl>${access}`;
}
function MnChip({ ent, name, sref, mine }) {
  const { me } = useStore(), [open, setOpen] = useState(false), [c, setC] = useState(null), chip = useRef(), pop = useRef(), tm = useRef();
  const can = !!me && !!sref && typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
  const dn = c ? c.display_name : ent.display_name, label = ent.type === "user" && dn && dn !== ent.name ? dn : name;
  const show = (now) => { clearTimeout(tm.current); tm.current = setTimeout(() => setOpen(true), now ? 0 : 280); };
  const hide = () => { clearTimeout(tm.current); tm.current = setTimeout(() => setOpen(false), 160); };
  useEffect(() => () => clearTimeout(tm.current), []);
  useEffect(() => {
    if (!open || !can) return;
    let dead = false;
    mnLoad(sref, ent.type, ent.name).then((x) => { if (!dead) setC(x); }, () => { if (!dead) setOpen(false); });
    const off = () => setOpen(false), esc = (e) => e.key === "Escape" && off();
    window.addEventListener("scroll", off, true); window.addEventListener("keydown", esc);
    return () => { dead = true; window.removeEventListener("scroll", off, true); window.removeEventListener("keydown", esc); };
  }, [open]);
  useEffect(() => {                                                           // into the top layer, then next to the chip (below, or above when the bottom is cramped)
    const el = pop.current; if (!open || !el) return;
    try { if (!el.matches(":popover-open")) el.showPopover(); } catch { return; }
    const b = chip.current.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    const top = b.bottom + 6 + h > innerHeight - 8 ? Math.max(8, b.top - h - 6) : b.bottom + 6;
    el.style.left = Math.max(8, Math.min(b.left, innerWidth - w - 8)) + "px"; el.style.top = top + "px";
  }, [open, c]);
  const cls = "mn " + ent.type + (mine ? " me" : "");
  if (!can) return html`<span class=${cls} title=${ent.type === "group" ? "Group " + ent.name : ent.display_name ? ent.display_name + " (@" + ent.name + ")" : ent.name}>@${label}</span>`;
  return html`<span class="mn-hc" onMouseEnter=${() => show()} onMouseLeave=${hide}>
    <span class=${cls} ref=${chip} tabindex="0" role="button" aria-haspopup="true" aria-expanded=${open} onFocus=${() => show(true)} onBlur=${hide} onClick=${() => open ? setOpen(false) : show(true)}>@${label}</span>
    ${open && html`<div class="mn-card" popover="manual" ref=${pop} role="group" aria-label=${"About " + label}><${MnCard} c=${c} /></div>`}</span>`;
}
function CmText({ text, mentions, sref }) {                                   // the comment text with the names the server resolved shown as chips
  const { me } = useStore(), known = new Map((mentions || []).map((m) => [m.name.toLowerCase(), m])), out = [];
  const plain = (seg) => {
    let last = 0, m; MENTION_RE.lastIndex = 0;
    while ((m = MENTION_RE.exec(seg))) {
      const name = m[2].replace(/[._-]+$/, ""), ent = known.get(name.toLowerCase()), at = m.index + m[1].length;
      if (!ent) continue;
      out.push(seg.slice(last, at), html`<${MnChip} ent=${ent} name=${name} sref=${sref} mine=${meMentioned(me, [ent])} />`);
      last = at + 1 + name.length;
    }
    out.push(seg.slice(last));
  };
  let last = 0, t; TOKEN_RE.lastIndex = 0;
  while ((t = TOKEN_RE.exec(text))) { const c = chipOf(t[1], t[2]); if (!c) continue; plain(text.slice(last, t.index)); out.push(c); last = t.index + t[0].length; }
  plain(text.slice(last));
  return out;
}
function SpCmBox({ onSend, sref, ph = "Add a comment…", label = "Comment", init = "", focus, onCancel, head }) {
  const [t, setT] = useState(init), [busy, setBusy] = useState(false), [pk, setPk] = useState(null), [dp, setDp] = useState(null), box = useRef(), pop = useRef(), seq = useRef(0), tm = useRef();
  useEffect(() => { const el = pop.current && pop.current.querySelector("li.on"); if (el) el.scrollIntoView({ block: "nearest" }); }, [pk && pk.sel]);
  useEffect(() => { if (focus && box.current) box.current.focus(); return () => clearTimeout(tm.current); }, []);
  const close = () => { seq.current++; clearTimeout(tm.current); setPk(null); };
  const look = (val, caret) => {                                              // an `@word` right before the caret opens the people / groups picker
    const m = sref && /(^|[^\w@.+\/-])@([A-Za-z0-9._-]{0,40})$/.exec(val.slice(0, caret));
    if (!m) return close();
    const q = m[2], at = caret - q.length - 1, id = ++seq.current;
    clearTimeout(tm.current);
    tm.current = setTimeout(async () => {
      try {
        const [r, sp] = await Promise.all([api("/spaces/" + sref + "/mentionable?q=" + encodeURIComponent(q)).catch(() => ({ users: [], groups: [] })),
          q.length >= 2 ? api("/spaces?" + new URLSearchParams({ q, limit: 6 })).catch(() => ({ items: [] })) : { items: [] }]);
        if (id !== seq.current) return;
        const items = [...r.users.map((x) => ({ type: "user", name: x.username, p: x })), ...r.groups.map((g) => ({ type: "group", name: g.name, p: g })),
          ...dateOptions(q), ...sp.items.filter((x) => x.ref !== sref).slice(0, 5).map((x) => ({ type: "space", name: x.ref, p: x }))];
        setPk(items.length ? { at, items, sel: 0 } : null);
      } catch { if (id === seq.current) setPk(null); }
    }, q ? 120 : 0);
  };
  const put = (at, end, ins) => { const el = box.current, v = t.slice(0, at) + ins + t.slice(end), pos = at + ins.length; setT(v); close(); setDp(null); requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); }); };
  const choose = (it) => {
    const end = box.current.selectionStart;
    if (it.type === "pick") { setDp({ at: pk.at, end }); close(); return; }
    if (it.type === "date") return put(pk.at, end, "[date:" + it.name + "] ");
    if (it.type === "space") { const ti = String(it.p.title || "").replace(/[\[\]|\n]+/g, " ").trim().slice(0, 80); return put(pk.at, end, "[space:" + it.name + (ti ? "|" + ti : "") + "] "); }
    put(pk.at, end, "@" + it.name + " ");
  };
  const secOf = (it) => it.type === "user" || it.type === "group" ? "People and groups" : it.type === "space" ? "Spaces" : "Dates";
  const go = async (e) => { e && e.preventDefault(); if (!t.trim() || busy) return; setBusy(true); try { await onSend(t.trim()); setT(""); close(); } catch (er) { toast(er.message, 1); } setBusy(false); };
  const key = (e) => {
    if (pk) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); const n = pk.items.length; setPk({ ...pk, sel: (pk.sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n }); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(pk.items[pk.sel]); return; }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) go(e); else if (e.key === "Escape" && onCancel) onCancel();
  };
  return html`<form class="sp-cbox" onSubmit=${go}>${head}
    <div class="mn-wrap"><textarea class="field" ref=${box} rows="3" maxlength="5000" placeholder=${sref ? ph.replace(/…$/, "") + " (use @ to mention people, groups, dates or spaces)…" : ph} aria-label=${label} role=${sref ? "combobox" : null} aria-expanded=${sref ? !!pk : null} aria-autocomplete=${sref ? "list" : null} value=${t}
        onInput=${(e) => { setT(e.target.value); setDp(null); look(e.target.value, e.target.selectionStart); }} onKeyDown=${key} onBlur=${close}></textarea>
      ${pk && html`<ul class="mn-pop" ref=${pop} role="listbox" aria-label="People, groups, dates and spaces">${pk.items.map((it, i) => html`${(i === 0 || secOf(pk.items[i - 1]) !== secOf(it)) && new Set(pk.items.map(secOf)).size > 1 && html`<li class="mn-sec" role="presentation" key=${"s" + secOf(it)}>${secOf(it)}</li>`}<li key=${it.type + it.name} role="option" aria-selected=${i === pk.sel} class=${i === pk.sel ? "on" : ""}
          onMouseDown=${(e) => { e.preventDefault(); choose(it); }} onMouseMove=${() => i !== pk.sel && setPk({ ...pk, sel: i })}>
          ${it.type === "group" ? html`<${Av} n=${it.name} t="group" />` : it.type === "user" ? html`<${Avatar} p=${{ username: it.name, display_name: it.p.display_name, avatar_url: it.p.avatar_url }} size=${28} />`
            : html`<span class=${"mn-ic " + it.type}><${SIc} d=${it.type === "space" ? SI.canvas : SI.cal} /></span>`}
          ${it.type === "date" || it.type === "pick" ? html`<span class="mn-n"><b>${it.label}</b><small>${it.type === "pick" ? "Choose from a calendar" : "Date · " + it.name}</small></span>`
            : it.type === "space" ? html`<span class="mn-n"><b>${it.p.title || it.name}</b><small>${it.name} · ${SKIND[it.p.kind] || it.p.kind}</small></span>`
            : html`<span class="mn-n"><b>${it.type === "user" && it.p.display_name ? it.p.display_name : "@" + it.name}</b><small>${it.type === "group" ? "@" + it.name + " · Group · " + it.p.members + (it.p.members === 1 ? " person" : " people") : it.p.display_name ? "@" + it.name : "Person"}</small></span>`}
          ${(it.type === "user" || it.type === "group") && !it.p.access && html`<span class="badge orange" title="They cannot open this space yet, so they would not get an alert. Share it with them first.">No access</span>`}</li>`)}</ul>`}</div>
    ${dp && html`<div class="mn-dp"><label for="mn-d">Date</label><input id="mn-d" class="field sm" type="date" ref=${(el) => { if (el && !el.dataset.o) { el.dataset.o = 1; el.focus(); try { el.showPicker && el.showPicker(); } catch {} } }} onChange=${(e) => e.target.value && put(dp.at, dp.end, "[date:" + e.target.value + "] ")} />
      <button type="button" class="btn sec sm" onClick=${() => { setDp(null); box.current && box.current.focus(); }}>Cancel</button></div>`}
    <div class="row"><span class="sp"></span>
      ${onCancel && html`<button type="button" class="btn sec sm" onClick=${onCancel}>Cancel</button>`}<button class="btn sm" disabled=${busy || !t.trim()}>${busy ? "Sending…" : label}</button></div></form>`;
}
function SpCm({ c, ctx, depth = 0 }) {
  const [mode, setMode] = useState(null), who = c.author || {}, url = "/spaces/" + ctx.s.ref + "/comments/" + c.id;      // mode: null | reply | edit | del
  const act = async (fn, msg) => { try { const r = await fn(); setMode(null); ctx.reload(); if (r && r.mention_report) ctx.report(r.mention_report); else if (msg) toast(msg); } catch (er) { toast(er.message, 1); } };
  const here = c.rev === ctx.cur;
  return html`<li id=${"cm-" + c.id} class=${"sp-cm" + (c.resolved ? " res" : "") + (c.deleted ? " gone" : "") + (ctx.focus === c.id ? " flash" : "") + (meMentioned(ctx.me, c.mentions) ? " tome" : "")}>
    ${c.deleted ? html`<p class="sp-cm-gone">Comment deleted</p>` : html`<div class="sp-cm-h"><${Avatar} p=${{ username: who.username || "?", display_name: who.display_name, avatar_url: who.avatar_url }} size=${28} />
        <span class="sp-cm-who"><b>${shown(who) || "Former member"}</b><small>${ago(c.created)}${c.edited ? " · edited" : ""}</small></span>
        <button type="button" class=${"sp-rv" + (here ? " on" : "")} title=${here ? "You are looking at this revision" : "Preview revision " + c.rev} onClick=${() => ctx.setRev(c.rev)}>Rev ${c.rev}</button>
        ${c.anchor && (c.anchor.slide ? html`<button type="button" class="badge blue sp-cm-at" title="Show this slide" onClick=${() => ctx.jump(c.anchor.slide, c.rev)}>${anchorLabel(c.anchor)}</button>` : html`<span class="badge blue">${anchorLabel(c.anchor)}</span>`)}
        ${c.resolved && html`<span class="badge green">Resolved</span>`}</div>
      ${mode === "edit" ? html`<${SpCmBox} sref=${ctx.s.ref} init=${c.body} label="Save" focus onCancel=${() => setMode(null)} onSend=${(t) => act(() => api(url, { method: "PATCH", body: { body: t } }))} />` : html`<p class="sp-cm-b"><${CmText} text=${c.body} mentions=${c.mentions} sref=${ctx.s.ref} /></p>`}
      <div class="sp-cm-a">${ctx.canReply && depth < 5 && html`<button type="button" aria-expanded=${mode === "reply"} onClick=${() => setMode(mode === "reply" ? null : "reply")}>Reply</button>`}
        ${c.can_resolve && !c.parent_id && html`<button type="button" onClick=${() => act(() => api(url, { method: "PATCH", body: { resolved: !c.resolved } }), c.resolved ? "Reopened" : "Resolved")}>${c.resolved ? "Reopen" : "Resolve"}</button>`}
        ${c.can_edit && mode !== "edit" && html`<button type="button" onClick=${() => setMode("edit")}>Edit</button>`}
        ${c.can_delete && (mode === "del" ? html`<span class="sp-ask">Delete this comment?<button type="button" class="btn sec sm" onClick=${() => setMode(null)}>Cancel</button><button type="button" class="btn danger sm" onClick=${() => act(() => api(url, { method: "DELETE" }), "Comment deleted")}>Delete</button></span>`
          : html`<button type="button" class="warn" onClick=${() => setMode("del")}>Delete</button>`)}</div>`}
    ${mode === "reply" && html`<${SpCmBox} sref=${ctx.s.ref} ph=${"Reply to " + (shown(who) || "this comment") + "…"} label="Reply" focus onCancel=${() => setMode(null)} onSend=${async (t) => { await ctx.post(t, c.id, c.rev); setMode(null); }} />`}
    ${c.replies.length > 0 && html`<ul class="sp-cms sp-cm-r">${c.replies.map((x) => html`<${SpCm} key=${x.id} c=${x} ctx=${ctx} depth=${depth + 1} />`)}</ul>`}</li>`;
}
const deep = (x, f) => f(x) || x.replies.some((y) => deep(y, f));
function SpaceComments({ s, slide, rev, vers, onJump, onRev, onCount, focus }) {
  const { me } = useStore(); const [tick, setTick] = useState(0), [flt, setFlt] = useState("all"), [pin, setPin] = useState(true);
  const c = useLoad(() => api("/spaces/" + s.ref + "/comments"), [s.ref, tick, me && me.username]);
  useEffect(() => { if (c.d && onCount) onCount(c.d.total); }, [c.d]);
  useEffect(() => {                                                          // an alert opened this comment: show it and flash it
    if (!focus || !c.d) return; const el = document.getElementById("cm-" + focus);
    if (el) { setFlt("all"); setTimeout(() => el.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" }), 60); }
  }, [focus, c.d && c.d.total]);
  const slides = s.kind === "slides", d = c.d, cur = rev || s.rev, reload = () => setTick((t) => t + 1);
  const report = (rep) => {
    if (!rep || !rep.length) return;
    const told = rep.reduce((a, x) => a + x.notified, 0), miss = rep.flatMap((x) => x.no_access);
    if (miss.length) toast(miss.map((n) => "@" + n).join(", ") + " cannot open this space, so no alert was sent. Share it with them first.", 1);
    else if (told) toast(told === 1 ? "1 person was alerted" : told + " people were alerted");
  };
  const post = async (t, parent, prev) => {
    const r = await api("/spaces/" + s.ref + "/comments", { method: "POST", body: { body: t, rev: parent ? prev || cur : cur, ...(parent ? { parent_id: parent } : slides && pin ? { anchor: { slide } } : {}) } });
    reload(); report(r.mention_report); return r;
  };
  const F = { all: () => true, open: (x) => !x.resolved, rev: (x) => x.rev === cur, me: (x) => meMentioned(me, x.mentions), here: (x) => x.anchor && x.anchor.slide === slide };
  const items = d ? d.items.filter((x) => deep(x, F[flt] || F.all)) : [];
  const chips = [["all", "All"], ["open", "Open"], ["rev", "Revision " + cur], ...(me ? [["me", "Mentions me"]] : []), ...(slides ? [["here", "Slide " + slide]] : [])];
  const ctx = { s, me, reload, post, report, cur, focus, jump: onJump, setRev: onRev, canReply: !!(d && d.can_comment) };
  const opts = ((vers.d && vers.d.items) || [{ rev: s.rev, current: true, available: true }]);
  return html`<div class="sp-cmp" aria-label="Comments">
    ${d && d.items.length > 0 && html`<div class="sp-chips" role="group" aria-label="Show">${chips.map(([k, l]) => html`<button type="button" key=${k} class=${"chip" + (flt === k ? " on" : "")} aria-pressed=${flt === k} onClick=${() => setFlt(k)}>${l}</button>`)}</div>`}
    <div class="sp-list">${!d ? (c.e ? html`<p class="sp-hint">${c.e}</p>` : html`<div class="skel" style="height:80px"></div>`)
      : items.length ? html`<ul class="sp-cms">${items.map((x) => html`<${SpCm} key=${x.id} c=${x} ctx=${ctx} />`)}</ul>`
      : html`<div class="sp-none"><p><b>${d.items.length ? "Nothing matches this filter" : "No comments yet"}</b></p><p class="sp-hint">${d.items.length ? "Try another filter above." : d.can_comment ? "Start the conversation below." : "Be the first when the owner lets you write."}</p></div>`}</div>
    ${d && (d.can_comment ? html`<div class="sp-compose"><${SpCmBox} sref=${s.ref} ph=${(slides && pin ? "Comment on slide " + slide : "Add a comment") + " (revision " + cur + ")…"} onSend=${(t) => post(t)}
        head=${html`<div class="sp-cctx"><span>About</span><select class="field sp-vsel" aria-label="Revision this comment is about" value=${cur} onChange=${(e) => onRev(+e.target.value)}>${opts.map((x) => html`<option key=${x.rev} value=${x.rev} disabled=${!x.available && !x.current}>Revision ${x.rev}${x.current ? " (current)" : ""}</option>`)}</select>
          ${slides && html`<label class="sp-check sp-hint"><input type="checkbox" checked=${pin} onChange=${(e) => setPin(e.target.checked)} /> Slide ${slide}</label>`}</div>`} /></div>`
      : html`<p class="sp-hint sp-compose">${!me ? html`<a href="#/login">Sign in</a> to join the conversation.` : "You can read the comments. The owner decides who may write."}</p>`)}</div>`;
}
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((n || 0) / 1024)) + " KB");
function useVerOps(s, rev, d, { onView, onRestored, reload, preview = true }) {            // download / restore / delete of one revision, shared by the side list and the history page
  const [ask, setAsk] = useState(null), [busy, setBusy] = useState(null);
  const dl = async (x) => { try { const r = await fetch(U("/api/v1/spaces/" + s.ref + "/file?rev=" + x.rev), { headers: tok() ? { Authorization: "Bearer " + tok() } : {} }); if (!r.ok) throw new Error("Download failed"); saveBlob(await r.blob(), x.filename || s.slug); } catch (e) { toast(e.message, 1); } };
  const run = async (x, fn) => { setBusy(x.rev); try { await fn(); } catch (e) { toast(e.message, 1); } setBusy(null); setAsk(null); };
  const restore = (x) => run(x, async () => { const r = await api("/spaces/" + s.ref + "/versions/" + x.rev + "/restore", { method: "POST", body: {} }); toast("Revision " + x.rev + " is back, as revision " + r.rev); onRestored(r.space); });
  const del = (x) => run(x, async () => { await api("/spaces/" + s.ref + "/versions/" + x.rev, { method: "DELETE" }); toast("Revision " + x.rev + " deleted"); if (rev === x.rev) onView(null); reload(); });
  const Ask = ({ k, q, ok, cls, go }) => ask === k ? html`<span class="sp-ask">${q}<button type="button" class="btn sec sm" onClick=${() => setAsk(null)}>Cancel</button><button type="button" class=${"btn sm " + (cls || "")} disabled=${busy != null} onClick=${go}>${ok}</button></span>` : null;
  const buttons = (x) => html`${preview && x.available && !x.current && html`<button type="button" class="btn sec sm" aria-pressed=${rev === x.rev} onClick=${() => onView(rev === x.rev ? null : x)}>${rev === x.rev ? "Previewing" : "Preview"}</button>`}
    ${x.available && html`<button type="button" class="btn sec sm" onClick=${() => dl(x)}>Download</button>`}
    ${!x.current && x.available && d.can_restore && (ask === "r" + x.rev ? html`<${Ask} k=${"r" + x.rev} q="Publish it again as a new revision?" ok="Restore" go=${() => restore(x)} />` : html`<button type="button" class="btn sec sm" onClick=${() => setAsk("r" + x.rev)}>Restore</button>`)}
    ${!x.current && d.can_delete && (ask === "d" + x.rev ? html`<${Ask} k=${"d" + x.rev} q=${"Delete revision " + x.rev + "?"} ok="Delete" cls="danger" go=${() => del(x)} />` : html`<button type="button" class="btn danger sm" aria-label=${"Delete revision " + x.rev} onClick=${() => setAsk("d" + x.rev)}>Delete</button>`)}`;
  return { buttons };
}
const VerBadges = ({ x }) => html`${x.current ? html`<span class="badge green">Current</span>` : !x.available && html`<span class="badge" title="The files of this revision are no longer on this hub">Files gone</span>`}`;
function SpaceVersions({ s, rev, vers, onView, onComment, onRestored, onExpand }) {
  const d = vers.d, ops = useVerOps(s, rev, d || {}, { onView, onRestored, reload: vers.reload });
  return html`<div class="sp-vers" aria-label="Version history"><div class="sp-hr"><span class="sp-hint">${d ? "The last " + d.keep + " revisions are kept." : ""}</span><span class="sp"></span>
      <button type="button" class="btn sec sm" onClick=${onExpand} title="Open the history as a page, with a preview of each revision">Open as page</button></div>
    ${!d ? (vers.e ? html`<p class="sp-hint">${vers.e}</p>` : html`<div class="skel" style="height:80px"></div>`) : html`<ul class="sp-vl">${d.items.map((x) => html`<li key=${x.rev} class=${(x.current ? "cur" : "") + ((rev || s.rev) === x.rev ? " on" : "")}>
      <div class="sp-vtop"><span class="sp-vr" aria-label=${"Revision " + x.rev}>${x.rev}</span>
        <span class="sp-vm"><b>${x.note || (x.current ? "Current version" : "Revision " + x.rev)}</b><small>${new Date(x.created * 1000).toLocaleString()} · ${x.author_name || x.author || "unknown"} · ${kb(x.size)}${x.filename ? " · " + x.filename : ""}</small></span><${VerBadges} x=${x} /></div>
      <div class="sp-va"><button type="button" class="chip sm" title="Comments about this revision" onClick=${() => onComment(x)}>${x.comments ? x.comments + (x.comments === 1 ? " comment" : " comments") : "Comment"}</button>${ops.buttons(x)}</div></li>`)}</ul>`}</div>`;
}
function SpaceBody({ s, rev, v, mode, onSlide, jump }) {                                 // the viewer for one revision: the page uses it, and so does the history page
  const vk = rev && v ? v.kind : s.kind, needData = ["slides", "doc", "sheet"].includes(vk);
  const data = useLoad(() => needData ? api("/spaces/" + s.ref + "/data" + (rev ? "?rev=" + rev : "")) : Promise.resolve(null), [s.ref, s.rev, needData, rev]);
  if (!needData) return html`<${FrameView} s=${{ ...s, kind: vk }} rev=${rev} />`;
  return data.d ? (vk === "slides" ? html`<${SlidePlayer} key=${s.rev + ":" + (rev || 0)} d=${data.d} st=${s.settings || {}} mode=${mode} onSlide=${onSlide || (() => {})} jump=${jump} />` : vk === "sheet" ? html`<${SheetView} d=${data.d} />` : html`<article class="sp-doc" dangerouslySetInnerHTML=${{ __html: data.d.html }}></article>`)
    : data.e ? html`<${Err} e=${data.e} />` : html`<div class="skel" style="height:50vh"></div>`;
}
function HistoryDialog({ s, rev, vers, onClose, onView, onComment, onRestored }) {
  const d = vers.d, items = d ? d.items : [], [sel, setSel] = useState(rev || s.rev), x = items.find((v) => v.rev === sel) || items[0];
  const ops = useVerOps(s, rev, d || {}, { onView: (v) => { if (v && v.rev !== sel) setSel(v.rev); onView(v); }, onRestored: (sp) => { onClose(); onRestored(sp); }, reload: vers.reload, preview: false });
  return html`<${Dlg} title=${"Version history · " + (s.title || s.slug)} cls="dlg-wide" onClose=${onClose}>
    ${!d ? (vers.e ? html`<${Err} e=${vers.e} />` : html`<div class="skel" style="height:50vh"></div>`) : html`<div class="hd">
      <ul class="hd-l" aria-label="Revisions">${items.map((v) => html`<li key=${v.rev}><button type="button" class=${"hd-i" + (v.rev === (x && x.rev) ? " on" : "")} aria-current=${v.rev === (x && x.rev) ? "true" : null} onClick=${() => setSel(v.rev)}>
          <span class="sp-vr">${v.rev}</span><span class="sp-vm"><b>${v.note || (v.current ? "Current version" : "Revision " + v.rev)}</b><small>${ago(v.created)} · ${v.author_name || v.author || "unknown"}${v.comments ? " · " + v.comments + (v.comments === 1 ? " comment" : " comments") : ""}</small></span>
          ${v.current && html`<span class="badge green">Current</span>`}</button></li>`)}</ul>
      ${x && html`<section class="hd-r" aria-label=${"Revision " + x.rev}>
        <div class="hd-h"><span class="sp-vr">${x.rev}</span><div class="sp-vm"><b>${x.note || (x.current ? "Current version" : "Revision " + x.rev)}</b><small>${new Date(x.created * 1000).toLocaleString()} · ${x.author_name || x.author || "unknown"} · ${kb(x.size)}${x.filename ? " · " + x.filename : ""}</small></div><${VerBadges} x=${x} /></div>
        <div class="sp-va"><button type="button" class="btn sm" onClick=${() => { onClose(); onView(x.current ? null : x); }}>Open in the page</button>
          <button type="button" class="btn sec sm" onClick=${() => { onClose(); onComment(x); }}>${x.comments ? "Comments (" + x.comments + ")" : "Comment on it"}</button>${ops.buttons(x)}</div>
        <div class=${"sp-stage hd-stage sp-s-canvas sp-k-" + x.kind}>${x.available ? html`<${SpaceBody} key=${x.rev} s=${s} rev=${x.current ? null : x.rev} v=${x.current ? null : x} mode="canvas" />` : html`<${Empty} t="Files are gone" d="This revision's files are no longer on this hub, only its record is kept." />`}</div></section>`}</div>`}</${Dlg}>`;
}
function SpacePage({ sref: rf }) {
  const st = useStore(), { me } = st, route = st.route; const [tick, setTick] = useState(0), [panel, setPanel] = useState(null), [local, setLocal] = useState(null), [ask, setAsk] = useState(false);
  const m = useLoad(() => api("/spaces/" + rf), [rf, tick, me && me.username]);
  const s = local && m.d && local.rev >= m.d.rev ? { ...m.d, ...local } : m.d;
  const [mode, setMode] = useState(null), stage = useRef(), [pre, setPre] = useState(null);
  const sideQ = () => { const v = hashQ().get("side"); return v === "cm" || v === "hist" ? v : null; };
  const [rev, setRev] = useState(() => +hashQ().get("rev") || null), [slide, setSlide] = useState(1), [jump, setJump] = useState(null), [ncm, setNcm] = useState(null);
  const [side, setSide] = useState(sideQ), [focus, setFocus] = useState(() => +hashQ().get("comment") || null), [big, setBig] = useState(false);
  const [vtick, setVtick] = useState(0);
  const vers = { ...useLoad(() => api("/spaces/" + rf + "/versions"), [rf, m.d && m.d.rev, vtick]), reload: () => setVtick((t) => t + 1) };
  const old = rev && vers.d ? vers.d.items.find((x) => x.rev === rev) : null, vk = rev ? old && old.kind : s && s.kind;
  const viewRev = (x) => { const r = x && x.rev !== (s && s.rev) ? x.rev : null; setRev(r); setJump(null); setHashQ("rev", r); setHashQ("slide", null); };
  const openSide = (v) => {
    setSide(v); setHashQ("side", v); if (!v) { setFocus(null); setHashQ("comment", null); }
    if (v && matchMedia("(max-width:900px)").matches) setTimeout(() => { const el = document.querySelector(".sp-side"); if (el) el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" }); }, 60);      // on a phone the panel sits under the stage
  };
  useEffect(() => {                                                        // an alert for this same space was opened: follow its revision, panel and comment
    const q = hashQ(); setRev(+q.get("rev") || null); setSide(sideQ()); setFocus(+q.get("comment") || null);
  }, [route]);
  const eff = mode || hashQ().get("mode") || (s && s.settings.view) || "fit";
  useEffect(() => { api("/spaces/" + rf + "/view", { method: "POST" }).catch(() => {}); }, [rf]);
  useEffect(() => { document.body.classList.toggle("sp-full", eff === "full"); return () => document.body.classList.remove("sp-full"); }, [eff]);
  useEffect(() => {          // Fit = wide focus mode: the page column opens up to almost the full width and the hub bar hides (move to the top edge, or tap the handle, to bring it back)
    const b = document.body; if (eff !== "fit" || !s) return;
    b.classList.add("sp-wide");
    const mv = (e) => { const nav = e.clientY < 14 || (b.classList.contains("nav-peek") && e.clientY < 90); b.classList.toggle("nav-peek", nav); };
    const fin = (e) => { if (e.target.closest && e.target.closest(".nav")) b.classList.add("nav-peek"); };
    addEventListener("mousemove", mv); addEventListener("focusin", fin);
    return () => { removeEventListener("mousemove", mv); removeEventListener("focusin", fin); b.classList.remove("sp-wide", "nav-peek"); };
  }, [eff, !!s]);
  useEffect(() => { const f = () => { if (!document.fullscreenElement && eff === "full") { setMode(pre || "fit"); setPre(null); } }; document.addEventListener("fullscreenchange", f); return () => document.removeEventListener("fullscreenchange", f); }, [eff, pre]);
  useEffect(() => { const k = (e) => { if (e.key === "Escape" && eff === "full") pick(pre || "fit"); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [eff, pre]);
  if (!s) return m.e ? html`<${Empty} t="Space not found" d=${me ? "It may be private, or the address is wrong. " + m.e : "It may be private: sign in, then open the link again."} />` : html`<div class="skel" style="height:60vh"></div>`;
  const pick = (v) => {
    if (v === eff) return;
    if (v === "full") { setPre(eff); const el = stage.current; if (el && el.requestFullscreen) el.requestFullscreen().catch(() => {}); }   // inside the click, or the browser refuses
    else { setPre(null); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }
    setMode(v);
  };
  const link = (extra) => location.origin + location.pathname.replace(/\/$/, "/") + "#/s/" + s.ref + (extra ? "?" + extra : "");
  const download = async () => { try { const r = await fetch(U("/api/v1/spaces/" + s.ref + "/file" + (rev ? "?rev=" + rev : "")), { headers: tok() ? { Authorization: "Bearer " + tok() } : {} }); if (!r.ok) throw new Error("Download failed"); saveBlob(await r.blob(), (old && old.filename) || s.filename || s.slug); } catch (e) { toast(e.message, 1); } };
  const del = async () => { try { await api("/spaces/" + s.ref, { method: "DELETE" }); toast("Space deleted"); nav("/spaces"); } catch (e) { toast(e.message, 1); setAsk(false); } };
  const restored = (x) => { viewRev(null); setLocal(x); setTick(tick + 1); vers.reload(); };
  const body = rev && !old ? (vers.e || (vers.d && !old) ? html`<${Err} e=${vers.e || "Revision " + rev + " is not kept any more."} />` : html`<div class="skel" style="height:50vh"></div>`)
    : html`<${SpaceBody} s=${s} rev=${rev} v=${old} mode=${eff} onSlide=${setSlide} jump=${jump} />`;
  const showSide = side && eff !== "full", nver = vers.d ? vers.d.items.length : s.rev;
  const Ib = ({ d, label, on, onClick, cls = "" }) => html`<button class=${"sp-ib " + cls + (on ? " on" : "")} title=${label} aria-label=${label} aria-pressed=${on == null ? null : !!on} onClick=${onClick}><${SIc} d=${d} /><span class="lb">${label}</span></button>`;
  return html`<div class=${"stack sp-page sp-m-" + eff}>
    ${eff === "fit" && html`<button class="sp-peek" aria-label="Show the hub menu" onClick=${() => document.body.classList.toggle("nav-peek")}><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8l5 5 5-5"/></svg></button>`}
    <div class="sp-head"><a class="sp-back" href="#/spaces">‹ Spaces</a><h1>${s.title}</h1>
      <p class="sp-ref"><${Avatar} p=${{ username: s.owner, display_name: s.owner_name, avatar_url: s.owner_avatar }} size=${18} /> ${s.ref}<span class="badge blue">${SKIND[s.kind]}</span>${s.visibility === "private" && html`<span class="badge orange">private</span>`}<span>${fmt(s.views)} views · updated ${ago(s.updated)}</span></p>
      ${s.description && html`<p class="sp-desc">${s.description}</p>`}</div>
    <div class="sp-tools" role="toolbar" aria-label="Space tools">
      <div class="sp-modes" role="group" aria-label="Size">${[["canvas", "Canvas", SI.canvas], ["fit", "Fit width", SI.fit], ["full", "Full screen", SI.full]].map(([v, l, d]) => html`<button key=${v} class=${eff === v ? "on" : ""} aria-pressed=${eff === v} onClick=${() => pick(v)}><${SIc} d=${d} /><span class="lb">${l}</span></button>`)}</div>
      <span class="sp-sep"></span>
      <${Ib} d=${SI.link} label="Copy link" onClick=${() => copy(link(rev ? "rev=" + rev : ""))} /><${Ib} d=${SI.expand} label="Full screen link" onClick=${() => copy(link("mode=full"))} /><${Ib} d=${SI.down} label="Download" onClick=${download} />
      <span class="sp-sep"></span>
      <${Ib} d=${SI.chat} label=${"Comments" + ((ncm ?? s.comments) ? " " + (ncm ?? s.comments) : "")} on=${side === "cm"} onClick=${() => openSide(side === "cm" ? null : "cm")} />
      <${Ib} d=${SI.clock} label="History" on=${side === "hist"} onClick=${() => openSide(side === "hist" ? null : "hist")} />
      ${(s.can_edit || s.can_manage) && html`<span class="sp-sep"></span>`}
      ${s.can_edit && html`<${Ib} d=${SI.gear} label="Settings" on=${panel === "set"} onClick=${() => setPanel(panel === "set" ? null : "set")} />`}
      ${s.can_manage && html`<${Ib} d=${SI.share} label="Share" on=${panel === "share"} onClick=${() => setPanel(panel === "share" ? null : "share")} />`}
      ${s.can_manage && (ask ? html`<span class="sp-ask">Delete <b>${s.ref}</b> for everyone?<button class="btn sec sm" onClick=${() => setAsk(false)}>Cancel</button><button class="btn danger sm" onClick=${del}>Delete</button></span>` : html`<${Ib} d=${SI.trash} label="Delete" cls="warn" onClick=${() => setAsk(true)} />`)}</div>
    ${panel === "set" && s.can_edit && html`<${SpaceSettings} s=${s} onClose=${() => setPanel(null)} onSaved=${(x) => { setLocal(x); setTick(tick + 1); setPanel(null); }} />`}
    ${panel === "share" && s.can_manage && html`<${SpaceShare} s=${s} onClose=${() => setPanel(null)} onSaved=${(x) => { setLocal(x); setTick(tick + 1); }} />`}
    <div class=${"sp-work" + (showSide ? " has-side" : "")}>
      <div class="sp-main">
        ${rev && html`<div class="sp-oldrev" role="status"><span>You are looking at <b>revision ${rev}</b>${old ? " from " + new Date(old.created * 1000).toLocaleDateString() : ""}, not the current one (revision ${s.rev}).</span><span class="sp"></span>
          ${side !== "hist" && html`<button type="button" class="btn sec sm" onClick=${() => openSide("hist")}>Version history</button>`}<button type="button" class="btn sm" onClick=${() => viewRev(null)}>Back to current</button></div>`}
        <div class=${"sp-stage sp-k-" + (vk || s.kind) + " sp-s-" + eff} ref=${stage}>${eff === "full" && html`<div class="sp-fl"><button class="btn sec sm" onClick=${() => pick(pre || "fit")}>Exit full screen</button></div>`}${body}</div></div>
      ${showSide && html`<aside class="sp-side" aria-label="Comments and history">
          <div class="sp-sh"><div class="seg" role="tablist" aria-label="Panel">${[["cm", "Comments", ncm ?? s.comments], ["hist", "History", nver]].map(([k, l, n]) => html`<button key=${k} role="tab" aria-selected=${side === k} class=${side === k ? "on" : ""} onClick=${() => openSide(k)}>${l}${n ? html`<i>${n}</i>` : ""}</button>`)}</div><span class="sp"></span>
            <button type="button" class="sp-x" aria-label="Close the panel" title="Close" onClick=${() => openSide(null)}><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg></button></div>
          <div class="sp-vstrip"><label><span>Revision</span><select class="field sp-vsel" aria-label="Revision to preview" value=${rev || s.rev} onChange=${(e) => viewRev({ rev: +e.target.value })}>${((vers.d && vers.d.items) || [{ rev: s.rev, current: true, available: true }]).map((x) => html`<option key=${x.rev} value=${x.rev} disabled=${!x.available && !x.current}>${x.rev}${x.current ? " · current" : ""}${x.note ? " · " + x.note.slice(0, 28) : ""}</option>`)}</select></label>
            ${rev ? html`<button type="button" class="btn sec sm" onClick=${() => viewRev(null)}>Back to current</button>` : html`<span class="badge green">Current</span>`}</div>
          ${side === "cm" ? html`<${SpaceComments} s=${s} slide=${slide} rev=${rev} vers=${vers} focus=${focus} onCount=${setNcm} onRev=${(n) => viewRev({ rev: n })}
              onJump=${(n, r) => { if (r && r !== (rev || s.rev)) viewRev(r === s.rev ? null : { rev: r }); setJump({ n, t: Date.now() }); scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" }); }} />`
            : html`<${SpaceVersions} s=${s} rev=${rev} vers=${vers} onView=${viewRev} onRestored=${restored} onExpand=${() => setBig(true)} onComment=${(x) => { viewRev(x); openSide("cm"); }} />`}</aside>`}</div>
    ${big && html`<${HistoryDialog} s=${s} rev=${rev} vers=${vers} onClose=${() => setBig(false)} onView=${viewRev} onRestored=${restored} onComment=${(x) => { viewRev(x); openSide("cm"); }} />`}</div>`;
}
// ---- notifications: alerts on the account (mentions, replies, comments on your spaces, shares, new revisions). The bell polls a cheap count.
const NI = { bell: "M5 14V9a5 5 0 0110 0v5l1.5 2h-13zM8.5 17.5a1.7 1.7 0 003 0", mention: "M10 13.2a3.2 3.2 0 100-6.4 3.2 3.2 0 000 6.4zM13.2 7v4.4a1.9 1.9 0 003.8 0V10a7 7 0 10-2.7 5.5", reply: "M8 5L3 9.5 8 14M3 9.5h8a5 5 0 015 5V16", comment: SI.chat, resolved: "M4 10.5l4 4 8-9", share: SI.share, version: SI.clock };
const NACC = { view: "view", comment: "comment on", edit: "edit" };
const notifHref = (n) => {                                                    // opens the revision the alert is about, with the right panel and comment
  if (!n.path) return "#/notifications";
  const q = new URLSearchParams(), old = n.rev && n.rev !== n.current_rev;
  if (["mention", "reply", "comment", "resolved"].includes(n.kind)) { if (old) q.set("rev", n.rev); if (n.comment_id) q.set("comment", n.comment_id); q.set("side", "cm"); }
  else if (n.kind === "version") { if (old) q.set("rev", n.rev); q.set("side", "hist"); }
  return "#" + n.path + (q.toString() ? "?" + q : "");
};
function NotifText({ n }) {
  const who = html`<b>${n.actor ? shown(n.actor) : "Someone"}</b>`, sp = html`<b>${n.title || n.ref}</b>`;
  return n.kind === "mention" ? html`${who} mentioned ${n.via ? html`your group <b>@${n.via}</b>` : "you"} in ${sp}`
    : n.kind === "reply" ? html`${who} replied to your comment in ${sp}` : n.kind === "comment" ? html`${who} commented on ${sp}`
    : n.kind === "resolved" ? html`${who} resolved your comment in ${sp}` : n.kind === "share" ? html`${who} shared ${sp} with you, you can ${NACC[n.body] || "open"} it`
    : n.kind === "version" ? html`${who} published a new revision of ${sp}` : html`${who} ${n.kind} ${sp}`;
}
function NotifRow({ n, onOpen, onToggle, onDelete }) {
  return html`<li class=${"nt-i" + (n.seen ? "" : " new")}><a class="nt-a" href=${notifHref(n)} onClick=${() => onOpen(n)}>
      <span class="nt-av"><${Avatar} p=${n.actor || { username: "?" }} size=${34} /><span class=${"nt-k " + n.kind} aria-hidden="true"><${SIc} d=${NI[n.kind] || NI.bell} /></span></span>
      <span class="nt-t"><span class="nt-l"><${NotifText} n=${n} /></span>
        ${n.body && n.kind !== "share" && html`<span class="nt-q">${n.body}</span>`}
        <small>${ago(n.created)}${n.rev && n.kind !== "share" ? " · revision " + n.rev : ""}${n.rev && n.rev !== n.current_rev && n.kind !== "share" ? " (older)" : ""}</small></span>${!n.seen && html`<i class="nt-dot" aria-label="Unread"></i>`}</a>
    ${(onToggle || onDelete) && html`<span class="nt-x">${onToggle && html`<button type="button" class="nt-b" onClick=${() => onToggle(n)}>${n.seen ? "Mark unread" : "Mark read"}</button>`}${onDelete && html`<button type="button" class="nt-b" onClick=${() => onDelete(n)}>Remove</button>`}</span>`}</li>`;
}
const setUnread = (n) => { if (typeof n === "number" && n !== store.unread) set({ unread: n }); };
function useNotifs(q, deps, on = true) {
  const [tick, setTick] = useState(0), r = useLoad(() => on ? api("/notifications?" + q) : Promise.resolve(null), [q, tick, on, ...deps]);
  useEffect(() => { if (r.d) setUnread(r.d.unread); }, [r.d]);
  const mark = async (body) => { try { const x = await api("/notifications/read", { method: "POST", body }); setUnread(x.unread); setTick((t) => t + 1); } catch (e) { toast(e.message, 1); } };
  const del = async (n) => { try { const x = await api("/notifications/" + n.id, { method: "DELETE" }); setUnread(x.unread); setTick((t) => t + 1); } catch (e) { toast(e.message, 1); } };
  return { r, mark, del, reload: () => setTick((t) => t + 1) };
}
function Bell() {
  const s = useStore(), [open, setOpen] = useState(false), [tab, setTab] = useState("all"), ref = useRef(), n = s.unread || 0, prev = useRef(null);
  useEffect(() => {
    let on = 1;
    const poll = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const r = await api("/notifications/count"); if (!on) return;
        if (prev.current != null && r.unread > prev.current) toast(r.unread - prev.current === 1 ? "You have a new notification" : (r.unread - prev.current) + " new notifications");
        else if (prev.current == null && r.unread > 0) { let seen = false; try { seen = sessionStorage.getItem("aihub_nt") === "1"; sessionStorage.setItem("aihub_nt", "1"); } catch {} if (!seen) toast("You have " + r.unread + " unread notification" + (r.unread > 1 ? "s" : "")); }
        prev.current = r.unread; setUnread(r.unread);
      } catch {}
    };
    poll(); const t = setInterval(poll, 30000), vis = () => poll();
    document.addEventListener("visibilitychange", vis); addEventListener("focus", vis);
    return () => { on = 0; clearInterval(t); document.removeEventListener("visibilitychange", vis); removeEventListener("focus", vis); };
  }, [s.me && s.me.username]);
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const key = (e) => { if (e.key === "Escape") { setOpen(false); const b = ref.current && ref.current.querySelector("button"); if (b) b.focus(); } };
    addEventListener("pointerdown", away); addEventListener("keydown", key); return () => { removeEventListener("pointerdown", away); removeEventListener("keydown", key); };
  }, [open]);
  const q = "limit=10" + (tab === "mention" ? "&kind=mention" : tab === "unread" ? "&unread=true" : ""), nf = useNotifs(q, [], open);
  const items = open && nf.r.d ? nf.r.d.items : [];
  const toggle = () => { if (matchMedia("(max-width:700px)").matches) return nav("/notifications"); setOpen(!open); };
  return html`<div class=${"nt" + (open ? " open" : "")} ref=${ref}>
    <button type="button" class=${"nt-bell" + (n ? " has" : "")} aria-haspopup="true" aria-expanded=${open} aria-label=${n ? "Notifications, " + n + " unread" : "Notifications"} onClick=${toggle}><${SIc} d=${NI.bell} /><span class="nt-lb">Notifications</span>${n > 0 && html`<b class="nt-n">${n > 99 ? "99+" : n}</b>`}</button>
    ${open && html`<div class="nt-p" role="dialog" aria-label="Notifications"><div class="nt-h"><b>Notifications</b><span class="sp"></span>${n > 0 && html`<button type="button" class="nt-b" onClick=${() => nf.mark({ all: true })}>Mark all read</button>`}</div>
      <div class="seg nt-tabs" role="tablist">${[["all", "All"], ["mention", "Mentions"], ["unread", "Unread" + (n ? " " + n : "")]].map(([k, l]) => html`<button key=${k} role="tab" aria-selected=${tab === k} class=${tab === k ? "on" : ""} onClick=${() => setTab(k)}>${l}</button>`)}</div>
      ${!nf.r.d ? (nf.r.e ? html`<p class="sp-hint nt-e">${nf.r.e}</p>` : html`<div class="skel" style="height:120px;margin:10px"></div>`)
        : items.length ? html`<ul class="nt-l2">${items.map((x) => html`<${NotifRow} key=${x.id} n=${x} onOpen=${(y) => { setOpen(false); if (!y.seen) nf.mark({ ids: [y.id] }); }} />`)}</ul>`
        : html`<p class="sp-hint nt-e">${tab === "mention" ? "Nobody has mentioned you yet." : tab === "unread" ? "You are all caught up." : "Nothing yet. People will show up here when they mention you, reply, or share a space."}</p>`}
      <a class="nt-f" href="#/notifications" onClick=${() => setOpen(false)}>See all notifications</a></div>`}</div>`;
}
const NFILT = [["all", "All", ""], ["mention", "Mentions", "&kind=mention"], ["reply", "Replies", "&kind=reply,comment,resolved"], ["version", "Revisions and shares", "&kind=version,share"], ["unread", "Unread", "&unread=true"]];
function Notifications() {
  const { me } = useStore(), [f, setF] = useState("all"), [lim, setLim] = useState(30);
  const nf = useNotifs("limit=" + lim + (NFILT.find((x) => x[0] === f) || NFILT[0])[2], [me && me.username], !!me), d = nf.r.d;
  if (!me) return html`<${Empty} t="Sign in to see your notifications" d="Mentions, replies and shares for your account show up here." />`;
  return html`<div class="stack nt-page"><div class="row"><h1>Notifications</h1><span class="sp"></span>${d && d.unread > 0 && html`<button type="button" class="btn sec sm" onClick=${() => nf.mark({ all: true })}>Mark all read</button>`}</div>
    <p class="sp-hint">Alerts for this account: someone mentions you or a group you are in, replies to your comment, comments on your space, shares a space with you, or publishes a new revision.</p>
    <div class="sp-chips" role="group" aria-label="Show">${NFILT.map(([k, l]) => html`<button type="button" key=${k} class=${"chip" + (f === k ? " on" : "")} aria-pressed=${f === k} onClick=${() => { setF(k); setLim(30); }}>${l}</button>`)}</div>
    ${!d ? (nf.r.e ? html`<${Err} e=${nf.r.e} />` : html`<${Skels} n=${4} />`) : d.items.length ? html`<ul class="nt-l2 nt-big">${d.items.map((x) => html`<${NotifRow} key=${x.id} n=${x} onOpen=${(y) => { if (!y.seen) nf.mark({ ids: [y.id] }); }} onToggle=${(y) => nf.mark({ ids: [y.id], seen: !y.seen })} onDelete=${nf.del} />`)}</ul>
      ${d.more && html`<button type="button" class="btn sec" onClick=${() => setLim(lim + 30)}>Show more</button>`}`
      : html`<${Empty} t=${f === "unread" ? "You are all caught up" : "Nothing here yet"} d="New alerts appear here and on the bell in the top bar." />`}</div>`;
}
// ---- Pub/Sub: topics (dotted names, sub topics), live messages with wildcards + regex, sharing (consume | produce | both), analytics.
// Same frame as Spaces: a filter rail + list on the index, a head + tool bar + panels on a topic, the same share dialog shape.
const PS_ACC = [["consume", "can consume"], ["produce", "can produce"], ["both", "can consume + produce"]];
const PsAccOpts = () => PS_ACC.map(([v, l]) => html`<option key=${v} value=${v}>${l}</option>`);
const PS_LVL = { admin: ["blue", "Owner"], both: ["green", "Consume + produce"], consume: ["", "Consume"], produce: ["orange", "Produce"] };
const PS_SORTS = { name: "Name", active: "Last message", busy: "Most messages", new: "Newest" };
const psBytes = (n) => n < 1024 ? (n || 0) + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
const psTime = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const PsLevel = ({ l }) => l && PS_LVL[l] ? html`<span class=${"badge " + PS_LVL[l][0]}>${PS_LVL[l][1]}</span>` : null;
const PsRow = ({ t, onOwner }) => html`<div class="sp-row ps-row" style=${"--h:" + hue(t.root) + ";--d:" + Math.min(t.depth, 4)}>
  <span class="sp-ico ps-ico" aria-hidden="true">${t.depth ? "SUB" : "TOP"}</span>
  <div class="sp-rm"><a class="sp-rt mono" href=${"#/t/" + t.name}>${t.name}</a>${t.visibility === "private" && html`<span class="badge orange">private</span>`}${t.visibility === "public" && t.public_access === "produce" && html`<span class="badge green">open publish</span>`}
    <div class="sp-rs"><button type="button" class="sp-by" onClick=${() => onOwner(t.owner)}>${t.owner_name || t.owner}</button>${t.title && html`<span>${t.title}</span>`}${t.description && html`<span class="sp-rd">${t.description}</span>`}</div></div>
  <span class="ps-rn" title="Messages in the last 24 hours">${fmt(t.pub_24h)}<i>/24h</i></span><span class="sp-rt2" title=${t.last_ts ? new Date(t.last_ts * 1000).toLocaleString() : "No message yet"}>${t.last_ts ? ago(t.last_ts) : "idle"}</span></div>`;

function TopicForm({ parent, onDone }) {           // a new root topic, or (with `parent`) a sub topic under it
  const [f, setF] = useState({ name: parent ? parent.name + "." : "", title: "", description: "", visibility: parent ? parent.visibility : "public", public_access: "consume", retention_hours: "", max_messages: "", tags: [] });
  const [busy, setBusy] = useState(false); const up = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const go = async (e) => { e.preventDefault(); setBusy(true);
    try { const t = await api("/topics", { method: "POST", body: { ...f, tags: f.tags.join(","), retention_hours: +f.retention_hours || 0, max_messages: +f.max_messages || 0 } }); toast("Topic " + t.name + " created"); onDone(t); }
    catch (er) { toast(er.message, 1); } setBusy(false); };
  return html`<form class="sp-form stack" onSubmit=${go}>
    <div class="sp-grid2"><label>Name<input class="field mono" value=${f.name} required placeholder="orders.eu" onInput=${(e) => setF({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") })} />
        <small>${parent ? "Under " + parent.name + ": you are its owner, so you may add sub topics." : "Dots make levels: orders, orders.eu, orders.eu.paid."}</small></label>
      <label>Title<input class="field" value=${f.title} placeholder="Shown on the list" onInput=${up("title")} /></label></div>
    <label>Description<input class="field" value=${f.description} placeholder="What is published here, and by whom" onInput=${up("description")} /></label>
    <div class="sp-f"><span>Tags</span><${TagInput} value=${f.tags} onChange=${(t) => setF({ ...f, tags: t })} /></div>
    <div class="row"><div class="seg" role="group" aria-label="Who can see it">${["public", "private"].map((v) => html`<button type="button" key=${v} class=${f.visibility === v ? "on" : ""} onClick=${() => setF({ ...f, visibility: v })}>${v === "public" ? "Public" : "Private"}</button>`)}</div>
      <span class="sp-hint">${f.visibility === "public" ? "Anyone may read it (signed out too). Share to let people publish." : "Only you, owners of the topics above it, and the people and groups you share it with."}</span></div>
    <div class="sp-grid2">${f.visibility === "public" && html`<label>Signed-in people may<select class="field" value=${f.public_access} onChange=${up("public_access")}><option value="consume">consume only</option><option value="produce">consume and publish</option></select></label>`}
      <label>Keep messages (hours, empty = hub default)<input class="field" type="number" min="1" max="8760" value=${f.retention_hours} onInput=${up("retention_hours")} /></label>
      <label>At most messages (empty = hub default)<input class="field" type="number" min="10" value=${f.max_messages} onInput=${up("max_messages")} /></label></div>
    <div class="row"><button class="btn" disabled=${busy || !f.name || /\.$/.test(f.name)}>${busy ? "Creating…" : parent ? "Create sub topic" : "Create topic"}</button><span class="sp-hint">or: <code>aihub pubsub create ${f.name || "NAME"}${f.visibility === "private" ? " --private" : ""}</code></span></div></form>`;
}

function PubSub() {
  const { me } = useStore(); const qs = hashQ();
  const [f, setF] = useState({ q: qs.get("q") || "", scope: qs.get("tab") || "all", owner: qs.get("owner") || "", vis: qs.get("vis") || "", sort: qs.get("sort") || "name" });
  const [mk, setMk] = useState(qs.get("new") === "1"), [rail, setRail] = useState(false);
  const set = (o) => setF((x) => ({ ...x, ...o })); const dq = debounced(f.q), scope = me ? f.scope : "all", who = me && me.username;
  useEffect(() => { const h = location.hash.split("?")[0], p = new URLSearchParams();
    for (const [k, v, d] of [["q", dq, ""], ["tab", scope, "all"], ["owner", f.owner, ""], ["vis", f.vis, ""], ["sort", f.sort, "name"]]) if (v && v !== d) p.set(k, v);
    history.replaceState(null, "", h + (p.toString() ? "?" + p : "")); }, [dq, scope, f.owner, f.vis, f.sort]);
  const l = useLoad(() => api("/topics?" + new URLSearchParams({ q: dq, scope, owner: f.owner, sort: f.sort, limit: 500 })), [dq, scope, f.owner, f.sort, who]);
  const fx = useLoad(() => api("/topics/facets?" + new URLSearchParams({ q: dq })).catch(() => null), [dq, who]);
  const ov = useLoad(() => api("/topics/overview").catch(() => null), [who]);
  const X = fx.d || { owners: [], visibility: {}, scopes: {} }, O = ov.d || {};
  const items = ((l.d && l.d.items) || []).filter((t) => !f.vis || t.visibility === f.vis);
  const groups = []; for (const t of items) { const g = groups[groups.length - 1]; if (g && g.k === t.root && f.sort === "name") g.items.push(t); else groups.push({ k: f.sort === "name" ? t.root : "", items: [t] }); }
  const active = [f.owner && ["Owner", f.owner, () => set({ owner: "" })], f.vis && ["Visibility", f.vis, () => set({ vis: "" })], dq && ["Search", dq, () => set({ q: "" })]].filter(Boolean);
  const filtered = active.length > 0 || scope !== "all";
  const body = l.e ? html`<${Err} e=${l.e} />` : !l.d ? html`<${Skels} n=${4} />`
    : !items.length ? html`<${Empty} t=${filtered ? "No topics match" : "No topics yet"} d=${filtered ? "Try other words or remove a filter." : me ? "Create the first one with New topic, or: aihub pubsub create orders" : "Sign in to create the first one."} />`
    : html`<div class=${"sp-res" + (l.loading ? " busy" : "")}>${groups.map((g, gi) => html`<section class="sp-grp" key=${gi + g.k}>${g.k && groups.length > 1 && html`<h2 class="sp-gh"><span class="mono">${g.k}</span><i>${g.items.length}</i></h2>`}
        <div class="sp-list">${g.items.map((t) => html`<${PsRow} key=${t.name} t=${t} onOwner=${(o) => set({ owner: o })} />`)}</div></section>`)}</div>`;
  return html`<div class="stack"><div class="kn-head"><div><h1>Pub/Sub</h1><p class="lead">Topics your tools, works and bots publish to and listen on: sub topics, wildcards and a regex on the message.</p></div>
      ${me && can("create_topics") && html`<button class="btn" aria-haspopup="dialog" onClick=${() => setMk(true)}>New topic</button>`}</div>
    ${mk && html`<${Dlg} title="New topic" cls="sp-new" onClose=${() => setMk(false)}><${TopicForm} onDone=${(t) => nav("/t/" + t.name)} /><//>`}
    <div class="kpis"><div class="stat"><b>${fmt(O.topics || 0)}</b><span>topics you can see</span></div><div class="stat"><b>${fmt(O.pub_24h || 0)}</b><span>messages published, 24 h</span></div><div class="stat"><b>${fmt(O.deliv_24h || 0)}</b><span>messages delivered, 24 h</span></div></div>
    <div class="spx"><aside class=${"spx-rail" + (rail ? " open" : "")} aria-label="Filters">
        ${me && html`<section class="spf"><h3>Show</h3><div class="seg spf-seg" role="group" aria-label="Scope">${[["all", "All"], ["mine", "Mine"], ["shared", "Shared"]].map(([v, lb]) => html`<button type="button" key=${v} class=${scope === v ? "on" : ""} onClick=${() => set({ scope: v })}>${lb}${X.scopes[v] != null && html` <i>${X.scopes[v]}</i>`}</button>`)}</div></section>`}
        <${Facet} title="Visibility" items=${["public", "private"].filter((v) => X.visibility[v]).map((v) => ({ id: v, label: v === "public" ? "Public" : "Private", n: X.visibility[v] }))} sel=${f.vis} onPick=${(v) => set({ vis: v })} />
        <${Facet} title="Owners" items=${X.owners.map((o) => ({ id: o.username, label: o.name || o.username, n: o.n }))} sel=${f.owner} onPick=${(v) => set({ owner: v })} cap=${8} find=${true} /></aside>
      <div class="spx-main">
        <div class="spx-bar"><${Search} value=${f.q} onInput=${(v) => set({ q: v })} ph="Search topic, title, owner, tag…" />
          <button type="button" class="btn sec spx-ft" aria-expanded=${rail} onClick=${() => setRail(!rail)}>Filters${filtered ? " ·" + (active.length + (scope !== "all" ? 1 : 0)) : ""}</button></div>
        <div class="spx-tools"><span class="spx-n" aria-live="polite">${!l.d ? "Loading…" : items.length.toLocaleString() + (items.length === 1 ? " topic" : " topics")}</span>
          <label>Sort<select class="field sm" value=${f.sort} onChange=${(e) => set({ sort: e.target.value })}>${Object.entries(PS_SORTS).map(([k, lb]) => html`<option value=${k}>${lb}</option>`)}</select></label></div>
        ${filtered && html`<div class="spx-act">${active.map(([k, v, rm]) => html`<button type="button" class="chip on" key=${k} onClick=${rm}>${k}: ${v} <span aria-hidden="true">×</span></button>`)}
          ${scope !== "all" && html`<button type="button" class="chip on" onClick=${() => set({ scope: "all" })}>${scope === "mine" ? "Mine" : "Shared with me"} <span aria-hidden="true">×</span></button>`}
          <button type="button" class="spx-clear" onClick=${() => set({ q: "", owner: "", vis: "", scope: "all" })}>Clear all</button></div>`}
        ${body}</div></div></div>`;
}

function TopicShare({ t, onClose, onSaved }) {
  const [tick, setTick] = useState(0), [pick, setPick] = useState({}), [flt, setFlt] = useState(""), [type, setType] = useState(""), [acc, setAcc] = useState("consume"), [busy, setBusy] = useState(false);
  const a = useLoad(() => api("/topics/" + t.name + "/access"), [t.name, tick]);
  const all = useLoad(() => api("/groups/lookup?limit=500"), [t.name]);
  const mine = (a.d && a.d.access) || [], inh = (a.d && a.d.inherited) || [];
  const have = new Set(mine.map((x) => x.type + ":" + x.name)), q = flt.trim().toLowerCase(), key = (c) => c.type + ":" + c.name;
  const cand = [...((all.d && all.d.groups) || []).map((n) => ({ type: "group", name: n, label: n })), ...((all.d && all.d.users) || []).map((u) => ({ type: "user", name: u.username, label: u.display_name ? u.display_name + " (" + u.username + ")" : u.username }))]
    .filter((c) => c.name !== t.owner && !have.has(key(c)) && (!q || c.label.toLowerCase().includes(q)));
  const shownC = type ? cand.filter((c) => c.type === type) : cand, chosen = Object.keys(pick).filter((k) => pick[k]);
  const share = async () => { setBusy(true);
    try { const items = chosen.map((k) => { const [ty, ...r] = k.split(":"); return { type: ty, name: r.join(":") }; }); await api("/topics/" + t.name + "/access", { method: "PUT", body: { items, access: acc } }); toast("Shared with " + items.length); setPick({}); setTick(tick + 1); }
    catch (er) { toast(er.message, 1); } setBusy(false); };
  const rm = async (x) => { try { await api("/topics/" + t.name + "/access/" + x.type + "/" + encodeURIComponent(x.name), { method: "DELETE" }); setTick(tick + 1); } catch (er) { toast(er.message, 1); } };
  const setLevel = async (x, access) => { try { await api("/topics/" + t.name + "/access", { method: "PUT", body: { type: x.type, name: x.name, access } }); setTick(tick + 1); } catch (er) { toast(er.message, 1); } };
  const setPublic = async (v) => { try { onSaved(await api("/topics/" + t.name, { method: "PATCH", body: { public_access: v } })); toast(v === "produce" ? "Signed-in people may publish now" : "The public may only consume now"); } catch (er) { toast(er.message, 1); } };
  return html`<${Dlg} title="Who can consume and produce" cls="sp-share" onClose=${onClose}><p class="sp-hint">${t.visibility === "public" ? "Public: anyone may consume (read) it, signed out too. Share below to let people publish, or make it private." : "Private: you, owners of the topics above it, and these people and groups."} Grants here also reach every sub topic below ${t.name}.</p>
    ${t.visibility === "public" && html`<div class="sp-prow sp-pubacc"><${Av} n="everyone" t="group" /><span class="sp-pn"><b>Signed-in people</b><small>Visitors who are not signed in can only consume</small></span>
      <select class="field sm" value=${t.public_access} onChange=${(e) => setPublic(e.target.value)} aria-label="What signed-in people may do"><option value="consume">can consume</option><option value="produce">can consume + produce</option></select></div>`}
    <div class="sp-tools"><input class="field" type="search" placeholder="Filter people and groups" value=${flt} onInput=${(e) => setFlt(e.target.value)} />
      <div class="sp-chips">${[["", "All"], ["user", "People"], ["group", "Groups"]].map(([k, lb]) => html`<button type="button" key=${k} class=${"chip" + (type === k ? " on" : "")} onClick=${() => setType(k)}>${lb}</button>`)}</div></div>
    <ul class="sp-pick">${all.d ? shownC.map((c) => html`<li key=${key(c)}><label class=${"sp-prow" + (pick[key(c)] ? " on" : "")}><input type="checkbox" checked=${!!pick[key(c)]} onChange=${() => setPick({ ...pick, [key(c)]: !pick[key(c)] })} /><${Av} n=${c.name} t=${c.type} /><span class="sp-pn"><b>${c.label}</b></span><span class="badge">${c.type === "group" ? "group" : "person"}</span></label></li>`) : html`<li class="sp-hint">Loading…</li>`}${all.d && !shownC.length && html`<li class="sp-hint">Nobody left to pick.</li>`}</ul>
    <div class="sp-bar"><select class="field sm" value=${acc} onChange=${(e) => setAcc(e.target.value)} aria-label="Access level"><${PsAccOpts} /></select>
      <button class="btn sm" onClick=${share} disabled=${!chosen.length || busy}>${busy ? "Sharing…" : chosen.length ? "Share with " + chosen.length : "Share"}</button></div>
    <h3 style="margin-top:12px">Shared on ${t.name} <span class="mute">${mine.length || ""}</span></h3>
    <ul class="sp-pick">${mine.map((x) => html`<li key=${x.type + x.name}><div class="sp-prow"><${Av} n=${x.name} t=${x.type} /><span class="sp-pn"><b>${x.name}</b><small>${x.type === "group" ? "group" : "person"}</small></span>
      <select class="field sm" value=${x.access} onChange=${(e) => setLevel(x, e.target.value)} aria-label=${"Access for " + x.name}><${PsAccOpts} /></select>
      <button class="btn sec sm" onClick=${() => rm(x)} aria-label=${"Remove " + x.name}>Remove</button></div></li>`)}${a.d && !mine.length && html`<li class="sp-hint">Not shared with anyone yet.</li>`}</ul>
    ${inh.length > 0 && html`<h3 style="margin-top:12px">From the topics above</h3><ul class="sp-pick">${inh.map((x) => html`<li key=${x.topic + x.type + x.name}><div class="sp-prow"><${Av} n=${x.name} t=${x.type} /><span class="sp-pn"><b>${x.name}</b><small>on <a href=${"#/t/" + x.topic}>${x.topic}</a></small></span><span class="badge">${(PS_ACC.find((p) => p[0] === x.access) || [0, x.access])[1]}</span></div></li>`)}</ul>`}<//>`;
}

function TopicSettings({ t, onSaved, onClose }) {
  const [f, setF] = useState({ title: t.title, description: t.description, tags: t.tags.slice(), visibility: t.visibility, public_access: t.public_access, retention_hours: t.retention_hours || "", max_messages: t.max_messages || "" });
  const up = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async (e) => { e.preventDefault(); try { onSaved(await api("/topics/" + t.name, { method: "PATCH", body: { ...f, tags: f.tags.join(","), retention_hours: +f.retention_hours || 0, max_messages: +f.max_messages || 0 } })); toast("Saved"); } catch (er) { toast(er.message, 1); } };
  return html`<${Dlg} title="Topic settings" cls="sp-set" onClose=${onClose}><div class="sp-panel"><form class="stack" onSubmit=${save}>
    <label>Title<input class="field" value=${f.title} onInput=${up("title")} /></label>
    <label>Description<input class="field" value=${f.description} onInput=${up("description")} /></label>
    <div class="sp-f"><span>Tags</span><${TagInput} value=${f.tags} onChange=${(x) => setF({ ...f, tags: x })} /></div>
    <div class="sp-grid2"><label>Visibility<select class="field" value=${f.visibility} onChange=${up("visibility")}><option value="public">Public</option><option value="private">Private</option></select></label>
      ${f.visibility === "public" && html`<label>Signed-in people may<select class="field" value=${f.public_access} onChange=${up("public_access")}><option value="consume">consume only</option><option value="produce">consume and publish</option></select></label>`}</div>
    <div class="sp-grid2"><label>Keep messages (hours)<input class="field" type="number" min="1" max="8760" placeholder=${"hub default: " + t.effective_retention_hours} value=${f.retention_hours} onInput=${up("retention_hours")} /></label>
      <label>At most messages<input class="field" type="number" min="10" placeholder=${"hub default: " + t.effective_max_messages} value=${f.max_messages} onInput=${up("max_messages")} /></label></div>
    <div class="row"><button class="btn">Save</button></div></form></div><//>`;
}

const psShow = (d) => typeof d === "string" ? d : JSON.stringify(d, null, 2);
function PsMsg({ m, open, onToggle }) {
  const txt = psShow(m.data), flat = typeof m.data === "string" ? m.data.replace(/\s+/g, " ") : JSON.stringify(m.data);
  return html`<li class=${"ps-msg" + (open ? " open" : "")}><button type="button" class="ps-mh" aria-expanded=${open} onClick=${onToggle}>
      <span class="ps-mt" title=${new Date(m.ts * 1000).toLocaleString()}>${psTime(m.ts)}</span><span class="ps-ms"><span class="mono">${m.subject}</span>${m.key && html`<span class="badge">${m.key}</span>`}</span>
      <span class="ps-mp">${open ? "" : flat.length > 240 ? flat.slice(0, 240) + "…" : flat}</span><span class="ps-mb">${m.by || "—"} · #${m.id}</span></button>
    ${open && html`<div class="ps-md"><pre class="mono">${txt}</pre>${Object.keys(m.headers || {}).length > 0 && html`<p class="xs mut3 mono">${Object.entries(m.headers).map(([k, v]) => k + ": " + v).join("  ·  ")}</p>`}
      <div class="row"><button type="button" class="btn sec sm" onClick=${() => copy(txt)}>Copy data</button><span class="xs mut3">${m.type} · ${psBytes(m.size)}</span></div></div>`}</li>`;
}
function PsLive({ t }) {                             // a live tail: the last 50 matching messages, then a long poll that appends as they arrive
  const def = t.name + ".#", qs = hashQ();
  const [pat, setPat] = useState(qs.get("pattern") || def), [rx, setRx] = useState(qs.get("match") || ""), [live, setLive] = useState(true);
  const dpat = debounced(pat, 500), drx = debounced(rx, 500);
  const [items, setItems] = useState(null), [err, setErr] = useState(null), [open, setOpen] = useState({}), [paused, setPaused] = useState(false);
  useEffect(() => { setHashQ("pattern", dpat === def ? null : dpat); setHashQ("match", drx || null); }, [dpat, drx]);
  useEffect(() => {
    let dead = false; const ctl = new AbortController(); setErr(null); setItems(null);
    const q = (x) => new URLSearchParams({ pattern: dpat, ...(drx ? { match: drx } : {}), ...x });
    (async () => {
      let pos;
      try { const r = await api("/pubsub/messages?" + q({ tail: 50 }), { signal: ctl.signal }); if (dead) return; setItems(r.items.reverse()); pos = r.next; }
      catch (e) { if (!dead) setErr(e.message); return; }
      while (!dead && live) {
        try { const r = await api("/pubsub/messages?" + q({ after: pos, wait: 25, limit: 200 }), { signal: ctl.signal }); if (dead) return; pos = r.next;
          if (r.items.length) setItems((x) => [...r.items.reverse(), ...(x || [])].slice(0, 500)); setErr(null); }
        catch (e) { if (dead) return; setErr(e.message); await new Promise((s) => setTimeout(s, 3000)); }
      }
    })();
    return () => { dead = true; ctl.abort(); };
  }, [dpat, drx, live, t.name]);
  const [frozen, setFrozen] = useState(null); useEffect(() => { if (paused) setFrozen(items); }, [paused]);
  const list = (paused ? frozen : items) || [];
  return html`<div class="stack ps-live">
    <div class="ps-filt"><label><span>Subject pattern</span><input class="field mono" value=${pat} onInput=${(e) => setPat(e.target.value.toLowerCase())} placeholder=${def} aria-describedby="ps-ph" /></label>
      <label><span>Message regex (optional)</span><input class="field mono" value=${rx} onInput=${(e) => setRx(e.target.value)} placeholder="error|timeout" /></label>
      <div class="ps-fb"><span class=${"ps-dot" + (live && !err ? " on" : "")} aria-hidden="true"></span><span class="xs mut">${err ? "" : live ? (paused ? "Paused (still listening)" : "Live") : "Stopped"}</span>
        <button type="button" class="btn sec sm" onClick=${() => setPaused(!paused)} disabled=${!live}>${paused ? "Resume" : "Pause"}</button>
        <button type="button" class="btn sec sm" onClick=${() => setLive(!live)}>${live ? "Stop" : "Listen"}</button>
        <button type="button" class="btn sec sm" onClick=${() => { setItems([]); setFrozen([]); }}>Clear</button></div></div>
    <p class="xs mut3" id="ps-ph"><code>*</code> one part · <code>></code> one or more parts below · <code>#</code> the topic and everything below · e.g. <code>${t.name}.*.created</code></p>
    ${err && html`<p class="ps-err" role="alert">${err}</p>`}
    ${items == null && !err ? html`<div class="skel" style="height:160px"></div>` : list.length ? html`<ul class="ps-msgs" aria-live="polite">${list.map((m) => html`<${PsMsg} key=${m.id} m=${m} open=${!!open[m.id]} onToggle=${() => setOpen({ ...open, [m.id]: !open[m.id] })} />`)}</ul>`
      : !err && html`<${Empty} t="No messages yet" d=${"Nothing matches " + dpat + (drx ? " and /" + drx + "/" : "") + " in what the hub keeps. New ones show here as they arrive."} />`}</div>`;
}
function PsPublish({ t }) {
  const [subj, setSubj] = useState(t.name), [key, setKey] = useState(""), [data, setData] = useState(""), [asJson, setAsJson] = useState(true), [busy, setBusy] = useState(false);
  const send = async (e) => { e.preventDefault(); let d = data;
    if (asJson && data.trim()) { try { d = JSON.parse(data); } catch { return toast("Not valid JSON: untick JSON to send it as text", 1); } }
    setBusy(true); try { const r = await api("/pubsub/publish", { method: "POST", body: { subject: subj, data: d, ...(key ? { key } : {}) } }); toast("Published #" + r.ids[0]); setData(""); } catch (er) { toast(er.message, 1); } setBusy(false); };
  return html`<form class="card stack ps-pub" onSubmit=${send}><h3>Publish</h3>
    <div class="sp-grid2"><label>Subject<input class="field mono" value=${subj} onInput=${(e) => setSubj(e.target.value.toLowerCase())} /></label><label>Key (optional)<input class="field" value=${key} onInput=${(e) => setKey(e.target.value)} placeholder="order-42" /></label></div>
    <label>Data<textarea class="field mono" rows="4" value=${data} onInput=${(e) => setData(e.target.value)} placeholder=${asJson ? '{"id": 42, "status": "paid"}' : "plain text"}></textarea></label>
    <div class="row"><label class="sp-check"><input type="checkbox" checked=${asJson} onChange=${(e) => setAsJson(e.target.checked)} /> JSON</label><span class="sp"></span><button class="btn" disabled=${busy || !subj}>${busy ? "Sending…" : "Publish"}</button></div></form>`;
}
function PsStats({ t }) {
  const [days, setDays] = useState(7); const s = useLoad(() => api("/topics/" + t.name + "/stats?days=" + days), [t.name, days]);
  if (s.e) return html`<${Err} e=${s.e} />`; if (!s.d) return html`<div class="skel" style="height:300px"></div>`;
  const d = s.d, PC = { pub: "var(--blue)", deliv: "var(--green)" };
  const series = d.series.map((x) => ({ ...x, date: d.hourly ? x.date.slice(5) : x.date }));
  return html`<div class="stack"><div class="row"><div class="seg" role="group" aria-label="Period">${[[1, "24 hours"], [7, "7 days"], [30, "30 days"], [90, "90 days"]].map(([v, lb]) => html`<button type="button" key=${v} class=${days === v ? "on" : ""} onClick=${() => setDays(v)}>${lb}</button>`)}</div>
      <span class="xs mut3">${t.name} and ${d.topics > 1 ? d.topics - 1 + " sub topic record(s) below it" : "everything published under it"}</span></div>
    <div class="kpis"><${Kpi} label="Published" value=${d.totals.pub} prev=${d.prior.pub} /><${Kpi} label="Delivered" value=${d.totals.deliv} prev=${d.prior.deliv} />
      <div class="card stat"><span>Kept now</span><b>${fmt(d.stored.messages)}</b><span class="xs mut3">${psBytes(d.stored.bytes)}${d.stored.oldest ? " · since " + ago(d.stored.oldest) : ""}</span></div>
      <div class="card stat"><span>Active clients (10 min)</span><b>${d.clients.filter((c) => c.active).length}</b><span class="xs mut3">${d.clients.length} in this period</span></div></div>
    <div class="card"><h3>Messages ${d.hourly ? "per hour" : "per day"}</h3><${LineChart} daily=${series} series=${["pub", "deliv"]} colors=${PC} labels=${{ pub: "published", deliv: "delivered" }} /></div>
    <div class="ps-2"><div class="card"><h3>Busiest subjects (kept messages)</h3><${Bars} items=${d.subjects} /></div>
      <div class="card"><h3>Producers and consumers</h3>${d.clients.length ? html`<div class="tscroll"><table class="tbl ps-cl"><thead><tr><th>Who</th><th>Role</th><th>Pattern</th><th style="text-align:right">Messages</th><th>Last</th></tr></thead><tbody>
        ${d.clients.map((c, i) => html`<tr key=${i}><td>${c.username ? c.display_name || c.username : html`<span class="mut3">hidden</span>`}</td><td><span class=${"badge " + (c.role === "produce" ? "orange" : "green")}>${c.role}</span></td><td class="mono xs">${c.pattern || "—"}</td><td style="text-align:right">${fmt(c.n)}</td><td>${c.active ? html`<span class="ps-dot on" title="active"></span>` : ""}${ago(c.last)}</td></tr>`)}</tbody></table></div>` : html`<p class="mut sm">Nobody published or listened in this period.</p>`}
        ${!t.can_manage && d.clients.length > 0 && html`<p class="xs mut3">Names are shown to the owner only.</p>`}</div></div></div>`;
}
function PsConnect({ t }) {
  const hub = location.origin + location.pathname.replace(/\/$/, "");
  return html`<div class="stack"><div class="card stack"><h3>From a terminal</h3>
      <${Cmd} text=${"aihub pubsub sub '" + t.name + ".#'"} /><${Cmd} text=${"aihub pubsub sub '" + t.name + ".>' --match 'error|fail' --durable my-worker"} />
      <${Cmd} text=${"aihub pubsub pub " + t.name + " '{\"status\": \"paid\"}'"} /><${Cmd} text=${"tail -f app.log | aihub pubsub pub " + t.name + ".logs --lines"} /></div>
    <div class="card stack"><h3>From aihub-ui works</h3><p class="sm mut">Add <b>Start: Pub/Sub message</b> (pattern <code>${t.name}.#</code>, optional regex) to start a run for each message, and <b>Publish to Pub/Sub</b> to send one. Both use your aihub login.</p></div>
    <div class="card stack"><h3>HTTP</h3><p class="sm mut">Use a token from <code>aihub login</code> (Authorization: Bearer …).</p>
      <${Cmd} text=${"curl -H \"Authorization: Bearer $TOKEN\" -H 'Content-Type: application/json' -d '{\"subject\":\"" + t.name + "\",\"data\":{\"id\":1}}' " + hub + "/api/v1/pubsub/publish"} />
      <${Cmd} text=${"curl -H \"Authorization: Bearer $TOKEN\" '" + hub + "/api/v1/pubsub/messages?pattern=" + encodeURIComponent(t.name + ".#") + "&wait=25'"} /></div></div>`;
}
function TopicPage({ name }) {
  const st = useStore(), { me } = st; const [tick, setTick] = useState(0), [panel, setPanel] = useState(null), [ask, setAsk] = useState(false), [mkSub, setMkSub] = useState(false);
  const m = useLoad(() => api("/topics/" + name), [name, tick, me && me.username]); const t = m.d;
  const tab0 = hashQ().get("tab"), [tab, setTabS] = useState(["live", "subs", "stats", "connect"].includes(tab0) ? tab0 : "live");
  const setTab = (v) => { setTabS(v); setHashQ("tab", v === "live" ? null : v); };
  if (!t) return m.e ? html`<${Empty} t="Topic not found" d=${me ? "It may be private, or the name is wrong. " + m.e : "It may be private: sign in, then open the link again."} />` : html`<div class="skel" style="height:50vh"></div>`;
  const del = async () => { try { const r = await api("/topics/" + t.name, { method: "DELETE" }); toast("Deleted " + r.removed + " topic record(s)"); nav(t.parents.length ? "/t/" + t.parents[t.parents.length - 1] : "/pubsub"); } catch (e) { toast(e.message, 1); setAsk(false); } };
  const saved = () => { setTick(tick + 1); setPanel(null); };
  const Ib = ({ d, label, on, onClick, cls = "" }) => html`<button class=${"sp-ib " + cls + (on ? " on" : "")} title=${label} aria-label=${label} aria-pressed=${on == null ? null : !!on} onClick=${onClick}><${SIc} d=${d} /><span class="lb">${label}</span></button>`;
  const crumbs = t.name.split("."), TABS = [["live", "Messages"], ["subs", "Sub topics", t.children_total], ["stats", "Analytics"], ["connect", "Connect"]];
  return html`<div class="stack sp-page ps-page">
    <div class="sp-head"><a class="sp-back" href="#/pubsub">‹ Pub/Sub</a><h1>${t.title || t.name}</h1>
      <p class="sp-ref"><${Avatar} p=${{ username: t.owner, display_name: t.owner_name, avatar_url: t.owner_avatar }} size=${18} />
        <span class="mono ps-crumbs">${crumbs.map((c, i) => { const n = crumbs.slice(0, i + 1).join("."), rec = i === crumbs.length - 1 || t.parents.includes(n); return html`${i ? "." : ""}${rec && i < crumbs.length - 1 ? html`<a href=${"#/t/" + n}>${c}</a>` : c}`; })}</span>
        <span class=${"badge " + (t.visibility === "private" ? "orange" : "blue")}>${t.visibility}</span><${PsLevel} l=${t.level} /><span>${fmt(t.msgs)} published here · ${t.last_ts ? "last " + ago(t.last_ts) : "no message yet"}</span></p>
      ${t.description && html`<p class="sp-desc">${t.description}</p>`}</div>
    <div class="sp-tools" role="toolbar" aria-label="Topic tools">
      <div class="seg" role="tablist" aria-label="View">${TABS.map(([k, lb, n]) => html`<button key=${k} role="tab" aria-selected=${tab === k} class=${tab === k ? "on" : ""} onClick=${() => setTab(k)}>${lb}${n ? html` <i>${n}</i>` : ""}</button>`)}</div>
      <span class="sp-sep"></span>
      <${Ib} d=${SI.link} label="Copy link" onClick=${() => copy(location.origin + location.pathname.replace(/\/$/, "/") + "#/t/" + t.name)} />
      ${t.can_manage && html`<span class="sp-sep"></span><${Ib} d=${SI.gear} label="Settings" on=${panel === "set"} onClick=${() => setPanel(panel === "set" ? null : "set")} />
        <${Ib} d=${SI.share} label="Share" on=${panel === "share"} onClick=${() => setPanel(panel === "share" ? null : "share")} />
        ${ask ? html`<span class="sp-ask">Delete <b>${t.name}</b>${t.children_total ? " and " + t.children_total + " sub topic(s)" : ""} with all messages?<button class="btn sec sm" onClick=${() => setAsk(false)}>Cancel</button><button class="btn danger sm" onClick=${del}>Delete</button></span>` : html`<${Ib} d=${SI.trash} label="Delete" cls="warn" onClick=${() => setAsk(true)} />`}`}</div>
    ${panel === "set" && html`<${TopicSettings} t=${t} onClose=${() => setPanel(null)} onSaved=${saved} />`}
    ${panel === "share" && html`<${TopicShare} t=${t} onClose=${() => setPanel(null)} onSaved=${() => setTick(tick + 1)} />`}
    ${mkSub && html`<${Dlg} title=${"New sub topic of " + t.name} cls="sp-new" onClose=${() => setMkSub(false)}><${TopicForm} parent=${t} onDone=${(x) => { setMkSub(false); nav("/t/" + x.name); }} /><//>`}
    ${tab === "live" && html`<div class=${"ps-work" + (t.can_produce ? " has-pub" : "")}>${t.can_consume ? html`<${PsLive} t=${t} key=${t.name} />` : html`<${Empty} t="You may publish here, not read" d="Ask the owner to share it with you as consume to see messages." />`}${t.can_produce && html`<${PsPublish} t=${t} />`}</div>`}
    ${tab === "subs" && html`<div class="stack"><div class="row"><p class="mut sm" style="flex:1">A subject needs no record of its own: <code>${t.name}.anything</code> is published to the nearest topic above it. Add a sub topic when it should have its own visibility, sharing or retention.</p>
        ${t.can_manage && html`<button class="btn" onClick=${() => setMkSub(true)}>New sub topic</button>`}</div>
      ${t.children.length ? html`<div class="sp-list">${t.children.map((x) => html`<${PsRow} key=${x.name} t=${x} onOwner=${(o) => nav("/pubsub?owner=" + o)} />`)}</div>` : html`<${Empty} t="No sub topics" d="Everything below this topic follows its rules." />`}</div>`}
    ${tab === "stats" && html`<${PsStats} t=${t} />`}
    ${tab === "connect" && html`<${PsConnect} t=${t} />`}</div>`;
}

function NavMenu({ label, lead, items }) {
  const [open, setOpen] = useState(false); const ref = useRef();
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const key = (e) => { if (e.key === "Escape") { setOpen(false); const b = ref.current && ref.current.querySelector("button"); if (b) b.focus(); } };
    addEventListener("pointerdown", away); addEventListener("keydown", key); return () => { removeEventListener("pointerdown", away); removeEventListener("keydown", key); };
  }, [open]);
  const act = items.some((i) => i.on);
  return html`<div class=${"dd" + (open ? " open" : "") + (act ? " on" : "")} ref=${ref}>
    <button type="button" class="dd-b" aria-haspopup="true" aria-expanded=${open} onClick=${() => setOpen(!open)}>${lead}<span>${label}</span><svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4l4 4 4-4"/></svg></button>
    <div class="dd-p">${items.map((i) => html`<a key=${i.k} href=${i.href} class=${i.on ? "on" : ""} aria-current=${i.on ? "page" : null} onClick=${(e) => { setOpen(false); i.onClick && i.onClick(e); }}>${i.label}</a>`)}</div></div>`;
}

// ---------- shell
function App() {
  const s = useStore(); const path = s.route.split("?")[0], seg = path.split("/").filter(Boolean);
  useEffect(() => { loadMe(); loadBrand(); }, []);
  const lk = useRef(), ind = useRef();
  const place = () => { const n = lk.current, i = ind.current; if (!n || !i) return; const a = n.querySelector("a.on"); if (!a) { i.style.opacity = 0; return; } i.style.opacity = 1; i.style.transform = `translateX(${a.offsetLeft}px) scaleX(${a.offsetWidth})`; };
  useEffect(() => { place(); }, [path]);
  const first = useRef(true);
  const bare = new URLSearchParams(s.route.split("?")[1] || "").get("bare") === "1" && seg[0] === "s";   // a space link without the hub header and footer (for embedding)
  useEffect(() => { document.body.classList.toggle("bare", bare); return () => document.body.classList.remove("bare"); }, [bare]);
  const [menu, setMenu] = useState(false);
  useEffect(() => { setMenu(false); }, [s.route]);
  useEffect(() => { if (!menu) return; const k = (e) => { if (e.key === "Escape") setMenu(false); }; addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [menu]);
  useEffect(() => {
    const k = (e) => { const t = e.target, typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
      const slash = e.key === "/" && !typing && !e.metaKey && !e.ctrlKey, cmdk = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
      if (slash || cmdk) { const f = document.querySelector(".search input"); if (f) { e.preventDefault(); f.focus(); f.select(); } else if (!typing || cmdk) { e.preventDefault(); nav("/browse"); } }
      else if (e.key === "Escape" && typing && t.type === "search") t.blur(); };
    addEventListener("keydown", k); return () => removeEventListener("keydown", k);
  }, []);
  useEffect(() => {
    const top = document.getElementById("top"); if (!top || !window.IntersectionObserver) return;
    const io = new IntersectionObserver(([e]) => document.body.classList.toggle("scrolled", !e.isIntersecting));
    io.observe(top); return () => io.disconnect();
  }, []);
  useEffect(() => {
    const moved = !first.current; first.current = false;
    const t = requestAnimationFrame(() => { const h1 = document.querySelector("main h1"); document.title = (store.unread ? "(" + store.unread + ") " : "") + (h1 && h1.textContent ? h1.textContent.trim() + " · " : "") + ((s.brand && s.brand.name) || "AI Hub"); const h = h1 || document.getElementById("main"); if (h && moved) { if (!h.hasAttribute("tabindex")) h.setAttribute("tabindex", "-1"); h.focus({ preventScroll: true }); } });
    return () => cancelAnimationFrame(t);
  }, [path]);
  useEffect(() => { addEventListener("resize", place); return () => removeEventListener("resize", place); }, []);
  useEffect(() => { document.title = (s.unread ? "(" + s.unread + ") " : "") + document.title.replace(/^\(\d+\) /, ""); }, [s.unread]);          // unread alerts show in the tab title
  const logout = async () => { try { await api("/auth/logout", { method: "POST" }); } catch {} try { localStorage.removeItem("aihub_token"); sessionStorage.removeItem("aihub_token"); } catch {} set({ me: null, unread: 0 }); nav("/"); };
  const on = (k) => (seg[0] === k ? "on" : "");
  const nl = (k, label) => ({ k, label, href: "#/" + k, on: seg[0] === k });
  const ws = s.me ? [nl("knowledge", "Knowledge"), nl("running", "Running"), can("view_usage") && nl("usage", "Usage"), s.showGroups && nl("groups", "Groups")].filter(Boolean) : [];
  const mg = s.me ? [can("view_dashboard") && nl("dashboard", "Dashboard"), can("audit") && nl("audit", "Audit"), (can("admin") || can("reset_password")) && nl("admin", "Admin")].filter(Boolean) : [];
  const navGroup = (label, items) => items.length > 1 ? html`<${NavMenu} label=${label} items=${items} />` : items.length ? html`<a class=${items[0].on ? "on" : ""} href=${items[0].href}>${items[0].label}</a>` : "";
  const br = s.brand || {}, ct = br.contact || {};
  const page = { "": html`<${Home} />`, browse: html`<${Browse} key=${s.route} />`, package: html`<${Package} name=${seg[1]} key=${seg[1]} />`, rankings: html`<${Rankings} />`, docs: html`<${Docs} slug=${seg[1]} key=${seg[1]} />`, start: html`<${Start} />`,
    login: html`<${Auth} mode="login" />`, register: html`<${Auth} mode="register" />`, account: html`<${Account} />`, admin: html`<${Admin} />`, knowledge: html`<${Knowledge} />`, dashboard: html`<${Dashboard} />`, usage: html`<${UsageHub} />`, running: html`<${Running} />`, audit: html`<${Audit} />`, groups: html`<${Groups} />`, notifications: html`<${Notifications} />`, spaces: html`<${Spaces} key=${s.route.split("?")[0]} />`, s: html`<${SpacePage} sref=${decodeURIComponent(seg[1] || "")} key=${seg[1]} />`, pubsub: html`<${PubSub} key=${s.route.split("?")[0]} />`, t: html`<${TopicPage} name=${decodeURIComponent(seg[1] || "")} key=${seg[1]} />` }[seg[0] || ""] || html`<${Empty} t="Page not found" d="That page doesn’t exist." />`;
  return html`<div><a class="skip" href="#/" onClick=${(e) => { e.preventDefault(); const m = document.getElementById("main"); if (m) m.focus(); }}>Skip to content</a>${br.announcement && html`<div class="announce" role="status" dangerouslySetInnerHTML=${{ __html: br.announcement }}></div>`}<header class="nav"><div class="nav-in"><a class="brand glow" href="#/">${br.logo_url ? html`<img decoding="async" class="logo" src=${br.logo_url} alt="" />` : MARK}<span>${br.name || "AI Hub"}</span></a>
    <button type="button" class="burger" aria-label="Menu" aria-expanded=${menu} aria-controls="menu" onClick=${() => setMenu(!menu)}><i></i><i></i><i></i></button>
    <div id="menu" class=${"menu" + (menu ? " open" : "")} onClick=${(e) => { if (e.target.closest && e.target.closest("a")) setMenu(false); }}><nav class="links" aria-label="Main" ref=${lk}><i class="ind" ref=${ind}></i><a class=${on("browse")} href="#/browse">Browse</a><a class=${on("rankings")} href="#/rankings">Rankings</a><a class=${on("spaces") || on("s")} href="#/spaces">Spaces</a><a class=${on("pubsub") || on("t")} href="#/pubsub">Pub/Sub</a><a class=${on("start")} href="#/start">Get started</a><a class=${on("docs")} href="#/docs">Docs</a></nav>
    <div class="r">${s.me ? html`${navGroup("Workspace", ws)}${navGroup("Manage", mg)}<${Bell} /><${NavMenu} label=${shown(s.me)} lead=${html`<${Avatar} p=${s.me} size=${22} />`} items=${[{ k: "account", label: "Account", href: "#/account", on: seg[0] === "account" }, { k: "out", label: "Sign out", href: "#/", onClick: logout }]} />` :
      html`${can("view_dashboard") ? html`<a href="#/dashboard">Dashboard</a>` : ""}<a href="#/login">Sign in</a>`}</div></div></div></header>
    <main id="main" tabindex="-1">${seg[0] === "login" || seg[0] === "register" ? html`<div class="page au-page" key="auth">${page}</div>` : html`<div class="page" key=${path}>${page}</div>`}</main>
    <footer class="foot"><b class="glow">${br.logo_url && html`<img decoding="async" class="logo sm" src=${br.logo_url} alt="" />`}${br.name || "AI Hub"}</b><span>Skills, agents and MCP servers for your team.</span>
      ${(ct.name || ct.email || ct.url || ct.phone) && html`<span class="contact" aria-label="Contact">${ct.name && html`<span>${ct.name}</span>`}${ct.email && html`<a href=${"mailto:" + ct.email}>${ct.email}</a>`}${ct.phone && html`<span>${ct.phone}</span>`}${ct.url && /^https?:\/\//i.test(ct.url) && html`<a href=${ct.url} target="_blank" rel="noopener noreferrer">Support</a>`}</span>`}<nav aria-label="Footer"><a href="#/browse">Browse</a><a href="#/rankings">Rankings</a><a href="#/start">Get started</a><a href="#/docs">Docs</a></nav>${br.server_version && html`<span class="ver xs">v${br.server_version}</span>`}</footer>
    ${s.toast && html`<div class=${"toast " + (s.toast.err ? "err" : "")} role="status">${s.toast.m}</div>`}</div>`;
}
render(html`<${App} />`, document.getElementById("app"));
