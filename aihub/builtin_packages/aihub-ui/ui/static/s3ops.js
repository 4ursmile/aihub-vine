// S3 Browser shared helpers, Connections manager (Data Studio .ms reuse), Fast Finder, Preview/Inspector & Transfers.
import { html, useState, useEffect, useRef, useMemo, useCallback } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, guard, Switch, Modal, confirmBox, ask } from "./ui.js";

export const LS = {
  get(k, d) { try { const v = localStorage.getItem("s3s_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("s3s_" + k, JSON.stringify(v)); } catch (e) {} },
};

export const uid = () => Math.random().toString(36).slice(2, 10);
export const num = (n) => Number(n || 0).toLocaleString();

export function fmtSize(n) {
  if (n == null || n < 0) return "—";
  if (n === 0) return "0 B";
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
  if (n < 1099511627776) return (n / 1073741824).toFixed(2) + " GB";
  return (n / 1099511627776).toFixed(2) + " TB";
}

export function fmtDate(sec) {
  if (!sec) return "—";
  const d = new Date(sec * 1000), now = Date.now(), diff = (now - d.getTime()) / 1000;
  if (diff < 60 && diff >= -60) return "Just now";
  if (diff < 3600 && diff > 0) return Math.floor(diff / 60) + "m ago";
  const td = new Date();
  if (d.toDateString() === td.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yd = new Date(now - 86400000);
  if (d.toDateString() === yd.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], d.getFullYear() === td.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

export function copyText(text, label = "Copied") {
  try {
    navigator.clipboard.writeText(String(text || ""));
    toast(label);
  } catch (e) {
    toast("Copy failed", "bad");
  }
}

export function hiText(text, q) {
  const s = String(text || "");
  const toks = String(q || "").trim().toLowerCase().split(/\s+/).filter((t) => t && !/^(ext:|type:|is:|[<>]=?\d)/.test(t) && !/[*?]/.test(t));
  if (!toks.length) return s;
  const low = s.toLowerCase();
  let best = -1, len = 0;
  for (const t of toks) {
    const i = low.indexOf(t);
    if (i >= 0 && (best < 0 || i < best)) { best = i; len = t.length; }
  }
  if (best < 0) return s;
  return html`${s.slice(0, best)}<mark>${s.slice(best, best + len)}</mark>${s.slice(best + len)}`;
}

// ---------- Provider visual badges (offline-safe, zero CDN dependency)
export const PROV_META = {
  aws: { label: "AWS S3", short: "S3", color: "#ff9900" },
  minio: { label: "MinIO", short: "MO", color: "#c72c48" },
  r2: { label: "Cloudflare R2", short: "R2", color: "#f38020" },
  spaces: { label: "DO Spaces", short: "DO", color: "#0080ff" },
  b2: { label: "Backblaze B2", short: "B2", color: "#e21e29" },
  wasabi: { label: "Wasabi", short: "WB", color: "#00b140" },
  gcs: { label: "Google GCS", short: "GS", color: "#4285f4" },
  ceph: { label: "Ceph / Custom", short: "S3", color: "#475569" },
};

export function ProvBadge({ k, size = 20 }) {
  const m = PROV_META[k] || PROV_META.ceph;
  return html`<span class="s3-pb" style=${`width:${size}px;height:${size}px;background:${m.color};font-size:${Math.max(9, Math.round(size * 0.45))}px`}>${m.short}</span>`;
}

// ---------- Frontend LRU prefix cache (0ms back/forward/revisit)
const LIST_LRU = new Map();
const MAX_CACHE = 250;

export function cacheGet(cid, bucket, prefix) {
  const k = cid + "|" + bucket + "|" + prefix;
  const hit = LIST_LRU.get(k);
  if (!hit) return null;
  if (Date.now() - hit.at > 45000) { LIST_LRU.delete(k); return null; }
  LIST_LRU.delete(k); LIST_LRU.set(k, hit);
  return hit.data;
}

export function cacheSet(cid, bucket, prefix, data) {
  const k = cid + "|" + bucket + "|" + prefix;
  LIST_LRU.delete(k);
  LIST_LRU.set(k, { at: Date.now(), data });
  if (LIST_LRU.size > MAX_CACHE) LIST_LRU.delete(LIST_LRU.keys().next().value);
}

export function cacheClearBucket(cid, bucket) {
  const p = cid + "|" + bucket + "|";
  for (const k of [...LIST_LRU.keys()]) { if (k.startsWith(p)) LIST_LRU.delete(k); }
}

// ---------- Drag & Drop directory traversal + streaming parallel upload (raw binary POST /api/s3/upload)
async function walkEntry(entry, base = "") {
  if (!entry) return [];
  if (entry.isFile) {
    return new Promise((resolve) => entry.file((f) => resolve([{ file: f, rel: base + f.name }]), () => resolve([])));
  }
  if (entry.isDirectory) {
    const reader = entry.createReader(), out = [];
    const readAll = () => new Promise((resolve) => {
      const batch = () => reader.readEntries(async (entries) => {
        if (!entries.length) return resolve();
        for (const e of entries) out.push(...await walkEntry(e, base + entry.name + "/"));
        batch();
      }, () => resolve());
      batch();
    });
    await readAll();
    return out;
  }
  return [];
}

export async function collectDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer.items || [])];
  if (items.length && items[0].webkitGetAsEntry) {
    const out = [];
    for (const it of items) {
      const en = it.webkitGetAsEntry && it.webkitGetAsEntry();
      if (en) out.push(...await walkEntry(en, ""));
    }
    if (out.length) return out;
  }
  return [...(dataTransfer.files || [])].map((f) => ({ file: f, rel: f.webkitRelativePath || f.name }));
}

export function uploadRawFile({ cid, bucket, key, file, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const u = "/api/s3/upload?id=" + encodeURIComponent(cid) + "&bucket=" + encodeURIComponent(bucket) + "&key=" + encodeURIComponent(key) + (file.type ? "&content_type=" + encodeURIComponent(file.type) : "");
    xhr.open("POST", u, true);
    xhr.setRequestHeader("X-AIHub-UI", "1");
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    }
    if (signal) {
      if (signal.aborted) { xhr.abort(); return reject(new Error("Cancelled")); }
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.onload = () => {
      let d = {};
      try { d = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(d);
      else reject(new Error(d.error || xhr.statusText || "Upload failed"));
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.onabort = () => reject(new Error("Cancelled"));
    xhr.send(file);
  });
}

// ---------- Connections tab (exact Data Studio .ms master/detail layout)
function ConnForm({ init, providers, post, close, saved, onOpen, onDelete }) {
  const [f, setF] = useState(() => ({
    provider: "minio", name: "", endpoint: "http://127.0.0.1:9000", region: "us-east-1",
    access_key: "", secret_key: "", session_token: "", path_style: true, verify_tls: true,
    default_buckets: "", prefix: "", readonly: false, anonymous: false, ...init,
  }));
  const [test, setTest] = useState(null), [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e && e.target ? (e.target.type === "checkbox" ? e.target.checked : e.target.value) : e }));
  const pickProv = (p) => setF((x) => {
    const prev = providers.find((z) => z.key === x.provider);
    const keepEp = x.endpoint && (!prev || x.endpoint !== prev.endpoint) && x.id;
    return { ...x, provider: p.key, endpoint: keepEp ? x.endpoint : p.endpoint, region: p.region, path_style: p.path_style };
  });
  const prov = providers.find((p) => p.key === f.provider) || providers[0];
  const runTest = guard(async () => {
    setBusy(true); setTest(null);
    try { setTest(await post("s3/test", { connection: f })); }
    catch (e) { setTest({ ok: false, error: e.message }); }
    finally { setBusy(false); }
  });
  const doSave = guard(async () => {
    setBusy(true);
    try { const r = await post("s3/save", { connection: f }); saved(r.connection); }
    finally { setBusy(false); }
  });
  const field = (label, k, ph, type = "text", cls = "") => html`<label class=${"sq-f " + cls}><span>${label}</span><input type=${type} value=${f[k] || ""} placeholder=${ph || ""} onInput=${set(k)} autocomplete="off"/></label>`;

  return html`<div class="ms-edit">
    <div class="ms-hd"><h3 class="grow">${f.id ? f.name || "Edit connection" : "New S3 connection"}</h3>${f.id && html`<button class="btn sm acc" onClick=${() => onOpen(f.id)}>${Ic("play", 12)} Open in Browser</button>`}</div>
    <div class="ms-sec"><h4>Provider</h4>
      <div class="sq-tiles">${providers.map((p) => html`<button type="button" key=${p.key} class=${"sq-tile" + (f.provider === p.key ? " on" : "")} onClick=${() => pickProv(p)}><${ProvBadge} k=${p.key} size=${22}/><span>${p.title}</span></button>`)}</div>
      ${prov && prov.hint && html`<small class="mute">${prov.hint}</small>`}</div>
    <div class="ms-sec"><h4>Endpoint & credentials</h4>
      ${field("Connection name", "name", "Production MinIO / Analytics S3")}
      <div class="sq-grid2">
        ${field("Endpoint URL", "endpoint", f.provider === "aws" ? "Optional: https://s3.us-east-1.amazonaws.com" : "http://127.0.0.1:9000", "text", "span2")}
        ${field("Region", "region", f.provider === "r2" ? "auto" : "us-east-1")}
        ${field("Default buckets (optional)", "default_buckets", "my-bucket, logs-bucket")}
        ${!f.anonymous && html`<label class="sq-f"><span>Access Key ID ${f.access_key_masked && !f.access_key ? html`<em class="mute">saved: ${f.access_key_masked}</em>` : ""}</span><input type="text" value=${f.access_key || ""} placeholder=${f.access_key_masked ? "leave blank to keep" : "AKIA… / minioadmin"} onInput=${set("access_key")} autocomplete="off"/></label>
          <label class="sq-f"><span>Secret Access Key ${f.has_secret && !f.secret_key ? html`<em class="mute">saved (leave blank to keep)</em>` : ""}</span><input type="password" value=${f.secret_key || ""} placeholder=${f.has_secret ? "••••••••" : ""} onInput=${set("secret_key")} autocomplete="new-password"/></label>
          <label class="sq-f span2"><span>Session Token (optional, STS) ${f.has_token && !f.session_token ? html`<em class="mute">saved</em>` : ""}</span><input type="password" value=${f.session_token || ""} placeholder="Optional temporary AWS_SESSION_TOKEN" onInput=${set("session_token")} autocomplete="off"/></label>`}
        ${field("Start prefix (optional)", "prefix", "e.g. team/analytics/", "text", "span2")}
      </div></div>
    <div class="ms-sec"><h4>Options</h4>
      <div class="row sq-ro"><${Switch} on=${f.path_style} onChange=${(v) => setF((x) => ({ ...x, path_style: v }))} label="Path-style URLs"/><div><b>Path-style addressing</b><div class="mute small">Use <code>endpoint/bucket/key</code> (required for MinIO, LocalStack, Ceph, IP endpoints). Turn off for AWS/Spaces virtual-host buckets.</div></div></div>
      <div class="row sq-ro"><${Switch} on=${f.verify_tls} onChange=${(v) => setF((x) => ({ ...x, verify_tls: v }))} label="Verify TLS"/><div><b>Verify TLS certificate</b><div class="mute small">Turn off for internal servers with self-signed HTTPS certificates.</div></div></div>
      <div class="row sq-ro"><${Switch} on=${f.anonymous} onChange=${(v) => setF((x) => ({ ...x, anonymous: v }))} label="Anonymous"/><div><b>Public / anonymous access</b><div class="mute small">Send unsigned requests for public open-data buckets (no keys needed).</div></div></div>
      <div class="row sq-ro"><${Switch} on=${f.readonly} onChange=${(v) => setF((x) => ({ ...x, readonly: v }))} label="Read-only"/><div><b>Read-only</b><div class="mute small">Blocks upload, rename, move, delete, bucket create/delete, and metadata edits.</div></div></div>
    </div>
    ${test && html`<div class=${"sq-test " + (test.ok ? "ok" : "bad")}>${test.ok ? html`${Ic("check", 15)} Connected in ${test.ms} ms · ${test.buckets} bucket${test.buckets === 1 ? "" : "s"}${test.note ? " · " + test.note : ""}` : html`${Ic("alert", 15)} <span>${test.error}</span>`}</div>`}
    <div class="ms-bar">
      <button class="btn" disabled=${busy} onClick=${runTest}>${busy ? html`<i class="spin"></i>` : Ic("bolt", 14)} Test connection</button>
      <span class="grow"></span>
      ${f.id && html`<button class="btn bad" onClick=${() => onDelete(f)}>${Ic("trash", 13)} Delete</button>`}
      <button class="btn" onClick=${close}>Revert</button>
      <button class="btn acc" disabled=${busy || !f.name.trim()} onClick=${doSave}>Save</button>
    </div></div>`;
}

export function S3Connections({ conns, providers, post, reload, openBrowser, edit, setEdit }) {
  const cur = edit || conns[0] || null, isNew = cur && !cur.id;
  const sub = (c) => (c.endpoint || "").replace(/^https?:\/\//, "") + (c.region ? " · " + c.region : "");
  const del = guard(async (c) => {
    if (await confirmBox({ title: "Delete " + c.name + "?", text: "The saved access keys are removed too.", ok: "Delete", danger: true })) {
      await post("s3/delete", { id: c.id });
      setEdit(null);
      reload();
      toast("Deleted " + c.name);
    }
  });
  return html`<div class="sq-pane"><div class="ms">
    <div class="ms-list ms-panel">
      <div class="ms-ph"><b>S3 Connections</b><span>${conns.length}</span></div>
      ${conns.map((c) => html`<button key=${c.id} class=${"nbj-srow" + (cur && cur.id === c.id ? " on" : "")} onClick=${() => setEdit(c)}>
        <${ProvBadge} k=${c.provider} size=${22}/>
        <span class="nbj-fn"><span class="sq-ell">${c.name}</span><small>${(PROV_META[c.provider] || PROV_META.ceph).label} · ${sub(c)}</small></span>
        ${c.readonly ? Ic("eye", 12) : ""}
      </button>`)}
      <button class=${"btn ms-add" + (isNew ? " on" : "")} onClick=${() => setEdit({})}>${Ic("plus", 14)} New connection</button>
      <p class="mute small ms-note">Access keys & secrets are encrypted on this machine and never sent back to the browser. Zero drivers needed — runs natively with keep-alive socket pools.</p>
    </div>
    ${cur ? html`<${ConnForm} key=${cur.id || "new"} init=${cur} providers=${providers} post=${post} onOpen=${openBrowser} onDelete=${del} close=${() => setEdit(null)} saved=${(c) => { setEdit(c); reload(); toast("Saved " + c.name); }}/>`
    : html`<div class="ms-empty">${Ic("cloud", 34)}<h3>Connect your first S3 storage</h3><p style="margin:0;max-width:48ch">AWS S3, MinIO, Cloudflare R2, DigitalOcean Spaces, Backblaze B2, Wasabi, Google GCS, Ceph, Garage, or LocalStack.</p><button class="btn acc" onClick=${() => setEdit({})}>${Ic("plus", 14)} New connection</button></div>`}
  </div></div>`;
}

// ---------- Fast Finder (Modal or Sidebar Panel): parallel-indexed multi-token/glob/ext/size search
export function FastFinder({ post, conns, connId, bucket, prefix, inline, onJump, onPreview, close }) {
  const [q, setQ] = useState("");
  const [scope, setScope] = useState(() => (bucket ? "bucket" : "conn"));
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const inputRef = useRef(null), seqRef = useRef(0), pollRef = useRef(null);

  useEffect(() => { if (!inline && inputRef.current) { inputRef.current.focus(); inputRef.current.select(); } }, [inline]);
  useEffect(() => () => clearTimeout(pollRef.current), []);

  const runSearch = useCallback((query, sc, force = false) => {
    clearTimeout(pollRef.current);
    const trimmed = query.trim();
    if (!trimmed) { setRes(null); setBusy(false); return; }
    const seq = ++seqRef.current;
    setBusy(true);
    post("s3/find", { id: connId, bucket, prefix, q: trimmed, scope: sc, limit: 200, refresh: force }).then((r) => {
      if (seq !== seqRef.current) return;
      setRes(r);
      setBusy(false);
      setSel(0);
      // While background parallel prefix fan-out is still indexing, auto-refresh results smoothly
      if (r.indexing) {
        pollRef.current = setTimeout(() => runSearch(trimmed, sc, false), 550);
      }
    }).catch((e) => {
      if (seq !== seqRef.current) return;
      setRes({ ok: false, error: e.message, items: [] });
      setBusy(false);
    });
  }, [post, connId, bucket, prefix]);

  useEffect(() => {
    const t = setTimeout(() => runSearch(q, scope, false), 90);
    return () => { clearTimeout(t); clearTimeout(pollRef.current); };
  }, [q, scope, runSearch]);

  const items = (res && res.items) || [];
  const openItem = (it, mode) => {
    if (!it) return;
    if (mode === "preview" && !it.dir && onPreview) { onPreview(it); if (close) close(); return; }
    onJump(it);
    if (close) close();
  };

  const onKeyDown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(items.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter" && items[sel]) {
      e.preventDefault();
      if (q.trim().startsWith("s3://")) {
        const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(q.trim());
        if (m) { onJump({ conn_id: connId, bucket: m[1], key: m[2], dir: !m[2] || m[2].endsWith("/") }); if (close) close(); return; }
      }
      openItem(items[sel], e.shiftKey ? "preview" : "jump");
    } else if (e.key === "Enter" && q.trim().startsWith("s3://")) {
      const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(q.trim());
      if (m) { e.preventDefault(); onJump({ conn_id: connId, bucket: m[1], key: m[2], dir: !m[2] || m[2].endsWith("/") }); if (close) close(); }
    }
  };

  const scopes = [
    ...(prefix ? [["prefix", "This folder"]] : []),
    ...(bucket ? [["bucket", bucket]] : []),
    ["conn", "All buckets"],
    ...(conns.length > 1 ? [["all", "All connections"]] : []),
  ];

  const body = html`<div class=${"s3-ff" + (inline ? " inline" : "")} onKeyDown=${onKeyDown}>
    <div class="s3-ff-in">
      ${Ic("search", 15)}
      <input ref=${inputRef} type="text" value=${q} onInput=${(e) => setQ(e.target.value)} placeholder="Find keys, *.parquet, ext:json, >10mb, type:dir, or s3://…" aria-label="Fast Finder"/>
      ${busy && html`<i class="spin"></i>`}
      ${q && html`<button type="button" class="ibtn sm" aria-label="Clear" onClick=${() => { setQ(""); setRes(null); inputRef.current && inputRef.current.focus(); }}>${Ic("x", 12)}</button>`}
      ${bucket && html`<button type="button" class="ibtn sm" title="Rebuild key index" aria-label="Re-index" onClick=${() => { if (q.trim()) runSearch(q, scope, true); else post("s3/index", { id: connId, bucket, refresh: true }).then(() => toast("Re-indexing " + bucket + "…")); }}>${Ic("refresh", 13)}</button>`}
    </div>
    <div class="s3-ff-scopes">
      ${scopes.map(([k, l]) => html`<button type="button" key=${k} class=${"fbr-sc" + (scope === k ? " on" : "")} onClick=${() => setScope(k)}>${l}</button>`)}
      <span class="grow"></span>
      ${res && html`<span class="small mute">${res.indexing ? html`<i class="spin"></i> Indexing (${num(res.indexed)}) · ` : ""}${num(res.total_matched)} match${res.total_matched === 1 ? "" : "es"}${res.ms != null ? " · " + res.ms + " ms" : ""}</span>`}
    </div>
    <div class="s3-ff-list" role="listbox">
      ${!q.trim() ? html`<div class="s3-ff-hint mute small">
        <div><b>Fast parallel finder</b> — searches an in-memory key index built with 12-way prefix fan-out.</div>
        <div>Try: <code>2026 sales</code> · <code>*.parquet</code> · <code>ext:json &gt;1mb</code> · <code>type:dir</code> · <code>s3://bucket/path/</code></div>
      </div>`
      : res && res.error ? html`<div class="sq-test bad small" style="margin:8px">${Ic("alert", 13)} ${res.error}</div>`
      : !items.length && !busy ? html`<div class="fbr-empty">${Ic("search", 20)}<span>No matching keys${res && res.indexing ? " yet (still indexing…)" : ""}</span></div>`
      : items.map((it, idx) => html`<div key=${it.conn_id + ":" + it.bucket + ":" + it.key} role="option" aria-selected=${idx === sel}
          class=${"s3-ff-row" + (idx === sel ? " on" : "")}
          onMouseEnter=${() => setSel(idx)}
          onClick=${() => openItem(it, it.dir ? "jump" : "preview")}
          onDblClick=${() => openItem(it, "jump")}>
          <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.dir ? "folder" : "file", 14)}</span>
          <span class="s3-ff-nm"><b>${hiText(it.name, q)}</b><small class="mono mute">${scope === "all" ? it.conn_name + " / " : ""}${scope === "conn" || scope === "all" ? it.bucket + "/" : ""}${hiText(it.key, q)}</small></span>
          ${!it.dir && html`<span class="small mute" style="flex:none">${fmtSize(it.size)}</span>`}
          <button type="button" class="ibtn sm" title="Reveal in folder" onClick=${(e) => { e.stopPropagation(); openItem(it, "jump"); }}>${Ic("folder", 12)}</button>
          <button type="button" class="ibtn sm" title="Copy s3:// URI" onClick=${(e) => { e.stopPropagation(); copyText("s3://" + it.bucket + "/" + it.key, "URI copied"); }}>${Ic("copy", 12)}</button>
        </div>`)}
    </div>
    ${!inline && html`<div class="s3-ff-foot small mute"><span><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>↵</kbd> open · <kbd>⇧↵</kbd> preview · <kbd>Esc</kbd> close</span><span class="grow"></span><span>${res ? num(res.indexed) + " keys indexed" : ""}</span></div>`}
  </div>`;

  if (inline) return body;
  return html`<${Modal} wide=${true} close=${close}>
    <div class="s3-ff-hd"><b>Fast Finder</b><span class="grow"></span><button type="button" class="ibtn sm" aria-label="Close" onClick=${close}>${Ic("x", 15)}</button></div>
    ${body}
  <//>`;
}

