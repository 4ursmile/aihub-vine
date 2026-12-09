// Markdown answer with rich blocks rendered in place: shell sessions, code, tables, charts (```chart) and forms (```form).
import { html, render, useState, useEffect, useRef, useMemo, useErrorBoundary } from "./vendor/preact-htm.js";
import { looseJson, normAsk, normForm } from "./askspec.js";
import { marked } from "./vendor/marked.js";
import DOMPurify from "./vendor/purify.js";
import { Ic } from "./icons.js";
import { toast, escPush } from "./ui.js";
import { Diagram, DIAGRAMS } from "./diagram.js";
import { loadHl } from "./code.js";

marked.setOptions({ gfm: true, breaks: false });
// highlight.js (~100 KB) loads on the first code block; blocks drawn before it arrives are highlighted when it does
const withHl = (fn) => loadHl().then((h) => h && fn(h));
const SHELL = new Set(["sh", "bash", "zsh", "shell", "console", "terminal", "fish", "powershell", "ps1", "cmd"]);
const PALETTE = ["#d97757", "#6a9bcc", "#788c5d", "#c4a05a", "#9b87b8", "#5f8f8a", "#b0645a"];

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const iconEl = (name) => { const t = document.createElement("template"); render(Ic(name, 14), t.content); return t.content.firstChild; };
function btn(icon, label, fn) {
  const b = el("button", "bk-btn"); b.type = "button"; b.append(iconEl(icon), el("span", "", label));
  b.onclick = () => fn(b); return b;
}
function copyBtn(get) {
  return btn("copy", "Copy", (b) => navigator.clipboard.writeText(get()).then(() => {
    const s = b.querySelector("span"), ic = b.querySelector("svg");
    if (s) s.textContent = "Copied";
    if (ic) ic.replaceWith(iconEl("check"));
    b.classList.add("copied");
    clearTimeout(b._ct);
    b._ct = setTimeout(() => {
      const s2 = b.querySelector("span"), ic2 = b.querySelector("svg");
      if (s2) s2.textContent = "Copy";
      if (ic2) ic2.replaceWith(iconEl("copy"));
      b.classList.remove("copied");
    }, 1400);
  }));
}
function head(icon, label, ...actions) {
  const h = el("div", "bk-head"); const l = el("span", "bk-title"); l.append(iconEl(icon), el("span", "", label));
  const a = el("span", "bk-acts"); a.append(...actions); h.append(l, a); return h;
}

