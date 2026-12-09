// Small UI primitives: toast stack, popover, segmented control with a sliding indicator, switch, modal, collapse, skeleton.
import { html, useState, useEffect, useRef, useLayoutEffect } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";

// ---------- Esc stack: only the top-most layer (modal, popover, zoom, drawer) reacts to Esc
const layers = [];
export const escPush = (fn) => { const o = { fn }; layers.push(o); return () => { const i = layers.indexOf(o); if (i >= 0) layers.splice(i, 1); }; };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && layers.length && !e.defaultPrevented) layers[layers.length - 1].fn(e); });
// setInterval that sleeps while the tab is hidden and fires once when it comes back; `ms` null = off. The callback is read fresh on every tick.
export function useInterval(fn, ms) {
  const f = useRef(); f.current = fn;
  useEffect(() => {
    if (ms == null) return;
    const tick = () => { if (!document.hidden) f.current(); }, t = setInterval(tick, ms);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", tick); };
  }, [ms]);
}

// ---------- Toast stack: stacked notifications with tone icons, pause-on-hover and smooth exit
let toastSet = null, toastPush = null, toastSeq = 0;
export const setToaster = (f) => { toastSet = f; };
const inferTone = (t) => {
  const s = String(t || "");
  if (/^(copied|saved|stored|done|created|published|installed|uploaded|renamed|reloaded|pulled|pasted|moved|made|applied|alerts saved|memory saved)/i.test(s) || /\b(done|installed|saved|copied|reloaded)\b$/i.test(s)) return "ok";
  if (/^(could not|cannot|failed|error|no such|invalid|missing|unable)/i.test(s) || /\b(failed|error)\b/i.test(s)) return "bad";
  return "info";
};
export const toast = (t, tone) => {
  const text = String(t || "").trim();
  if (!text) { if (toastSet) toastSet(""); return; }
  if (toastPush) { toastPush({ id: ++toastSeq, text, tone: tone || inferTone(text) }); return; }
  if (toastSet) { toastSet(text); clearTimeout(toast.t); toast.t = setTimeout(() => toastSet(""), 3500); }
};
export const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, "bad"); } };

const TOAST_IC = { ok: "check", bad: "alert", warn: "alert", info: "info" };
export function ToastHost() {
  const [items, setItems] = useState([]);
  const timers = useRef(new Map());
  const drop = (id) => {
    const t = timers.current.get(id); if (t) { clearTimeout(t); timers.current.delete(id); }
    setItems((l) => l.map((x) => (x.id === id ? { ...x, out: true } : x)));
    setTimeout(() => setItems((l) => l.filter((x) => x.id !== id)), 180);
  };
  const arm = (id, ms = 3600) => {
    const old = timers.current.get(id); if (old) clearTimeout(old);
    timers.current.set(id, setTimeout(() => drop(id), ms));
  };
  useEffect(() => {
    toastPush = (item) => {
      const ms = item.tone === "bad" ? 5000 : 3600;
      setItems((l) => {
        const dup = l.find((x) => !x.out && x.text === item.text && x.tone === item.tone);
        if (dup) { arm(dup.id, ms); return l; }
        if (l.length >= 4) {
          for (const old of l.slice(0, l.length - 3)) {
            const tm = timers.current.get(old.id);
            if (tm) { clearTimeout(tm); timers.current.delete(old.id); }
          }
        }
        arm(item.id, ms);
        return [...l.slice(-3), item];
      });
    };
    return () => { toastPush = null; timers.current.forEach((t) => clearTimeout(t)); timers.current.clear(); };
  }, []);
  return html`<div class="toast-stack" role="status" aria-live="polite" aria-atomic="false">
    ${items.map((x) => html`<div key=${x.id} class=${"toast t-" + x.tone + (x.out ? " out" : "")}
      onPointerEnter=${() => { const t = timers.current.get(x.id); if (t) { clearTimeout(t); timers.current.delete(x.id); } }}
      onPointerLeave=${() => !x.out && arm(x.id, 1800)}>
      <span class="toast-ic">${Ic(TOAST_IC[x.tone] || "info", 14)}</span>
      <span class="toast-tx">${x.text}</span>
      <button type="button" class="toast-x" aria-label="Dismiss notification" onClick=${() => drop(x.id)}>${Ic("x", 12)}</button>
    </div>`)}</div>`;
}

