// Mini apps (aihubui/miniapps.py): small web apps that run inside AI Suite. AppsPage = my apps (search, tags, pin), the hub store
// (browse, install, update) and the developer guide; AppPage = one app in a sandboxed frame + the window.aihub bridge (every call
// goes to /api/apps/call, where the app's permissions are checked).
import { html, useState, useEffect, useRef, useMemo } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, guard, ask, confirmBox, Seg } from "./ui.js";

const PERM = { files: "Your files for this app", works: "Run its works", data: "Read Data Studio (read-only)", ai: "Ask the model" };
const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "app";
const icon = (n) => n || "grid";
const ago = (t) => { if (!t) return ""; const d = Date.now() / 1000 - t; return d < 60 ? "just now" : d < 3600 ? Math.floor(d / 60) + " min ago" : d < 86400 ? Math.floor(d / 3600) + " h ago" : new Date(t * 1000).toLocaleDateString(); };
const fits = (q, ...xs) => { const w = q.trim().toLowerCase().split(/\s+/).filter(Boolean); const t = xs.flat().join(" ").toLowerCase(); return w.every((x) => t.includes(x)); };
export const APPS_EVENT = "aihub-apps";
const hubCache = new Map();                                        // path -> rows: the hub tab opens with the last answer while a fresh one comes
const changed = () => window.dispatchEvent(new Event(APPS_EVENT));