// ---------- zoom (the block fills the window; Esc, the backdrop or Close puts it back) and share (the block as a page, to a Space)
let shareBlock = null;
export const setBlockSharer = (fn) => { shareBlock = fn; };
const nudge = () => requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));      // echarts / leaflet re-measure
function zoom(box) {
  if (box.closest(".bk-zoom")) { box.closest(".bk-zoom")._close(); return; }
  const ph = document.createComment("zoomed"), ov = el("div", "bk-zoom"); box.replaceWith(ph); ov.append(box); document.body.append(ov);
  const off = escPush(() => close());
  const close = () => { off(); if (ph.parentNode) ph.replaceWith(box); else box.remove(); ov.remove(); nudge(); };
  ov._close = close; ov.onclick = (e) => { if (e.target === ov) close(); }; nudge();
}
const PAGE_CSS = ":root{--surface:#fff;--line:#e4e2dc;--mute:#6b6a65}body{margin:0;padding:24px;font:14px system-ui,sans-serif;background:#fff;color:#1f1e1c}svg,img{max-width:100%;height:auto}.ct{font:11px system-ui;fill:#6b6a65}.cg{stroke:#e4e2dc}";
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
export const pageOf = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body><h1 style="font-size:20px">${esc(title)}</h1>${body}</body></html>`;
// what a drawn block looks like now, as a page: its SVG, or its canvas as an image (null when neither, e.g. a map)
function snapshot(node, title) {
  const svg = node.querySelector("svg"), cv = node.querySelector("canvas");
  if (svg && svg.getBoundingClientRect().width > 40) return pageOf(title, svg.outerHTML);
  if (cv) try { return pageOf(title, `<img alt="${esc(title)}" src="${cv.toDataURL("image/png")}">`); } catch (e) { /* tainted */ }
  return null;
}
const fname = (t) => (String(t || "block").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "block");
function zoomBtn(box) { return btn("expand", "Zoom", () => zoom(box)); }
function shareBtn(get) {          // get() -> {content, filename} or null
  return shareBlock && btn("upload", "Share", () => { const v = get(); if (v && v.content) shareBlock(v.content, v.filename); else toast("Nothing to share yet"); });
}
// a Preact-drawn block (chart, diagram) gets a small bar of its own: the component owns its inner node
function richBar(d, title, canShare) {
  const bar = el("div", "bk-float"); bar.append(zoomBtn(d));
  const s = canShare && shareBtn(() => { const c = snapshot(d, title); return c && { content: c, filename: fname(title) + ".html" }; });
  if (s) bar.append(s);
  d.append(bar);
}

function shellBlock(code) {
  const box = el("div", "bk term");
  const body = el("pre", "term-body"); const lines = code.replace(/\n$/, "").split("\n");
  lines.forEach((ln) => { const row = el("div", "tl"); const m = ln.match(/^(\s*)([$#>%])\s(.*)$/);
    if (m) { row.append(el("span", "tp", m[2]), el("span", "tc", m[3])); } else { row.className = "tl out"; row.textContent = ln || " "; } body.append(row); });
  box.append(head("terminal", "Shell", copyBtn(() => lines.map((l) => l.replace(/^\s*[$#>%]\s/, "")).filter((l, i) => /^\s*[$#>%]\s/.test(lines[i])).join("\n") || code)), body);
  return box;
}
const SQL_LANGS = new Set(["sql", "pgsql", "postgresql", "mysql", "sqlite", "tsql", "plsql", "mssql"]);
// Hand the SQL to Data Studio: it opens a new tab (a `-- conn: name` first line picks the connection). The page may already be open: tell it too.
function openInStudio(sql) {
  try { localStorage.setItem("sqls_inbox", JSON.stringify({ sql, at: Date.now() })); } catch (e) { /* private mode */ }
  if (location.hash.startsWith("#/sql")) dispatchEvent(new Event("sqlstudio:inbox")); else location.hash = "#/sql/studio";
}
function codeBlock(pre, code, lang, onRender) {          // replaces PRE by the framed block (PRE moves inside it)
  const box = el("div", "bk cb"); const acts = [];
  if (onRender && ["html", "svg", "openui"].includes(lang)) acts.push(btn("play", "Render", () => onRender({ lang, code: code.textContent })));
  acts.push(copyBtn(() => code.textContent));
  if (SQL_LANGS.has(lang)) acts.push(btn("database", "Open in Data Studio", () => openInStudio(code.textContent)));
  if (lang === "html" || lang === "svg") { const s = shareBtn(() => ({ content: lang === "svg" ? pageOf("Graphic", code.textContent) : code.textContent, filename: (lang === "svg" ? "graphic" : "page") + ".html" })); if (s) acts.push(s); }
  acts.push(zoomBtn(box));
  if (lang) withHl((h) => { if (h.getLanguage(lang)) try { h.highlightElement(code); } catch (e) { /* plain */ } });
  if (code.textContent.length > 1200) box.classList.add("long");                    // a report or page: keep the chat short, scroll inside
  pre.replaceWith(box); box.append(head("code", lang || "code", ...acts), pre);
}
function tableBlock(t) {
  const box = el("div", "bk tb"); const rows = () => [...t.querySelectorAll("tr")].map((r) => [...r.children].map((c) => c.textContent));
  const csv = () => rows().map((r) => r.map((c) => '"' + c.replace(/"/g, '""') + '"').join(",")).join("\n");
  const n = t.querySelectorAll("tbody tr").length;
  const scroll = el("div", "tb-scroll"); t.replaceWith(box); scroll.append(t);
  box.append(head("table", n + (n === 1 ? " row" : " rows"), ...[copyBtn(csv), shareBtn(() => ({ content: csv(), filename: "table.csv" })), zoomBtn(box)].filter(Boolean)), scroll);
  t.querySelectorAll("th").forEach((th, i) => { th.classList.add("sortable"); let dir = 1; th.onclick = () => {
    const body = t.tBodies[0]; const arr = [...body.rows]; const val = (r) => r.cells[i].textContent.trim();
    arr.sort((a, b) => { const x = parseFloat(val(a).replace(/[^0-9.-]/g, "")), y = parseFloat(val(b).replace(/[^0-9.-]/g, "")); return (isNaN(x) || isNaN(y) ? val(a).localeCompare(val(b)) : x - y) * dir; });
    dir = -dir; arr.forEach((r) => body.append(r)); t.querySelectorAll("th").forEach((h) => h.removeAttribute("data-sort")); th.setAttribute("data-sort", dir === -1 ? "asc" : "desc"); }; });
}

// Raw HTML in an answer may never restyle or re-head the chat: <style>/<link>/<meta> are dropped, not just scripts.
const SAFE = { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "link", "meta", "title", "base", "head", "noscript"] };
const mdHtml = (t) => DOMPurify.sanitize(marked.parse(t || ""), SAFE);
const fastMdCache = new Map();
const COMPLEX_MD = /(?:^|\n)\s*(?:```|~~~|\|[^\n]*\|)/;
// Fast, synchronous, cached renderer for plain notebook markdown cells (headings, prose, lists, links, inline code):
// avoids Md's rAF mount delay and height jump during scrolling; fenced blocks and tables fall back to full Md.
export function FastMd({ text }) {
  if (!text) return null;
  if (text.length <= 20000 && !COMPLEX_MD.test(text)) {
    let h = fastMdCache.get(text);
    if (h === undefined) {
      h = mdHtml(text).replace(/<a\s/gi, '<a target="_blank" rel="noopener noreferrer" ');
      fastMdCache.set(text, h);
      if (fastMdCache.size > 500) fastMdCache.delete(fastMdCache.keys().next().value);
    }
    return html`<div class="md" dangerouslySetInnerHTML=${{ __html: h }}></div>`;
  }
  return html`<${Md} text=${text}/>`;
}
// A model sometimes writes tool-call markup as text (<invoke name=..>, <parameter>, <function_calls>). Markdown reads a lone tag line as an
// HTML block that swallows the code fence under it, so those tag lines are removed outside fences.
const FAKE_CALL = /^\s*<\/?(?:antml:)?(?:invoke|parameter|function_calls|function_results|tool_use|tool_call)\b[^>]*>\s*$/i;
const noFakeCalls = (t) => {
  if (!t || !/<\/?(?:antml:)?(?:invoke|parameter|function_calls|function_results|tool_use|tool_call)\b/i.test(t)) return t || "";
  let fence = false;
  return t.split("\n").filter((ln) => { if (/^\s*(```|~~~)/.test(ln)) fence = !fence; return fence || !FAKE_CALL.test(ln); }).join("\n");
};
const unclosed = (t) => ((t || "").match(/^\s*```/gm) || []).length % 2 === 1;

export function Md({ text, live, onRender, onSend }) {
  // Incremental: the answer is split into top-level blocks; a block whose source did not change keeps its DOM node, so tables,
  // charts and cards that are already written never flash while the rest streams. Only the block being written is rebuilt.
  const ref = useRef(), pend = useRef(text), raf = useRef(0), blocks = useRef([]), prevLive = useRef(live), lexc = useRef(null), tm = useRef(0), lastP = useRef(0), latest = useRef(null);
  const build = (tok, links, isLast, t) => {
    const holder = el("div", "mdb"); holder.style.display = "contents"; const mounted = []; let rich = false;
    const part = [tok]; part.links = links;
    holder.innerHTML = DOMPurify.sanitize(marked.parser(part), SAFE);
    holder.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener noreferrer"; });
    const open = live && isLast && unclosed(t); const pres = [...holder.querySelectorAll("pre")];
    pres.forEach((pre, idx) => {
      const code = pre.querySelector("code"); if (!code) return;
      if (open && idx === pres.length - 1) {                                // the fence still being written: a short box that follows the tail, so it never overflows the screen
        const lg = ((code.className.match(/language-(\S+)/) || [])[1] || "code").toLowerCase(), n = code.textContent.split("\n").length;
        const box = el("div", "bk cb writing"); pre.replaceWith(box); box.append(head("code", `Writing ${lg}… ${n} line${n === 1 ? "" : "s"}`), pre);
        requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; }); return;
      }
      const lang = ((code.className.match(/language-(\S+)/) || [])[1] || "").toLowerCase();
      if (lang === "workflow") {
        let spec; try { spec = JSON.parse(code.textContent); } catch (e) { return; }
        if (!spec || !Array.isArray(spec.nodes)) return;
        rich = true; const d = el("div", "bk rich"); pre.replaceWith(d); mounted.push(d); render(html`<${WorkCard} spec=${spec} locked=${live}/>`, d); return;
      }
      if (DIAGRAMS[lang]) {                                                   // mermaid / dot / echarts / map: drawn from code by a vendored library
        rich = true; const d = el("div", "bk rich"), m = el("div"); d.append(m); pre.replaceWith(d); mounted.push(m); render(html`<${Diagram} lang=${lang} code=${code.textContent}/>`, m);
        if (!live) richBar(d, lang === "map" ? "Map" : "Diagram", lang !== "map"); return;
      }
      if (lang === "node") {                                                  // @node:<type> run from the chat: a card with the filled fields and a Run button
        let spec; try { spec = JSON.parse(code.textContent); } catch (e) { return; }
        if (!spec || typeof spec.type !== "string") return;
        rich = true; const d = el("div", "bk rich runbk"); pre.replaceWith(d); mounted.push(d); render(html`<${NodeCard} spec=${spec} onSend=${onSend} locked=${live}/>`, d); return;
      }
      if (lang === "work") {                                                  // @work:<id>: a card with the inputs and a Run button; the result goes back to the chat by itself
        let spec; try { spec = JSON.parse(code.textContent); } catch (e) { return; }
        if (!spec || typeof spec.id !== "string") return;
        rich = true; const d = el("div", "bk rich runbk"); pre.replaceWith(d); mounted.push(d); render(html`<${WorkRunCard} spec=${spec} onSend=${onSend} locked=${live}/>`, d); return;
      }
      if (lang === "chart" || lang === "form" || lang === "ask") {
        const asks = lang !== "chart", spec = asks ? looseJson(code.textContent) : (() => { try { return JSON.parse(code.textContent); } catch (e) { return null; } })();
        if (!spec || typeof spec !== "object") {                            // unreadable question form: say so and let the user answer in the box
          if (!asks || live) return;
          rich = true; const d = el("div", "bk rich"); pre.replaceWith(d); mounted.push(d); render(html`<${BadCard} what=${lang === "ask" ? "question" : "form"} raw=${code.textContent}/>`, d); return;
        }
        rich = true; const d = el("div", "bk rich"), m = el("div"); d.append(m); pre.replaceWith(d); mounted.push(m);
        if (lang === "chart" && !live) richBar(d, typeof spec.title === "string" && spec.title || "Chart", true);
        render(html`<${Safe} what=${lang} raw=${code.textContent}>${lang === "chart" ? html`<${Chart} spec=${spec}/>` : lang === "ask" ? html`<${AskCard} spec=${spec} onSend=${onSend} locked=${live || !onSend}/>` : html`<${FormBlock} spec=${spec} onSend=${onSend} disabled=${live}/>`}<//>`, m); return;
      }
      if (lang === "svg") rich = true;
      if (lang === "svg" && !live) {                                      // a graphic is shown in the answer itself, no side canvas
        const clean = DOMPurify.sanitize(code.textContent, { USE_PROFILES: { svg: true, svgFilters: true } });
        if (clean.includes("<svg")) { const box = el("div", "bk svgbox"); box.append(head("chart", "Graphic", ...[copyBtn(() => code.textContent), shareBtn(() => ({ content: pageOf("Graphic", clean), filename: "graphic.html" })), zoomBtn(box)].filter(Boolean)));
          const v = el("div", "svgv"); v.innerHTML = clean; box.append(v); pre.replaceWith(box); return; }
      }
      if (SHELL.has(lang)) pre.replaceWith(shellBlock(code.textContent)); else codeBlock(pre, code, lang, onRender);
    });
    holder.querySelectorAll("table").forEach((t2) => { if (!t2.closest(".bk")) tableBlock(t2); });
    return { node: holder, mounted, rich };
  };
  const drop = (b) => { b.mounted.forEach((d) => render(null, d)); b.node.remove(); };
  // While streaming, only the tail is lexed: the blocks before the last two are final, so their tokens are kept and lexing restarts at their end.
  const lex = (t) => {
    if (!live || t.length < 4000 || /[\r\t]/.test(t)) { lexc.current = null; return marked.lexer(t); }
    const c = lexc.current; let pre = [], upto = 0, links = {};
    if (c && t.startsWith(c.head)) { pre = c.toks; upto = c.upto; links = c.links; }
    const tail = marked.lexer(t.slice(upto)), all = [...pre, ...tail]; all.links = { ...links, ...tail.links };
    const keep = all.slice(0, Math.max(0, all.length - 2)), n = keep.reduce((a, k) => a + k.raw.length, 0);
    lexc.current = { toks: keep, upto: n, head: t.slice(0, n), links: all.links };
    return all;
  };
  const paint = () => {
    raf.current = 0; lastP.current = performance.now(); const root = ref.current; if (!root) return; const t = noFakeCalls(pend.current);
    const all = lex(t), toks = all.filter((k) => k.type !== "space"), list = blocks.current;
    const liveChanged = prevLive.current !== live; prevLive.current = live;
    root.querySelectorAll(".caret").forEach((c) => c.remove());
    toks.forEach((tok, i) => {
      const isLast = i === toks.length - 1, old = list[i];
      if (old && old.raw === tok.raw && !(isLast && live) && !(liveChanged && old.rich)) return;
      const nb = build(tok, all.links, isLast, t); nb.raw = tok.raw;
      if (old) { old.mounted.forEach((d) => render(null, d)); old.node.replaceWith(nb.node); } else root.append(nb.node);
      list[i] = nb;
    });
    while (list.length > toks.length) drop(list.pop());
    if (live) { const last = root.lastElementChild && root.lastElementChild.lastElementChild; const c = el("span", "caret");
      (last && !last.classList.contains("bk") ? last : root.lastElementChild || root).append(c); }
  };
  latest.current = paint;                                                   // a paint already queued must run with the newest `live`, or a form keeps its Writing… state for good
  useEffect(() => {
    pend.current = text; if (raf.current || tm.current) return;
    const wait = live && text.length > 20000 ? Math.max(0, 100 - (performance.now() - lastP.current)) : 0;           // a big live answer paints about 10 times a second
    if (wait) tm.current = setTimeout(() => { tm.current = 0; raf.current = requestAnimationFrame(() => latest.current()); }, wait); else raf.current = requestAnimationFrame(() => latest.current());
  }, [text, live]);
  useEffect(() => () => { cancelAnimationFrame(raf.current); clearTimeout(tm.current); blocks.current.forEach((b) => b.mounted.forEach((d) => render(null, d))); }, []);
  return html`<div class="md" ref=${ref}></div>`;
}

// ---------- chart (bar / line / pie) as plain SVG
const nice = (max) => { if (max <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(max))); const f = max / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };
const fmt = (n) => (Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.abs(n) >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(Math.round(n * 100) / 100));
export function Chart({ spec }) {
  const type = ["bar", "line", "pie"].includes(spec.type) ? spec.type : "bar";
  const labels = (spec.labels || []).map(String).slice(0, 60);
  const series = (spec.series || []).slice(0, 7).map((s, i) => ({ name: String(s.name || "Series " + (i + 1)), data: (s.data || []).map(Number).map((v) => (isFinite(v) ? v : 0)).slice(0, 60) }));
  if (!series.length) return html`<div class="bk-empty">No data</div>`;
  const W = 640, H = 280, L = 44, R = 12, T = 12, B = 34;
  const n = Math.max(labels.length, ...series.map((s) => s.data.length));
  const max = nice(Math.max(...series.flatMap((s) => s.data), 0)), min = Math.min(0, ...series.flatMap((s) => s.data));
  const y = (v) => T + (H - T - B) * (1 - (v - min) / ((max - min) || 1)), x = (i) => L + (W - L - R) * (n <= 1 ? 0.5 : (i + 0.5) / n);
  const ticks = [0, 1, 2, 3, 4].map((i) => min + ((max - min) * i) / 4);
  let body;
  if (type === "pie") {
    const data = series[0].data, tot = data.reduce((a, b) => a + Math.max(b, 0), 0) || 1; let a0 = -Math.PI / 2; const cx = 150, cy = 140, r = 105;
    body = html`<g>${data.map((v, i) => { const a1 = a0 + (Math.max(v, 0) / tot) * Math.PI * 2, big = a1 - a0 > Math.PI ? 1 : 0;
      const d = `M${cx},${cy} L${cx + r * Math.cos(a0)},${cy + r * Math.sin(a0)} A${r},${r} 0 ${big} 1 ${cx + r * Math.cos(a1)},${cy + r * Math.sin(a1)} Z`; a0 = a1;
      return html`<path d=${d} fill=${PALETTE[i % 7]} stroke="var(--surface)" stroke-width="2"><title>${labels[i] || i}: ${fmt(v)} (${Math.round((v / tot) * 100)}%)</title></path>`; })}</g>
      <g>${data.slice(0, 12).map((v, i) => html`<g transform=${`translate(320,${30 + i * 20})`}><rect width="10" height="10" rx="2" fill=${PALETTE[i % 7]}/><text x="16" y="9" class="ct">${(labels[i] || i) + "  " + Math.round((v / tot) * 100) + "%"}</text></g>`)}</g>`;
  } else {
    const bw = Math.min(28, ((W - L - R) / n) / (series.length + 0.6));
    body = html`<g>${ticks.map((t) => html`<g><line x1=${L} x2=${W - R} y1=${y(t)} y2=${y(t)} class="cg"/><text x=${L - 6} y=${y(t) + 4} text-anchor="end" class="ct">${fmt(t)}</text></g>`)}
      ${Array.from({ length: n }, (_, i) => html`<text x=${x(i)} y=${H - 14} text-anchor="middle" class="ct">${(labels[i] || i + 1).slice(0, 10)}</text>`)}
      ${type === "bar" ? series.map((s, si) => s.data.map((v, i) => html`<rect x=${x(i) - (bw * series.length) / 2 + si * bw} y=${Math.min(y(v), y(0))} width=${bw - 2} height=${Math.abs(y(v) - y(0))} rx="3" fill=${PALETTE[si % 7]} class="bar"><title>${s.name} · ${labels[i] || i + 1}: ${fmt(v)}</title></rect>`))
        : series.map((s, si) => html`<g><path d=${s.data.map((v, i) => (i ? "L" : "M") + x(i) + "," + y(v)).join(" ")} fill="none" stroke=${PALETTE[si % 7]} stroke-width="2.2" stroke-linejoin="round" class="ln"/>${s.data.map((v, i) => html`<circle cx=${x(i)} cy=${y(v)} r="3.4" fill=${PALETTE[si % 7]}><title>${s.name} · ${labels[i] || i + 1}: ${fmt(v)}</title></circle>`)}</g>`)}</g>`;
  }
  return html`<div class="chart"><div class="bk-head"><span class="bk-title">${Ic("chart", 14)}<span>${spec.title ? String(spec.title).slice(0, 80) : "Chart"}</span></span></div>
    <svg viewBox=${`0 0 ${W} ${H}`} role="img" aria-label=${spec.title || "chart"}>${body}</svg>
    ${type !== "pie" && series.length > 1 && html`<div class="legend">${series.map((s, i) => html`<span><i style=${`background:${PALETTE[i % 7]}`}></i>${s.name}</span>`)}</div>`}</div>`;
}