// ---------- Object Preview & Inspector Drawer (Range preview, inline edit, metadata editor, presign URL)
export function Inspector({ post, conn, bucket, item, onSaved, onDownload, close }) {
  const [tab, setTab] = useState("preview"); // preview | meta | share
  const [d, setD] = useState(null), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(""), [saving, setSaving] = useState(false);
  const [exp, setExp] = useState(3600), [presigned, setPresigned] = useState(""), [preMethod, setPreMethod] = useState("GET");
  const [metaCt, setMetaCt] = useState(""), [metaRows, setMetaRows] = useState([]), [metaSaving, setMetaSaving] = useState(false);

  const load = useCallback(() => {
    if (!conn || !bucket || !item || item.dir) return;
    setBusy(true); setErr(""); setEditing(false); setPresigned("");
    post("s3/preview", { id: conn.id, bucket, key: item.key, max_bytes: 262144 }).then((r) => {
      setD(r);
      setDraft(r.text || "");
      setMetaCt(r.content_type || "");
      setMetaRows(Object.entries(r.metadata || {}).map(([k, v]) => ({ k, v })));
    }).catch((e) => setErr(e.message)).finally(() => setBusy(false));
  }, [post, conn && conn.id, bucket, item && item.key]);

  useEffect(() => { load(); }, [load]);

  if (!item || item.dir) return null;

  const rawUrl = "/api/s3/raw?id=" + encodeURIComponent(conn.id) + "&bucket=" + encodeURIComponent(bucket) + "&key=" + encodeURIComponent(item.key);
  const s3Uri = "s3://" + bucket + "/" + item.key;
  const canEdit = d && !d.truncated && !conn.readonly && ["text", "json", "csv", "markdown", "svg"].includes(d.kind);

  const saveText = guard(async () => {
    setSaving(true);
    try {
      await post("s3/put", { id: conn.id, bucket, key: item.key, text: draft, content_type: d.content_type });
      toast("Saved " + item.name);
      setEditing(false);
      load();
      if (onSaved) onSaved();
    } finally { setSaving(false); }
  });

  const saveMeta = guard(async () => {
    setMetaSaving(true);
    try {
      const metadata = {};
      for (const r of metaRows) { if (r.k.trim()) metadata[r.k.trim()] = r.v; }
      const r = await post("s3/meta", { id: conn.id, bucket, key: item.key, content_type: metaCt, metadata });
      setD((x) => ({ ...x, ...r }));
      toast("Metadata updated");
    } finally { setMetaSaving(false); }
  });

  const makePresign = guard(async (m = preMethod, sec = exp) => {
    const r = await post("s3/presign", { id: conn.id, bucket, key: item.key, method: m, expires: sec });
    setPresigned(r.url);
    copyText(r.url, "Presigned URL copied");
  });

  const prettyJson = () => {
    if (!d || d.kind !== "json" || d.truncated) return d && d.text;
    try { return JSON.stringify(JSON.parse(d.text), null, 2); } catch (e) { return d.text; }
  };

  return html`<aside class="s3-insp" aria-label="Object inspector">
    <div class="s3-insp-hd">
      <div class="s3-insp-title"><b class="sq-ell" title=${item.key}>${item.name}</b><small class="mute">${fmtSize(d ? d.size : item.size)}${d && d.ms != null ? " · " + d.ms + " ms" : ""}</small></div>
      <button class="ibtn sm" title="Download" aria-label="Download" onClick=${() => onDownload(item)}>${Ic("download", 14)}</button>
      <button class="ibtn sm" title="Refresh" aria-label="Refresh" onClick=${load}>${Ic("refresh", 14)}</button>
      <button class="ibtn sm" title="Close" aria-label="Close" onClick=${close}>${Ic("x", 14)}</button>
    </div>
    <div class="s3-insp-tabs">
      <button class=${tab === "preview" ? "on" : ""} onClick=${() => setTab("preview")}>Preview</button>
      <button class=${tab === "meta" ? "on" : ""} onClick=${() => setTab("meta")}>Metadata</button>
      <button class=${tab === "share" ? "on" : ""} onClick=${() => setTab("share")}>Share & URIs</button>
    </div>
    <div class="s3-insp-body">
      ${busy && !d ? html`<div class="sq-load"><i class="spin"></i> Loading preview…</div>`
      : err ? html`<div class="sq-test bad small">${Ic("alert", 14)} <span>${err}</span></div>`
      : !d ? null
      : tab === "preview" ? html`<div class="s3-prev">
          ${d.truncated && html`<div class="s3-trunc small mute">Showing first 256 KB of ${fmtSize(d.size)}. <button class="linkbtn" onClick=${() => onDownload(item)}>Download full file</button></div>`}
          ${d.kind === "image" || d.kind === "svg" ? html`<div class="s3-media"><img src=${rawUrl} alt=${item.name}/></div>`
          : d.kind === "pdf" ? html`<iframe class="s3-pdf" src=${rawUrl} title=${item.name}></iframe>`
          : d.kind === "audio" ? html`<div class="s3-media"><audio controls src=${rawUrl} style="width:100%"></audio></div>`
          : d.kind === "video" ? html`<div class="s3-media"><video controls src=${rawUrl} style="max-width:100%;max-height:360px"></video></div>`
          : d.kind === "csv" && d.csv_columns && !editing ? html`<div class="s3-csvwrap">
              ${canEdit && html`<div class="s3-edbar"><span class="mute small">CSV preview (${d.csv_rows.length} rows)</span><span class="grow"></span><button class="btn sm" onClick=${() => setEditing(true)}>${Ic("edit", 12)} Edit text</button></div>`}
              <div class="sq-scroll"><table class="sq-t"><thead><tr>${d.csv_columns.map((c) => html`<th>${c}</th>`)}</tr></thead>
                <tbody>${d.csv_rows.map((r, ri) => html`<tr key=${ri}>${d.csv_columns.map((_, ci) => html`<td>${r[ci] ?? ""}</td>`)}</tr>`)}</tbody></table></div>
            </div>`
          : d.kind === "binary" ? html`<div><div class="mute small" style="margin-bottom:6px">Binary object (first 4 KB hex)</div><pre class="s3-code">${d.hex || "(empty)"}</pre></div>`
          : editing ? html`<div class="s3-edwrap">
              <div class="s3-edbar"><span class="small mute">Editing UTF-8</span><span class="grow"></span><button class="btn sm" onClick=${() => { setEditing(false); setDraft(d.text || ""); }}>Cancel</button><button class="btn sm acc" disabled=${saving} onClick=${saveText}>${saving ? html`<i class="spin"></i>` : Ic("save", 12)} Save</button></div>
              <textarea class="s3-ta mono" value=${draft} onInput=${(e) => setDraft(e.target.value)} spellcheck="false"></textarea>
            </div>`
          : html`<div class="s3-edwrap">
              <div class="s3-edbar"><span class="small mute">${d.content_type}</span><span class="grow"></span>
                <button class="btn sm" onClick=${() => copyText(d.text || "", "Content copied")}>${Ic("copy", 12)} Copy</button>
                ${canEdit && html`<button class="btn sm" onClick=${() => setEditing(true)}>${Ic("edit", 12)} Edit</button>`}
              </div>
              <pre class="s3-code">${d.kind === "json" ? prettyJson() : d.text || "(empty)"}</pre>
            </div>`}
        </div>`
      : tab === "meta" ? html`<div class="s3-meta">
          <dl class="s3-kv">
            <dt>Key</dt><dd class="mono">${d.key}</dd>
            <dt>Size</dt><dd>${fmtSize(d.size)} (${num(d.size)} B)</dd>
            <dt>Modified</dt><dd>${d.mtime ? new Date(d.mtime * 1000).toLocaleString() : "—"}</dd>
            <dt>ETag</dt><dd class="mono">${d.etag || "—"}</dd>
            <dt>Storage</dt><dd>${d.storage_class || "STANDARD"}</dd>
            ${d.sse && html`<dt>Encryption</dt><dd>${d.sse}</dd>`}
            ${d.version_id && html`<dt>Version</dt><dd class="mono">${d.version_id}</dd>`}
          </dl>
          <label class="sq-f" style="margin-top:10px"><span>Content-Type</span><input value=${metaCt} disabled=${conn.readonly} onInput=${(e) => setMetaCt(e.target.value)}/></label>
          <div class="s3-mhead"><b class="small">Custom metadata (x-amz-meta-*)</b>${!conn.readonly && html`<button class="btn sm" onClick=${() => setMetaRows((r) => [...r, { k: "", v: "" }])}>${Ic("plus", 12)} Add</button>`}</div>
          ${metaRows.map((r, i) => html`<div key=${i} class="s3-mrow">
            <input placeholder="key" value=${r.k} disabled=${conn.readonly} onInput=${(e) => setMetaRows((a) => a.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))}/>
            <input placeholder="value" value=${r.v} disabled=${conn.readonly} onInput=${(e) => setMetaRows((a) => a.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))}/>
            ${!conn.readonly && html`<button class="ibtn sm" onClick=${() => setMetaRows((a) => a.filter((_, j) => j !== i))}>${Ic("x", 12)}</button>`}
          </div>`)}
          ${!conn.readonly && html`<button class="btn sm acc" style="margin-top:10px" disabled=${metaSaving} onClick=${saveMeta}>${metaSaving ? html`<i class="spin"></i>` : Ic("save", 12)} Save metadata</button>`}
        </div>`
      : html`<div class="s3-share">
          <div class="s3-sblk"><span class="small mute">S3 URI</span><div class="s3-copyrow"><code class="sq-ell grow">${s3Uri}</code><button class="btn sm" onClick=${() => copyText(s3Uri, "URI copied")}>${Ic("copy", 12)}</button></div></div>
          <div class="s3-sblk"><span class="small mute">AWS CLI</span><div class="s3-copyrow"><code class="sq-ell grow">${"aws s3 cp " + JSON.stringify(s3Uri) + " ."}</code><button class="btn sm" onClick=${() => copyText("aws s3 cp " + JSON.stringify(s3Uri) + " .", "CLI copied")}>${Ic("copy", 12)}</button></div></div>
          ${/\.(parquet|csv|tsv|json|jsonl|ndjson)$/i.test(item.key) && html`<div class="s3-sblk"><span class="small mute">DuckDB SQL (Data Studio)</span><div class="s3-copyrow"><code class="sq-ell grow">${"SELECT * FROM '" + s3Uri + "' LIMIT 100;"}</code><button class="btn sm" onClick=${() => copyText("SELECT * FROM '" + s3Uri + "' LIMIT 100;", "SQL copied")}>${Ic("copy", 12)}</button></div></div>`}
          <div class="s3-sblk" style="margin-top:12px">
            <b class="small">Presigned URL</b>
            <div class="s3-prectl">
              <select value=${preMethod} onChange=${(e) => setPreMethod(e.target.value)}><option value="GET">GET (download)</option>${!conn.readonly && html`<option value="PUT">PUT (upload)</option>`}</select>
              <select value=${exp} onChange=${(e) => setExp(+e.target.value)}>
                <option value=${300}>5 minutes</option><option value=${900}>15 minutes</option><option value=${3600}>1 hour</option>
                <option value=${21600}>6 hours</option><option value=${86400}>24 hours</option><option value=${604800}>7 days</option>
              </select>
              <button class="btn sm acc" onClick=${() => makePresign(preMethod, exp)}>${Ic("link", 12)} Generate</button>
            </div>
            ${presigned && html`<textarea class="s3-ta mono" style="height:86px;margin-top:6px" readonly value=${presigned} onFocus=${(e) => e.target.select()}></textarea>`}
          </div>
        </div>`}
    </div>
  </aside>`;
}

