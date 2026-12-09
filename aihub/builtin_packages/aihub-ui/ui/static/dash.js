// Dashboards a chat made from Data Studio queries (aihubui/dashboards.py): the page shows the latest version in a sandboxed frame and
// can refresh it from the databases, publish it as a Space and refresh it on a schedule (a work: Start: schedule -> Refresh dashboard).
import { html, useState, useEffect } from "./vendor/preact-htm.js";
import { Ic } from "./icons.js";
import { toast, guard, ask, confirmBox } from "./ui.js";

const ago = (t) => { if (!t) return "never"; const d = Date.now() / 1000 - t; return d < 60 ? "just now" : d < 3600 ? Math.floor(d / 60) + " min ago" : d < 86400 ? Math.floor(d / 3600) + " h ago" : new Date(t * 1000).toLocaleString(); };
const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "dashboard";
const EVERY = [["0 8 * * *", "Every day at 08:00"], ["0 8 * * 1-5", "Weekdays at 08:00"], ["0 8 * * 1", "Mondays at 08:00"], ["1h", "Every hour"], ["15m", "Every 15 minutes"], ["custom", "Custom (cron or interval)…"]];

export function DashPage({ api, post, id, reload }) {
  const [d, setD] = useState(null), [work, setWork] = useState(null), [busy, setBusy] = useState(""), [err, setErr] = useState("");
  const load = () => api("dash/get?id=" + encodeURIComponent(id)).then((r) => { setD(r.dashboard); setWork(r.work); setErr(""); }).catch((e) => setErr(e.message));
  useEffect(() => { setD(null); load(); }, [id]);
  const act = (name, fn) => guard(async () => { setBusy(name); try { await fn(); } finally { setBusy(""); } });
  const refresh = act("refresh", async () => {
    const r = await post("dash/refresh", { id }); setD(r.dashboard); reload();
    toast(r.dashboard.errors && r.dashboard.errors.length ? "Refreshed, with query errors" : "Refreshed from the database");
  });
  const publish = act("publish", async () => {
    const sp = d.space || {};
    const v = await ask({ title: sp.name ? "Publish a new version" : "Publish to Space", text: "The page is sent with the rows it shows now. Publishing it again under the same name adds a revision.",
      fields: [{ name: "name", label: "Space name", value: sp.name || slug(d.title), required: true, max: 64, help: "Lower-case letters, digits and . _ -" },
        { name: "visibility", label: "Who can open it", type: "select", value: sp.visibility || "private", options: [{ value: "private", label: "Only me (and people I share it with)" }, { value: "public", label: "Everyone on the hub" }] }],
      submit: sp.name ? "Publish new version" : "Publish" });
    if (!v) return;
    const r = await post("dash/publish", { id, name: v.name.trim().toLowerCase(), visibility: v.visibility }); setD(r.dashboard); reload();
    toast("Published as " + (r.space.ref || r.space.name));
  });
  const schedule = act("schedule", async () => {
    const cur = d.schedule || "0 8 * * *", known = EVERY.some((x) => x[0] === cur);
    const v = await ask({ title: "Refresh on a schedule", text: "A work runs the queries again at these times while AI Suite runs" + (d.space ? ", and can publish each new version to the Space." : ". Publish it once to also update a Space each time."),
      fields: [{ name: "every", label: "When", type: "select", value: known ? cur : "custom", options: EVERY.map(([value, label]) => ({ value, label })) },
        { name: "custom", label: "Cron (m h dom mon dow) or interval (30m, 2h, 1d)", value: known ? "" : cur, required: true, when: (x) => x.every === "custom", placeholder: "0 7 * * 1-5" },
        ...(d.space ? [{ name: "publish", label: "After each refresh", type: "select", value: d.auto_publish ? "yes" : "no", options: [{ value: "yes", label: "Publish the new version to " + d.space.name }, { value: "no", label: "Only refresh here" }] }] : [])],
      submit: work ? "Update schedule" : "Schedule" });
    if (!v) return;
    const r = await post("dash/schedule", { id, schedule: v.every === "custom" ? v.custom.trim() : v.every, publish: v.publish === "yes" });
    setD(r.dashboard); setWork(r.work); reload(); toast("Scheduled: " + r.work.title);
  });
  const unschedule = act("schedule", async () => { await post("dash/schedule", { id, off: true }); await load(); toast("Schedule switched off"); });
  const del = act("delete", async () => {
    if (!(await confirmBox({ title: "Delete this dashboard?", text: "“" + d.title + "” and its scheduled refresh are removed. A published Space stays on the hub.", ok: "Delete", danger: true }))) return;
    await post("dash/delete", { id }); reload(); location.hash = "#/chat";
  });
  if (err) return html`<div class="empty"><div>${Ic("alert", 24)}<div>${err}</div><a class="btn" href="#/chat">Back to chats</a></div></div>`;
  if (!d) return html`<div class="empty"><div class="mute">Loading…</div></div>`;
  const rows = Object.entries(d.rows || {});
  return html`<div class="dashpg">
    <div class="dash-head">
      <div class="grow dash-title"><h1>${d.title}</h1>
        <div class="mute small dash-meta">
          <span title="Last refreshed">${Ic("refresh", 12)} ${ago(d.refreshed)}</span>
          ${rows.length > 0 && html`<span title="Rows per query">${Ic("database", 12)} ${rows.map(([k, n]) => k + " " + n).join(" · ")}</span>`}
          ${d.space && d.space.url && html`<a href=${d.space.url} target="_blank" rel="noopener noreferrer">${Ic("share", 12)} ${d.space.ref || d.space.name}</a>`}
          ${work && html`<a href=${"#/works/" + work.id}>${Ic("clock", 12)} ${work.enabled ? d.schedule || "scheduled" : "schedule off"}${d.auto_publish && work.enabled ? " + publish" : ""}</a>`}
          ${d.chat && html`<a href=${"#/chat/" + d.chat}>${Ic("chat", 12)} its chat</a>`}
        </div></div>
      <div class="dash-acts">
        <button class="btn" disabled=${!!busy} onClick=${refresh}>${Ic("refresh", 14)} ${busy === "refresh" ? "Refreshing…" : "Refresh"}</button>
        <button class="btn" disabled=${!!busy} onClick=${publish}>${Ic("share", 14)} ${busy === "publish" ? "Publishing…" : d.space ? "Publish update" : "Publish to Space"}</button>
        <button class="btn" disabled=${!!busy} onClick=${schedule}>${Ic("clock", 14)} ${work && work.enabled ? "Schedule" : "Schedule refresh"}</button>
        ${work && work.enabled && html`<button class="btn dx" disabled=${!!busy} title="Switch the scheduled refresh off" aria-label="Switch the scheduled refresh off" onClick=${unschedule}>${Ic("x", 14)}</button>`}
        <button class="ibtn" disabled=${!!busy} title="Delete dashboard" aria-label="Delete dashboard" onClick=${del}>${Ic("trash", 16)}</button>
      </div>
    </div>
    ${d.errors && d.errors.length > 0 && html`<div class="dash-err">${Ic("alert", 13)} ${d.errors.join(" · ")}</div>`}
    <iframe class="dash-frame" key=${d.url} src=${d.url} title=${d.title} sandbox="allow-scripts allow-popups allow-forms allow-modals"></iframe>
  </div>`;
}