// ---------- form: the answer asks, the submit sends the values back as the next message
// The fields scroll inside the card (.fb-body); the footer with the Send button is outside that scroll area, so it is always visible.
export function FormBlock({ spec: rawSpec, onSend, disabled }) {
  const spec = useMemo(() => normForm(rawSpec), [rawSpec]), fields = spec.fields;
  const [got, setV] = useState({}), [done, setDone] = useState(false), [open, setOpen] = useState(true), sentRef = useRef(false);
  const v = Object.fromEntries(fields.map((f) => [f.name, f.name in got ? got[f.name] : f.default]));     // fields added while the answer streams get their default
  const missing = fields.filter((f) => f.required && f.type !== "checkbox" && String(v[f.name] ?? "").trim() === "");
  const ok = missing.length === 0 && fields.length > 0;
  const submit = (e) => { e.preventDefault(); if (!ok || done || disabled || !onSend || sentRef.current) return; sentRef.current = true;
    const out = Object.fromEntries(fields.map((f) => [f.name, f.type === "number" && String(v[f.name]).trim() !== "" && isFinite(+v[f.name]) ? +v[f.name] : v[f.name]]));
    if (onSend("Form " + (spec.title ? "“" + spec.title + "” " : "") + "response:\n```json\n" + JSON.stringify(out, null, 2) + "\n```") !== false) { setDone(true); setOpen(false); } else sentRef.current = false; };
  return html`<form class=${"fb" + (done ? " done" : "") + (!done && !disabled ? " live" : "") + (open ? "" : " shut")} onSubmit=${submit}>
    <button type="button" class="bk-head fb-toggle" aria-expanded=${open} disabled=${!done} onClick=${() => setOpen((o) => !o)}><span class="bk-title">${Ic("form", 14)}<span>${spec.title || "Form"}</span></span>
      <span class="fb-end">${done ? html`<span class="tag good">${Ic("check", 12)} sent</span>` : !disabled && html`<span class="ask-wait">Waiting for you</span>`}${done && html`<span class="chev">${Ic("down", 14)}</span>`}</span></button>
    ${open && html`<div class="fb-body">${spec.description && html`<p class="mute small fb-d">${spec.description}</p>`}
    <div class="fb-grid">${!fields.length && html`<p class="mute small">This form has no fields. Answer in the message box instead.</p>`}${fields.map((f) => { const set = (x) => setV((c) => ({ ...c, [f.name]: x })); const dis = done || disabled;
      return html`<label key=${f.name} class=${"fb-f" + (f.type === "textarea" ? " wide" : "")}><span>${f.label || f.name}${f.required ? " *" : ""}</span>
        ${f.type === "textarea" ? html`<textarea rows="3" value=${v[f.name]} disabled=${dis} onInput=${(e) => set(e.target.value)}></textarea>`
        : f.type === "select" ? html`<select value=${v[f.name]} disabled=${dis} onChange=${(e) => set(e.target.value)}><option value="">Choose…</option>${(f.options || []).map((o) => html`<option value=${String(o)}>${String(o)}</option>`)}</select>`
        : f.type === "checkbox" ? html`<input type="checkbox" checked=${!!v[f.name]} disabled=${dis} onChange=${(e) => set(e.target.checked)}/>`
        : html`<input type=${f.type === "number" ? "number" : "text"} value=${v[f.name]} disabled=${dis} onInput=${(e) => set(e.target.value)}/>`}</label>`; })}</div></div>
    <div class="fb-foot"><span class="mute small grow">${done ? "" : disabled ? "Writing…" : missing.length ? "Still needed: " + missing.map((f) => f.label || f.name).join(", ") : "Ready to send"}</span>
      <button class="btn pri" type="submit" disabled=${!ok || done || disabled}>${done ? "Sent" : spec.submit || "Send"}</button></div>`}</form>`;
}