const b64of = (buf) => { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const bufOf = (b64) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; };
function themeNow() {
  const cs = getComputedStyle(document.documentElement), v = (k) => cs.getPropertyValue(k).trim();
  const bg = v("--bg"), dark = (() => { const m = bg.match(/^#([0-9a-f]{6})$/i); if (!m) return matchMedia("(prefers-color-scheme: dark)").matches; const n = parseInt(m[1], 16); return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 128; })();
  return { dark, vars: { "--bg": bg, "--fg": v("--ink"), "--muted": v("--mute"), "--surface": v("--surface"), "--soft": v("--soft"), "--line": v("--line2") || v("--line"), "--accent": v("--accent"), "--good": v("--good"), "--bad": v("--bad"), "--radius": v("--r-lg") || "12px", "--font": v("--font"), "--mono": v("--mono") } };
}

function AppCard({ a, open, pin }) {
  return html`<div class="ma-card" role="button" tabindex="0" onClick=${() => open(a)} onKeyDown=${(e) => { if (e.key === "Enter") open(a); }}>
    <div class="ma-ic">${Ic(icon(a.icon), 22)}</div>
    <div class="grow"><div class="ma-t">${a.title}</div><div class="ma-d">${a.description || html`<span class="mute">No description</span>`}</div>
      <div class="ma-tags">${(a.tags || []).slice(0, 4).map((t) => html`<span key=${t}>${t}</span>`)}${a.source && html`<span class="src" title=${"Installed from " + a.source.ref}>${Ic("download", 11)} ${a.source.ref}</span>`}${a.published && !a.source && html`<span class="src" title=${"Shared as " + a.published.ref}>${Ic("share", 11)} shared</span>`}</div></div>
    ${pin && html`<button class=${"ibtn ma-pin" + (a.pinned ? " on" : "")} title=${a.pinned ? "Unpin from the sidebar" : "Pin to the sidebar"} aria-label=${a.pinned ? "Unpin " + a.title : "Pin " + a.title} aria-pressed=${!!a.pinned} onClick=${(e) => { e.stopPropagation(); pin(a); }}>${Ic("pin", 15)}</button>`}
  </div>`;
}

function HubCard({ s, install, busy, open }) {
  return html`<div class="ma-card hub">
    <div class="ma-ic">${Ic("grid", 22)}</div>
    <div class="grow"><div class="ma-t">${s.title || s.ref}</div><div class="ma-d">${s.description || html`<span class="mute">${s.ref}</span>`}</div>
      <div class="ma-tags"><span class="src">${s.ref}</span>${(s.tags || []).filter((t) => t !== "miniapp").slice(0, 3).map((t) => html`<span key=${t}>${t}</span>`)}<span class="mute">rev ${s.rev || 1}${s.views ? " · " + s.views + " views" : ""}</span></div></div>
    <div class="ma-hact">${s.installed && !s.update ? html`<button class="btn" onClick=${() => open(s.installed)}>Open</button>`
      : html`<button class="btn acc" disabled=${busy === s.ref} onClick=${() => install(s)}>${Ic(s.update ? "refresh" : "download", 14)} ${busy === s.ref ? "Installing…" : s.update ? "Update" : "Install"}</button>`}</div>
  </div>`;
}

export function AppsPage({ api, post, go, chatWith, hub, tab: tab0 }) {
  const [tab, setTab] = useState(tab0 === "hub" || tab0 === "build" ? tab0 : "mine");
  const [items, setItems] = useState(null), [q, setQ] = useState(""), [tag, setTag] = useState("");
  const [hubRows, setHubRows] = useState(null), [hubErr, setHubErr] = useState(""), [scope, setScope] = useState("all"), [busy, setBusy] = useState("");
  const [guide, setGuide] = useState(null);
  const load = () => api("apps").then((r) => setItems(r.items || [])).catch((e) => { setItems([]); toast(e.message, "bad"); });
  useEffect(() => { load(); addEventListener(APPS_EVENT, load); return () => removeEventListener(APPS_EVENT, load); }, []);
  useEffect(() => { if (hub && !hubCache.has("apps/hub?scope=all")) api("apps/hub?scope=all").then((r) => hubCache.set("apps/hub?scope=all", r.items || [])).catch(() => {}); }, []);     // warm the hub tab
  useEffect(() => {
    if (tab !== "hub") return;
    let live = true; setHubErr("");
    const path = "apps/hub?scope=" + scope + (q.trim() ? "&q=" + encodeURIComponent(q.trim()) : "");
    if (hubCache.has(path)) setHubRows(hubCache.get(path));
    const t = setTimeout(() => api(path).then((r) => { hubCache.set(path, r.items || []); if (live) setHubRows(r.items || []); }).catch((e) => { if (live) { setHubRows([]); setHubErr(e.message); } }), q ? 300 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [tab, q, scope]);
  useEffect(() => { if (tab === "build" && !guide) api("apps/guide").then(setGuide).catch((e) => setGuide({ text: e.message })); }, [tab]);
  const tags = useMemo(() => { const c = {}; (items || []).forEach((a) => (a.tags || []).forEach((t) => { c[t] = (c[t] || 0) + 1; })); return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 10).map((x) => x[0]); }, [items]);
  const shown = (items || []).filter((a) => fits(q, a.title, a.description || "", a.tags || [], a.source ? a.source.ref : "") && (!tag || (a.tags || []).includes(tag)));
  const pin = guard(async (a) => { await post("apps/update", { id: a.id, pinned: !a.pinned }); await load(); changed(); toast(a.pinned ? "Unpinned" : "Pinned to the sidebar"); });
  const open = (a) => go("app/" + (typeof a === "string" ? a : a.id));
  const install = guard(async (s) => {
    setBusy(s.ref);
    try {
      const r = await post("apps/install", { ref: s.ref });
      await load(); changed();
      toast((s.update ? "Updated " : "Installed ") + r.app.title + (r.risks && r.risks.length ? ". Its works: " + r.risks.join("; ") : ""));
      hubCache.clear();
      setHubRows((rows) => (rows || []).map((x) => (x.ref === s.ref ? { ...x, installed: r.app.id, update: false } : x)));
    } finally { setBusy(""); }
  });
  const fromLink = guard(async () => {
    const v = await ask({ title: "Install a mini app", text: "Paste the hub link of a mini app, or its author@name.", fields: [{ name: "ref", label: "Link or author@name", required: true, placeholder: "alice@excel-importer" }], submit: "Install" });
    if (!v) return; await install({ ref: v.ref.trim() });
  });
  const build = guard(async () => {
    const v = await ask({ title: "Build a mini app with Claude", text: "Say what the app should do. A chat builds it, saves it here, and you can change it the same way later.",
      fields: [{ name: "what", label: "What should it do?", type: "textarea", required: true, placeholder: "Upload an Excel file of orders, let me map its columns to order_id, customer, amount, date, then run my 'Load orders' work and show its progress" }], submit: "Start building" });
    if (!v) return;
    chatWith("Build a mini app for me (read the mini apps guide first, then save it with appcli.py save).\n\n" + v.what.trim());
  });
  const starter = guard(async () => {
    const v = await ask({ title: "New app from the starter", text: "A working app: upload an Excel / CSV file, map its columns, run a work that writes mapped.csv. Change it afterwards with Edit with chat.",
      fields: [{ name: "title", label: "Name", value: "Excel importer", required: true, max: 80 }, { name: "targets", label: "Columns to map to (comma separated)", value: "id, name, email, amount, date" }], submit: "Create" });
    if (!v) return;
    const r = await post("apps/starter", { title: v.title.trim(), targets: v.targets.split(",").map((x) => x.trim()).filter(Boolean) });
    changed(); go("app/" + r.app.id);
  });
  const N = (items || []).length;
  return html`<div class="page ma-page">
    <div class="phead"><div><h1>Mini apps</h1><p class="sub">Small apps that run inside AI Suite with your files, works, data and the model. Build one with a chat, pin it to the sidebar, share it on the hub.</p></div>
      <div class="acts"><button class="btn" onClick=${fromLink} title="Install from a hub link">${Ic("link", 14)} Install link</button><button class="btn" onClick=${starter}>${Ic("template", 14)} Starter</button><button class="btn acc" onClick=${build}>${Ic("sparkles", 14)} Build with chat</button></div></div>
    <div class="ma-bar"><${Seg} items=${[{ id: "mine", label: "My apps" + (N ? " · " + N : "") }, { id: "hub", label: "Browse hub" }, { id: "build", label: "Developer guide" }]} value=${tab} onChange=${setTab}/>
      ${tab !== "build" && html`<label class="ma-search">${Ic("search", 15)}<input placeholder=${tab === "hub" ? "Search the hub's mini apps" : "Search my apps"} aria-label="Search apps" value=${q} onInput=${(e) => setQ(e.target.value)}/>${q && html`<button class="ibtn" aria-label="Clear" onClick=${() => setQ("")}>${Ic("x", 13)}</button>`}</label>`}</div>
    ${tab === "mine" && html`
      ${tags.length > 0 && html`<div class="ma-chips" role="group" aria-label="Filter by tag"><button class=${"chip" + (!tag ? " on" : "")} aria-pressed=${!tag} onClick=${() => setTag("")}>All</button>${tags.map((t) => html`<button key=${t} class=${"chip" + (tag === t ? " on" : "")} aria-pressed=${tag === t} onClick=${() => setTag(tag === t ? "" : t)}>${t}</button>`)}</div>`}
      ${items === null ? html`<p class="mute">Loading…</p>` : !N ? html`<div class="ma-empty">${Ic("grid", 30)}<h3>No mini apps yet</h3><p class="mute">Build one with a chat, start from the Excel importer starter, or install one from the hub.</p>
          <div class="row" style="justify-content:center;flex-wrap:wrap"><button class="btn acc" onClick=${build}>${Ic("sparkles", 14)} Build with chat</button><button class="btn" onClick=${starter}>${Ic("template", 14)} Starter</button><button class="btn" onClick=${() => setTab("hub")}>${Ic("download", 14)} Browse hub</button></div></div>`
        : !shown.length ? html`<p class="mute">Nothing matches.</p>`
        : html`${shown.some((a) => a.pinned) && html`<h2 class="ma-h">${Ic("pin", 13)} Pinned</h2><div class="ma-grid">${shown.filter((a) => a.pinned).map((a) => html`<${AppCard} key=${a.id} a=${a} open=${open} pin=${pin}/>`)}</div>`}
            ${shown.some((a) => !a.pinned) && html`${shown.some((a) => a.pinned) && html`<h2 class="ma-h">All apps</h2>`}<div class="ma-grid">${shown.filter((a) => !a.pinned).map((a) => html`<${AppCard} key=${a.id} a=${a} open=${open} pin=${pin}/>`)}</div>`}`}`}
    ${tab === "hub" && html`
      <div class="ma-chips"><${Seg} small=${true} items=${[{ id: "all", label: "Everyone's" }, { id: "shared", label: "Shared with me" }, { id: "mine", label: "Mine" }]} value=${scope} onChange=${setScope}/></div>
      ${!hub ? html`<div class="ma-empty">${Ic("cloud", 28)}<p class="mute">Sign in to an AI Hub (Settings) to browse and share mini apps.</p></div>`
        : hubRows === null ? html`<p class="mute">Asking the hub…</p>` : hubErr ? html`<p class="mute">${Ic("alert", 13)} ${hubErr}</p>`
        : !hubRows.length ? html`<p class="mute">No mini apps ${q ? "match" : "on the hub yet"}. Publish yours from its page.</p>`
        : html`<div class="ma-grid">${hubRows.map((s) => html`<${HubCard} key=${s.ref} s=${s} busy=${busy} install=${install} open=${open}/>`)}</div>`}`}
    ${tab === "build" && html`<div class="ma-guide">
      <div class="card"><b>Fastest way</b><p class="mute small" style="margin:4px 0 8px">Ask a chat: it knows the guide below, writes the app, saves it and fixes it when you ask. Or start from the starter and edit it with a chat.</p>
        <div class="row" style="flex-wrap:wrap"><button class="btn acc" onClick=${build}>${Ic("sparkles", 14)} Build with chat</button><button class="btn" onClick=${starter}>${Ic("template", 14)} Starter app</button></div></div>
      <div class="card"><b>From a terminal</b><pre class="ma-pre">${((c) => [c + ' new ./my-app --title "My app"', c + " save ./my-app", c + " save ./my-app --id ID     # update it"].join("\n"))((guide && guide.cli) || "appcli.py")}</pre></div>
      <pre class="ma-pre ma-doc">${guide ? guide.text : "Loading…"}</pre></div>`}
  </div>`;
}

export function AppPage({ api, post, id, go, chatWith, reload }) {
  const [a, setA] = useState(null), [works, setWorks] = useState([]), [err, setErr] = useState(""), [busy, setBusy] = useState(""), frame = useRef(null);
  const load = () => api("apps/get?id=" + encodeURIComponent(id)).then((r) => { setA(r.app); setWorks(r.works || []); setErr(""); }).catch((e) => setErr(e.message));
  useEffect(() => { setA(null); load(); post("apps/update", { id, opened: true }).catch(() => {}); }, [id]);
  useEffect(() => { const h = () => load(); addEventListener(APPS_EVENT, h); return () => removeEventListener(APPS_EVENT, h); }, [id]);
  // the bridge: only messages from this app's own frame; the app id is ours, never the frame's
  useEffect(() => {
    if (!a) return;
    const win = () => frame.current && frame.current.contentWindow;
    const reply = (m) => { const w = win(); if (w) w.postMessage(m, "*"); };
    const hello = () => reply({ __aihub: 1, hello: { app: { id: a.id, title: a.title, version: a.version, permissions: a.permissions || [] }, user: { name: (window.__aihubUser || "") }, theme: themeNow() } });
    const on = async (e) => {
      const d = e.data;
      if (!d || d.__aihub !== 1 || e.source !== win()) return;
      if (d.op === "hello") return hello();
      if (!d.id) return;
      const done = (result, transfer) => { const w = win(); if (w) w.postMessage({ __aihub: 1, id: d.id, ok: true, result }, "*", transfer || []); };
      try {
        if (d.op === "ui.toast") { toast(String(d.args.text || "").slice(0, 300)); return done(true); }
        if (d.op === "ui.open") { const r = String(d.args.route || "").replace(/^#?\/?/, ""); if (!/^[a-z][\w/-]*$/i.test(r)) throw new Error("bad route"); go(r); return done(true); }
        const args = { ...(d.args || {}) };
        if (d.op === "files.save") { if (!(args.data instanceof ArrayBuffer)) throw new Error("files.save needs data"); if (args.data.byteLength > 25 * 1048576) throw new Error("a file may be 25 MB at most"); args.data = b64of(args.data); }
        const r = await post("apps/call", { id: a.id, op: d.op, args });
        if (d.op === "files.bytes") { const buf = bufOf(r.result.data); return done({ data: buf, size: r.result.size }, [buf]); }
        done(r.result);
      } catch (x) { reply({ __aihub: 1, id: d.id, ok: false, error: String((x && x.message) || x) }); }
    };
    addEventListener("message", on);
    const mq = matchMedia("(prefers-color-scheme: dark)"), th = () => setTimeout(() => reply({ __aihub: 1, theme: themeNow() }), 50);
    mq.addEventListener("change", th); addEventListener("aihub-theme", th);
    return () => { removeEventListener("message", on); mq.removeEventListener("change", th); removeEventListener("aihub-theme", th); };
  }, [a && a.id, a && a.updated]);
  const act = (name, fn) => guard(async () => { setBusy(name); try { await fn(); } finally { setBusy(""); } });
  const pin = act("pin", async () => { const r = await post("apps/update", { id, pinned: !a.pinned }); setA(r.app); changed(); reload && reload(); });
  const publish = act("publish", async () => {
    const sp = a.published || {};
    const v = await ask({ title: sp.ref ? "Publish a new version" : "Share on the hub", text: "The app and its works (no secrets, no logins) go to the hub as a Space tagged miniapp. People open it under Mini apps > Browse hub and install it with one click. Publishing again under the same name adds a version they can update to.",
      fields: [{ name: "name", label: "Name on the hub", value: sp.name || slug(a.title), required: true, max: 64, help: "Lower-case letters, digits and . _ -" },
        { name: "visibility", label: "Who can find it", type: "select", value: sp.visibility || "private", options: [{ value: "private", label: "Only me and the people / groups I share it with" }, { value: "public", label: "Everyone on the hub" }] },
        { name: "tags", label: "Tags (comma separated)", value: (a.tags || []).join(", ") }],
      submit: sp.ref ? "Publish version" : "Publish" });
    if (!v) return;
    const r = await post("apps/publish", { id, name: v.name.trim().toLowerCase(), visibility: v.visibility, tags: v.tags });
    setA(r.app); changed(); hubCache.clear();
    toast("Published as " + (r.space.ref || r.space.name) + (v.visibility === "private" ? ". Share it with people from its hub page." : ""));
  });
  const update = act("update", async () => { const r = await post("apps/install", { ref: a.source.ref }); setA(r.app); changed(); hubCache.clear(); toast("Up to date: " + r.app.title + " " + (r.app.version || "")); });
  const edit = () => chatWith("Change my mini app \"" + a.title + "\" (id " + a.id + "). Its files are in " + a.dir + ": copy them into your working folder, make the change, and save it with `appcli.py save FOLDER --id " + a.id + "` (read the mini apps guide first).\n\nThe change: ");
  const del = act("delete", async () => {
    const own = works.length ? " Its " + works.length + " work" + (works.length === 1 ? "" : "s") + " installed with it " + (works.length === 1 ? "is" : "are") + " removed too (works you linked yourself stay)." : "";
    if (!(await confirmBox({ title: "Remove this app?", text: "“" + a.title + "” and the files and data it kept are removed." + own + (a.published ? " The copy on the hub stays." : ""), ok: "Remove", danger: true }))) return;
    await post("apps/delete", { id }); changed(); reload && reload(); go("apps");
  });
  if (err) return html`<div class="empty"><div>${Ic("alert", 24)}<div>${err}</div><a class="btn" href="#/apps">All mini apps</a></div></div>`;
  if (!a) return html`<div class="empty"><div class="mute">Loading…</div></div>`;
  const perms = a.permissions || [];
  return html`<div class="dashpg ma-app">
    <div class="dash-head">
      <div class="ma-ic sm">${Ic(icon(a.icon), 18)}</div>
      <div class="grow dash-title"><h1>${a.title}</h1>
        <div class="mute small dash-meta">
          ${a.version && html`<span>v${a.version}</span>`}
          ${a.source ? html`<span title="Installed from the hub">${Ic("download", 12)} ${a.source.ref}</span>` : a.published ? html`<a href=${a.published.url} target="_blank" rel="noopener noreferrer">${Ic("share", 12)} ${a.published.ref}</a>` : html`<span>${Ic("edit", 12)} made here</span>`}
          <span title=${"Can use: storage" + perms.map((p) => ", " + (PERM[p] || p)).join("")}>${Ic("shield", 12)} ${perms.length ? perms.join(" · ") : "storage only"}</span>
          ${works.map((w) => html`<a key=${w.key} href=${"#/works/" + w.id} title="Open the work">${Ic("flow", 12)} ${w.title}</a>`)}
          ${a.chat && html`<a href=${"#/chat/" + a.chat}>${Ic("chat", 12)} its chat</a>`}
        </div></div>
      <div class="dash-acts">
        <button class=${"btn" + (a.pinned ? " on" : "")} aria-pressed=${!!a.pinned} disabled=${!!busy} onClick=${pin} title=${a.pinned ? "Unpin from the sidebar" : "Pin to the sidebar"}>${Ic("pin", 14)} ${a.pinned ? "Pinned" : "Pin"}</button>
        ${a.source ? html`<button class="btn" disabled=${!!busy} onClick=${update} title="Install the latest version from the hub (its data stays)">${Ic("refresh", 14)} ${busy === "update" ? "Updating…" : "Update"}</button>`
          : html`<button class="btn" disabled=${!!busy} onClick=${edit}>${Ic("sparkles", 14)} Edit with chat</button>
                 <button class="btn" disabled=${!!busy} onClick=${publish}>${Ic("share", 14)} ${busy === "publish" ? "Publishing…" : a.published ? "Publish update" : "Share"}</button>`}
        <a class="ibtn" href=${"api/apps/zip?id=" + a.id} title="Download the app (.zip)" aria-label="Download the app">${Ic("download", 16)}</a>
        <button class="ibtn" disabled=${!!busy} title="Remove app" aria-label="Remove app" onClick=${del}>${Ic("trash", 16)}</button>
      </div>
    </div>
    ${(a.work_notes || []).length > 0 && html`<div class="dash-err">${Ic("alert", 13)} ${a.work_notes.join(" · ")}</div>`}
    <iframe ref=${frame} class="dash-frame ma-frame" key=${a.url} src=${a.url} title=${a.title} sandbox="allow-scripts allow-forms allow-modals allow-downloads allow-popups"></iframe>
  </div>`;
}
