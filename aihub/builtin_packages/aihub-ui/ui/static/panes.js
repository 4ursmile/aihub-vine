// Editor panes shared by the Notebook workspace and Data Studio: the open tabs in 1-4 panes side by side (row) or stacked (col).
// A layout is { dir: "row" | "col", panes: [{ tabs: [id], cur }], sizes: [fr], act }. Plus the drag helpers: where a dragged tab would land on a
// tab bar or a pane, resizing a split without re-rendering the panes, and a fast exact scroll for long, lazily rendered pages.

// drag a splitter: f(dx, dy) on every move (at most once a frame), done() once at the end; body classes stop text selection and iframes eating the pointer
export function drag(e, axis, f, done) {
  e.preventDefault(); const x0 = e.clientX, y0 = e.clientY, cls = axis === "y" ? "dragging-y" : "dragging";
  document.body.classList.add(cls);
  let raf = 0, last = null;
  const run = () => { raf = 0; if (last) f(last.clientX - x0, last.clientY - y0); };
  const mv = (m) => { last = m; if (!raf) raf = requestAnimationFrame(run); };
  const up = () => { if (raf) { cancelAnimationFrame(raf); run(); } document.body.classList.remove(cls); removeEventListener("pointermove", mv); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); done && done(); };
  addEventListener("pointermove", mv); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}

export const MAXP = 4;
export function normLay(l) {
  l = l || {};
  let ps = (Array.isArray(l.panes) ? l.panes : []).map((p) => { const tabs = [...new Set((p && p.tabs || []).filter((t) => typeof t === "string" && t))]; return { tabs, cur: tabs.includes(p.cur) ? p.cur : tabs[tabs.length - 1] || "" }; });
  let sz = ps.map((_, i) => (Array.isArray(l.sizes) && +l.sizes[i] > 0 ? +l.sizes[i] : 1)), act = Math.min(Math.max(0, +l.act || 0), Math.max(0, ps.length - 1));
  if (ps.length > 1) {                                                     // an emptied pane goes away (the active one: its neighbour becomes active)
    const keep = ps.map((p) => p.tabs.length > 0), before = keep.slice(0, act).filter(Boolean).length;
    ps = ps.filter((_, i) => keep[i]); sz = sz.filter((_, i) => keep[i]); act = Math.min(keep[act] ? before : Math.max(0, before - 1), Math.max(0, ps.length - 1));
  }
  if (!ps.length) { ps = [{ tabs: [], cur: "" }]; sz = [1]; act = 0; }
  const tot = sz.reduce((a, b) => a + b, 0);                              // fr sizes that sum to less than 1 leave part of the page empty
  sz = sz.map((x) => Math.round((x * sz.length / tot) * 1000) / 1000);
  return { dir: l.dir === "col" ? "col" : "row", panes: ps, sizes: sz, act };
}
export const mapLay = (l, f) => ({ ...l, panes: l.panes.map((p) => ({ tabs: p.tabs.map(f), cur: p.cur && f(p.cur) })) });
export const filterLay = (l, ok) => ({ ...l, panes: l.panes.map((p) => ({ tabs: p.tabs.filter(ok), cur: ok(p.cur) ? p.cur : "" })) });
export const openLay = (l, p, pi) => {
  const j = l.panes.findIndex((x) => x.tabs.includes(p));
  if (j >= 0) return { ...l, act: j, panes: l.panes.map((x, k) => (k === j ? { ...x, cur: p } : x)) };
  const t = pi == null || !l.panes[pi] ? l.act : pi;
  return { ...l, act: t, panes: l.panes.map((x, k) => (k === t ? { tabs: [...x.tabs, p], cur: p } : x)) };
};
export const moveLay = (l, p, to, idx) => {                                // P (open or not) into pane TO at IDX (end when null)
  const ps = l.panes.map((x) => ({ ...x, tabs: [...x.tabs] })), from = ps.findIndex((x) => x.tabs.includes(p));
  if (!ps[to]) return l;
  if (from >= 0) { const fi = ps[from].tabs.indexOf(p); ps[from].tabs.splice(fi, 1); if (from === to && idx != null && idx > fi) idx--; }
  const t = ps[to].tabs; t.splice(idx == null || idx > t.length ? t.length : Math.max(0, idx), 0, p); ps[to].cur = p;
  return { ...l, panes: ps, act: to };
};
export const sideDir = (side) => (side === "left" || side === "right" ? "row" : "col");
export const canSplit = (l, side) => l.panes.length < MAXP && (l.panes.length < 2 || l.dir === sideDir(side));
export const splitLay = (l, p, at, side) => {                              // a new pane with P on SIDE of pane AT (null: this split is not possible)
  if (!canSplit(l, side) || !l.panes[at]) return null;
  const ps = l.panes.map((x) => ({ ...x, tabs: x.tabs.filter((t) => t !== p) })), sz = [...l.sizes], ins = side === "left" || side === "top" ? at : at + 1, half = (sz[at] || 1) / 2;
  sz[at] = half; ps.splice(ins, 0, { tabs: [p], cur: p }); sz.splice(ins, 0, half);
  return { dir: sideDir(side), panes: ps, sizes: sz, act: ins };
};
export const joinLay = (l) => ({ ...l, panes: [{ tabs: l.panes.flatMap((x) => x.tabs), cur: l.panes[l.act].cur }], sizes: [1], act: 0 });