// A rich card that failed to draw shows this instead of breaking the rest of the answer.
function BadCard({ what, raw }) {
  return html`<div class="ask"><div class="bk-head"><span class="bk-title">${Ic("alert", 14)}<span>This ${what} form could not be shown</span></span></div>
    <p class="mute small" style="margin:6px 0">Answer in the message box instead${raw ? ", or ask Claude to send the form again" : ""}.</p>
    ${raw && html`<details class="small"><summary class="mute">What Claude wrote</summary><pre style="max-height:200px;overflow:auto;white-space:pre-wrap">${String(raw).slice(0, 4000)}</pre></details>`}</div>`;
}
function Safe({ what, raw, children }) {
  const [err] = useErrorBoundary((e) => console.warn("aihub: " + what + " block failed", e));
  if (err) return what === "chart" ? html`<p class="mute small">${Ic("alert", 12)} The chart could not be drawn.</p>` : html`<${BadCard} what=${what === "ask" ? "question" : "form"} raw=${raw}/>`;
  return children;
}

// ---------- questions: the same card for Claude's AskUserQuestion tool and for a ```ask block. Submit sends the answers as the next message.
// Several questions = tabs (one at a time, saves space). While unanswered the card is highlighted; once sent it settles to a normal collapsed card with the answers.
export const answersText = (qs, pick) => "My answers:\n" + qs.map((q, i) => "- " + (q.question || q.header || "Question " + (i + 1)) + " -> " + (pick[i] && pick[i].length ? pick[i].join("; ") : "(no answer)")).join("\n");
export function AskCard({ spec, onSend, locked }) {
  const qs = useMemo(() => normAsk(spec).questions, [spec]);
  const [pickS, setPick] = useState([]), [otherS, setOther] = useState([]), [sent, setSent] = useState(false), [step, setStep] = useState(0), [open, setOpen] = useState(true), sentRef = useRef(false);
  if (!qs.length) return html`<${BadCard} what="question"/>`;
  const pick = qs.map((q, i) => (pickS[i] || []).filter((l) => q.options.some((o) => o.label === l))), other = qs.map((_, i) => otherS[i] || "");   // questions may grow while the answer streams
  const choose = (qi, label) => setPick(() => pick.map((a, i) => i !== qi ? a : qs[qi].multiSelect ? (a.includes(label) ? a.filter((x) => x !== label) : [...a, label]) : a[0] === label ? [] : [label]));
  const setOtherAt = (qi, val) => setOther(() => other.map((x, i) => (i === qi ? val.slice(0, 2000) : x)));
  const final = qs.map((q, i) => [...pick[i], ...(other[i].trim() ? [other[i].trim()] : [])]);
  const ready = final.every((a) => a.length), dis = sent || locked || !onSend, multi = qs.length > 1, cur = Math.min(step, qs.length - 1), q = qs[cur];
  const firstOpen = final.findIndex((a) => !a.length), waiting = !sent && !locked && !!onSend;
  const advance = (i) => { if (!qs[i].multiSelect && i < qs.length - 1) setTimeout(() => setStep((s) => (s === i ? i + 1 : s)), 220); };
  const go = () => { if (!ready || dis || sentRef.current) return; sentRef.current = true; if (onSend(answersText(qs, final)) !== false) { setSent(true); setOpen(false); } else sentRef.current = false; };
  const keyTabs = (e) => { if (e.key === "ArrowRight") setStep(Math.min(cur + 1, qs.length - 1)); else if (e.key === "ArrowLeft") setStep(Math.max(cur - 1, 0)); };
  return html`<div class=${"ask" + (sent ? " sent" : "") + (waiting ? " live" : "") + (open ? "" : " shut")}>
    <button type="button" class="bk-head ask-top" aria-expanded=${open} onClick=${() => setOpen((o) => !o)}><span class="bk-title">${Ic("chat", 14)}<span>${multi ? qs.length + " questions" : "A question"}</span></span>
      <span class="fb-end">${sent ? html`<span class="tag good">${Ic("check", 12)} answered</span>` : waiting ? html`<span class="ask-wait">Waiting for you</span>` : null}<span class="chev">${Ic("down", 14)}</span></span></button>
    ${open && sent && html`<ul class="asum">${qs.map((x, i) => html`<li><span class="mute small">${x.header || x.question}</span><b>${final[i].join(", ") || "—"}</b></li>`)}</ul>`}
    ${open && !sent && html`<div>
      ${multi && html`<div class="atabs" role="tablist" onKeyDown=${keyTabs}>${qs.map((x, i) => html`<button type="button" role="tab" aria-selected=${i === cur} class=${"atab" + (i === cur ? " on" : "") + (final[i].length ? " ok" : "")} onClick=${() => setStep(i)}>
        <span class="atn">${final[i].length ? Ic("check", 11) : i + 1}</span><span class="atl">${String(x.header || "Question " + (i + 1)).slice(0, 22)}</span></button>`)}</div>`}
      <section class="aq" key=${cur} role="tabpanel">
        <div class="aq-h">${multi && q.header ? null : q.header && html`<span class="chip2">${String(q.header).slice(0, 24)}</span>`}<b>${q.question}</b>${q.multiSelect && html`<span class="mute small">pick any</span>`}</div>
        <div class="aopts">${q.options.map((o) => { const label = o.label, on = pick[cur].includes(label);
          return html`<button key=${label} type="button" class=${"aopt" + (on ? " on" : "")} disabled=${dis} aria-pressed=${on} onClick=${() => { choose(cur, label); advance(cur); }}>
            <span class=${"abox" + (q.multiSelect ? " sq" : "")}>${on && Ic("check", 12)}</span><span><b>${label}</b>${o.description && html`<span class="mute small adesc">${o.description}</span>`}</span></button>`; })}
          <label class="aother"><span class="mute small">Something else</span><input type="text" placeholder="Type your own answer" disabled=${dis} value=${other[cur]} onInput=${(e) => setOtherAt(cur, e.target.value)} onKeyDown=${(e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); if (cur < qs.length - 1) setStep(cur + 1); else go(); } }}/></label></div></section>
      <div class="fb-foot"><span class="mute small grow">${final.filter((a) => a.length).length} of ${qs.length} answered${multi && !ready && firstOpen >= 0 && firstOpen !== cur ? " · next: " + String(qs[firstOpen].header || "Question " + (firstOpen + 1)).slice(0, 20) : ""}</span>
        ${multi && cur > 0 && html`<button type="button" class="btn" onClick=${() => setStep(cur - 1)}>${Ic("left", 13)} Back</button>`}
        ${multi && cur < qs.length - 1 && html`<button type="button" class="btn" onClick=${() => setStep(cur + 1)}>Next ${Ic("right", 13)}</button>`}
        <button class="btn pri" disabled=${!ready || dis} onClick=${go}>Send answers</button></div></div>`}</div>`;
}


