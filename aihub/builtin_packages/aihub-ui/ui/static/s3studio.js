// S3 Browser: multi-connection, high-speed S3-compatible object browser reusing Data Studio's workspace, tabs, split panes,
// connection manager and table styling, plus Finder-style breadcrumbs, Miller columns, Fast Finder and full S3 operations.
import { html, useState, useEffect, useRef, useMemo, useCallback } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, guard, Seg, confirmBox, ask, CtxMenu, menuAt } from "./ui.js";
import { drag, normLay, filterLay, openLay, moveLay, splitLay, canSplit, joinLay, layGrid, gripDrag, barIndex, zoneSide } from "./panes.js";
import { FileBrowser } from "./finder.js";
import {
  LS, uid, num, fmtSize, fmtDate, copyText, hiText, PROV_META, ProvBadge,
  cacheGet, cacheSet, cacheClearBucket, collectDroppedFiles, uploadRawFile,
  S3Connections, FastFinder, Inspector, TransfersPanel,
} from "./s3ops.js";

const S3TAB = "application/x-aihub-s3tab";
const ROW_H = 33; // virtualized row height for >250 items

const fixLay = (l, tabs) => {
  const ids = new Set(tabs.map((t) => t.id)), n = normLay(filterLay(normLay(l), (id) => ids.has(id))), had = new Set(n.panes.flatMap((p) => p.tabs));
  const miss = tabs.filter((t) => !had.has(t.id)).map((t) => t.id);
  return miss.length ? normLay({ ...n, panes: n.panes.map((p, i) => (i === n.act ? { tabs: [...p.tabs, ...miss], cur: p.cur || miss[miss.length - 1] } : p)) }) : n;
};

function parentPrefix(p) {
  const s = String(p || "").replace(/\/+$/, "");
  if (!s) return "";
  const i = s.lastIndexOf("/");
  return i < 0 ? "" : s.slice(0, i + 1);
}

function downloadUrl(cid, bucket, key) {
  return "/api/s3/download?id=" + encodeURIComponent(cid) + "&bucket=" + encodeURIComponent(bucket) + "&key=" + encodeURIComponent(key);
}

function triggerDownload(url) {
  const a = document.createElement("a");
  a.href = url;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 2000);
}

// ---------- Left Sidebar: Buckets & Subfolder Tree (reuses Data Studio .sq-tree)
function BucketTree({ conns, conn, bucket, prefix, post, onSelect, onNewTab, onStats, onRefresh, head, bump }) {
  const [buckets, setBuckets] = useState([]), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const [q, setQ] = useState(""), [open, setOpen] = useState({}), [kids, setKids] = useState({}), [ctx, setCtx] = useState(null);

  const load = useCallback((refresh = false) => {
    if (!conn) { setBuckets([]); return; }
    setBusy(true); setErr("");
    post("s3/buckets", { id: conn.id, refresh }).then((r) => {
      setBuckets(r.buckets || []);
    }).catch((e) => setErr(e.message)).finally(() => setBusy(false));
  }, [post, conn && conn.id]);

  useEffect(() => { setBuckets([]); setOpen({}); setKids({}); setQ(""); load(false); }, [conn && conn.id]);
  useEffect(() => { if (bump && conn) load(true); }, [bump]);

  const toggleBucket = (bname) => {
    setOpen((o) => ({ ...o, [bname]: !o[bname] }));
    if (!kids[bname] && conn) {
      post("s3/list", { id: conn.id, bucket: bname, prefix: "", max_keys: 200 }).then((r) => {
        setKids((k) => ({ ...k, [bname]: r.folders || [] }));
      }).catch(() => {});
    }
  };

  const createBucket = guard(async () => {
    if (!conn) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    const v = await ask({ title: "Create bucket", submit: "Create", fields: [{ name: "bucket", label: "Bucket name (lowercase, digits, hyphens)", required: true, placeholder: "my-data-bucket" }] });
    if (!v || !v.bucket.trim()) return;
    await post("s3/bucket/create", { id: conn.id, bucket: v.bucket.trim() });
    toast("Created bucket " + v.bucket.trim());
    load(true);
    onSelect(conn.id, v.bucket.trim(), "");
  });

  const deleteBucket = guard(async (bname) => {
    if (!conn) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    if (!(await confirmBox({ title: "Delete bucket " + bname + "?", text: "The bucket must be empty. This cannot be undone.", ok: "Delete bucket", danger: true }))) return;
    await post("s3/bucket/delete", { id: conn.id, bucket: bname });
    toast("Deleted bucket " + bname);
    load(true);
    if (bucket === bname) onSelect(conn.id, "", "");
  });

  const reindexBucket = guard(async (bname) => {
    if (!conn) return;
    await post("s3/index", { id: conn.id, bucket: bname, refresh: true });
    toast("Indexing " + bname + " in background…");
  });

  const filtered = useMemo(() => buckets.filter((b) => !q.trim() || b.name.toLowerCase().includes(q.toLowerCase())), [buckets, q]);

  const menuItems = (b) => [
    ["Open", "folder", "", false, () => onSelect(conn.id, b.name, "")],
    ["Open in new tab", "plus", "", false, () => onNewTab(conn.id, b.name, "")],
    "-",
    ["Calculate total size", "gauge", "", false, () => onStats(conn.id, b.name, "")],
    ["Rebuild Fast Finder index", "search", "", false, () => reindexBucket(b.name)],
    ["Copy s3:// URI", "copy", "", false, () => copyText("s3://" + b.name + "/", "URI copied")],
    ...(!conn.readonly ? ["-", ["Delete bucket…", "trash", "", false, () => deleteBucket(b.name), true]] : []),
  ];

  return html`<div class="sq-tree">
    <div class="nbj-ph"><b>Buckets</b>
      ${conn && !conn.readonly && html`<button class="ibtn sm" title="Create bucket" aria-label="Create bucket" onClick=${createBucket}>${Ic("plus", 14)}</button>`}
      <button class="ibtn sm" title="Refresh buckets" aria-label="Refresh buckets" onClick=${() => { load(true); onRefresh && onRefresh(); }}>${busy ? html`<i class="spin"></i>` : Ic("refresh", 14)}</button>
      ${head}</div>
    ${conns.length > 1 && conn && html`<select class="sq-sel" value=${conn.id} onChange=${(e) => onSelect(e.target.value, "", "")} aria-label="Connection">
      ${conns.map((c) => html`<option value=${c.id}>${c.name}</option>`)}
    </select>`}
    <input class="sq-find" placeholder="Filter buckets" value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="Filter buckets"/>
    <div class="sq-tl">
      ${err && html`<div class="sq-test bad small">${Ic("alert", 13)} <span>${err}</span></div>`}
      ${filtered.map((b) => {
        const active = bucket === b.name;
        const sub = kids[b.name] || [];
        return html`<div key=${b.name}>
          <div class=${"sq-tr" + (active && !prefix ? " s3-on" : "")}
            onClick=${() => onSelect(conn.id, b.name, "")}
            onDblClick=${() => toggleBucket(b.name)}
            onContextMenu=${(e) => { e.preventDefault(); setCtx({ at: menuAt(e), b }); }}
            title=${"s3://" + b.name + "/"}>
            <i class=${"sq-chev" + (open[b.name] ? " o" : "")} onClick=${(e) => { e.stopPropagation(); toggleBucket(b.name); }}>${Ic("right", 11)}</i>
            ${Ic("database", 13)}
            <span class="sq-ell grow">${b.name}</span>
            <button class="ibtn sm" title="Open in new tab" aria-label="Open in new tab" onClick=${(e) => { e.stopPropagation(); onNewTab(conn.id, b.name, ""); }}>${Ic("plus", 12)}</button>
          </div>
          ${open[b.name] && html`<div class="sq-cl">
            ${sub.map((f) => html`<div key=${f.key} class=${"sq-co" + (active && prefix === f.key ? " s3-on" : "")} onClick=${() => onSelect(conn.id, b.name, f.key)} title=${f.key}>
              ${Ic("folder", 12)}<span class="sq-ell grow">${f.name}</span>
            </div>`)}
            ${!sub.length && html`<div class="mute small" style="padding:2px 6px">No subfolders</div>`}
          </div>`}
        </div>`;
      })}
      ${!busy && !err && !filtered.length && html`<p class="mute small" style="padding:8px">${q ? "No bucket matches." : "No buckets found."}</p>`}
    </div>
    ${ctx && html`<${CtxMenu} at=${ctx.at} items=${menuItems(ctx.b)} close=${() => setCtx(null)}/>`}
  </div>`;
}