// Smooth height collapse using CSS grid-template-rows (0fr <-> 1fr); marks collapsed body inert for keyboard safety.
export function Collapse({ open, children, className = "" }) {
  const ref = useRef();
  useEffect(() => { if (ref.current) ref.current.inert = !open; }, [open]);
  return html`<div class=${"col-wrap" + (open ? " open" : "") + (className ? " " + className : "")}><div class="col-in" ref=${ref}>${children}</div></div>`;
}

// Shimmer loading placeholder (respects reduced motion and [data-lite]).
export const Skeleton = ({ lines = 3, wide }) => html`<div class=${"skel-g" + (wide ? " wide" : "")} aria-busy="true" aria-label="Loading">
  ${Array.from({ length: lines }, (_, i) => html`<span class="skel" style=${`width:${i === lines - 1 && lines > 1 ? 62 : i === 0 ? 44 : 100}%`}></span>`)}</div>`;

export function Seg({ items, value, onChange, small }) {
  const ref = useRef(), ready = useRef(false), [ind, setInd] = useState({ l: 0, w: 0, anim: false });
  const sig = items.map((it) => it.id + ":" + it.label).join("|");
  const measure = (anim) => {
    const b = ref.current && ref.current.querySelector('[data-on="1"]');
    if (!b) return;
    const l = b.offsetLeft, w = b.offsetWidth;
    setInd((p) => (p.l === l && p.w === w && p.anim === anim ? p : { l, w, anim }));
  };
  useLayoutEffect(() => {
    measure(ready.current);
    if (!ready.current) requestAnimationFrame(() => { ready.current = true; });
  }, [value, sig]);
  useEffect(() => {
    const el = ref.current; if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(el); return () => ro.disconnect();
  }, [value, sig]);
  return html`<div class=${"seg" + (small ? " sm" : "")} ref=${ref} role="tablist"><i class=${"ind" + (ind.anim ? "" : " no-anim")} style=${`transform:translateX(${ind.l}px);width:${ind.w}px`}></i>
    ${items.map((it) => html`<button role="tab" aria-selected=${it.id === value} data-on=${it.id === value ? "1" : "0"} class=${it.id === value ? "on" : ""} onClick=${() => onChange(it.id)}>${it.icon && Ic(it.icon, 14)}<span>${it.label}</span></button>`)}</div>`;
}

export function Pop({ open, setOpen, button, children, up = true, align = "left", width }) {
  const ref = useRef(), popRef = useRef();
  useEffect(() => {
    if (!open) return;
    const d = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const off = escPush(() => setOpen(false));
    document.addEventListener("pointerdown", d);
    return () => { document.removeEventListener("pointerdown", d); off(); };
  }, [open]);
  useLayoutEffect(() => {
    const p = popRef.current; if (!open || !p) return;
    p.style.setProperty("--pop-dx", "0px");
    const r = p.getBoundingClientRect(), pad = 10;
    let dx = 0;
    if (r.right > innerWidth - pad) dx = innerWidth - pad - r.right;
    if (r.left + dx < pad) dx = pad - r.left;
    if (dx) p.style.setProperty("--pop-dx", Math.round(dx) + "px");
  }, [open, up, align, width]);
  return html`<div class="pw" ref=${ref}>${button}${open && html`<div ref=${popRef} class=${"pop " + (up ? "up " : "down ") + align} style=${width ? `width:${width}px` : ""}>${children}</div>`}</div>`;
}