// ---------- workflow: an answer proposes a work; the button saves it (switched off) in Works and opens it
let makeWork = null, workApi = null;
export const setWorkMaker = (fn) => { makeWork = fn; };
export const setWorkGetter = (o) => { workApi = o; };            // {get(id) -> work | null, restore(id, backup) -> work}
// what a proposed change does to the work as it is: nodes added, removed, changed (type, label, config or links), edges, title
function workDiff(cur, spec) {
  const was = Object.fromEntries((cur.nodes || []).map((n) => [n.id, n])), now = (spec.nodes || []).filter((n) => n && n.id);
  const strip = (n) => JSON.stringify([n.type, n.label || "", Object.fromEntries(Object.entries(n.config || {}).filter(([, v]) => v !== "" && v !== "__stored__").sort()), n.preset || "", n.credential || ""]);
  const added = now.filter((n) => !was[n.id]), removed = (cur.nodes || []).filter((n) => !now.some((x) => x.id === n.id)), changed = now.filter((n) => was[n.id] && strip(was[n.id]) !== strip(n));
  const ek = (e) => e.from + ">" + e.to, ce = new Set((cur.edges || []).map(ek)), ne = new Set((spec.edges || []).filter(Boolean).map(ek));
  const edges = [...ne].filter((k) => !ce.has(k)).length + [...ce].filter((k) => !ne.has(k)).length;
  const nm = (n) => n.label || n.type;
  return { added, removed, changed, edges, title: spec.title && spec.title !== cur.title, nm };
}
function WorkUpdateCard({ spec, cur, locked }) {
  const [state, setState] = useState(""), [err, setErr] = useState(""), [res, setRes] = useState(null);
  const d = useMemo(() => workDiff(cur, spec), [cur, spec]);
  const list = (label, xs) => xs.length ? html`<li><b>${label} ${xs.length}:</b> ${xs.slice(0, 6).map(d.nm).join(", ")}${xs.length > 6 ? " …" : ""}</li>` : null;
  const apply = async () => { setState("busy"); setErr(""); try { if (!makeWork) throw new Error("The chat is not ready yet, try again in a moment."); const r = await makeWork(spec); setRes(r); setState("done"); } catch (e) { setState(""); setErr(e.message || String(e)); } };
  const undo = async () => { setState("busy"); try { await workApi.restore(cur.id, res.backup); setState("undone"); toast("Put back the earlier version of " + (cur.title || "the work")); } catch (e) { setState("done"); setErr(e.message || String(e)); } };
  const none = !d.added.length && !d.removed.length && !d.changed.length && !d.edges && !d.title && (spec.description || "") === (cur.description || "");
  return html`<div class="ask"><div class="bk-head"><span class="bk-title">${Ic("flow", 14)}<span>Change to work: ${cur.title || "Untitled"}</span></span>${state === "done" && html`<span class="tag good">${Ic("check", 12)} applied</span>`}${state === "undone" && html`<span class="tag">undone</span>`}</div>
    <ul class="small wk-diff">${d.title && html`<li><b>Renamed</b> to “${spec.title}”</li>`}${list("Added", d.added)}${list("Removed", d.removed)}${list("Changed", d.changed)}${d.edges ? html`<li><b>Connections:</b> ${d.edges} changed</li>` : null}${none && html`<li class="mute">No visible change to the nodes.</li>`}</ul>
    ${cur.enabled && state !== "done" && html`<p class="small" style="margin:4px 0;color:var(--warn)">${Ic("alert", 12)} This work is On: the change applies to its next runs.</p>`}
    ${res && res.warnings && res.warnings.length ? html`<div class="werr rc-pad">${Ic("alert", 14)}<span>Applied, but check: ${res.warnings.join(" · ")}</span></div>` : null}
    ${err && html`<div class="werr rc-pad">${Ic("alert", 14)}<span>${err}</span></div>`}
    <div class="row" style="gap:6px">${state === "done" || state === "undone" ? html`<a class="btn" href=${"#/works/" + cur.id}>${Ic("flow", 13)} Open in Works</a>${state === "done" && res && res.backup && workApi && html`<button type="button" class="btn" onClick=${undo}>Undo</button>`}`
      : html`<button type="button" class="btn acc" disabled=${locked || state === "busy"} title=${locked ? "The answer is still being written" : "Saves the change; Undo puts the current version back"} onClick=${apply}>${locked ? "Writing…" : state === "busy" ? "Applying…" : "Apply changes"}</button><a class="btn" href=${"#/works/" + cur.id}>Open current</a>`}</div></div>`;
}
export function WorkCard({ spec, locked }) {
  const [cur, setCur] = useState(spec.id ? undefined : null);        // undefined = still looking the id up; null = create a new work
  useEffect(() => { if (!spec.id) return; let off = false; const look = () => (workApi ? workApi.get(spec.id).then((w) => !off && setCur(w || null)).catch(() => !off && setCur(null)) : setTimeout(look, 300)); look(); return () => { off = true; }; }, [spec.id]);
  if (cur === undefined) return html`<div class="ask"><div class="bk-head"><span class="bk-title">${Ic("flow", 14)}<span>Workflow: ${spec.title || spec.id}</span></span></div><p class="mute small">Looking up the work…</p></div>`;
  if (cur) return html`<${WorkUpdateCard} spec=${spec} cur=${cur} locked=${locked}/>`;
  return html`<${WorkNewCard} spec=${spec} locked=${locked}/>`;
}
function WorkNewCard({ spec, locked }) {
  const [state, setState] = useState(""), [err, setErr] = useState(""), [warn, setWarn] = useState(null);
  const go = async () => { setState("busy"); setErr(""); try { if (!makeWork) throw new Error("The chat is not ready yet, try again in a moment."); const r = await makeWork(spec), w = r.work || r; setState("done"); if (r.warnings && r.warnings.length) setWarn({ id: w.id, list: r.warnings }); else location.hash = "#/works/" + w.id; } catch (e) { setState(""); setErr(e.message || String(e)); toast(e.message || String(e)); } };
  const types = [...new Set(spec.nodes.map((n) => n && n.type))];
  return html`<div class="ask"><div class="bk-head"><span class="bk-title">${Ic("flow", 14)}<span>Workflow: ${spec.title || "Untitled"}</span></span>${state === "done" && html`<span class="tag good">${Ic("check", 12)} created</span>`}</div>
    <p class="small" style="margin:6px 0">${spec.description || ""}</p><p class="mute small">${spec.nodes.length} nodes: ${types.join(", ")}</p>
    ${warn && html`<div class="werr rc-pad">${Ic("alert", 14)}<span>Created, but check: ${warn.list.join(" · ")} <a class="lnk" href=${"#/works/" + warn.id}>Open in Works</a></span></div>`}
    ${err && html`<div class="werr rc-pad">${Ic("alert", 14)}<span>${err}</span></div>`}
    <button type="button" class="btn acc" disabled=${locked || state === "busy" || state === "done"} title=${locked ? "The answer is still being written" : ""} onClick=${go}>${Ic("plus", 14)} ${locked ? "Writing…" : state === "busy" ? "Creating…" : "Create in Works"}</button></div>`;
}