// ---------- Single Browser Tab Pane (List + Miller Columns, Breadcrumbs, Virtualized Rows, Full Operations)
function BrowserPane({ t, conns, post, fx, clipboard, bookmarks, onBookmark, onOpenFinder, onPickLocal }) {
  const conn = conns.find((c) => c.id === t.conn) || conns[0] || null;
  const cid = conn ? conn.id : "";
  const bucket = t.bucket || "";
  const prefix = t.prefix || "";

  const [data, setData] = useState(null);        // { folders, objects, truncated, next_token, ms, cached }
  const [buckets, setBuckets] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");                // instant in-folder filter
  const [sort, setSort] = useState({ k: "name", dir: 1 });
  const [view, setView] = useState(() => LS.get("viewMode", "list"));
  const [sel, setSel] = useState(() => new Set());
  const [cursor, setCursor] = useState("");
  const [insp, setInsp] = useState(null);        // inspected object item
  const [editPath, setEditPath] = useState(false);
  const [pathDraft, setPathDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [dropFolder, setDropFolder] = useState("");
  const [ctx, setCtx] = useState(null);
  const [colTick, setColTick] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(480);

  const reqSeq = useRef(0), colCache = useRef(new Map()), filterRef = useRef(null), pathRef = useRef(null);
  const fileInRef = useRef(null), dirInRef = useRef(null), scrollRef = useRef(null), colWrapRef = useRef(null);
  const lastSelIdx = useRef(-1);

  const patch = (u) => fx.current.patchT(t.id, u);
  const setViewMode = (m) => { setView(m); LS.set("viewMode", m); };

  // Navigate with Back/Forward history stack
  const navTo = useCallback((nextCid, nextBucket, nextPrefix, push = true) => {
    const c = nextCid || cid;
    const loc = { conn: c, bucket: nextBucket || "", prefix: nextPrefix || "" };
    setSel(new Set()); setCursor(""); setQ(""); setEditPath(false);
    if (!push) { patch(loc); return; }
    const h = t.hist || { list: [], at: -1 };
    const cur = h.list[h.at];
    if (cur && cur.conn === loc.conn && cur.bucket === loc.bucket && cur.prefix === loc.prefix) {
      patch(loc); return;
    }
    const nextList = h.list.slice(0, h.at + 1).concat([loc]).slice(-50);
    patch({ ...loc, hist: { list: nextList, at: nextList.length - 1 }, name: nextBucket ? (nextPrefix ? nextPrefix.replace(/\/$/, "").split("/").pop() : nextBucket) : ((conns.find((x) => x.id === c) || {}).name || "S3") });
    fx.current.addRecent(loc);
  }, [cid, t.id, t.hist, conns]);

  const hist = t.hist || { list: [], at: -1 };
  const canBack = hist.at > 0;
  const canFwd = hist.at >= 0 && hist.at < hist.list.length - 1;
  const goBack = () => { if (!canBack) return; const to = hist.at - 1, loc = hist.list[to]; patch({ ...loc, hist: { ...hist, at: to }, name: loc.bucket ? (loc.prefix ? loc.prefix.replace(/\/$/, "").split("/").pop() : loc.bucket) : "Buckets" }); setSel(new Set()); setQ(""); };
  const goFwd = () => { if (!canFwd) return; const to = hist.at + 1, loc = hist.list[to]; patch({ ...loc, hist: { ...hist, at: to }, name: loc.bucket ? (loc.prefix ? loc.prefix.replace(/\/$/, "").split("/").pop() : loc.bucket) : "Buckets" }); setSel(new Set()); setQ(""); };
  const goUp = () => { if (!bucket) return; if (!prefix) navTo(cid, "", ""); else navTo(cid, bucket, parentPrefix(prefix)); };

  // Fetch bucket list or prefix objects (uses frontend LRU cache for 0ms instant navigation!)
  const fetchHere = useCallback((refresh = false, appendToken = "") => {
    if (!cid) return;
    const seq = ++reqSeq.current;
    setErr("");
    if (!bucket) {
      setLoading(true); setData(null);
      post("s3/buckets", { id: cid, refresh }).then((r) => {
        if (seq !== reqSeq.current) return;
        setBuckets(r.buckets || []);
        setLoading(false);
      }).catch((e) => { if (seq === reqSeq.current) { setErr(e.message); setLoading(false); } });
      return;
    }
    if (!refresh && !appendToken) {
      const cached = cacheGet(cid, bucket, prefix);
      if (cached) {
        setData({ ...cached, cached: true, ms: 0 });
        setLoading(false);
        return;
      }
    }
    setLoading(true);
    post("s3/list", { id: cid, bucket, prefix, token: appendToken || undefined, refresh }).then((r) => {
      if (seq !== reqSeq.current) return;
      setData((prev) => {
        const merged = appendToken && prev ? {
          ...r,
          folders: [...prev.folders, ...r.folders.filter((f) => !prev.folders.some((x) => x.key === f.key))],
          objects: [...prev.objects, ...r.objects],
        } : r;
        cacheSet(cid, bucket, prefix, merged);
        colCache.current.set(prefix, merged);
        return merged;
      });
      setColTick((x) => x + 1);
      setLoading(false);
    }).catch((e) => { if (seq === reqSeq.current) { setErr(e.message); setLoading(false); } });
  }, [cid, bucket, prefix, post]);

  useEffect(() => { fetchHere(false); }, [cid, bucket, prefix, t.bump]);
  useEffect(() => {
    if (t.openKey && bucket) {
      setInsp({ key: t.openKey, name: t.openKey.split("/").pop(), dir: false, size: 0 });
      setSel(new Set([t.openKey]));
      setCursor(t.openKey);
      patch({ openKey: "" });
    }
  }, [t.openKey, bucket]);
  useEffect(() => { if (editPath && pathRef.current) { pathRef.current.focus(); pathRef.current.select(); } }, [editPath]);

  // Track scroll container height for virtualization
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const upd = () => setViewH(el.clientHeight || 480);
    upd();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(upd);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [bucket, view]);

  // Combined sorted & filtered rows
  const rows = useMemo(() => {
    if (!bucket) {
      const toks = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      return buckets
        .filter((b) => !toks.length || toks.every((tk) => b.name.toLowerCase().includes(tk)))
        .map((b) => ({ name: b.name, key: b.name, dir: true, isBucket: true, size: 0, mtime: b.created || 0 }));
    }
    if (!data) return [];
    const toks = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...(data.folders || []), ...(data.objects || [])];
    const filt = toks.length ? all.filter((it) => toks.every((tk) => it.name.toLowerCase().includes(tk))) : all;
    filt.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      if (sort.k === "size") return ((a.size || 0) - (b.size || 0)) * sort.dir || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      if (sort.k === "mtime") return ((a.mtime || 0) - (b.mtime || 0)) * sort.dir || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      if (sort.k === "sc") return String(a.storage_class || "").localeCompare(String(b.storage_class || "")) * sort.dir;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) * sort.dir;
    });
    return filt;
  }, [bucket, buckets, data, q, sort]);

  // Miller columns chain
  const colPrefixes = useMemo(() => {
    if (!bucket || view !== "columns") return [];
    const parts = prefix.split("/").filter(Boolean);
    const chain = [""];
    let acc = "";
    for (const p of parts) { acc += p + "/"; chain.push(acc); }
    return chain.slice(-5);
  }, [bucket, prefix, view]);

  useEffect(() => {
    if (view !== "columns" || !bucket || !cid) return;
    let alive = true;
    const missing = colPrefixes.filter((p) => !colCache.current.has(p));
    if (missing.length) {
      Promise.all(missing.map((p) => post("s3/list", { id: cid, bucket, prefix: p }).then((r) => colCache.current.set(p, r)).catch(() => {}))).then(() => { if (alive) setColTick((x) => x + 1); });
    }
    if (colWrapRef.current) colWrapRef.current.scrollLeft = colWrapRef.current.scrollWidth;
    return () => { alive = false; };
  }, [view, cid, bucket, colPrefixes.join("|"), colTick]);

  const toggleSort = (k) => setSort((s) => (s.k === k ? { k, dir: -s.dir } : { k, dir: k === "name" ? 1 : -1 }));
  const selectedItems = useMemo(() => rows.filter((r) => sel.has(r.key)), [rows, sel]);
  const selectedSize = useMemo(() => selectedItems.reduce((a, x) => a + (x.size || 0), 0), [selectedItems]);
  const visibleSize = useMemo(() => rows.reduce((a, x) => a + (x.size || 0), 0), [rows]);

  const selectRow = (it, idx, e) => {
    setCursor(it.key);
    if (e && e.shiftKey && lastSelIdx.current >= 0) {
      const lo = Math.min(lastSelIdx.current, idx), hi = Math.max(lastSelIdx.current, idx);
      setSel((prev) => { const n = new Set(prev); for (let i = lo; i <= hi; i++) n.add(rows[i].key); return n; });
    } else if (e && (e.metaKey || e.ctrlKey)) {
      setSel((prev) => { const n = new Set(prev); if (n.has(it.key)) n.delete(it.key); else n.add(it.key); return n; });
      lastSelIdx.current = idx;
    } else {
      setSel(new Set([it.key]));
      lastSelIdx.current = idx;
    }
  };
  const toggleCheck = (it, idx, e) => {
    e.stopPropagation();
    setSel((prev) => { const n = new Set(prev); if (n.has(it.key)) n.delete(it.key); else n.add(it.key); return n; });
    lastSelIdx.current = idx;
  };
  const toggleAll = () => {
    if (sel.size === rows.length && rows.length > 0) setSel(new Set());
    else setSel(new Set(rows.map((r) => r.key)));
  };

  // ---------- Operations
  const refreshNow = () => { if (bucket) cacheClearBucket(cid, bucket); colCache.current.clear(); fetchHere(true); };

  const doMkdir = guard(async () => {
    if (!conn || !bucket) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    const v = await ask({ title: "New folder", submit: "Create", fields: [{ name: "name", label: "Folder name (supports nested a/b/c)", required: true, placeholder: "new-folder" }] });
    if (!v || !v.name.trim()) return;
    const p = prefix + v.name.trim().replace(/^\/+/, "");
    await post("s3/mkdir", { id: cid, bucket, prefix: p });
    cacheClearBucket(cid, bucket);
    toast("Created folder " + v.name.trim());
    fetchHere(true);
  });

  const doNewFile = guard(async () => {
    if (!conn || !bucket) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    const v = await ask({ title: "New file", submit: "Create", fields: [{ name: "name", label: "File name", required: true, placeholder: "notes.txt", max: 200 }] });
    if (!v || !v.name.trim()) return;
    const k = prefix + v.name.trim().replace(/^\/+/, "");
    await post("s3/put", { id: cid, bucket, key: k, text: "" });
    cacheClearBucket(cid, bucket);
    toast("Created " + v.name.trim());
    fetchHere(true);
    setInsp({ key: k, name: v.name.trim().split("/").pop(), dir: false, size: 0 });
  });

  const doRename = guard(async (it) => {
    if (!conn || !bucket || !it || it.isBucket) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    const v = await ask({ title: "Rename " + (it.dir ? "folder" : "object"), submit: "Rename", fields: [{ name: "name", label: "New name", required: true, value: it.name }] });
    if (!v || !v.name.trim() || v.name.trim() === it.name) return;
    const r = await post("s3/rename", { id: cid, bucket, key: it.key, name: v.name.trim(), dir: !!it.dir });
    cacheClearBucket(cid, bucket);
    toast("Renamed (" + (r.count || 1) + " object" + (r.count === 1 ? "" : "s") + " in " + (r.ms || 0) + " ms)");
    setSel(new Set());
    if (insp && insp.key === it.key) setInsp(null);
    fetchHere(true);
  });

  const doDelete = guard(async (targets) => {
    const list = targets || selectedItems;
    if (!conn || !bucket || !list.length) return;
    if (conn.readonly) return toast("Connection is read-only", "bad");
    const dirs = list.filter((x) => x.dir), files = list.filter((x) => !x.dir);
    const label = list.length === 1 ? list[0].name : list.length + " items";
    const extra = dirs.length ? " Folders will be deleted recursively." : "";
    if (!(await confirmBox({ title: "Delete " + label + "?", text: "Permanently deletes from s3://" + bucket + "/." + extra, ok: "Delete", danger: true }))) return;
    const r = await post("s3/delete_objects", { id: cid, bucket, keys: files.map((x) => x.key), prefixes: dirs.map((x) => x.key) });
    cacheClearBucket(cid, bucket);
    toast("Deleted " + r.deleted + " object" + (r.deleted === 1 ? "" : "s") + " in " + r.ms + " ms");
    setSel(new Set());
    if (insp && list.some((x) => x.key === insp.key)) setInsp(null);
    fetchHere(true);
  });

  const doDownload = (targets) => {
    const list = targets || selectedItems;
    if (!bucket || !list.length) return;
    if (list.length === 1 && !list[0].dir) {
      triggerDownload(downloadUrl(cid, bucket, list[0].key));
      return;
    }
    const payload = JSON.stringify(list.map((x) => ({ key: x.key, dir: !!x.dir, size: x.size || 0 })));
    triggerDownload("/api/s3/zip?id=" + encodeURIComponent(cid) + "&bucket=" + encodeURIComponent(bucket) + "&items=" + encodeURIComponent(payload));
    toast("Preparing zip download…");
  };

  const doCopyClip = (targets, move) => {
    const list = targets || selectedItems;
    if (!bucket || !list.length) return;
    fx.current.setClipboard({ src_id: cid, src_bucket: bucket, move: !!move, items: list.map((x) => ({ key: x.key, name: x.name, dir: !!x.dir, size: x.size || 0 })) });
    toast((move ? "Cut " : "Copied ") + list.length + " item" + (list.length === 1 ? "" : "s") + " — navigate anywhere and Paste");
  };

  const doPaste = guard(async (targetPrefix = prefix) => {
    if (!clipboard || !bucket || !conn) return;
    if (conn.readonly) return toast("Destination connection is read-only", "bad");
    const r = await post("s3/copy", {
      src_id: clipboard.src_id, src_bucket: clipboard.src_bucket, items: clipboard.items,
      dst_id: cid, dst_bucket: bucket, dst_prefix: targetPrefix, move: clipboard.move,
    });
    if (r.async) {
      toast((clipboard.move ? "Moving" : "Copying") + " in background — check Transfers");
      fx.current.pollJobs(true);
    } else {
      cacheClearBucket(cid, bucket);
      if (clipboard.move) cacheClearBucket(clipboard.src_id, clipboard.src_bucket);
      toast((clipboard.move ? "Moved " : "Copied ") + r.count + " item" + (r.count === 1 ? "" : "s") + " in " + r.ms + " ms");
      fetchHere(true);
    }
    if (clipboard.move) fx.current.setClipboard(null);
  });

  const doPresign = guard(async (it) => {
    if (!it || it.dir) return;
    const r = await post("s3/presign", { id: cid, bucket, key: it.key, method: "GET", expires: 3600 });
    copyText(r.url, "1-hour presigned URL copied");
  });

  const doStats = guard(async (pref = prefix) => {
    if (!bucket) return;
    toast("Calculating size…");
    const r = await post("s3/stats", { id: cid, bucket, prefix: pref });
    toast(num(r.objects) + " objects · " + fmtSize(r.bytes) + " (" + r.ms + " ms)");
  });

  const doUploadFiles = (entries, targetPrefix = prefix) => {
    if (!conn || !bucket) return toast("Open a bucket first");
    if (conn.readonly) return toast("Connection is read-only", "bad");
    if (!entries.length) return;
    fx.current.enqueueUploads(cid, bucket, targetPrefix, entries, () => { cacheClearBucket(cid, bucket); fetchHere(true); });
  };

  const doLocalUpload = () => {
    if (!conn || !bucket) return toast("Open a bucket first");
    if (conn.readonly) return toast("Connection is read-only", "bad");
    onPickLocal({ dirs: false, title: "Fast local upload -> s3://" + bucket + "/" + prefix }, async (path) => {
      await post("s3/local/upload", { id: cid, bucket, prefix, paths: [path] });
      toast("Started parallel disk -> S3 upload");
      fx.current.pollJobs(true);
    });
  };

  const doLocalUploadDir = () => {
    if (!conn || !bucket) return toast("Open a bucket first");
    if (conn.readonly) return toast("Connection is read-only", "bad");
    onPickLocal({ dirs: true, title: "Upload entire local folder -> s3://" + bucket + "/" + prefix }, async (path) => {
      await post("s3/local/upload", { id: cid, bucket, prefix, paths: [path] });
      toast("Started parallel folder -> S3 upload");
      fx.current.pollJobs(true);
    });
  };

  const doLocalDownload = (targets) => {
    const list = targets || selectedItems;
    if (!bucket || !list.length) return;
    onPickLocal({ dirs: true, title: "Download " + list.length + " item(s) directly to local folder" }, async (dir) => {
      await post("s3/local/download", { id: cid, bucket, dir, items: list.map((x) => ({ key: x.key, dir: !!x.dir, size: x.size || 0 })) });
      toast("Started parallel S3 -> disk download");
      fx.current.pollJobs(true);
    });
  };

  // Drag & Drop handlers
  const onDropPane = async (e, targetPref = prefix) => {
    if (!e.dataTransfer || !e.dataTransfer.types || [...e.dataTransfer.types].includes(S3TAB)) return;
    e.preventDefault(); e.stopPropagation();
    setDragOver(false); setDropFolder("");
    const files = await collectDroppedFiles(e.dataTransfer);
    if (files.length) doUploadFiles(files, targetPref);
  };

  // Breadcrumbs + Go-to-Path
  const crumbs = useMemo(() => {
    const out = [{ label: conn ? conn.name : "S3", bucket: "", prefix: "" }];
    if (!bucket) return out;
    out.push({ label: bucket, bucket, prefix: "" });
    const parts = prefix.split("/").filter(Boolean);
    let acc = "";
    for (const p of parts) { acc += p + "/"; out.push({ label: p, bucket, prefix: acc }); }
    return out;
  }, [conn && conn.name, bucket, prefix]);

  const openPathEdit = () => { setPathDraft(bucket ? "s3://" + bucket + "/" + prefix : ""); setEditPath(true); };
  const submitPath = (e) => {
    e.preventDefault();
    setEditPath(false);
    const raw = pathDraft.trim();
    if (!raw) return navTo(cid, "", "");
    const m = /^(?:s3:\/\/)?([^/]+)\/?(.*)$/.exec(raw);
    if (m) navTo(cid, m[1], m[2] && !m[2].endsWith("/") ? m[2] + "/" : m[2]);
  };

  const isPinned = bookmarks.some((b) => b.conn === cid && b.bucket === bucket && b.prefix === prefix);

  // Keyboard shortcuts inside pane
  const onKeyDown = (e) => {
    const mod = e.metaKey || e.ctrlKey, k = e.key, low = k.toLowerCase();
    const inIn = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target || {}).tagName || "");
    if (mod && low === "p") { e.preventDefault(); onOpenFinder(); return; }
    if (mod && low === "f") { e.preventDefault(); filterRef.current && filterRef.current.focus(); filterRef.current && filterRef.current.select(); return; }
    if ((mod && e.shiftKey && low === "g") || (e.ctrlKey && low === "l")) { e.preventDefault(); openPathEdit(); return; }
    if (mod && e.shiftKey && low === "n" && bucket) { e.preventDefault(); doMkdir(); return; }
    if (inIn) return;
    if (mod && low === "a") { e.preventDefault(); toggleAll(); return; }
    if (mod && low === "c" && selectedItems.length && bucket) { e.preventDefault(); doCopyClip(selectedItems, false); return; }
    if (mod && low === "x" && selectedItems.length && bucket) { e.preventDefault(); doCopyClip(selectedItems, true); return; }
    if (mod && low === "v" && clipboard && bucket) { e.preventDefault(); doPaste(); return; }
    if (k === "F2" && selectedItems.length === 1 && bucket) { e.preventDefault(); doRename(selectedItems[0]); return; }
    if ((k === "Delete" || (mod && k === "Backspace")) && selectedItems.length && bucket) { e.preventDefault(); doDelete(selectedItems); return; }
    if ((k === "Backspace" || k === "ArrowLeft") && bucket && view === "list") { e.preventDefault(); goUp(); return; }
    if (k === "ArrowDown" || k === "ArrowUp") {
      if (!rows.length) return;
      e.preventDefault();
      const idx = rows.findIndex((r) => r.key === cursor);
      const nxt = idx < 0 ? (k === "ArrowDown" ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, idx + (k === "ArrowDown" ? 1 : -1)));
      setCursor(rows[nxt].key); setSel(new Set([rows[nxt].key])); lastSelIdx.current = nxt;
      if (scrollRef.current && rows.length > 250) {
        const top = nxt * ROW_H;
        if (top < scrollRef.current.scrollTop) scrollRef.current.scrollTop = top;
        else if (top + ROW_H > scrollRef.current.scrollTop + viewH - 40) scrollRef.current.scrollTop = top - viewH + 80;
      }
      return;
    }
    if (k === "Enter") {
      const it = rows.find((r) => r.key === cursor) || selectedItems[0];
      if (!it) return;
      e.preventDefault();
      if (it.isBucket) navTo(cid, it.name, "");
      else if (it.dir) navTo(cid, bucket, it.key);
      else setInsp(it);
      return;
    }
    if (k === " " && bucket) {
      const it = rows.find((r) => r.key === cursor) || selectedItems[0];
      if (it && !it.dir) { e.preventDefault(); setInsp((cur) => (cur && cur.key === it.key ? null : it)); }
    }
  };

  // Context menu items for a row
  const rowMenu = (it) => {
    const group = sel.has(it.key) && selectedItems.length > 1 ? selectedItems : [it];
    if (it.isBucket) {
      return [
        ["Open bucket", "folder", "", false, () => navTo(cid, it.name, "")],
        ["Open in new tab", "plus", "", false, () => fx.current.addTab(cid, it.name, "")],
        ["Calculate size", "gauge", "", false, () => fx.current.showStats(cid, it.name, "")],
        ["Copy s3:// URI", "copy", "", false, () => copyText("s3://" + it.name + "/", "URI copied")],
      ];
    }
    return [
      it.dir ? ["Open folder", "folder", "", false, () => navTo(cid, bucket, it.key)] : ["Preview / Inspect", "eye", "Space", false, () => setInsp(it)],
      it.dir && ["Open in new tab", "plus", "", false, () => fx.current.addTab(cid, bucket, it.key)],
      ["Download" + (group.length > 1 || it.dir ? " (.zip)" : ""), "download", "", false, () => doDownload(group)],
      ["Download to local folder (fast)", "harddrive", "", false, () => doLocalDownload(group)],
      "-",
      ["Copy", "copy", "⌘C", false, () => doCopyClip(group, false)],
      !conn.readonly && ["Cut", "scissors", "⌘X", false, () => doCopyClip(group, true)],
      clipboard && !conn.readonly && ["Paste here" + (it.dir ? " (into " + it.name + ")" : ""), "clipboard", "⌘V", false, () => doPaste(it.dir ? it.key : prefix)],
      !conn.readonly && group.length === 1 && ["Rename…", "edit", "F2", false, () => doRename(it)],
      "-",
      !it.dir && ["Copy presigned URL (1h)", "link", "", false, () => doPresign(it)],
      it.dir && ["Calculate folder size", "gauge", "", false, () => doStats(it.key)],
      ["Copy s3:// URI", "copy", "", false, () => copyText("s3://" + bucket + "/" + it.key, "URI copied")],
      !conn.readonly && "-",
      !conn.readonly && ["Delete" + (group.length > 1 ? " (" + group.length + ")" : "") + "…", "trash", "Del", false, () => doDelete(group), true],
    ];
  };

  // Virtualization window for large folders (>250 rows)
  const useVirt = rows.length > 250;
  const startIdx = useVirt ? Math.max(0, Math.floor(scrollTop / ROW_H) - 10) : 0;
  const endIdx = useVirt ? Math.min(rows.length, Math.ceil((scrollTop + viewH) / ROW_H) + 15) : rows.length;
  const visibleRows = rows.slice(startIdx, endIdx);
  const topPad = startIdx * ROW_H;
  const botPad = (rows.length - endIdx) * ROW_H;

  return html`<div class=${"s3-pane" + (dragOver ? " drop" : "")} tabindex="0" onKeyDown=${onKeyDown}
    onDragOver=${(e) => { if (bucket && !([...(e.dataTransfer.types || [])].includes(S3TAB))) { e.preventDefault(); setDragOver(true); } }}
    onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { setDragOver(false); setDropFolder(""); } }}
    onDrop=${(e) => onDropPane(e, prefix)}>

    <input ref=${fileInRef} type="file" multiple style="display:none" onChange=${(e) => { const fs = [...(e.target.files || [])].map((f) => ({ file: f, rel: f.name })); e.target.value = ""; doUploadFiles(fs); }}/>
    <input ref=${dirInRef} type="file" webkitdirectory="" multiple style="display:none" onChange=${(e) => { const fs = [...(e.target.files || [])].map((f) => ({ file: f, rel: f.webkitRelativePath || f.name })); e.target.value = ""; doUploadFiles(fs); }}/>

    <div class="sq-bar">
      <select class="sq-conn" value=${cid} onChange=${(e) => navTo(e.target.value, "", "")} aria-label="S3 connection">
        ${conns.map((c) => html`<option value=${c.id}>${c.name}${c.readonly ? " (ro)" : ""}</option>`)}
      </select>
      <div class="fbr-nav">
        <button type="button" class="ibtn sm" disabled=${!canBack} title="Back" aria-label="Back" onClick=${goBack}>${Ic("left", 14)}</button>
        <button type="button" class="ibtn sm" disabled=${!canFwd} title="Forward" aria-label="Forward" onClick=${goFwd}>${Ic("right", 14)}</button>
        <button type="button" class="ibtn sm" disabled=${!bucket} title="Up (←)" aria-label="Up" onClick=${goUp}>${Ic("up", 14)}</button>
      </div>
      <div class="fbr-view" role="group" aria-label="View mode">
        <button type="button" class=${view === "list" ? "on" : ""} title="List view" onClick=${() => setViewMode("list")}>${Ic("list", 13)}</button>
        <button type="button" class=${view === "columns" ? "on" : ""} title="Miller columns" onClick=${() => setViewMode("columns")}>${Ic("splitr", 13)}</button>
      </div>
      <input ref=${filterRef} class="sq-find s3-flt" placeholder=${bucket ? "Filter here… (⌘F)" : "Filter buckets…"} value=${q} onInput=${(e) => setQ(e.target.value)} aria-label="Filter"/>
      <button type="button" class="btn sm" title="Fast parallel Finder across buckets & connections (⌘P)" onClick=${onOpenFinder}>${Ic("search", 13)} Find <kbd>⌘P</kbd></button>
      <span class="grow"></span>
      ${bucket && !conn.readonly && html`
        <button type="button" class="btn sm acc" title="Upload files (or drag & drop anywhere)" onClick=${() => fileInRef.current && fileInRef.current.click()}>${Ic("upload", 13)} Upload</button>
        <button type="button" class="btn sm" title="Upload entire folder from browser" onClick=${() => dirInRef.current && dirInRef.current.click()}>${Ic("folder", 13)} Folder</button>
        <button type="button" class="btn sm" title="Fastest: stream directly from local disk to S3 (12 parallel threads)" onClick=${doLocalUploadDir}>${Ic("zap", 13)} Disk Sync</button>
        <button type="button" class="btn sm" title="New folder (⌘⇧N)" onClick=${doMkdir}>${Ic("folderPlus", 13)}</button>
        <button type="button" class="btn sm" title="New text file" onClick=${doNewFile}>${Ic("filePlus", 13)}</button>
      `}
      <button type="button" class="ibtn sm" title="Refresh (bypass cache)" aria-label="Refresh" onClick=${refreshNow}>${loading ? html`<i class="spin"></i>` : Ic("refresh", 14)}</button>
    </div>

    <div class="fbr-pathbar s3-pbar">
      ${editPath ? html`<form class="fbr-pathform" onSubmit=${submitPath}>
          <input ref=${pathRef} class="mono" value=${pathDraft} placeholder="s3://bucket/prefix/" onInput=${(e) => setPathDraft(e.target.value)} onBlur=${() => setEditPath(false)}/>
          <button type="submit" class="btn sm acc" onMouseDown=${(e) => e.preventDefault()}>Go</button>
        </form>`
      : html`<div class="fbr-crumbs" onClick=${(e) => { if (e.target === e.currentTarget) openPathEdit(); }} title="Click empty space or ⌘⇧G to type s3://bucket/prefix/">
          ${crumbs.map((c, idx) => html`${idx > 0 && html`<span class="fbr-sep">${Ic("right", 11)}</span>`}<button type="button" class=${"fbr-crumb" + (idx === crumbs.length - 1 ? " cur" : "")} onClick=${() => navTo(cid, c.bucket, c.prefix)}>${idx === 0 && Ic("cloud", 12)}<span>${c.label}</span></button>`)}
        </div>
        ${bucket && html`
          <button type="button" class=${"ibtn sm" + (isPinned ? " s3-pin-on" : "")} title=${isPinned ? "Unpin location" : "Pin location to Bookmarks"} onClick=${() => onBookmark({ conn: cid, connName: conn.name, bucket, prefix })}>${Ic("pin", 13)}</button>
          <button type="button" class="ibtn sm" title="Calculate folder size" onClick=${() => doStats(prefix)}>${Ic("gauge", 13)}</button>
          <button type="button" class="ibtn sm" title="Copy s3:// URI" onClick=${() => copyText("s3://" + bucket + "/" + prefix, "URI copied")}>${Ic("copy", 13)}</button>
        `}
        <button type="button" class="ibtn sm" title="Go to path (⌘⇧G)" onClick=${openPathEdit}>${Ic("edit", 13)}</button>`}
    </div>

    ${bucket && (selectedItems.length > 0 || clipboard) && html`<div class="s3-actbar">
      ${selectedItems.length > 0 && html`<span class="tag acc">${selectedItems.length} selected${selectedSize ? " · " + fmtSize(selectedSize) : ""}</span>
        <button class="btn sm" onClick=${() => doDownload(selectedItems)}>${Ic("download", 12)} Download${selectedItems.length > 1 || selectedItems[0].dir ? " .zip" : ""}</button>
        <button class="btn sm" title="Fast parallel download directly to a local folder" onClick=${() => doLocalDownload(selectedItems)}>${Ic("zap", 12)} To Disk</button>
        <button class="btn sm" onClick=${() => doCopyClip(selectedItems, false)}>${Ic("copy", 12)} Copy</button>
        ${!conn.readonly && html`<button class="btn sm" onClick=${() => doCopyClip(selectedItems, true)}>${Ic("scissors", 12)} Cut</button>`}
        ${!conn.readonly && selectedItems.length === 1 && html`<button class="btn sm" onClick=${() => doRename(selectedItems[0])}>${Ic("edit", 12)} Rename</button>`}
        ${selectedItems.length === 1 && !selectedItems[0].dir && html`<button class="btn sm" onClick=${() => doPresign(selectedItems[0])}>${Ic("link", 12)} Presign</button>`}
        ${!conn.readonly && html`<button class="btn sm bad" onClick=${() => doDelete(selectedItems)}>${Ic("trash", 12)} Delete</button>`}
        <button class="ibtn sm" title="Clear selection" onClick=${() => setSel(new Set())}>${Ic("x", 12)}</button>`}
      <span class="grow"></span>
      ${clipboard && !conn.readonly && html`<span class="small mute">${clipboard.move ? "Cut" : "Copied"}: ${clipboard.items.length} item${clipboard.items.length === 1 ? "" : "s"}</span>
        <button class="btn sm acc" onClick=${() => doPaste(prefix)}>${Ic("check", 12)} Paste here</button>
        <button class="ibtn sm" title="Clear clipboard" onClick=${() => fx.current.setClipboard(null)}>${Ic("x", 12)}</button>`}
    </div>`}

    <div class="s3-body">
      <div class="s3-main">
        ${err ? html`<div class="sq-errbox"><div class="sq-test bad">${Ic("alert", 15)} <span>${err}</span><button class="btn sm" style="margin-left:auto" onClick=${refreshNow}>Retry</button></div></div>`
        : loading && !rows.length ? html`<div class="sq-load"><i class="spin"></i> Loading ${bucket ? "s3://" + bucket + "/" + prefix : "buckets"}…</div>`
        : view === "columns" && bucket ? html`<div class="fbr-cols s3-cols" ref=${colWrapRef}>
            ${colPrefixes.map((cp, ci) => {
              const cd = colCache.current.get(cp);
              const isLast = ci === colPrefixes.length - 1;
              const nextChild = !isLast ? colPrefixes[ci + 1] : "";
              const citems = cd ? [...(cd.folders || []), ...(cd.objects || [])] : [];
              return html`<div key=${cp} class="fbr-col" role="listbox">
                ${!cd ? html`<div class="fbr-empty small"><i class="spin"></i></div>`
                : !citems.length ? html`<div class="fbr-empty small mute">Empty</div>`
                : citems.map((it) => {
                    const active = isLast ? sel.has(it.key) : nextChild === it.key;
                    return html`<div key=${it.key} class=${"fbr-crow" + (active ? " on" : "") + (!isLast && active ? " trail" : "")}
                      onClick=${(e) => { if (it.dir) navTo(cid, bucket, it.key); else { selectRow(it, 0, e); setInsp(it); } }}
                      onContextMenu=${(e) => { e.preventDefault(); setCtx({ at: menuAt(e), it }); }}>
                      <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.dir ? "folder" : "file", 14)}</span>
                      <span class="fbr-cn">${it.name}</span>
                      ${it.dir ? html`<span class="fbr-chv">${Ic("right", 12)}</span>` : html`<span class="small mute" style="flex:none;font-size:11px">${fmtSize(it.size)}</span>`}
                    </div>`;
                  })}
              </div>`;
            })}
          </div>`
        : html`<div class="sq-scroll" ref=${scrollRef} onScroll=${(e) => { if (useVirt) setScrollTop(e.currentTarget.scrollTop); }}>
            <table class="sq-t s3-tbl">
              <thead><tr>
                ${bucket && html`<th class="s3-ck"><input type="checkbox" checked=${rows.length > 0 && sel.size === rows.length} onChange=${toggleAll} aria-label="Select all"/></th>`}
                <th onClick=${() => toggleSort("name")}><span>Name</span>${sort.k === "name" && html`<em>${sort.dir > 0 ? "▲" : "▼"}</em>`}</th>
                ${bucket && html`<th class="s3-csz" onClick=${() => toggleSort("size")}><span>Size</span>${sort.k === "size" && html`<em>${sort.dir > 0 ? "▲" : "▼"}</em>`}</th>`}
                <th class="s3-cdt" onClick=${() => toggleSort("mtime")}><span>${bucket ? "Modified" : "Created"}</span>${sort.k === "mtime" && html`<em>${sort.dir > 0 ? "▲" : "▼"}</em>`}</th>
                ${bucket && html`<th class="s3-csc" onClick=${() => toggleSort("sc")}><span>Class</span>${sort.k === "sc" && html`<em>${sort.dir > 0 ? "▲" : "▼"}</em>`}</th>`}
                <th class="s3-ca"></th>
              </tr></thead>
              <tbody>
                ${bucket && prefix && html`<tr class="s3-up" onClick=${goUp}>
                  <td class="s3-ck"></td>
                  <td colspan="5"><span class="s3-ncell">${Ic("up", 13)}<span class="mute">..</span></span></td>
                </tr>`}
                ${topPad > 0 && html`<tr aria-hidden="true"><td colspan="6" style=${`height:${topPad}px;padding:0;border:0`}></td></tr>`}
                ${visibleRows.map((it, vi) => {
                  const idx = startIdx + vi;
                  const on = sel.has(it.key);
                  const isDropTarget = it.dir && dropFolder === it.key;
                  return html`<tr key=${it.key} class=${(on ? "s3-sel" : "") + (cursor === it.key ? " s3-cur" : "") + (isDropTarget ? " s3-fdrop" : "")}
                    onClick=${(e) => selectRow(it, idx, e)}
                    onDblClick=${() => { if (it.isBucket) navTo(cid, it.name, ""); else if (it.dir) navTo(cid, bucket, it.key); else setInsp(it); }}
                    onContextMenu=${(e) => { e.preventDefault(); if (!sel.has(it.key)) selectRow(it, idx); setCtx({ at: menuAt(e), it }); }}
                    onDragOver=${(e) => { if (bucket && it.dir && !([...(e.dataTransfer.types || [])].includes(S3TAB))) { e.preventDefault(); e.stopPropagation(); setDropFolder(it.key); } }}
                    onDragLeave=${() => { if (dropFolder === it.key) setDropFolder(""); }}
                    onDrop=${(e) => { if (bucket && it.dir) onDropPane(e, it.key); }}>
                    ${bucket && html`<td class="s3-ck" onClick=${(e) => toggleCheck(it, idx, e)}><input type="checkbox" checked=${on} onChange=${() => {}} aria-label=${"Select " + it.name}/></td>`}
                    <td class="s3-nm" title=${it.key}><span class="s3-ncell">
                      <span class=${"fbr-ic" + (it.dir ? " dir" : "")}>${Ic(it.isBucket ? "database" : it.dir ? "folder" : "file", 14)}</span>
                      <span class="sq-ell">${q ? hiText(it.name, q) : it.name}</span>
                    </span></td>
                    ${bucket && html`<td class="num s3-csz">${it.dir ? "—" : fmtSize(it.size)}</td>`}
                    <td class="s3-cdt mute">${fmtDate(it.mtime)}</td>
                    ${bucket && html`<td class="s3-csc mute">${it.dir ? "" : (it.storage_class || "STANDARD")}</td>`}
                    <td class="s3-ca" onClick=${(e) => e.stopPropagation()}>
                      ${!it.isBucket && !it.dir && html`<button class="ibtn sm" title="Preview (Space)" onClick=${() => setInsp(it)}>${Ic("eye", 12)}</button>`}
                      ${!it.isBucket && html`<button class="ibtn sm" title="Download" onClick=${() => doDownload([it])}>${Ic("download", 12)}</button>`}
                      <button class="ibtn sm" title="More actions" onClick=${(e) => setCtx({ at: menuAt(e), it })}>${Ic("more", 12)}</button>
                    </td>
                  </tr>`;
                })}
                ${botPad > 0 && html`<tr aria-hidden="true"><td colspan="6" style=${`height:${botPad}px;padding:0;border:0`}></td></tr>`}
              </tbody>
            </table>
            ${!rows.length && !loading && html`<div class="sq-empty big">
              ${Ic(bucket ? "folder" : "cloud", 28)}
              <div>${q ? "No items match '" + q + "'" : bucket ? "This folder is empty" : "No buckets in this connection"}</div>
              ${bucket && !conn.readonly && !q && html`<div class="row" style="gap:8px;margin-top:8px">
                <button class="btn sm acc" onClick=${() => fileInRef.current && fileInRef.current.click()}>${Ic("upload", 13)} Upload files</button>
                <button class="btn sm" onClick=${doLocalUpload}>${Ic("zap", 13)} Upload local file</button>
                <button class="btn sm" onClick=${doMkdir}>${Ic("folderPlus", 13)} New folder</button>
              </div>`}
            </div>`}
            ${data && data.truncated && data.next_token && html`<div class="sq-pg">
              <button class="btn sm acc" disabled=${loading} onClick=${() => fetchHere(false, data.next_token)}>${loading ? html`<i class="spin"></i>` : Ic("down", 12)} Load next 1,000 objects</button>
            </div>`}
          </div>`}
        ${dragOver && bucket && html`<div class="s3-dropov"><div>${Ic("upload", 28)}<b>Drop files or folders to upload</b><small class="mono">s3://${bucket}/${dropFolder || prefix}</small></div></div>`}
      </div>

      ${insp && bucket && conn && html`<${Inspector} key=${cid + ":" + bucket + ":" + insp.key} post=${post} conn=${conn} bucket=${bucket} item=${insp}
        onDownload=${(it) => doDownload([it])} onSaved=${() => { cacheClearBucket(cid, bucket); fetchHere(true); }} close=${() => setInsp(null)}/>`}
    </div>

    <div class="s3-foot small mute">
      <span>${bucket ? `${num((data && data.folders.length) || 0)} folders · ${num((data && data.objects.length) || 0)}${data && data.truncated ? "+" : ""} objects · ${fmtSize(visibleSize)}` : `${num(buckets.length)} buckets`}</span>
      ${q && html`<span>· ${num(rows.length)} filtered</span>`}
      <span class="grow"></span>
      ${data && html`<span>${data.cached ? "cached (0 ms)" : data.ms + " ms"}</span>`}
      ${conn && conn.readonly && html`<span class="tag">read-only</span>`}
    </div>

    ${ctx && html`<${CtxMenu} at=${ctx.at} items=${rowMenu(ctx.it)} close=${() => setCtx(null)}/>`}
  </div>`;
}

// ---------- Main Workspace (exact Data Studio .nbj-ws2.sqw + panes.js multi-tab split panes)
function Workspace({ conns, api, post, go, init }) {
  const [panel, setPanelS] = useState(() => LS.get("panel", "buckets"));
  const [pw, setPw] = useState(() => LS.get("pw", 260));
  const [tabs, setTabs] = useState(() => {
    const saved = LS.get("tabs", null);
    const defConn = conns[0] ? conns[0].id : "";
    if (Array.isArray(saved) && saved.length) {
      return saved.map((x) => ({
        id: x.id || uid(),
        name: x.name || "S3",
        conn: conns.some((c) => c.id === x.conn) ? x.conn : defConn,
        bucket: x.bucket || "",
        prefix: x.prefix || "",
        hist: { list: [{ conn: conns.some((c) => c.id === x.conn) ? x.conn : defConn, bucket: x.bucket || "", prefix: x.prefix || "" }], at: 0 },
        bump: 0,
      }));
    }
    const c0 = conns[0];
    return [{ id: uid(), name: c0 ? c0.name : "S3", conn: defConn, bucket: "", prefix: (c0 && c0.prefix) || "", hist: { list: [{ conn: defConn, bucket: "", prefix: "" }], at: 0 }, bump: 0 }];
  });
  const [layS, setLayS] = useState(() => LS.get("lay", null) || { panes: [{ tabs: [], cur: "" }] });
  const lay = useMemo(() => fixLay(layS, tabs), [layS, tabs]), tabsRef = useRef(tabs); tabsRef.current = tabs;
  const L = (fn) => setLayS((l) => { const b = fixLay(l, tabsRef.current); return normLay(fn(b) || b); });
  const [clipboard, setClipboard] = useState(null);
  const [bookmarks, setBookmarks] = useState(() => LS.get("bookmarks", []));
  const [recent, setRecent] = useState(() => LS.get("recent", []));
  const [finderOpen, setFinderOpen] = useState(false);
  const [uploads, setUploads] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [localPicker, setLocalPicker] = useState(null); // { opts, onPick }
  const [bucketBump, setBucketBump] = useState(0);

  const rootRef = useRef(), mainRef = useRef(), uploadCtrls = useRef({}), jobTimer = useRef(null);
  const setPanel = (p) => { setPanelS(p); LS.set("panel", p); };

  useEffect(() => {
    LS.set("tabs", tabs.map(({ id, name, conn, bucket, prefix }) => ({ id, name, conn, bucket, prefix })));
  }, [tabs]);
  const layKey = JSON.stringify(lay);
  useEffect(() => { LS.set("lay", lay); }, [layKey]);

  const activePane = lay.panes[lay.act] || lay.panes[0];
  const tab = tabs.find((x) => x.id === (activePane && activePane.cur)) || tabs[0];
  const conn = conns.find((c) => c.id === (tab && tab.conn)) || conns[0];

  // Open requested connection from Connections tab "Open in Browser"
  useEffect(() => {
    if (!init || !conns.some((c) => c.id === init)) return;
    const c = conns.find((x) => x.id === init);
    setTabs((ts) => ts.map((x) => (x.id === tab.id ? { ...x, conn: init, bucket: "", prefix: "", name: c ? c.name : "S3" } : x)));
  }, [init]);

  const patchT = (id, u) => setTabs((ts) => ts.map((x) => (x.id === id ? { ...x, ...u } : x)));
  const show = (id, paneIdx) => L((l) => openLay(l, id, paneIdx));
  const addTab = (cid, bucket = "", prefix = "", paneIdx) => {
    const c = conns.find((x) => x.id === (cid || (tab && tab.conn))) || conns[0];
    const id = uid();
    const loc = { conn: c ? c.id : "", bucket, prefix };
    const nm = bucket ? (prefix ? prefix.replace(/\/$/, "").split("/").pop() : bucket) : (c ? c.name : "S3");
    const nt = { id, name: nm, ...loc, hist: { list: [loc], at: 0 }, bump: 0 };
    tabsRef.current = [...tabsRef.current, nt];
    setTabs((ts) => [...ts, nt]);
    L((l) => openLay(l, id, paneIdx));
  };
  const closeTab = (id) => {
    if (tabs.length < 2) return;
    L((l) => ({ ...l, panes: l.panes.map((p) => { const i = p.tabs.indexOf(id); if (i < 0) return p; const rest = p.tabs.filter((x) => x !== id); return { tabs: rest, cur: p.cur === id ? rest[Math.max(0, i - 1)] || "" : p.cur }; }) }));
    setTabs((ts) => ts.filter((x) => x.id !== id));
  };

  // Drag panel width resize (same as Data Studio)
  const dragPanel = (e) => {
    const w0 = pw; let w = w0;
    drag(e, "x", (dx) => setPw((w = Math.max(190, Math.min(Math.min(540, innerWidth * 0.5), w0 + dx)))), () => LS.set("pw", Math.round(w)));
  };

  // Concurrent browser upload queue (6 parallel streams!)
  const enqueueUploads = (cid, bucket, prefix, entries, onAllDone) => {
    const items = entries.map((e) => {
      const rel = String(e.rel || e.file.name).replace(/^\/+/, "");
      const key = (prefix ? (prefix.endsWith("/") ? prefix : prefix + "/") : "") + rel;
      return { id: uid(), file: e.file, name: e.file.name, key, total: e.file.size || 0, loaded: 0, state: "running", bps: 0, error: "", started: Date.now() };
    });
    setUploads((u) => [...items, ...u].slice(0, 60));
    if (items.length > 2 || items.some((x) => x.total > 5 * 1024 * 1024)) setPanel("transfers");

    let next = 0, done = 0;
    const runNext = async () => {
      while (next < items.length) {
        const it = items[next++];
        const ac = new AbortController();
        uploadCtrls.current[it.id] = ac;
        try {
          await uploadRawFile({
            cid, bucket, key: it.key, file: it.file, signal: ac.signal,
            onProgress: (loaded, total) => {
              const dt = Math.max(0.05, (Date.now() - it.started) / 1000);
              setUploads((u) => u.map((x) => (x.id === it.id ? { ...x, loaded, total, bps: Math.round(loaded / dt) } : x)));
            },
          });
          setUploads((u) => u.map((x) => (x.id === it.id ? { ...x, loaded: x.total, state: "done" } : x)));
        } catch (err) {
          setUploads((u) => u.map((x) => (x.id === it.id ? { ...x, state: "error", error: err.message } : x)));
        } finally {
          delete uploadCtrls.current[it.id];
          done++;
          if (done === items.length) {
            toast("Uploaded " + items.length + " file" + (items.length === 1 ? "" : "s"));
            if (onAllDone) onAllDone();
          }
        }
      }
    };
    const concurrency = Math.min(6, items.length);
    for (let i = 0; i < concurrency; i++) runNext();
  };

  const cancelUpload = (id) => { const ac = uploadCtrls.current[id]; if (ac) ac.abort(); };

  // Poll server-side parallel transfer jobs
  const pollJobs = useCallback((openPanel = false) => {
    if (openPanel) setPanel("transfers");
    clearTimeout(jobTimer.current);
    api("s3/jobs").then((r) => {
      const list = r.jobs || [];
      setJobs(list);
      if (list.some((j) => j.state === "running")) {
        jobTimer.current = setTimeout(() => pollJobs(false), 600);
      } else {
        // Refresh active tabs once background copy/upload completes
        setTabs((ts) => ts.map((x) => ({ ...x, bump: (x.bump || 0) + 1 })));
      }
    }).catch(() => {});
  }, [api]);

  useEffect(() => { pollJobs(false); return () => clearTimeout(jobTimer.current); }, []);

  const toggleBookmark = (b) => {
    setBookmarks((prev) => {
      const exists = prev.some((x) => x.conn === b.conn && x.bucket === b.bucket && x.prefix === b.prefix);
      const next = exists ? prev.filter((x) => !(x.conn === b.conn && x.bucket === b.bucket && x.prefix === b.prefix)) : [b, ...prev].slice(0, 30);
      LS.set("bookmarks", next);
      toast(exists ? "Unpinned" : "Pinned to Bookmarks");
      return next;
    });
  };

  const addRecent = (loc) => {
    if (!loc.bucket) return;
    setRecent((prev) => {
      const next = [loc, ...prev.filter((x) => !(x.conn === loc.conn && x.bucket === loc.bucket && x.prefix === loc.prefix))].slice(0, 12);
      LS.set("recent", next);
      return next;
    });
  };

  const showStats = guard(async (cid, bucket, prefix) => {
    toast("Calculating size…");
    const r = await post("s3/stats", { id: cid, bucket, prefix });
    toast("s3://" + bucket + "/" + prefix + " · " + num(r.objects) + " objects · " + fmtSize(r.bytes) + " (" + r.ms + " ms)");
  });

  const jumpToFinderHit = (it, openPreview = false) => {
    if (!it) return;
    const pref = it.dir ? (it.key.endsWith("/") ? it.key : it.key + "/") : parentPrefix(it.key);
    patchT(tab.id, {
      conn: it.conn_id || tab.conn,
      bucket: it.bucket,
      prefix: pref,
      name: pref ? pref.replace(/\/$/, "").split("/").pop() : it.bucket,
      openKey: openPreview && !it.dir ? it.key : "",
    });
    addRecent({ conn: it.conn_id || tab.conn, bucket: it.bucket, prefix: pref });
  };

  // Global Cmd/Ctrl+P inside S3 Browser opens Fast Finder from anywhere
  useEffect(() => {
    const h = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setFinderOpen((v) => !v);
      }
    };
    addEventListener("keydown", h);
    return () => removeEventListener("keydown", h);
  }, []);

  const fx = useRef(null);
  fx.current = { patchT, addTab, setClipboard, enqueueUploads, pollJobs, addRecent, showStats };

  // Tab drag-to-reorder & drag-to-split (identical to Data Studio!)
  const [dnd, setDnd] = useState(""), [tdrop, setTdrop] = useState(null), [zone, setZone] = useState(null), [tctx, setTctx] = useState(null);
  const endDnd = () => { setDnd(""); setTdrop(null); setZone(null); };
  const dragOk = (e) => [...(e.dataTransfer.types || [])].includes(S3TAB);
  const barOver = (i) => (e) => { if (!dragOk(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; const idx = barIndex(e, e.currentTarget); if (!tdrop || tdrop.pane !== i || tdrop.idx !== idx) setTdrop({ pane: i, idx }); };
  const barDrop = (i) => (e) => { const id = e.dataTransfer.getData(S3TAB); if (!id) return; e.preventDefault(); const idx = tdrop && tdrop.pane === i ? tdrop.idx : null; L((l) => moveLay(l, id, i, idx)); endDnd(); };
  const zoneOver = (i) => (e) => { if (!dragOk(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; const side = zoneSide(e, e.currentTarget, lay); if (!zone || zone.pane !== i || zone.side !== side) setZone({ pane: i, side }); };
  const zoneDrop = (i) => (e) => { const id = e.dataTransfer.getData(S3TAB); if (!id) return; e.preventDefault(); const side = zone && zone.pane === i ? zone.side : "center"; L((l) => (side === "center" ? moveLay(l, id, i) : splitLay(l, id, i, side) || moveLay(l, id, i))); endDnd(); };

  const tabItems = (id) => {
    const i = lay.panes.findIndex((p) => p.tabs.includes(id)), pn = lay.panes[i], t0 = tabs.find((x) => x.id === id);
    if (!pn || !t0) return [];
    const solo = pn.tabs.length < 2, n = lay.panes.length;
    return [
      ["Split right", "splitr", "", solo || !canSplit(lay, "right"), () => L((l) => splitLay(l, id, i, "right"))],
      ["Split down", "splitd", "", solo || !canSplit(lay, "bottom"), () => L((l) => splitLay(l, id, i, "bottom"))],
      n > 1 && ["Move to next pane", "right", "", false, () => L((l) => moveLay(l, id, (i + 1) % n))],
      n > 1 && ["Join all panes", "layers", "", false, () => L(joinLay)],
      "-",
      ["Duplicate tab", "copy", "", false, () => addTab(t0.conn, t0.bucket, t0.prefix, i)],
      ["Close other tabs", "x", "", solo, () => pn.tabs.filter((x) => x !== id).forEach(closeTab)],
      ["Close tab", "x", "", tabs.length < 2, () => closeTab(id)],
    ];
  };

  const tabEl = (id, i, ti) => {
    const t0 = tabs.find((x) => x.id === id); if (!t0) return null;
    const on = lay.panes[i].cur === id, pn = lay.panes[i];
    const c0 = conns.find((x) => x.id === t0.conn);
    return html`<div key=${id} role="tab" aria-selected=${on} draggable="true"
      title=${(c0 ? c0.name + " · " : "") + (t0.bucket ? "s3://" + t0.bucket + "/" + t0.prefix : "Buckets") + " · drag to split"}
      class=${"sq-tab" + (on ? " on" : "") + (tdrop && tdrop.pane === i && tdrop.idx === ti ? " dropb" : tdrop && tdrop.pane === i && ti === pn.tabs.length - 1 && tdrop.idx > ti ? " dropa" : "") + (dnd === id ? " dragged" : "")}
      onDragStart=${(e) => { e.dataTransfer.setData(S3TAB, id); e.dataTransfer.effectAllowed = "move"; setTimeout(() => setDnd(id), 0); }}
      onDragEnd=${endDnd}
      onClick=${() => show(id, i)}
      onAuxClick=${(e) => { if (e.button === 1) { e.preventDefault(); closeTab(id); } }}
      onContextMenu=${(e) => { e.preventDefault(); setTctx({ at: menuAt(e), id }); }}>
      ${c0 ? html`<${ProvBadge} k=${c0.provider} size=${14}/>` : Ic("cloud", 12)}
      <span class="sq-ell">${t0.name}</span>
      ${tabs.length > 1 && html`<button class="ibtn sm" aria-label="Close tab" onClick=${(e) => { e.stopPropagation(); closeTab(id); }}>${Ic("x", 11)}</button>`}
    </div>`;
  };

  if (!conns.length) {
    return html`<div class="sq-pane setup"><div class="sq-hero">${Ic("cloud", 36)}<h3>No S3 connection yet</h3>
      <p class="mute">Connect AWS S3, MinIO, Cloudflare R2, DigitalOcean Spaces, Backblaze B2, Wasabi, GCS, Ceph, or LocalStack. Zero drivers required.</p>
      <button class="btn acc" onClick=${() => go("connections")}>${Ic("plus", 14)} New S3 connection</button></div></div>`;
  }

  const activeTransfers = uploads.filter((u) => u.state === "running").length + jobs.filter((j) => j.state === "running").length;
  const rail = (id, icon, title, badge) => html`<button class=${"nbj-rb" + (panel === id ? " on" : "")} title=${title} aria-label=${title} aria-pressed=${panel === id} onClick=${() => setPanel(panel === id ? "" : id)} style="position:relative">${Ic(icon, 20)}${badge > 0 && html`<span class="s3-badge">${badge}</span>`}</button>`;
  const closePanel = html`<span class="grow"></span><button class="ibtn sm" title="Close panel" aria-label="Close panel" onClick=${() => setPanel("")}>${Ic("x", 14)}</button>`;
  const g = layGrid(lay), NP = lay.panes.length;

  return html`<div ref=${rootRef} class=${"nbj-ws2 sqw" + (panel ? "" : " nopanel")} style=${"--sq-pw:" + pw + "px"}>
    ${panel && html`<div class="sq-vgrip" style=${"left:" + (77 + pw) + "px"} role="separator" aria-orientation="vertical" title="Drag to resize panel (double-click to reset)" onPointerDown=${dragPanel} onDblClick=${() => { setPw(260); LS.set("pw", 260); }}></div>`}
    <div class="nbj-rail">
      ${rail("buckets", "database", "Buckets & folders")}
      ${rail("finder", "search", "Fast Finder (⌘P)")}
      ${rail("transfers", "upload", "Transfers & sync jobs", activeTransfers)}
      ${rail("bookmarks", "pin", "Pinned & recent")}
      <span class="nbj-rsep"></span>
      ${rail("set", "sliders", "Connections")}
    </div>

    ${panel === "buckets" && html`<aside class="nbj-panel" aria-label="Buckets">
      <${BucketTree} conns=${conns} conn=${conn} bucket=${tab.bucket} prefix=${tab.prefix} post=${post} head=${closePanel} bump=${bucketBump}
        onSelect=${(c, b, p) => patchT(tab.id, { conn: c, bucket: b, prefix: p, name: b ? (p ? p.replace(/\/$/, "").split("/").pop() : b) : ((conns.find((x) => x.id === c) || {}).name || "S3") })}
        onNewTab=${(c, b, p) => addTab(c, b, p)}
        onStats=${showStats}
        onRefresh=${() => setBucketBump((x) => x + 1)}/>
    </aside>`}

    ${panel === "finder" && html`<aside class="nbj-panel" aria-label="Fast Finder">
      <div class="nbj-ph"><b>Fast Finder</b><button class="ibtn sm" title="Open wide modal (⌘P)" onClick=${() => setFinderOpen(true)}>${Ic("expand", 13)}</button>${closePanel}</div>
      <${FastFinder} post=${post} conns=${conns} connId=${tab.conn} bucket=${tab.bucket} prefix=${tab.prefix} inline=${true} onJump=${jumpToFinderHit} onPreview=${(it) => jumpToFinderHit(it, true)}/>
    </aside>`}

    ${panel === "transfers" && html`<aside class="nbj-panel" aria-label="Transfers">
      <${TransfersPanel} uploads=${uploads} jobs=${jobs} head=${closePanel}
        onCancelUpload=${cancelUpload}
        onCancelJob=${(id) => post("s3/job/cancel", { id }).then(() => pollJobs(false))}
        onClearUploads=${() => setUploads((u) => u.filter((x) => x.state === "running"))}/>
    </aside>`}

    ${panel === "bookmarks" && html`<aside class="nbj-panel" aria-label="Bookmarks & Recent">
      <div class="nbj-ph"><b>Bookmarks</b>${closePanel}</div>
      <div class="nbj-list">
        <h6 class="nbj-sec">Pinned <span>${bookmarks.length}</span></h6>
        ${!bookmarks.length && html`<p class="mute small" style="padding:6px 8px">Click the pin icon in the path bar to save a bucket or folder.</p>`}
        ${bookmarks.map((b) => html`<div key=${b.conn + ":" + b.bucket + ":" + b.prefix} class="nbj-srow sqf">
          <button class="sqf-o" onClick=${() => patchT(tab.id, { conn: b.conn, bucket: b.bucket, prefix: b.prefix, name: b.prefix ? b.prefix.replace(/\/$/, "").split("/").pop() : b.bucket })}>
            <span class="nbj-fn"><span class="sq-ell">${b.bucket}/${b.prefix}</span><small>${b.connName || ""}</small></span>
          </button>
          <button class="ibtn sm" title="Remove pin" onClick=${() => toggleBookmark(b)}>${Ic("x", 12)}</button>
        </div>`)}
        ${recent.length > 0 && html`<h6 class="nbj-sec">Recent <span>${recent.length}</span></h6>
          ${recent.map((r) => html`<button key=${r.conn + ":" + r.bucket + ":" + r.prefix} class="nbj-srow" onClick=${() => patchT(tab.id, { conn: r.conn, bucket: r.bucket, prefix: r.prefix, name: r.prefix ? r.prefix.replace(/\/$/, "").split("/").pop() : r.bucket })}>
            ${Ic("clock", 13)}<span class="nbj-fn"><span class="sq-ell">${r.bucket}/${r.prefix}</span><small>${(conns.find((c) => c.id === r.conn) || {}).name || ""}</small></span>
          </button>`)}`}
      </div>
    </aside>`}

    ${panel === "set" && html`<aside class="nbj-panel" aria-label="Connections">
      <div class="nbj-ph"><b>Connections</b>${closePanel}</div>
      <div class="nbj-list nbj-setbody">
        <h6 class="nbj-sec">Switch active tab <span>${conns.length}</span></h6>
        ${conns.map((c) => html`<button key=${c.id} class=${"nbj-srow" + (c.id === tab.conn ? " on" : "")} onClick=${() => patchT(tab.id, { conn: c.id, bucket: "", prefix: "", name: c.name })}>
          <${ProvBadge} k=${c.provider} size=${18}/>
          <span class="nbj-fn"><span class="sq-ell">${c.name}</span><small>${(PROV_META[c.provider] || PROV_META.ceph).label}${c.readonly ? " · read-only" : ""}</small></span>
          ${c.id === tab.conn ? Ic("check", 14) : ""}
        </button>`)}
        <button class="btn sm nbj-manage" onClick=${() => go("connections")}>${Ic("plus", 12)} Manage connections</button>
      </div>
    </aside>`}

    <div class="sq-stage">
      <section ref=${mainRef} class=${"nbj-main nbj-panes sq-panes sq-" + lay.dir + (NP > 1 ? " multi" : "") + (dnd ? " dnd" : "")} style=${g.style}>
        <div class="nbj-pchrome">
          ${lay.panes.map((pn, i) => html`<div key=${"b" + i} class=${"sq-tabs nbj-tbar" + (NP > 1 && i === lay.act ? " act" : "") + (tdrop && tdrop.pane === i && tdrop.idx >= pn.tabs.length ? " dropend" : "")} style=${g.area(i, 1)} role="tablist"
            onDragOver=${barOver(i)} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTdrop(null); }} onDrop=${barDrop(i)}>
            ${pn.tabs.map((id, ti) => tabEl(id, i, ti))}
            <button class="ibtn" title="New browser tab" aria-label="New browser tab" onClick=${() => addTab(tab.conn, "", "", i)}>${Ic("plus", 14)}</button>
          </div>`)}
          ${lay.panes.slice(1).map((_, k) => html`<div key=${"g" + k} class=${"nbj-pgrip " + lay.dir} style=${g.gripArea(k)} role="separator" aria-orientation=${g.row ? "vertical" : "horizontal"} title="Drag to resize (double-click: equal)" onPointerDown=${(e) => gripDrag(e, mainRef.current, lay, k, (sizes) => L((l) => ({ ...l, sizes })))} onDblClick=${() => L((l) => ({ ...l, sizes: l.sizes.map(() => 1) }))}></div>`)}
          ${dnd && lay.panes.map((pn, i) => html`<div key=${"z" + i} class="nbj-dz" style=${g.area(i, 2)} onDragOver=${zoneOver(i)} onDragLeave=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setZone(null); }} onDrop=${zoneDrop(i)}>${zone && zone.pane === i && html`<i class=${"nbj-dzh " + zone.side}></i>`}</div>`)}
        </div>
        <div class="nbj-pbody">
          ${lay.panes.map((pn, i) => {
            const t0 = tabs.find((x) => x.id === pn.cur) || tabs.find((x) => pn.tabs.includes(x.id));
            if (!t0) return null;
            return html`<div key=${"p" + i} class="nbj-tab sq-qpane" style=${g.area(i, 2)} onPointerDownCapture=${() => { if (lay.act !== i) L((l) => ({ ...l, act: i })); }} onFocusIn=${() => { if (lay.act !== i) L((l) => ({ ...l, act: i })); }}>
              <${BrowserPane} key=${t0.id} t=${t0} conns=${conns} post=${post} fx=${fx} clipboard=${clipboard} bookmarks=${bookmarks} onBookmark=${toggleBookmark} onOpenFinder=${() => setFinderOpen(true)} onPickLocal=${(opts, onPick) => setLocalPicker({ opts, onPick })}/>
            </div>`;
          })}
        </div>
      </section>
    </div>

    ${finderOpen && html`<${FastFinder} post=${post} conns=${conns} connId=${tab.conn} bucket=${tab.bucket} prefix=${tab.prefix} onJump=${jumpToFinderHit} onPreview=${(it) => jumpToFinderHit(it, true)} close=${() => setFinderOpen(false)}/>`}
    ${localPicker && html`<${FileBrowser} api=${api} post=${post} ...${localPicker.opts} onPick=${(p) => { const cb = localPicker.onPick; setLocalPicker(null); cb(p); }} close=${() => setLocalPicker(null)}/>`}
    ${tctx && html`<${CtxMenu} at=${tctx.at} items=${tabItems(tctx.id)} close=${() => setTctx(null)}/>`}
  </div>`;
}

// ---------- Top-level S3 Browser Page (exact Data Studio .sqs > .sq-head shell)
export function S3StudioPage({ api, post, arg }) {
  const [view, setView] = useState(() => (arg && ["browser", "connections"].includes(arg.split("/")[0]) ? arg.split("/")[0] : LS.get("view", "browser")));
  const [d, setD] = useState({ connections: [], providers: [] }), [loaded, setLoaded] = useState(false), [edit, setEdit] = useState(null), [err, setErr] = useState(""), [init, setInit] = useState("");
  const reload = useCallback(() => api("s3/connections").then((x) => { setD(x); setLoaded(true); setErr(""); }).catch((e) => { setErr(e.message); setLoaded(true); }), [api]);
  useEffect(() => { reload(); }, [reload]);
  const go = (v) => { setView(v); LS.set("view", v); };
  const items = [{ id: "browser", label: "Browser", icon: "folder" }, { id: "connections", label: "Connections", icon: "cloud" }];
  return html`<div class="sqs">
    <div class="sq-head"><span class="sq-logo">${Ic("cloud", 18)}</span><h1>S3 Browser</h1><span class="grow"></span>
      <${Seg} value=${view} onChange=${go} items=${items}/></div>
    ${err && html`<div class="sq-test bad" style="margin:12px 20px">${Ic("alert", 15)} ${err}</div>`}
    ${!loaded ? html`<div class="sq-pane"><p class="mute">Loading…</p></div>`
    : view === "browser" ? html`<${Workspace} conns=${d.connections} api=${api} post=${post} go=${(v) => { go(v); if (v === "connections") setEdit({}); }} init=${init}/>`
    : html`<${S3Connections} conns=${d.connections} providers=${d.providers} post=${post} reload=${reload} edit=${edit} setEdit=${setEdit} openBrowser=${(id) => { setInit(id); go("browser"); }}/>`}
  </div>`;
}