export const Switch = ({ on, onChange, label }) => html`<button type="button" class=${"sw" + (on ? " on" : "")} role="switch" aria-checked=${on} aria-label=${label} onClick=${() => onChange(!on)}><i></i></button>`;

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
export function Modal({ children, close, wide }) {
  const cr = useRef(), box = useRef(); cr.current = close;                 // `close` is read through a ref: the Esc handler lives for the whole life of the dialog
  useEffect(() => {
    const prev = document.activeElement, off = escPush(() => cr.current && cr.current());
    const b = box.current; if (b && !b.contains(document.activeElement)) { const f = b.querySelector("input,select,textarea") || b.querySelector(FOCUSABLE); if (f) f.focus(); else { b.tabIndex = -1; b.focus(); } }
    return () => { off(); if (prev && prev.focus && document.contains(prev)) try { prev.focus(); } catch (e) { /* gone */ } };
  }, []);
  const trap = (e) => {
    if (e.key !== "Tab" || !box.current) return;
    const l = [...box.current.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null);
    if (!l.length) { e.preventDefault(); return; }
    const a = document.activeElement;
    if (e.shiftKey && (a === l[0] || !box.current.contains(a))) { e.preventDefault(); l[l.length - 1].focus(); } else if (!e.shiftKey && (a === l[l.length - 1] || !box.current.contains(a))) { e.preventDefault(); l[0].focus(); }
  };
  return html`<div class="modal" onPointerDown=${(e) => e.target === e.currentTarget && cr.current && cr.current()} onKeyDown=${trap}><div class=${"sheet" + (wide ? " wide" : "")} role="dialog" aria-modal="true" ref=${box}>${children}</div></div>`;
}

// ---------- small form dialogs (replace prompt()/confirm()): ask({title, text, fields, submit, danger}) -> values or null
let asker = () => Promise.resolve(null);
export const ask = (spec) => asker(spec);
// Promise<boolean> replacement for window.confirm: confirmBox({title, text, ok, danger}). Cancel comes first in the tab order, so focus starts there and Esc cancels.
export const confirmBox = async (o) => !!(await ask({ title: o.title || "Are you sure?", text: o.text, submit: o.ok || "OK", danger: !!o.danger, fields: [] }));
export function AskHost() {
  const [q, setQ] = useState(null);
  useEffect(() => { asker = (spec) => new Promise((ok) => setQ({ spec, ok, n: Math.random() })); return () => { asker = () => Promise.resolve(null); }; }, []);
  if (!q) return null;
  const done = (v) => { q.ok(v); setQ(null); };
  return html`<${AskForm} key=${q.n} spec=${q.spec} done=${done}/>`;
}
function AskForm({ spec, done }) {
  const fields = spec.fields || [], [v, setV] = useState(() => Object.fromEntries(fields.map((f) => [f.name, f.value ?? ""]))), first = useRef();
  useEffect(() => { first.current && first.current.focus(); first.current && first.current.select && first.current.select(); }, []);
  const shown = fields.filter((f) => !f.when || f.when(v)), bad = shown.find((f) => f.required && !String(v[f.name] ?? "").trim());
  const submit = (e) => { e.preventDefault(); if (!bad) done(v); };
  return html`<${Modal} close=${() => done(null)}><form onSubmit=${submit}><h1>${spec.title}</h1>${spec.text && html`<p class="sub" style="white-space:pre-line">${spec.text}</p>`}
    ${shown.map((f, i) => html`<div class="field"><label>${f.label}${f.required ? " *" : ""}</label>
      ${f.type === "select" ? html`<select ref=${i === 0 ? first : null} value=${v[f.name]} onChange=${(e) => setV({ ...v, [f.name]: e.target.value })}>${f.options.map((o) => html`<option value=${o.value}>${o.label}</option>`)}</select>`
      : html`<input ref=${i === 0 ? first : null} type="text" maxlength=${f.max || 120} placeholder=${f.placeholder || ""} value=${v[f.name]} onInput=${(e) => setV({ ...v, [f.name]: e.target.value })}/>`}
      ${f.help && html`<span class="mute small">${f.help}</span>`}</div>`)}
    <div class="row" style="margin-top:18px"><span class="grow"></span><button type="button" class="btn" onClick=${() => done(null)}>Cancel</button>
      <button type="submit" class=${"btn " + (spec.danger ? "bad" : "acc")} disabled=${!!bad}>${spec.submit || "OK"}</button></div></form><//>`;
}