// ---------- node / work run cards: the answer filled a node's fields or a workflow's inputs. Nothing runs before the user approves it,
// except in bypass permission mode (then it starts by itself once the values are there, and only when the card was seen streaming live).
// Every run leaves a record on the Works page (runs/chat/ for nodes, the work's own runs for workflows); a reopened chat shows its last one.
let nodeHost = null;
const seenLive = new Set(), autoRan = new Set();
function useAutoRun(key, locked, ready, runRef) {
  useEffect(() => {
    if (locked) { seenLive.add(key); return; }
    if (ready && seenLive.has(key) && !autoRan.has(key) && runRef.current && nodeHost && nodeHost.bypass()) { autoRan.add(key); runRef.current(); }
  }, [locked, ready]);
}
export const setNodeHost = (h) => { nodeHost = h; };
const cardKey = (spec) => { const t = JSON.stringify(spec); let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
const nodeResultText = (title, res) => "Result of the node “" + title + "”:\n```\n" + (res.text || "(no text)") + "\n```" + (res.data ? "\nData:\n```json\n" + JSON.stringify(res.data, null, 2).slice(0, 8000) + "\n```" : "");
const NODE_IC = { "io.read_file": "file", "io.request": "link", "git.read": "code", "git.pull": "code", "io.path": "folder", "jupyter.fetch": "book", "ssh.fetch": "terminal", "space.publish": "upload", "start.pubsub": "inbox", "pubsub.publish": "send", "send.teams": "send", "send.slack": "send", "start.slack": "inbox", "start.telegram": "inbox", "send.telegram": "send", "send.discord": "send", "send.webhook": "send", "send.smtp": "send", "code.python": "code", "db.trino": "table", "db.sql": "table", "etl.spark": "bolt" };
const ST_LABEL = { wait: "Waiting for approval", need: "Needs values", busy: "Running", done: "Done", error: "Failed", skip: "Declined / stopped" };
const ST_OF = { done: "done", failed: "error", interrupted: "error", running: "busy", queued: "busy", stopped: "skip" };
export const fmtDur = (s) => { if (s == null || !isFinite(s) || s < 0) return ""; if (s < 10) return s.toFixed(1) + "s"; if (s < 60) return Math.round(s) + "s"; const m = Math.floor(s / 60); return m + "m " + String(Math.round(s % 60)).padStart(2, "0") + "s"; };
export function useTick(on) {                         // seconds since epoch, re-read every second while ON (a live clock for running things)
  const [, set] = useState(0);
  useEffect(() => { if (!on) return; const t = setInterval(() => { if (!document.hidden) set((x) => x + 1); }, 1000); return () => clearInterval(t); }, [on]);
  return Date.now() / 1000;
}
const nodeSecs = (r, now) => (r && (r.started || r.t0) ? Math.max(0, (r.ended || now) - (r.started || r.t0)) : null);
// The log of one node run, streamed while it runs. GET(after) -> {text, next, size, done, cmd, exit, chat, steps, status}; GKEY changes when it is another log.
export function RunLog({ get, gkey, live }) {
  const [txt, setTxt] = useState(""), [meta, setMeta] = useState({}), [err, setErr] = useState(""), pos = useRef(0), box = useRef(), stick = useRef(true), busy = useRef(false), g = useRef();
  g.current = get;
  const pull = async () => {
    if (busy.current) return; busy.current = true;
    try { for (let i = 0; i < 6; i++) { const r = await g.current(pos.current); if (r.text) setTxt((t) => (t + r.text).slice(-400000)); pos.current = r.next; setMeta(r); setErr(""); if (r.next >= r.size) break; } }
    catch (e) { setErr(e.message || "No log yet"); } finally { busy.current = false; }
  };
  useEffect(() => {
    pos.current = 0; setTxt(""); setMeta({}); pull();
    if (!live) return; const t = setInterval(() => { if (!document.hidden) pull(); }, 1000); return () => clearInterval(t);
  }, [gkey, live]);
  useEffect(() => { const b = box.current; if (b && stick.current) b.scrollTop = b.scrollHeight; }, [txt]);
  const secs = nodeSecs({ started: meta.started, ended: meta.ended }, Date.now() / 1000);
  return html`<div class="rlog"><div class="rlog-h">${meta.status && html`<span class=${"tag " + (meta.status === "ok" ? "good" : meta.status === "error" ? "bad" : "")}>${meta.status}</span>`}${meta.exit != null && html`<span class="tag">exit ${meta.exit}</span>`}${secs != null && html`<span class="mute small">${fmtDur(secs)}</span>`}${live && html`<span class="shine small">live</span>`}
      ${meta.chat && html`<a class="lnk small" href=${"#/chat/" + meta.chat}>${Ic("chat", 12)} chat</a>`}</div>
    ${meta.cmd && html`<code class="rlog-cmd">${meta.cmd}</code>`}
    ${meta.steps && meta.steps.length > 0 && html`<div class="rlog-steps">${meta.steps.map((x, i) => html`<span class="rc-chip" title=${x}><i></i>${x}</span>`)}</div>`}
    <pre class="rlog-b" ref=${box} onScroll=${(e) => { const b = e.target; stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24; }}>${txt || err || (live ? "Waiting for output…" : "(empty)")}</pre></div>`;
}
function RunHead({ icon, kind, title, sub, st }) {
  return html`<header class="rc-h"><span class=${"nico " + (kind || "")}>${Ic(icon, 16)}</span><div class="grow" style="min-width:0"><div class="nt">${title}</div><div class="ns">${sub}</div></div>
    ${st && ST_LABEL[st] && html`<span class=${"rc-st " + st}><i></i>${ST_LABEL[st]}</span>`}</header>`;
}
function RunField({ f, val, set, dis, secretNote }) {
  const v = val(f);
  return html`<label class=${"rc-f" + (f.type === "textarea" || f.type === "code" ? " wide" : "") + (f.type === "checkbox" ? " chk" : "")}><span>${f.label || f.name}${f.required ? html`<em>*</em>` : ""}${f.secret && secretNote ? html`<small>secret, this run only</small>` : ""}</span>
    ${f.type === "textarea" || f.type === "code" ? html`<textarea rows="3" class=${f.type === "code" ? "mono" : ""} value=${v} disabled=${dis} onInput=${(e) => set(f, e.target.value)}></textarea>`
    : f.type === "select" ? html`<select value=${v} disabled=${dis} onChange=${(e) => set(f, e.target.value)}><option value="">Choose…</option>${(f.options || []).map((o) => html`<option value=${String(o)}>${String(o)}</option>`)}</select>`
    : f.type === "checkbox" ? html`<input type="checkbox" checked=${!!v} disabled=${dis} onChange=${(e) => set(f, e.target.checked)}/>`
    : html`<input type=${f.secret ? "password" : f.type === "number" ? "number" : "text"} autocomplete="off" value=${v} disabled=${dis} onInput=${(e) => set(f, e.target.value)}/>`}</label>`;
}
// The bottom bar: what is missing, the approval question, or the outcome; plus a link to the run record on the Works page.
function RunFoot({ st, missing, locked, what, onRun, onDecline, works }) {
  const bypass = !!(nodeHost && nodeHost.bypass());
  const msg = locked ? "Writing…" : missing.length ? "Fill in: " + missing.join(", ")
    : st === "wait" ? (bypass ? "Bypass mode: runs without asking." : "Runs " + what + " on this computer. Check the values, then approve.")
    : st === "busy" ? "Running; the result goes back to the chat." : st === "skip" ? "Not run." : st === "done" ? "The result went back to the chat." : "";
  return html`<div class=${"rc-foot" + (st === "wait" && !missing.length && !locked ? " ask" : "")}>${st === "wait" && !missing.length && !locked && html`<span class="rc-shield">${Ic(bypass ? "zap" : "shield", 14)}</span>`}
    <span class="grow small">${msg}</span>${works && html`<a class="lnk small" href=${works}>${Ic("flow", 12)} In Works</a>`}
    ${st === "wait" && !missing.length && !locked && html`<button class="btn" onClick=${onDecline}>Decline</button>`}
    ${st === "skip" || st === "done" || st === "error" ? html`<button class="btn" disabled=${locked || missing.length > 0} onClick=${onRun}>${Ic("refresh", 13)} Run again</button>`
      : html`<button class="btn acc" disabled=${locked || st === "busy" || missing.length > 0} onClick=${onRun}>${Ic("play", 13)} ${st === "busy" ? "Running…" : "Approve and run"}</button>`}</div>`;
}
// The node / workflow description a card needs. Waits for the chat to hand over `nodeHost` (it is set in an effect, so a card can be built first), gives up after 15 s,
// and keeps the reason: a card that cannot run says why and offers Try again instead of staying blank or disabled.
function useCardInfo(load, dep) {
  const [info, setInfo] = useState(undefined), [err, setErr] = useState(""), [n, setN] = useState(0);
  useEffect(() => {
    let on = true, t = 0; const fail = (m) => { if (on) { setInfo(null); setErr(m); } };
    const go = (left) => { if (!on) return; if (!nodeHost) { if (left) t = setTimeout(() => go(left - 1), 400); else fail("The chat is not ready yet."); return; }
      const to = setTimeout(() => fail("Timed out while loading this card."), 15000);
      Promise.resolve().then(load).then((i) => { clearTimeout(to); if (on) { setInfo(i || null); setErr(""); } }).catch((e) => { clearTimeout(to); fail((e && e.message) || String(e)); }); };
    if (n) setInfo(undefined); go(8);
    return () => { on = false; clearTimeout(t); };
  }, [dep, n]);
  return [info, err, () => setN((x) => x + 1)];
}
const CardGone = ({ err, what, retry }) => html`<p class="rc-note mute small">${err ? "Cannot load this card: " + err : what}${" "}<button type="button" class="linkbtn" onClick=${retry}>Try again</button></p>`;
function usePast(key, ok) {                       // the last record of this card (same chat, same block) from the Works run history
  const [past, setPast] = useState(undefined);
  useEffect(() => { let on = true; (nodeHost && ok ? nodeHost.past(key) : Promise.resolve(null)).then((r) => on && setPast(r || null)).catch(() => on && setPast(null)); return () => { on = false; }; }, [key, ok]);
  return past;
}
export function NodeCard({ spec, onSend, locked }) {
  const key = cardKey(spec);
  const [info, ierr, retry] = useCardInfo(() => nodeHost.info(spec.type), spec.type), [v, setV] = useState(() => ({ ...(spec.config && typeof spec.config === "object" ? spec.config : {}) })), [input, setInput] = useState(String(spec.input || ""));
  const [st, setSt] = useState("wait"), [res, setRes] = useState(null), [err, setErr] = useState(""), runRef = useRef(null), started = useRef(false), [rid, setRid] = useState(""), [logOn, setLogOn] = useState(false), [t0, setT0] = useState(0), [took, setTook] = useState(null);
  const past = usePast(key, !locked), now = useTick(st === "busy");
  useEffect(() => {
    if (!past || started.current) return; autoRan.add(key); setRid(past.id); if (past.started && past.ended) setTook(past.ended - past.started); if (past.result) setRes(past.result); if (past.error) setErr(past.error);
    const gone = (past.status === "running" || past.status === "queued") && Date.now() / 1000 - (past.started || 0) > 45;      // nobody follows a node run after a reload: a record still "running" is a run that was cut off
    setSt(gone ? "error" : ST_OF[past.status] || "error"); if (gone && !past.error) setErr("This run was interrupted before it finished. Run it again.");
  }, [past]);
  const [sets, setSets] = useState([]), [cred, setCred] = useState(""), ck = info && info.credential ? info.credential.kind : "";
  useEffect(() => { if (!ck || !nodeHost || !nodeHost.creds) return; let on = true; nodeHost.creds().then((l) => { if (!on) return; const fit = (l || []).filter((c) => c.kind === ck); setSets(fit); if (fit.length === 1) setCred((c) => c || fit[0].id); }).catch(() => {}); return () => { on = false; }; }, [ck]);
  const chosen = sets.find((c) => c.id === cred), cmap = info && info.credential ? info.credential.map || {} : {};
  const given = chosen ? new Set(Object.keys(chosen.fields || {}).map((k) => (Object.keys(cmap).length ? cmap[k] : k)).filter(Boolean)) : new Set();     // node fields the picked set fills
  const fields = (info && info.fields) || [], val = (f) => (v[f.name] !== undefined ? v[f.name] : f.type === "checkbox" ? !!f.default : f.default ?? "");
  const missing = fields.filter((f) => f.required && f.type !== "checkbox" && !given.has(f.name) && String(val(f) ?? "").trim() === "").map((f) => f.label || f.name);
  useAutoRun(key, locked, !!info && past === null && !missing.length, runRef);
  const pkg = String(spec.type).startsWith("pkg:"), icon = NODE_IC[spec.type] || (pkg ? "package" : "flow");
  if (!info) return html`<div class="rc k-pkg"><${RunHead} icon=${icon} kind="k-pkg" title=${spec.type} sub="Node"/>${info === null && html`<${CardGone} err=${ierr} what="This node is not installed or cannot run on its own." retry=${retry}/>`}</div>`;
  const dis = st === "busy" || locked, set = (f, x) => setV((c) => ({ ...c, [f.name]: x }));
  const run = async () => {
    if (missing.length || st === "busy" || locked) return; started.current = true; autoRan.add(key); setSt("busy"); setErr(""); setRes(null); setTook(null);
    const id = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + Math.random().toString(36).slice(2, 8); setRid(id); const t0 = Date.now() / 1000; setT0(t0);
    try { const r = await nodeHost.run({ type: spec.type, config: Object.fromEntries(fields.map((f) => [f.name, val(f)])), input, card: key, rid: id, ...(cred ? { credential: cred } : {}) }); setRes(r); setSt("done"); setTook(Date.now() / 1000 - t0); if (onSend) onSend(nodeResultText(info.title, r)); }
    catch (e) { if (/^stopped$/i.test(e.message || "")) { setErr("Stopped."); setSt("skip"); } else { setErr(e.message || String(e)); setSt("error"); } }
  };
  runRef.current = () => { run(); };
  return html`<div class=${"rc k-pkg " + st}><${RunHead} icon=${icon} kind="k-pkg" title=${info.title} sub=${"Node · " + (info.group || (pkg ? "package" : "built in"))} st=${missing.length && st === "wait" ? "need" : st}/>
    ${info.desc && html`<p class="rc-d">${info.desc}</p>`}
    ${ck && html`<label class="rc-f wide"><span>${Ic("key", 11)} Credentials <small>${sets.length ? "a saved set fills " + [...given].join(", ") : "none saved for " + ck + ": type the fields below"}</small></span>
      <select value=${cred} disabled=${dis || !sets.length} onChange=${(e) => setCred(e.target.value)}><option value="">${sets.length ? "None (use the fields below)" : "No saved set"}</option>${sets.map((c) => html`<option value=${c.id}>${c.name}</option>`)}</select></label>`}
    ${(fields.length > 0 || (info.templated || []).length > 0) && html`<div class="rc-grid">${fields.filter((f) => !given.has(f.name)).map((f) => html`<${RunField} f=${f} val=${val} set=${set} dis=${dis} secretNote=${true}/>`)}
      ${(info.templated || []).length > 0 && html`<label class="rc-f wide"><span>Input text <small>for {{input}}</small></span><textarea rows="2" value=${input} disabled=${dis} onInput=${(e) => setInput(e.target.value)}></textarea></label>`}</div>`}
    ${st === "busy" && html`<div class="rc-bar"><span></span></div>`}
    ${(rid && st !== "wait") && html`<div class="rc-meta"><span class="mute small">${st === "busy" ? "Running " + fmtDur(now - t0) : took != null ? "Took " + fmtDur(took) : ""}</span><span class="grow"></span>
      ${st === "busy" && nodeHost.stop && html`<button class="btn bad" onClick=${() => nodeHost.stop(rid)}>${Ic("x", 12)} Stop</button>`}<button class=${"btn" + (logOn ? " on" : "")} onClick=${() => setLogOn(!logOn)}>${Ic("terminal", 12)} Log</button></div>`}
    ${logOn && rid && html`<${RunLog} gkey=${rid} live=${st === "busy"} get=${(after) => nodeHost.log("chat", rid, "node", after)}/>`}
    ${err && html`<div class="werr rc-pad">${Ic("alert", 14)}<span>${err}</span></div>`}
    ${res && html`<div class="rc-out"><div class="io-k">Output</div><pre>${res.text || "(no text output)"}${res.data ? "\n\n" + JSON.stringify(res.data, null, 2).slice(0, 4000) : ""}</pre></div>`}
    <${RunFoot} st=${st} missing=${missing} locked=${locked} what=${"this node"} onRun=${run} onDecline=${() => { autoRan.add(key); setSt("skip"); }} works=${st !== "wait" && st !== "skip" ? "#/works" : ""}/></div>`;
}

// ---------- work: a mentioned workflow. Inputs are checked here; approving starts it on the server, the card follows its nodes and hands the result to the chat
const stepIcon = (t) => NODE_IC[t] || (/^start\./.test(t) ? "play" : /^ai\./.test(t) ? "sparkles" : /^flow\.output/.test(t) ? "send" : /^flow\.loop|^flow\.endloop/.test(t) ? "refresh" : String(t).startsWith("pkg:") ? "package" : "flow");
const WF_DONE = ["ok", "error", "skipped", "stopped"];
const WF_NAME = { ok: "done", error: "failed", running: "running", queued: "queued", skipped: "skipped", stopped: "stopped" };
// A workflow run in a chat: header (icon, name, status, live clock), a track of its steps (icon, status, time), a progress bar, the result (collapsible) and the actions.
// The card is a row of the chat history (or a ```work block), so it keeps its place in the conversation; a reopened chat finds its run again by `card`.
export function WorkRunCard({ spec, onSend, locked }) {
  const key = cardKey(spec), quiet = !!spec.quiet;
  const [info, ierr, retry] = useCardInfo(() => nodeHost.workInfo(spec.id), spec.id), [v, setV] = useState(() => ({ ...(spec.data && typeof spec.data === "object" ? spec.data : {}) })), [st, setSt] = useState("wait"), [run, setRun] = useState(null), [err, setErr] = useState(""), runRef = useRef(null), started = useRef(false), [logOn, setLogOn] = useState(false), [logNode, setLogNode] = useState(""), [resOpen, setResOpen] = useState(true), [t0, setT0] = useState(0);
  const past = usePast(key, !locked), now = useTick(st === "busy");
  const ins = (info && info.inputs) || [], val = (f) => (v[f.name] !== undefined ? v[f.name] : f.default ?? (f.type === "checkbox" ? false : "")), steps = (info && info.steps) || [];
  const missing = ins.filter((f) => f.required && f.type !== "checkbox" && String(val(f) ?? "").trim() === "").map((f) => f.label || f.name);
  useAutoRun(key, locked, !!info && past === null && !missing.length, runRef);
  useEffect(() => { if (spec.auto && info && past === null && !missing.length && !started.current && !autoRan.has(key) && runRef.current) { autoRan.add(key); runRef.current(); } }, [past, info]);       // /work:<name> is a direct command: no approval question
  const settle = (r, title) => { setRun(r); setSt(r.status === "done" ? "done" : r.status === "stopped" ? "skip" : "error"); if (r.status === "stopped") setErr("Stopped."); else if (r.status !== "done") setErr(r.err || "The workflow failed."); return title; };
  const finish = (r, title) => {
    settle(r, title);
    if (onSend && !quiet) onSend(r.status === "done" ? "Result of the workflow “" + title + "”:\n\n" + ((r.result && r.result.text) || "(it finished without text output)") : "The workflow “" + title + "” failed: " + (r.err || "unknown error"));
  };
  useEffect(() => {                                     // reopened chat: show the last run; one still going is followed (its result is not sent again)
    if (!past || !info || started.current) return; autoRan.add(key); setSt(ST_OF[past.status] || "error");
    let on = true;
    nodeHost.workGet(info.id, past.id).then((r) => { if (!on || !r) return; setRun(r); if (r.err && r.status !== "done") setErr(r.err);
      if (r.status !== "queued" && r.status !== "running") setSt(ST_OF[r.status] || "error");               // the list said "running" but the record says it ended (or was cut off)
      if (r.status === "queued" || r.status === "running") nodeHost.workFollow(info.id, past.id, (x) => on && setRun(x)).then((x) => { if (on) settle(x, info.title); }).catch(() => {}); }).catch(() => {});
    return () => { on = false; };
  }, [past, info]);
  if (!info) return html`<div class="rc wf k-trigger"><${RunHead} icon="flow" kind="k-trigger" title=${spec.id} sub="Workflow"/>${info === null && html`<${CardGone} err=${ierr} what="This workflow no longer exists." retry=${retry}/>`}</div>`;
  const dis = st === "busy" || locked, set = (f, x) => setV((c) => ({ ...c, [f.name]: x }));
  const go = async () => {
    if (missing.length || st === "busy" || locked) return; started.current = true; autoRan.add(key); setSt("busy"); setErr(""); setRun(null); setT0(Date.now() / 1000);
    try { finish(await nodeHost.workRun(info.id, Object.fromEntries(ins.map((f) => [f.name, val(f)])), String(spec.text || ""), setRun, key), info.title); }
    catch (e) { setErr(e.message || String(e)); setSt("error"); }
  };
  runRef.current = () => { go(); };
  const rn = (run && run.nodes) || {}, nst = (n) => (rn[n.id] && rn[n.id].status) || (st === "busy" || run ? (st === "busy" ? "queued" : "") : ""), fin = steps.filter((n) => WF_DONE.includes(nst(n))).length, okN = steps.filter((n) => nst(n) === "ok").length;
  const pct = st === "done" ? 100 : steps.length ? Math.round((fin / steps.length) * 100) : 0, began = (run && run.started) || t0, clock = began ? fmtDur(Math.max(0, ((run && run.ended) || (st === "busy" ? now : began)) - began)) : "";
  const text = run && run.result && run.result.text, sub = "Workflow · " + steps.length + " step" + (steps.length === 1 ? "" : "s") + (run && steps.length ? " · " + okN + " done" : "");
  const stl = missing.length && st === "wait" ? "need" : st, logId = logNode || Object.keys(rn).find((k) => rn[k].status === "running") || [...steps].reverse().map((x) => x.id).find((k) => rn[k] && rn[k].logfile) || "";
  return html`<div class=${"rc wf k-trigger " + st}>
    <header class="rc-h"><span class="nico k-trigger">${Ic("flow", 16)}</span><div class="grow" style="min-width:0"><div class="nt">${info.title}</div><div class="ns">${sub}</div></div>
      <span class="wf-clock" title="Elapsed">${clock && html`${Ic("clock", 12)}${clock}`}</span>${ST_LABEL[stl] && html`<span class=${"rc-st " + stl}><i></i>${ST_LABEL[stl]}</span>`}</header>
    ${info.description && html`<p class="rc-d">${info.description}</p>`}
    ${steps.length > 0 && html`<div class="wf-track" role="list">${steps.map((n, i) => { const s = nst(n), r = rn[n.id], d = nodeSecs(r, now);
      return html`${i > 0 && html`<span class=${"wf-ln" + (WF_DONE.includes(nst(steps[i - 1])) ? " on" : "")} aria-hidden="true"><i></i></span>`}<button type="button" role="listitem" class=${"wf-n " + s} onClick=${() => { setLogNode(n.id); setLogOn(true); }} title=${(r && r.error) || n.title + " (click for its log)"}>
        <span class="wf-ic">${s === "ok" ? Ic("check", 13) : s === "error" ? Ic("x", 13) : s === "stopped" ? Ic("stop", 11) : Ic(stepIcon(n.type), 13)}</span><span class="wf-nm" title=${n.title}>${n.title}</span><span class="wf-d">${d != null && s !== "queued" ? fmtDur(d) : s ? WF_NAME[s] || "" : ""}</span></button>`; })}</div>`}
    <div class=${"wf-prog" + (st === "busy" ? " live" : "")} role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${pct}><span style=${"width:" + pct + "%"}></span></div>
    ${ins.length > 0 && html`<div class="rc-grid">${ins.map((f) => html`<${RunField} f=${f} val=${val} set=${set} dis=${dis}/>`)}</div>`}
    ${err && html`<div class="werr rc-pad">${Ic("alert", 14)}<span>${err}</span></div>`}
    ${text && html`<div class=${"wf-res" + (resOpen ? " open" : "")}><div class="wf-resh"><button type="button" class="wf-rt" aria-expanded=${resOpen} onClick=${() => setResOpen(!resOpen)}>${Ic(resOpen ? "down" : "right", 12)} Result${run.result.title ? html` <span class="mute">${run.result.title}</span>` : ""}</button><span class="grow"></span>
        <button type="button" class="btn sm" title="Copy the result" onClick=${() => navigator.clipboard.writeText(text).then(() => toast("Copied"), () => toast("Could not copy"))}>${Ic("copy", 12)} Copy</button>${onSend && quiet && html`<button type="button" class="btn sm" title="Hand the result to Claude" onClick=${() => onSend("Result of the workflow “" + info.title + "”:\n\n" + text)}>${Ic("send", 12)} Send to Claude</button>`}</div>
      <div class="wf-resb"><div class="wf-resi"><div class="wres"><${Md} text=${text}/></div></div></div></div>`}
    ${st === "done" && !text && html`<p class="rc-note mute small" style="margin-left:12px">It finished without text output. Add an Output node to choose what it answers.</p>`}
    ${logOn && run && run.id && (logId ? html`<${RunLog} gkey=${run.id + logId} live=${st === "busy"} get=${(after) => nodeHost.log(info.id, run.id, logId, after)}/>` : html`<div class="mute small rc-pad">No node has a log yet.</div>`)}
    <div class=${"rc-foot wf-foot" + (st === "wait" && !missing.length && !locked ? " ask" : "")}>
      <span class="grow small wf-msg">${locked ? "Writing…" : missing.length ? "Fill in: " + missing.join(", ") : st === "wait" ? (spec.auto ? "Fill in the values, then run." : nodeHost.bypass() ? "Bypass mode: runs without asking." : "Runs this workflow on this computer. Check the values, then approve.") : st === "busy" ? "Running" + (quiet ? "." : "; the result goes back to the chat.") : st === "skip" ? "Not run." : st === "done" ? (quiet ? "Finished." : "The result went back to the chat.") : ""}</span>
      ${run && run.id && st !== "wait" && html`<button type="button" class=${"btn sm" + (logOn ? " on" : "")} onClick=${() => setLogOn(!logOn)}>${Ic("terminal", 12)} Log</button>`}
      <a class="btn sm" href=${"#/works/" + info.id}>${Ic("flow", 12)} Open in Works</a>
      ${st === "busy" && run && run.id && nodeHost.stop && html`<button type="button" class="btn sm bad" onClick=${() => nodeHost.stop(run.id)}>${Ic("stop", 12)} Stop</button>`}
      ${st === "wait" && !missing.length && !locked && !spec.auto && html`<button type="button" class="btn sm" onClick=${() => { autoRan.add(key); setSt("skip"); }}>Decline</button>`}
      ${st === "skip" || st === "done" || st === "error" ? html`<button type="button" class="btn sm" disabled=${locked || missing.length > 0} onClick=${go}>${Ic("refresh", 12)} Run again</button>`
        : html`<button type="button" class="btn sm acc" disabled=${locked || st === "busy" || missing.length > 0} onClick=${go}>${Ic("play", 12)} ${st === "busy" ? "Running…" : spec.auto ? "Run" : "Approve and run"}</button>`}</div></div>`;
}
