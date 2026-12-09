// The code box shared by Notebook cells and Data Studio: coloured text under a transparent textarea, a completion list and AI ghost text,
// its own undo / redo history and (Data Studio) a find / replace bar.
import { html, useState, useEffect, useLayoutEffect, useRef, useMemo } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast } from "./ui.js";
import { useHl, colorize, esc, findAll } from "./code.js";

// ---------- the code box: coloured text under a transparent textarea, with code intelligence in two layers:
// 1) a completion list as you type (like Jupyter/Kaggle): names from this notebook appear at once, and the live kernel's answer (DataFrame columns,
//    module members, methods) replaces them a moment later. Free, no model. Up/Down move, Tab or Enter accept, Esc closes, Tab on a word opens it.
// 2) AI inline suggestion (grey text) once you pause and no list is open: cached, never while deleting, trimmed as you type the same letters.
// Undo / redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y): the box keeps its own history. The browser's history broke on every change made by code
// (Tab, a completion, AI text, find / replace): Ctrl+Z then did nothing or jumped far back. Typing merges into one step per burst; a change that
// comes from outside (replace all in the notebook, the AI writing the cell) is one step too. HIST (optional) is an object that keeps the history
// when the box is re-mounted or shows another document (a notebook cell scrolled away, a Data Studio tab switch).
export const WORD = /[A-Za-z_][A-Za-z0-9_]*$/;
export const IDENT = /[A-Za-z_][A-Za-z0-9_]{2,}/g, TRIG = /[A-Za-z0-9_.]$/;
export const KW = ["import", "from", "return", "lambda", "class", "def", "print", "range", "len", "enumerate", "isinstance", "Exception", "True", "False", "None", "with", "while", "continue", "break", "yield", "global", "assert", "raise", "except", "finally", "elif", "else", "for", "if", "in", "not", "and", "or", "pass", "try", "sum", "min", "max", "sorted", "zip", "list", "dict", "set", "tuple", "str", "int", "float", "open", "type"];
const lru = new Map(), KIND_IC = { function: "ƒ", method: "ƒ", class: "C", module: "M", instance: "v", statement: "v", keyword: "k", property: "p", path: "/" };
const HIST_MAX = 300, HIST_CHARS = 8e6, MERGE_MS = 1000;
const isMacK = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const histKind = (t) => !t ? "other" : t === "insertText" ? "type" : t.startsWith("delete") && !t.includes("Cut") ? "del" : "other";
let metrics = null;
const measure = (ta) => {
  const cs = getComputedStyle(ta), key = cs.font;
  if (!metrics || metrics.key !== key) { const c = document.createElement("canvas").getContext("2d"); c.font = key; metrics = { key, cw: c.measureText("MMMMMMMMMM").width / 10, lh: parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.55 }; }
  return { ...metrics, pl: parseFloat(cs.paddingLeft) || 0, pt: parseFloat(cs.paddingTop) || 0, pr: parseFloat(cs.paddingRight) || 0 };
};
// where character POS of V sits in the textarea: px from its top-left corner (lines wrap at the box width unless NOWRAP)
const caretXY = (ta, v, pos, nowrap) => {
  const m = measure(ta), cols = nowrap ? 1e9 : Math.max(8, Math.floor((ta.clientWidth - m.pl - m.pr) / m.cw)), ls = v.slice(0, pos).split("\n");
  let rows = 0; for (let i = 0; i < ls.length - 1; i++) rows += Math.max(1, Math.ceil(ls[i].length / cols));
  const last = ls[ls.length - 1].length; rows += Math.floor(last / cols);
  return { m, top: m.pt + rows * m.lh, left: m.pl + (last % cols) * m.cw };
};
const scrollerOf = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowY; if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight + 1) return p; } return null; };
// bring the caret into view after an undo or a replace far from where you look (the textarea never scrolls itself: its box is as tall as the text)
const revealCaret = (ta, v, pos, nowrap) => {
  const { m, top, left } = caretXY(ta, v, pos, nowrap), r = ta.getBoundingClientRect(), sc = scrollerOf(ta);
  if (!sc) return;
  const v0 = sc.getBoundingClientRect(), y = r.top + top - v0.top, x = r.left + left - v0.left;
  if (y < 8 || y + m.lh > v0.height - 8) sc.scrollTop += y - v0.height / 3;
  if (nowrap && (x < 40 || x > sc.clientWidth - 40)) sc.scrollLeft = Math.max(0, sc.scrollLeft + x - sc.clientWidth / 3);
};