// Number box with our own stepper arrows (the browser's spin buttons ignore the theme). Same props as <input>; `style` goes on the wrapper.
export function Num({ style, ...rest }) {
  const el = useRef();
  const bump = (dir) => { const i = el.current; if (!i) return; try { dir > 0 ? i.stepUp() : i.stepDown(); } catch (e) { return; } i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new Event("change", { bubbles: true })); i.focus(); };
  const arrow = (up) => html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d=${up ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"}/></svg>`;
  return html`<span class="numw" style=${style}><input type="number" ref=${el} ...${rest}/>
    <button type="button" class="nb up" tabindex="-1" aria-label="Increase" onMouseDown=${(e) => e.preventDefault()} onClick=${() => bump(1)}>${arrow(true)}</button>
    <button type="button" class="nb dn" tabindex="-1" aria-label="Decrease" onMouseDown=${(e) => e.preventDefault()} onClick=${() => bump(-1)}>${arrow(false)}</button></span>`;
}

// right-click menu at the pointer: items = [label, icon, hint, disabled, fn, danger] or "-" for a separator (falsy items are skipped). Closes on Esc, outside click, scroll, resize.
const tidySeps = (items) => { const out = []; for (const it of items) { if (!it || (it === "-" && (!out.length || out[out.length - 1] === "-"))) continue; out.push(it); } while (out[out.length - 1] === "-") out.pop(); return out; };
export function CtxMenu({ at, items, close }) {
  const r = useRef(), [pos, setPos] = useState({ left: at.x, top: at.y });
  useLayoutEffect(() => { const el = r.current; if (!el) return; const b = el.getBoundingClientRect(); setPos({ left: Math.max(6, Math.min(at.x, innerWidth - b.width - 6)), top: Math.max(6, at.y + b.height > innerHeight - 6 ? at.y - b.height : at.y) }); const f = el.querySelector(".opt:not(:disabled)"); if (f) f.focus({ preventScroll: true }); }, [at]);
  useEffect(() => {
    const off = (e) => { if (r.current && !r.current.contains(e.target)) close(); }, pop = escPush(close), gone = () => close();
    addEventListener("pointerdown", off, true); addEventListener("resize", gone); addEventListener("blur", gone); document.addEventListener("scroll", gone, true);
    return () => { pop(); removeEventListener("pointerdown", off, true); removeEventListener("resize", gone); removeEventListener("blur", gone); document.removeEventListener("scroll", gone, true); };
  }, []);
  const nav = (e) => { if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return; e.preventDefault(); const bs = [...r.current.querySelectorAll(".opt:not(:disabled)")], i = bs.indexOf(document.activeElement); const n = bs[(i + (e.key === "ArrowDown" ? 1 : -1) + bs.length) % bs.length]; if (n) n.focus(); };
  return html`<div ref=${r} class="nbj-ctx optlist" role="menu" style=${pos} onKeyDown=${nav} onContextMenu=${(e) => e.preventDefault()}>${tidySeps(items).map((it, k) => it === "-" ? html`<div key=${k} class="nbj-ctxsep" role="separator"></div>`
    : html`<button key=${k} class=${"opt" + (it[5] ? " bad" : "")} role="menuitem" disabled=${it[3]} onClick=${() => { close(); it[4](); }}><span class="oi">${Ic(it[1], 14)}</span><span class="grow">${it[0]}</span>${it[2] && html`<kbd>${it[2]}</kbd>`}</button>`)}</div>`;
}
// where a menu opened by the keyboard (ContextMenu key, Shift+F10) or a button should appear: the pointer, else under the element
export const menuAt = (e, el) => { if (e && (e.clientX || e.clientY) && e.type === "contextmenu") return { x: e.clientX, y: e.clientY }; const b = (el || (e && e.currentTarget)).getBoundingClientRect(); return { x: b.left, y: b.bottom + 2 }; };