// ---------- Active & Recent Transfers Panel (browser uploads + server-side parallel jobs)
export function TransfersPanel({ uploads, jobs, onCancelUpload, onCancelJob, onClearUploads, head }) {
  const activeCount = uploads.filter((u) => u.state === "running").length + jobs.filter((j) => j.state === "running").length;
  return html`<div class="sq-tree">
    <div class="nbj-ph"><b>Transfers ${activeCount ? "(" + activeCount + ")" : ""}</b>${uploads.some((u) => u.state !== "running") && html`<button class="ibtn sm" title="Clear finished uploads" onClick=${onClearUploads}>${Ic("trash", 12)}</button>`}${head}</div>
    <div class="nbj-list s3-jobs">
      ${!uploads.length && !jobs.length && html`<p class="mute small" style="padding:10px 8px">Drop files or folders to upload, or run a copy/move/local sync job to watch live speed here.</p>`}
      ${uploads.map((u) => {
        const pct = u.total ? Math.min(100, Math.round((u.loaded / u.total) * 100)) : (u.state === "done" ? 100 : 0);
        return html`<div key=${u.id} class=${"s3-jcard " + u.state}>
          <div class="s3-jh"><span class="sq-ell grow" title=${u.key}>${u.name}</span>${u.state === "running" ? html`<button class="ibtn sm" title="Cancel" onClick=${() => onCancelUpload(u.id)}>${Ic("x", 11)}</button>` : html`<span class=${"tag " + (u.state === "done" ? "good" : "bad")}>${u.state}</span>`}</div>
          <div class="s3-jbar"><i style=${`width:${pct}%`}></i></div>
          <div class="small mute s3-jm"><span>${fmtSize(u.loaded)} / ${fmtSize(u.total)}</span><span>${u.bps ? fmtSize(u.bps) + "/s" : u.error || ""}</span></div>
        </div>`;
      })}
      ${jobs.map((j) => {
        const pct = j.total_bytes ? Math.min(100, Math.round((j.bytes_done / j.total_bytes) * 100)) : (j.total ? Math.min(100, Math.round((j.done / j.total) * 100)) : (j.state === "done" ? 100 : 0));
        return html`<div key=${j.id} class=${"s3-jcard " + j.state}>
          <div class="s3-jh"><span class="sq-ell grow" title=${j.label}>${j.label}</span>${j.state === "running" ? html`<button class="ibtn sm" title="Cancel" onClick=${() => onCancelJob(j.id)}>${Ic("x", 11)}</button>` : html`<span class=${"tag " + (j.state === "done" ? "good" : "bad")}>${j.state}</span>`}</div>
          <div class="s3-jbar"><i style=${`width:${pct}%`}></i></div>
          <div class="small mute s3-jm"><span>${j.done}/${j.total}${j.total_bytes ? " · " + fmtSize(j.bytes_done) + "/" + fmtSize(j.total_bytes) : ""}</span><span>${j.bps ? fmtSize(j.bps) + "/s" : ""}</span></div>
          ${j.errors && j.errors.length > 0 && html`<div class="small" style="color:var(--bad);margin-top:3px">${j.errors[0]}</div>`}
        </div>`;
      })}
    </div>
  </div>`;
}
