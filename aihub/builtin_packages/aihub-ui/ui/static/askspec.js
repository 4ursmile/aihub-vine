// Model-written ```ask / ```form specs (and AskUserQuestion tool input) turned into a safe, fixed shape. No imports: node tests load it directly.
// Never throws: anything odd (null option, string instead of a list, nested object as a label, trailing comma) is fixed up or dropped.

// JSON.parse, then a forgiving second try: smart quotes, trailing commas, text around the object, a ```json fence inside the block.
export function looseJson(text) {
  const t = String(text == null ? "" : text).trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) { /* try harder */ }
  let s = t.replace(/^```\w*\s*/, "").replace(/```\s*$/, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const a = s.search(/[{[]/), b = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
  if (a < 0 || b <= a) return null;
  s = s.slice(a, b + 1).replace(/,\s*([}\]])/g, "$1");
  try { return JSON.parse(s); } catch (e) { return null; }
}

// a plain value as short text; objects and arrays are not text (they would crash the renderer)
export const str = (x, max = 400) => (typeof x === "string" || typeof x === "number" || typeof x === "boolean" ? String(x).trim().slice(0, max) : "");
const truthy = (x) => x === true || x === "true" || x === 1 || x === "yes";
const list = (x) => (Array.isArray(x) ? x : x && typeof x === "object" ? Object.values(x) : typeof x === "string" && x.trim() ? x.split(/\s*[,|]\s*/) : []);

function option(o) {
  if (o == null) return null;
  if (typeof o !== "object") { const label = str(o, 120); return label ? { label, description: "" } : null; }
  const label = str(o.label, 120) || str(o.value, 120) || str(o.name, 120) || str(o.title, 120) || str(o.text, 120);
  return label ? { label, description: str(o.description || o.desc || o.hint, 300) } : null;
}

// -> {questions: [{question, header, multiSelect, options: [{label, description}]}]}; at most 6 questions, 8 options each
export function normAsk(spec) {
  let raw = spec;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) raw = raw.questions != null ? raw.questions : raw.question != null ? [raw] : [];
  const out = [];
  for (const q of list(raw)) {
    if (out.length >= 6) break;
    if (q == null) continue;
    const o = typeof q === "object" ? q : { question: q };
    const question = str(o.question, 600) || str(o.text, 600) || str(o.prompt, 600) || str(o.title, 600);
    if (!question) continue;
    const seen = new Set(), options = [];
    for (const x of list(o.options != null ? o.options : o.choices)) { const op = option(x); if (op && !seen.has(op.label) && options.length < 8) { seen.add(op.label); options.push(op); } }
    out.push({ question, header: str(o.header, 24), multiSelect: truthy(o.multiSelect) || truthy(o.multi_select) || truthy(o.multiple), options });
  }
  return { questions: out };
}

const TYPES = new Set(["text", "textarea", "number", "select", "checkbox"]);
const slug = (s) => String(s).toLowerCase().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

// -> {title, description, submit, fields: [{name, label, type, options, required, default}]}; at most 20 fields, names unique
export function normForm(spec) {
  const s = spec && typeof spec === "object" && !Array.isArray(spec) ? spec : { fields: spec };
  const fields = [], names = new Set();
  for (const f of list(s.fields)) {
    if (fields.length >= 20) break;
    if (!f || typeof f !== "object") continue;
    const label = str(f.label, 120) || str(f.title, 120);
    let name = slug(str(f.name, 80) || str(f.id, 80) || str(f.key, 80) || label);
    if (!name) continue;
    for (let n = 2; names.has(name); n++) name = slug(name.slice(0, 36)) + "_" + n;
    names.add(name);
    let type = str(f.type, 20).toLowerCase();
    if (type === "boolean" || type === "bool") type = "checkbox"; else if (type === "integer" || type === "float") type = "number"; else if (type === "enum" || type === "radio") type = "select";
    if (!TYPES.has(type)) type = Array.isArray(f.options) && f.options.length ? "select" : "text";
    const options = [];
    for (const o of list(f.options)) { const v = o && typeof o === "object" ? str(o.value, 200) || str(o.label, 200) : str(o, 200); if (v && !options.includes(v)) options.push(v); }
    if (type === "select" && !options.length) type = "text";
    const d = f.default != null ? f.default : f.value;
    const def = type === "checkbox" ? truthy(d) : type === "select" ? (options.includes(str(d, 200)) ? str(d, 200) : "") : str(d, 4000);
    fields.push({ name, label: label || name, type, options: options.slice(0, 50), required: truthy(f.required), default: def });
  }
  return { title: str(s.title, 120), description: str(s.description, 1000), submit: str(s.submit, 40), fields };
}