// the grid of a layout: tab bars on row 1 of each pane, bodies below, 5 px grips between the panes
export const GRIP = 5;
export function layGrid(lay) {
  const row = lay.dir === "row";
  const tracks = (sz) => sz.map((x) => "minmax(0," + x + "fr)");
  const style = row ? "grid-template-columns:" + tracks(lay.sizes).join(" " + GRIP + "px ") + ";grid-template-rows:auto minmax(0,1fr)"
    : "grid-template-columns:minmax(0,1fr);grid-template-rows:" + tracks(lay.sizes).map((t) => "auto " + t).join(" " + GRIP + "px ");
  return {
    row, style,
    area: (i, part) => (row ? "grid-column:" + (2 * i + 1) + ";grid-row:" + part : "grid-column:1;grid-row:" + (3 * i + part)),
    gripArea: (k) => (row ? "grid-column:" + (2 * k + 2) + ";grid-row:1 / 3" : "grid-column:1;grid-row:" + (3 * k + 3)),
    template: (sz) => (row ? { gridTemplateColumns: tracks(sz).join(" " + GRIP + "px ") } : { gridTemplateRows: tracks(sz).map((t) => "auto " + t).join(" " + GRIP + "px ") }),
  };
}
// resize the split between panes K and K+1 of EL (the grid): the grid template changes directly while you drag (the panes are not
// re-rendered on every move: a big notebook made that stutter), COMMIT(sizes) once at the end
export function gripDrag(e, el, lay, k, commit) {
  if (!el) return;
  const g = layGrid(lay), r = el.getBoundingClientRect(), s0 = [...lay.sizes], tot = s0.reduce((a, b) => a + b, 0), np = s0.length;
  const ppf = Math.max(1, ((g.row ? r.width : r.height) - (np - 1) * GRIP) / tot), min = 160 / ppf, pair = s0[k] + s0[k + 1], lo = Math.min(min, pair / 2);
  let sz = s0;
  drag(e, g.row ? "x" : "y", (dx, dy) => {
    const a = Math.max(lo, Math.min(pair - lo, s0[k] + (g.row ? dx : dy) / ppf));
    sz = s0.map((v, j) => (j === k ? a : j === k + 1 ? pair - a : v));
    Object.assign(el.style, g.template(sz));
  }, () => { if (sz !== s0) commit(sz.map((x) => Math.round(x * 1000) / 1000)); });
}
// where a dragged tab lands on a tab bar: the index of the tab whose middle is right of the pointer (the end when none)
export function barIndex(e, bar, sel = ".sq-tab") {
  const els = bar.querySelectorAll(sel);
  for (let k = 0; k < els.length; k++) { const r = els[k].getBoundingClientRect(); if (e.clientX < r.left + r.width / 2) return k; }
  return els.length;
}
// which part of a pane the pointer is over: an edge (split there) or the middle (move into it). An edge that cannot split is the middle.
export function zoneSide(e, el, lay) {
  const r = el.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height, m = Math.min(x, 1 - x, y, 1 - y);
  const side = m > 0.22 ? "center" : m === x ? "left" : m === 1 - x ? "right" : m === y ? "top" : "bottom";
  return side !== "center" && !canSplit(lay, side) ? "center" : side;
}