const SYNC_HL = 4500;
export function CodeBox({ value, onChange, lang, onKey, suggest, delay, autofocus, initCaret, label, words, complete, intel, marks, onAi, placeholder, nowrap, signature, hist, find }) {
  const h = useHl(), ta = useRef(), tm = useRef(), cm = useRef(), tick = useRef(0), cur = useRef(value), [ghost, setGhostS] = useState({ at: 0, text: "" }), [pop, setPopS] = useState(null), [tip, setTip] = useState(null), sigs = useRef(new Map());
  const gh = useRef(ghost), pp = useRef(null), setGhost = (g) => { gh.current = g; setGhostS(g); }, setPop = (x) => { pp.current = x; setPopS(x); };
  useLayoutEffect(() => {
    if (!autofocus || !ta.current) return;
    ta.current.focus({ preventScroll: true });
    if (initCaret != null) { const p = Math.min(ta.current.value.length, Math.max(0, initCaret)); ta.current.setSelectionRange(p, p); }
  }, []);
  useEffect(() => () => { clearTimeout(tm.current); clearTimeout(cm.current); }, []);
  cur.current = value;

  // ---- history: steps {t, a, b} = the text and the selection to show there
  const own = useRef({}), H = hist || own.current, pend = useRef(null), preSel = useRef(null), [, bump] = useState(0);
  if (!H.stack) { H.stack = [{ t: value, a: value.length, b: value.length }]; H.i = 0; H.kind = null; H.at = 0; H.last = value; }
  else if (value !== H.last) rec(value, "ext");
  function rec(t, kind, after) {
    H.last = t;
    if (t === H.stack[H.i].t) return;
    const now = Date.now(), merge = (kind === "type" || kind === "del") && H.kind === kind && now - H.at < MERGE_MS && H.i > 0;
    H.stack.length = H.i + 1;
    if (!merge && preSel.current && kind !== "ext") Object.assign(H.stack[H.i], preSel.current);   // undo lands where the caret was before this edit
    const p = H.stack[H.i], e = { t, a: after ? after.a : Math.min(p.a, t.length), b: after ? after.b : Math.min(p.b, t.length) };
    if (merge) H.stack[H.i] = e; else { H.stack.push(e); H.i++; }
    let size = 0; for (const x of H.stack) size += x.t.length;
    while (H.stack.length > 2 && (H.stack.length > HIST_MAX || size > HIST_CHARS)) { size -= H.stack.shift().t.length; H.i--; }
    H.kind = kind === "ext" ? null : kind; H.at = now;
  }
  const emit = (v, kind, after) => { rec(v, kind, after); onChange(v); };
  const snap = () => { const t = ta.current; if (t) preSel.current = { a: t.selectionStart, b: t.selectionEnd }; };
  const go = (d) => {
    const j = H.i + d; if (j < 0 || j >= H.stack.length) return;
    H.i = j; H.kind = null; const s = H.stack[j]; H.last = s.t;
    pend.current = { a: Math.min(s.a, s.t.length), b: Math.min(s.b, s.t.length), show: true };
    tick.current++; clearTimeout(tm.current); setPop(null); setGhost({ at: 0, text: "" }); setTip(null);
    onChange(s.t); bump((n) => n + 1);
  };
  useLayoutEffect(() => {                                                   // the selection of an undo / redo / replace, once the text is in the box
    const t = ta.current, p = pend.current;
    if (!t || !p || t.value !== H.last) return;
    pend.current = null;
    if (document.activeElement === t || p.focus) { if (p.focus) t.focus({ preventScroll: true }); t.setSelectionRange(p.a, p.b); }
    if (p.show) revealCaret(t, t.value, p.b, nowrap);
  });

  // ---- find / replace of this box (Data Studio; the notebook has one bar for all its cells)
  const [fo, setFo] = useState(null), fIn = useRef(), fJump = useRef(false);
  const fm = useMemo(() => (fo && fo.q ? findAll(value, fo.q, fo.cs, fo.rx) : { m: [] }), [fo && fo.q, fo && fo.cs, fo && fo.rx, value]);
  const fCur = fo && fm.m.length ? Math.min(fo.i, fm.m.length - 1) : -1;
  const openFind = (rep) => {
    const t = ta.current, sel = t && t.selectionEnd > t.selectionStart ? value.slice(t.selectionStart, t.selectionEnd) : "";
    const q = sel && !sel.includes("\n") && sel.length < 200 ? sel : fo ? fo.q : "";
    const at = t ? t.selectionStart : 0, m = q ? findAll(value, q, fo && fo.cs, false).m : [], i = Math.max(0, m.findIndex(([a]) => a >= at));
    setFo({ q, r: fo ? fo.r : "", cs: fo ? fo.cs : false, rx: sel ? false : fo ? fo.rx : false, i, rep: rep || (fo && fo.rep) }); fJump.current = true;
    requestAnimationFrame(() => { if (fIn.current) { fIn.current.focus(); fIn.current.select(); } });
  };
  const closeFind = () => { const x = fm.m[fCur], t = ta.current; setFo(null); if (t) { t.focus({ preventScroll: true }); if (x) t.setSelectionRange(x[0], x[1]); } };
  const fStep = (d) => { if (!fm.m.length) return; fJump.current = true; setFo((f) => ({ ...f, i: (fCur + d + fm.m.length) % fm.m.length })); };
  const fReplace = () => {
    const x = fm.m[fCur]; if (!x) return;
    const piece = value.slice(x[0], x[1]), by = fo.rx ? piece.replace(new RegExp(fm.re.source, fm.re.flags.replace("g", "")), fo.r) : fo.r;
    const nv = value.slice(0, x[0]) + by + value.slice(x[1]), next = findAll(nv, fo.q, fo.cs, fo.rx).m.findIndex(([a]) => a >= x[0] + by.length);
    snap(); emit(nv, "other", { a: x[0], b: x[0] + by.length });
    fJump.current = true; setFo((f) => ({ ...f, i: next < 0 ? 0 : next }));
  };
  const fReplaceAll = () => {
    if (!fm.m.length || !fm.re) return;
    const n = fm.m.length; snap(); emit(value.replace(fm.re, fo.rx ? fo.r : () => fo.r), "other");
    toast("Replaced " + n + " match" + (n > 1 ? "es" : ""));
  };
  useLayoutEffect(() => {                                                   // keep the current match in view
    if (!fo || !fJump.current) return;
    fJump.current = false;
    const m = ta.current && ta.current.parentElement.querySelector(".nbj-marks mark.on");
    if (m) m.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [fo, fCur]);
  const allMarks = useMemo(() => (fo ? fm.m.map(([a, b], k) => [a, b, k === fCur]) : marks), [fo, fm.m, fCur, marks]);

  // large cells (>4.5 KB) debounce highlight.js while typing so every keystroke stays < 1 ms (plain escaped text has identical layout)
  const big = value.length > SYNC_HL && !ghost.text;
  const [slow, setSlow] = useState(() => (value.length > SYNC_HL ? { v: value, l: lang, h, out: colorize(h, lang, value) } : { v: null, l: "", h: null, out: "" }));
  useEffect(() => {
    if (!big) return;
    if (slow.v === value && slow.l === lang && slow.h === h) return;
    const id = setTimeout(() => setSlow({ v: value, l: lang, h, out: colorize(h, lang, value) }), 110);
    return () => clearTimeout(id);
  }, [big, value, lang, h]);
  const hl = useMemo(() => {
    const g = ghost.text ? '<span class="nbj-ghost">' + esc(ghost.text) + "</span>" : "";
    if (!g) {
      if (!big) return colorize(h, lang, value);
      return slow.v === value && slow.l === lang && slow.h === h ? slow.out : esc(value);
    }
    if (ghost.at >= value.length) return colorize(h, lang, value) + g;
    return colorize(h, lang, value.slice(0, ghost.at)) + g + colorize(h, lang, value.slice(ghost.at));
  }, [h, lang, value, ghost, big, slow]);
  const mk = useMemo(() => { if (!allMarks || !allMarks.length) return ""; let o = "", at = 0; for (const [a, b, on] of allMarks) { if (a < at || b > value.length) continue; o += esc(value.slice(at, a)) + "<mark" + (on ? ' class="on"' : "") + ">" + esc(value.slice(a, b)) + "</mark>"; at = b; } return o + esc(value.slice(at)) + "\n"; }, [allMarks, value]);
  const localItems = (before) => {                           // names used in this notebook that start with the word being typed (not after a dot: that is the kernel's job)
    const m = WORD.exec(before); if (!m || !words || m[0].length < 1 || before[before.length - m[0].length - 1] === ".") return null;
    const w = m[0], out = [], lw = w.toLowerCase();
    for (const x of words()) if (x.length > w.length && (x.startsWith(w) || (w.length > 1 && x.toLowerCase().startsWith(lw)))) { out.push({ t: x, k: "" }); if (out.length >= 30) break; }
    return out.length ? { items: out, start: before.length - w.length, end: before.length, sel: 0 } : null;
  };
  const openList = (v, at, now) => {
    const before = v.slice(0, at), my = ++tick.current;
    const loc = localItems(before); if (loc) setPop(loc); else if (!now) setPop(null);
    clearTimeout(cm.current);
    if (!complete || /^\s*[%!]/.test(before.split("\n").pop())) return;
    cm.current = setTimeout(async () => {
      let r; try { r = await complete(v, at); } catch (e) { return; }
      if (tick.current !== my || !ta.current || ta.current.value !== v || ta.current.selectionStart !== at) return;
      const pre = v.slice(r.start, at), keep = pre.startsWith("_") || before.endsWith("._") ? () => true : (m) => !m.t.split(".").pop().startsWith("_");
      const ms = ((r && r.matches) || []).filter(keep).slice(0, 40);
      if (!ms.length) { if (!loc) setPop(null); return; }
      if (now && ms.length === 1) { accept({ items: ms, start: r.start, end: at, sel: 0 }, 0, v); return; }
      setPop({ items: ms, start: r.start, end: at, sel: 0 });
    }, now ? 0 : 70);
  };
  // signature help: while the cursor is inside f( ... ), show f's parameters with the one being typed in bold (signature(code, pos) asks the kernel or the SQL table)
  const callAt = (v, at) => {
    let d = 0, commas = 0, i = at - 1, q = "";
    for (; i >= 0 && at - i < 2500; i--) { const c = v[i]; if (q) { if (c === q && v[i - 1] !== "\\") q = ""; continue; } if (c === '"' || c === "'") q = c; else if (c === ")" || c === "]" || c === "}") d++; else if (c === "(" || c === "[" || c === "{") { if (d === 0) break; d--; } else if (c === "," && d === 0) commas++; }
    return i >= 0 && v[i] === "(" ? { open: i, arg: commas } : null;
  };
  const showTip = (v, at) => {
    if (!signature) return;
    const c = callAt(v, at); if (!c) { setTip((t) => (t ? null : t)); return; }
    const key = v.slice(Math.max(0, c.open - 60), c.open), hit = sigs.current.get(key);
    const put = (r) => { if (r && r.sig) setTip({ ...r, open: c.open, arg: c.arg }); else setTip(null); };
    if (hit !== undefined) { put(hit); return; }
    signature(v.slice(0, c.open), c.open).then((r) => { sigs.current.set(key, r || null); if (ta.current && ta.current.selectionStart === at) put(r); }).catch(() => {});
  };
  const accept = (p, i, v0) => {
    const it = p.items[i], v = (v0 != null ? v0 : cur.current), nv = v.slice(0, p.start) + it.t + v.slice(p.end), at = p.start + it.t.length;
    tick.current++; setPop(null); setGhost({ at: 0, text: "" }); snap(); emit(nv, "other", { a: at, b: at });
    requestAnimationFrame(() => { if (ta.current) { ta.current.selectionStart = ta.current.selectionEnd = at; showTip(nv, at); } });
  };
  const change = (v, at, kind, hk) => {
    const prev = gh.current, was = cur.current; tick.current++; clearTimeout(tm.current);
    if (at == null) at = v.length;
    emit(v, hk || histKind(kind), { a: at, b: at });
    const typed = v.length - was.length, ins = (kind || "").startsWith("insert");
    if (prev.text && kind === "insertText" && typed > 0 && at === prev.at + typed && v.slice(prev.at, at) === prev.text.slice(0, typed) && v.slice(0, prev.at) === was.slice(0, prev.at)) {
      const rest = prev.text.slice(typed); setGhost({ at, text: rest }); if (rest) return;   // typed through the grey text
    } else if (prev.text) setGhost({ at, text: "" });
    if (signature && ins) showTip(v, at); else if (signature && tip && (kind || "").startsWith("delete")) showTip(v, at);
    const rest = v.slice(at).split("\n")[0], eol = !rest.trim(), tailOk = eol || /^[\s)\]}'"`,:;]*$/.test(rest);       // only closing brackets or quotes after the cursor
    if (intel && ins && eol && TRIG.test(v.slice(0, at)) && !/^\s*#/.test(v.slice(0, at).split("\n").pop())) { openList(v, at, false); }
    else if (pp.current && !((kind || "").startsWith("delete") && TRIG.test(v.slice(0, at)))) setPop(null);
    else if (pp.current) openList(v, at, false);
    if (!delay || (kind || "").startsWith("delete") || !tailOk || !suggest || v.slice(0, at).trim().length < 2) return;
    const lines = v.slice(0, at).split("\n"), line = lines[lines.length - 1], prevl = [...lines].slice(0, -1).reverse().find((x) => x.trim()) || "";
    const fresh = !line.trim() && lines.length > 1;                            // a new empty line: only worth asking after a comment or a line ending in ':' (write the block)
    if (fresh && !(/:\s*$/.test(prevl) || /^\s*#/.test(prevl))) return;
    if (/^\s*#/.test(line) && line.trim()) return;                             // typing a comment: wait for the line break
    sched(v, at, fresh ? 280 : Math.max(350, delay - 300));
  };
  // ask the model for grey text at AT once the cursor rests there; Alt+\ forces a request
  const sched = (v, at, wait) => {
    clearTimeout(tm.current);
    const my = tick.current, before = v.slice(0, at), after = v.slice(at);
    tm.current = setTimeout(async () => {
      const t = ta.current;
      if (!t || t.value !== v || t.selectionStart !== at || document.activeElement !== t) return;      // you moved on
      const k = before.slice(-800) + "\u0001" + after.slice(0, 120);
      let s = lru.get(k);
      if (s == null) { onAi && onAi("busy"); try { s = (await suggest(before, after)).replace(/\s+$/, ""); } catch (e) { onAi && onAi("err", e.message); return; } onAi && onAi(s ? "ok" : "none"); lru.set(k, s); if (lru.size > 80) lru.delete(lru.keys().next().value); }
      if (tick.current === my && s) setGhost({ at, text: s });
    }, wait);
  };
  const acceptGhost = (part) => {
    const g = gh.current; if (!g.text) return;
    let t = g.text; if (part) { const m = /^\s*\S+/.exec(t); if (m && m[0].length < t.length) t = m[0]; }
    const v = value.slice(0, g.at) + t + value.slice(g.at), at = g.at + t.length;
    tick.current++; setGhost({ at, text: part && t.length < g.text.length ? g.text.slice(t.length) : "" }); snap(); emit(v, "other", { a: at, b: at });
    requestAnimationFrame(() => { if (ta.current) ta.current.selectionStart = ta.current.selectionEnd = at; });
  };
  const key = (e) => {
    const p = pp.current, mod = e.metaKey || e.ctrlKey, k = (e.key || "").toLowerCase();
    snap();
    if (mod && !e.altKey && k === "z") { e.preventDefault(); e.stopPropagation(); go(e.shiftKey ? 1 : -1); return; }
    if (mod && !isMacK && !e.altKey && k === "y") { e.preventDefault(); e.stopPropagation(); go(1); return; }
    if (find && mod && k === "f") { e.preventDefault(); e.stopPropagation(); openFind(e.altKey); return; }
    if (find && ((e.ctrlKey && !isMacK && k === "h") || (mod && e.altKey && k === "f"))) { e.preventDefault(); e.stopPropagation(); openFind(true); return; }
    if (find && fo && (k === "f3" || (mod && k === "g"))) { e.preventDefault(); fStep(e.shiftKey ? -1 : 1); return; }
    if (find && fo && e.key === "Escape" && !p && !gh.current.text) { e.preventDefault(); e.stopPropagation(); setFo(null); return; }
    if (p) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); const n = p.items.length; setPop({ ...p, sel: (p.sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n }); return; }
      if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) { e.preventDefault(); accept(p, p.sel); return; }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setPop(null); return; }
    }
    if (e.altKey && (e.key === "\\" || e.key === "]") && !gh.current.text && suggest) { e.preventDefault(); sched(value, e.target.selectionStart, 0); return; }
    if (e.key === "Tab" && !e.shiftKey && gh.current.text) { e.preventDefault(); acceptGhost(false); return; }
    if (e.key === "ArrowRight" && gh.current.text && !e.altKey && !e.shiftKey && e.target.selectionStart === gh.current.at && e.target.selectionEnd === e.target.selectionStart && e.target.selectionStart === value.length) { e.preventDefault(); acceptGhost(false); return; }
    if (e.key === "ArrowRight" && gh.current.text && e.target.selectionStart === gh.current.at && e.altKey) { e.preventDefault(); acceptGhost(true); return; }
    if (e.key === "Escape" && gh.current.text) { e.preventDefault(); e.stopPropagation(); setGhost({ at: 0, text: "" }); return; }
    if (e.key === "Tab" && !e.shiftKey) {
      const t = e.target, a = t.selectionStart, b = t.selectionEnd;
      if (intel && a === b && TRIG.test(value.slice(0, a)) && !/^\s*$/.test(value.slice(0, a).split("\n").pop())) { e.preventDefault(); openList(value, a, true); return; }   // Tab on a word = complete it
      e.preventDefault(); change(value.slice(0, a) + "    " + value.slice(b), a + 4, "insertText", "other"); requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = a + 4; }); return;
    }
    if (/^(arrow|home|end|page)/.test(k)) H.kind = null;                   // moving the caret starts a new undo step
    onKey && onKey(e);
  };
  const beforeInput = (e) => {                                              // Undo / Redo from the browser's menu: ours too
    const t = e.inputType || "";
    if (t === "historyUndo" || t === "historyRedo") { e.preventDefault(); go(t === "historyUndo" ? -1 : 1); return; }
    snap();
  };
  const move = (e) => { if (signature && !pp.current) showTip(cur.current, e.target.selectionStart); if (gh.current.text && e.target.selectionStart !== gh.current.at) setGhost({ at: 0, text: "" }); const p = pp.current; if (p && (e.target.selectionStart !== p.end || e.target.selectionEnd !== p.end)) setPop(null); };
  let box = null;
  if (pop && ta.current) {                                  // below the caret (above it when the screen ends)
    const { m, top: t0, left: l0 } = caretXY(ta.current, value, pop.start, nowrap), top = t0 + m.lh, left = Math.min(l0, Math.max(0, ta.current.clientWidth - 260));
    const r = ta.current.getBoundingClientRect(), up = r.top + top + 230 > innerHeight && r.top + top - m.lh - 230 > 0;
    box = html`<div class="nbj-pop" role="listbox" style=${up ? { left: left + "px", bottom: ta.current.clientHeight - top + m.lh + "px" } : { left: left + "px", top: top + "px" }} onMouseDown=${(e) => e.preventDefault()}>
      ${pop.items.map((it, i) => html`<div key=${it.t} role="option" aria-selected=${i === pop.sel} class=${"nbj-opt" + (i === pop.sel ? " on" : "")} ref=${(el) => { if (el && i === pop.sel) el.scrollIntoView({ block: "nearest" }); }} onClick=${() => { accept(pop, i); if (ta.current) ta.current.focus(); }}>
        <span class=${"nbj-k k-" + (it.k || "x")}>${KIND_IC[it.k] || "·"}</span><span class="nbj-t">${it.t.includes(".") && it.t.startsWith(value.slice(pop.start, pop.end)) ? it.t.slice(it.t.lastIndexOf(".") + 1) : it.t}</span>${it.d && html`<small class="nbj-d">${it.d}</small>`}</div>`)}</div>`;
  }
  let tipEl = null;
  if (tip && ta.current) {
    const { m, top: lineTop, left: l0 } = caretXY(ta.current, cur.current, tip.open, nowrap), left = Math.min(l0, Math.max(0, ta.current.clientWidth - 320)), r = ta.current.getBoundingClientRect(), below = r.top + lineTop < 90;
    const o = tip.sig.indexOf("("), name = o < 0 ? tip.sig : tip.sig.slice(0, o), rest = o < 0 ? "" : tip.sig.slice(o + 1);
    const ps = []; let dd = 0, cur0 = 0, qq = "", k = 0;
    for (; k < rest.length; k++) { const c = rest[k]; if (qq) { if (c === qq) qq = ""; continue; } if (c === '"' || c === "'") qq = c; else if ("([{".includes(c)) dd++; else if (")]}".includes(c)) { if (dd === 0) break; dd--; } else if (c === "," && dd === 0) { ps.push(rest.slice(cur0, k).trim()); cur0 = k + 1; } }
    if (rest.slice(cur0, k).trim()) ps.push(rest.slice(cur0, k).trim());
    const tail = rest.slice(k), act = Math.min(tip.arg, Math.max(0, ps.length - 1));
    tipEl = html`<div class="nbj-tip" role="tooltip" style=${below ? { left: left + "px", top: lineTop + m.lh + 4 + "px" } : { left: left + "px", bottom: ta.current.clientHeight - lineTop + 4 + "px" }}>
      <div class="nbj-sig"><span class="fn">${name}</span>(${ps.map((x, i) => html`${i ? ", " : ""}<span class=${i === act ? "on" : ""}>${x}</span>`)}${tail}</div>${tip.doc && html`<div class="nbj-doc">${tip.doc}</div>`}</div>`;
  }
  let bar = null;
  if (fo) {
    const n = fm.m.length, count = !fo.q ? "" : fm.bad ? "Bad pattern" : n ? (fCur + 1) + " of " + n + (n >= 10000 ? "+" : "") : "No results";
    const set = (p) => { fJump.current = true; setFo((f) => ({ ...f, ...p })); };
    const fKey = (e) => {
      const mod = e.metaKey || e.ctrlKey, k = (e.key || "").toLowerCase();
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); }
      else if (e.key === "Enter" && e.target === fIn.current) { e.preventDefault(); fStep(e.shiftKey ? -1 : 1); }
      else if (e.key === "Enter") { e.preventDefault(); if (mod) fReplaceAll(); else fReplace(); }
      else if (mod && k === "f") { e.preventDefault(); e.stopPropagation(); openFind(e.altKey); }
      else if (k === "f3" || (mod && k === "g")) { e.preventDefault(); fStep(e.shiftKey ? -1 : 1); }
    };
    bar = html`<div class="cb-find" role="search" onKeyDown=${fKey} onPointerDown=${(e) => e.stopPropagation()}>
      <div class="cb-frow"><button type="button" class="ibtn sm" title=${fo.rep ? "Hide replace" : "Replace (" + (isMacK ? "⌥⌘F" : "Ctrl+H") + ")"} aria-label="Toggle replace" aria-expanded=${!!fo.rep} onClick=${() => setFo((f) => ({ ...f, rep: !f.rep }))}>${Ic(fo.rep ? "down" : "right", 12)}</button>
        <input ref=${fIn} class=${fm.bad ? "bad" : ""} placeholder="Find" value=${fo.q} spellcheck="false" aria-label="Find" onInput=${(e) => { const q = e.target.value, at = ta.current ? ta.current.selectionStart : 0, m = q ? findAll(value, q, fo.cs, fo.rx).m : []; set({ q, i: Math.max(0, m.findIndex(([a]) => a >= at)) }); }}/>
        <button type="button" class=${"cb-tg" + (fo.cs ? " on" : "")} title="Match case" aria-pressed=${!!fo.cs} onClick=${() => set({ cs: !fo.cs, i: 0 })}>Aa</button><button type="button" class=${"cb-tg" + (fo.rx ? " on" : "")} title="Regular expression" aria-pressed=${!!fo.rx} onClick=${() => set({ rx: !fo.rx, i: 0 })}>.*</button>
        <span class=${"cb-cnt" + (fo.q && !n ? " none" : "")} title=${fm.bad || ""}>${count}</span>
        <button type="button" class="ibtn sm" title="Previous (Shift+Enter)" aria-label="Previous match" disabled=${!n} onClick=${() => fStep(-1)}>${Ic("up", 13)}</button><button type="button" class="ibtn sm" title="Next (Enter)" aria-label="Next match" disabled=${!n} onClick=${() => fStep(1)}>${Ic("down", 13)}</button>
        <button type="button" class="ibtn sm" title="Close (Esc)" aria-label="Close find" onClick=${closeFind}>${Ic("x", 13)}</button></div>
      ${fo.rep && html`<div class="cb-frow"><span class="cb-sp"></span><input placeholder=${fo.rx ? "Replace ($1 = group 1)" : "Replace"} value=${fo.r} spellcheck="false" aria-label="Replace with" onInput=${(e) => { const r = e.target.value; setFo((f) => ({ ...f, r })); }}/>
        <button type="button" class="btn sm" disabled=${!n} title="Replace this match (Enter)" onClick=${fReplace}>Replace</button><button type="button" class="btn sm" disabled=${!n} title=${"Replace all (" + (isMacK ? "⌘" : "Ctrl+") + "Enter)"} onClick=${fReplaceAll}>All</button></div>`}</div>`;
  }
  return html`<div class=${"nb-src syn" + (nowrap ? " nowrap" : "")}>${bar}${mk && html`<pre class="nbj-marks" aria-hidden="true" dangerouslySetInnerHTML=${{ __html: mk }}></pre>`}<pre aria-hidden="true" dangerouslySetInnerHTML=${{ __html: hl + "\n" }}></pre><textarea ref=${ta} rows="1" wrap=${nowrap ? "off" : undefined} placeholder=${placeholder} spellcheck="false" autocomplete="off" autocapitalize="off" value=${value} onBeforeInput=${beforeInput} onInput=${(e) => change(e.target.value, e.target.selectionStart, e.inputType || "")} onKeyDown=${key} onKeyUp=${move} onClick=${move} onPointerDown=${() => { H.kind = null; }} onBlur=${() => { setGhost({ at: 0, text: "" }); setPop(null); setTip(null); }} aria-label=${label || "Cell source"}></textarea>${box}${tipEl}</div>`;
}
