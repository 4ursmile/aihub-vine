// Agentic chat turns (Data Studio + notebook chats): the server runs the model's lookups (read-only queries, schema, kernel peeks) in the
// same turn and saves each round as a {role: "look", text, steps} message (aihubui/chatlook.py). This shows such a round, and watches the
// session while a turn runs, so every step appears as it happens.
import { html } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { Md } from "./blocks.js";

const LOOKF = /```[ \t]*(query|schema|peek)\b[^\n`]*\n[\s\S]*?\n?[ \t]*```/gi;

// a 20-hex id for a new chat, chosen here so the page can watch the session from its first message
export const newChatId = () => { const a = new Uint8Array(10); crypto.getRandomValues(a); return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join(""); };

// poll the session every ~0.9 s while a turn runs; -> stop function
export function watch(post, route, id, onSession) {
  let on = true, t = 0;
  const tick = () => post(route, { op: "get", id }).then((r) => { if (on && r && r.session) onSession(r.session); }).catch(() => {}).finally(() => { if (on) t = setTimeout(tick, 900); });
  t = setTimeout(tick, 700);
  return () => { on = false; clearTimeout(t); };
}

const icon = (k) => (k === "query" ? "table" : k === "schema" ? "database" : "eye");

export function LookMsg({ m }) {
  const say = String(m.text || "").replace(LOOKF, "").trim();
  return html`<div class="nbc-look">${say && html`<div class="nbc-looksay"><${Md} text=${say}/></div>`}
    ${(m.steps || []).map((s, k) => html`<details key=${k} class=${"nbc-res" + (s.ok ? "" : " bad")}><summary>${Ic(icon(s.kind), 12)} ${s.title}${s.ok ? "" : html` <span class="nbj-bad">· failed</span>`}</summary>
      ${s.code && html`<pre class="nbc-lookcode">${s.code}</pre>`}<pre>${s.out}</pre></details>`)}</div>`;
}