// ---------- fast, exact scrolling of a long page whose parts render lazily (content-visibility). A browser smooth scroll aims at a fixed
// offset; the cells it passes render on the way, change size, and it stops short or overshoots. glide() measures the target again every frame,
// covers a long way in one quick jump plus a short glide, and holds the exact spot until the layout around it settles. Wheel, touch or a key stops it.
const glides = new WeakMap();
const reduced = () => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.hasAttribute("data-lite"); } catch (e) { return false; } };
export const stopGlide = (sc) => { const g = sc && glides.get(sc); if (g) g(); };
// PLACE(r, v) -> where the top of EL should be, in px from the top of the scroller's view (r, v: their client rects); null = it may stay where it is
// EL may be a function that returns the element (it can be re-rendered on the way, e.g. the highlighted match of a find)
export function glide(sc, el, place, opts = {}) {
  if (!sc || !el) return;
  stopGlide(sc);
  const E = typeof el === "function" ? el : () => el;
  const want = () => {
    const x = E();
    if (!x || !x.isConnected || !sc.isConnected) return null;
    const r = x.getBoundingClientRect(), v = sc.getBoundingClientRect(), p = place(r, v);
    if (p == null) return sc.scrollTop;
    return Math.max(0, Math.min(sc.scrollHeight - sc.clientHeight, Math.round(sc.scrollTop + r.top - v.top - p)));
  };
  let to = want(); if (to == null) return;
  let raf = 0, t0 = 0, from = sc.scrollTop, still = 0, hold = 0, lastTo = to, done = false;
  const off = () => { if (done) return; done = true; cancelAnimationFrame(raf); glides.delete(sc); sc.removeEventListener("wheel", off); sc.removeEventListener("touchstart", off); sc.removeEventListener("pointerdown", onDown); removeEventListener("keydown", onKey, true); };
  const onDown = (e) => { if (e.target === sc) off(); };                  // the scrollbar
  const onKey = (e) => { if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key)) off(); };
  glides.set(sc, off);
  sc.addEventListener("wheel", off, { passive: true }); sc.addEventListener("touchstart", off, { passive: true }); sc.addEventListener("pointerdown", onDown); addEventListener("keydown", onKey, true);
  const vh = sc.clientHeight || 600, far = Math.abs(to - from);
  const instant = opts.instant || reduced() || far < 2;
  if (!instant && far > vh * 2) { from = to - Math.sign(to - from) * vh * 0.9; sc.scrollTop = from; }  // a long way: jump to just before it, glide the rest
  const dur = instant ? 0 : Math.min(opts.max || 260, 110 + Math.sqrt(Math.abs(to - from)) * 4.5);
  const step = (now) => {
    if (done) return;
    if (!t0) t0 = now;
    const g = want(); if (g == null) return off();
    const t = dur ? Math.min(1, (now - t0) / dur) : 1, k = 1 - Math.pow(1 - t, 3);
    sc.scrollTop = t < 1 ? from + (g - from) * k : g;
    if (t < 1) { raf = requestAnimationFrame(step); return; }
    // landed: stay on the exact spot while the cells around it render (their real sizes move it), up to ~half a second
    still = Math.abs(g - lastTo) < 1 && Math.abs(sc.scrollTop - g) < 1 ? still + 1 : 0; lastTo = g;
    if (still >= 3 || ++hold > 30) { off(); opts.done && opts.done(); return; }
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}
