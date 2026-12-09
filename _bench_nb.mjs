import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const STATIC_DIR = "/Users/baoly/Downloads/future/work-project/gitdb/aihub/builtin_packages/aihub-ui/ui/static";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function makePngBase64(w, h, seed) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const off = y * (w * 3 + 1);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      const i = off + 1 + x * 3;
      raw[i] = (x + seed * 37) & 255;
      raw[i + 1] = (y + seed * 19) & 255;
      raw[i + 2] = ((x ^ y) + seed * 53) & 255;
    }
  }
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 4, "ascii");
    data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const PNGS = [0, 1, 2, 3].map((s) => makePngBase64(800, 480, s));

function makeDfHtml(rows, cols) {
  let h = '<div><table border="1" class="dataframe"><thead><tr style="text-align: right;"><th></th>';
  for (let c = 0; c < cols; c++) h += `<th>metric_${c}</th>`;
  h += "</tr></thead><tbody>";
  for (let r = 0; r < rows; r++) {
    h += `<tr><th>${r}</th>`;
    for (let c = 0; c < cols; c++) {
      h += c === 0 ? `<td>2026-01-${String((r % 28) + 1).padStart(2, "0")}</td>`
        : c === 1 ? `<td>cat_${r % 12}</td>`
        : `<td>${((r * 17.3 + c * 4.1) % 999).toFixed(2)}</td>`;
    }
    h += "</tr>";
  }
  h += "</tbody></table></div>";
  return h;
}

function makeNotebook(nCells = 150) {
  const cells = [];
  for (let i = 0; i < nCells; i++) {
    if (i % 10 === 0) {
      cells.push({
        id: `cell-${i}`,
        cell_type: "markdown",
        metadata: {},
        source: [`## Section ${i / 10 + 1}: Analysis Stage\n`, `\n`, `This section runs step **${i}** with \`pandas\` and \`matplotlib\`.\n`, `- Metric A: revenue\n`, `- Metric B: latency\n`],
      });
    } else if (i % 10 === 3) {
      cells.push({
        id: `cell-${i}`,
        cell_type: "code",
        execution_count: i,
        metadata: {},
        source: [
          `# Build feature table for stage ${i}\n`,
          `import pandas as pd\n`,
          `import numpy as np\n`,
          `df_${i} = pd.DataFrame({\n`,
          `    "date": pd.date_range("2026-01-01", periods=50),\n`,
          `    "category": [f"cat_{k % 12}" for k in range(50)],\n`,
          `    "value": np.random.randn(50).cumsum(),\n`,
          `})\n`,
          `df_${i}.head(35)\n`,
        ],
        outputs: [{ output_type: "execute_result", execution_count: i, data: { "text/html": makeDfHtml(35, 8), "text/plain": "DataFrame (35x8)" }, metadata: {} }],
      });
    } else if (i % 10 === 6) {
      cells.push({
        id: `cell-${i}`,
        cell_type: "code",
        execution_count: i,
        metadata: {},
        source: [
          `# Plot distribution ${i}\n`,
          `import matplotlib.pyplot as plt\n`,
          `fig, ax = plt.subplots(figsize=(10, 5))\n`,
          `ax.plot(range(200), [x ** 1.5 for x in range(200)], label="series_${i}")\n`,
          `ax.set_title("Performance curve ${i}")\n`,
          `ax.legend()\n`,
          `plt.show()\n`,
        ],
        outputs: [{ output_type: "display_data", data: { "image/png": PNGS[i % PNGS.length], "text/plain": "<Figure size 800x480>" }, metadata: {} }],
      });
    } else {
      const lines = [`# Computation cell ${i}\n`, `def compute_${i}(records, threshold=0.5):\n`];
      const nLines = i === 1 ? 100 : 18 + (i % 25);
      for (let l = 0; l < nLines; l++) {
        lines.push(`    val_${l} = sum(r.get("metric_${l % 5}", 0) * ${(l + 1) * 0.1} for r in records if r.get("score", 0) > threshold)\n`);
      }
      lines.push(`    return val_0\n`, `print(f"Cell ${i} done:", compute_${i}([{"metric_0": ${i}, "score": 0.9}]))\n`);
      const outLines = [];
      const nOut = (i % 5 === 0) ? 160 : 12;
      for (let o = 0; o < nOut; o++) outLines.push(`[step ${i}.${o}] processed batch ${o} -> loss=${(1 / (o + 1)).toFixed(5)} acc=${(0.5 + o / 400).toFixed(4)}\n`);
      cells.push({
        id: `cell-${i}`,
        cell_type: "code",
        execution_count: i,
        metadata: {},
        source: lines,
        outputs: [{ output_type: "stream", name: "stdout", text: outLines }],
      });
    }
  }
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { name: "python3", display_name: "Python 3", language: "python" }, language_info: { name: "python" } },
    cells,
  };
}

const NB_DATA = makeNotebook(150);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

const HARNESS_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Notebook Benchmark</title>
<link rel="stylesheet" href="/static/style.css">
<link rel="stylesheet" href="/static/vendor/github-dark.css">
<style>html,body,#app{height:100%;margin:0;overflow:hidden}#app{display:flex}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
import { render, html } from "/static/vendor/preact-htm.js";
import { JupyterPage } from "/static/jupyter.js";

const NB = await fetch("/mock-nb.json").then(r => r.json());
localStorage.setItem("nbj_view", JSON.stringify("work"));
localStorage.setItem("nbj_server", JSON.stringify("s1"));
localStorage.setItem("nbj_panel", JSON.stringify("outline"));
localStorage.setItem("nbj_lay_s1", JSON.stringify({ dir: "row", panes: [{ tabs: ["bench.ipynb"], cur: "bench.ipynb" }], sizes: [1], act: 0 }));

const mockApi = async (p, opts) => {
  if (p === "jupyter/servers") return { servers: [{ id: "s1", name: "Bench", kind: "local", running: true }], settings: { suggest: { on: false, delay: 900, model: "" }, write: { model: "" }, fix: { model: "" }, chat: { model: "" } } };
  if (p === "sql/connections") return { connections: [] };
  if (p === "jupyter/ls") return { path: "", items: [{ name: "bench.ipynb", path: "bench.ipynb", type: "notebook", size: 500000 }] };
  if (p === "jupyter/running") return { kernels: [], terminals: [] };
  if (p === "jupyter/file/get") return { content: NB, format: "json", type: "notebook" };
  if (p === "jupyter/kernelspecs") return { default: "python3", kernelspecs: [{ name: "python3", display_name: "Python 3", language: "python" }] };
  if (p === "jupyter/session") return { id: "sess1", kernel: { id: "k1", name: "python3" } };
  if (p === "jupyter/mpoll") { await new Promise(r => setTimeout(r, 15000)); return { subs: [{ events: [], ch: 1, closed: false }] }; }
  if (p === "jupyter/file/put") return { ok: true };
  return {};
};
const post = (p, body) => mockApi(p, { method: "POST", body });

window.__t0 = performance.now();
render(html\`<\${JupyterPage} api=\${mockApi} post=\${post} boot=\${{ models: { models: [{ id: "", label: "Default", note: "" }] } }} arg="work"/>\`, document.getElementById("app"));
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (u === "/" || u === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(HARNESS_HTML);
    return;
  }
  if (u === "/mock-nb.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(NB_DATA));
    return;
  }
  if (u.startsWith("/static/")) {
    const fp = path.join(STATIC_DIR, u.slice(8));
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      res.writeHead(200, { "content-type": MIME[path.extname(fp)] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(fp).pipe(res);
      return;
    }
  }
  res.writeHead(404); res.end("not found");
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const userData = `/tmp/nb-bench-chrome-${Date.now()}`;
fs.mkdirSync(userData, { recursive: true });
const dbgPort = 9340 + Math.floor(Math.random() * 40);
const chrome = spawn(CHROME, [
  "--headless=new",
  `--remote-debugging-port=${dbgPort}`,
  `--user-data-dir=${userData}`,
  "--window-size=1440,900",
  "--no-first-run",
  "--disable-background-timer-throttling",
  "about:blank",
], { stdio: "ignore" });

let wsUrl = "";
for (let i = 0; i < 40; i++) {
  try {
    const list = await fetch(`http://127.0.0.1:${dbgPort}/json/list`).then((r) => r.json());
    const t = list.find((x) => x.type === "page");
    if (t && t.webSocketDebuggerUrl) { wsUrl = t.webSocketDebuggerUrl; break; }
  } catch (e) {}
  await new Promise((r) => setTimeout(r, 150));
}
if (!wsUrl) { chrome.kill(); server.close(); throw new Error("Chrome failed to start"); }

const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r));
let cid = 1;
const pend = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result); }
});
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = cid++; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
  return r.result.value;
};

try {
  await cdp("Page.enable");
  await cdp("Network.enable");
  await cdp("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp("Performance.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

  const metricsMap = async () => Object.fromEntries((await cdp("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));

  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/` });

  const openStats = await evalJs(`(async () => {
    while (!document.querySelector('.nb-cells .nb-cell')) await new Promise(r => setTimeout(r, 10));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tFirst = performance.now() - window.__t0;
    const tWait = performance.now();
    while (!document.querySelector('.nb-src pre span') && performance.now() - tWait < 2000) await new Promise(r => setTimeout(r, 20));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tHl = performance.now() - window.__t0;
    const sc = document.querySelector('.nb-cells');
    const domNodes = document.querySelectorAll('*').length;
    const cells = document.querySelectorAll('.nb-cell').length;
    const textareas = document.querySelectorAll('.nb-cells textarea').length;
    const imgs = document.querySelectorAll('.nb-cells img').length;
    return { tFirst: Math.round(tFirst), tHl: Math.round(tHl), domNodes, cells, textareas, imgs, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight };
  })()`);
  console.log("OPEN:", openStats);

  // Measure continuous scrolling via real CDP mouseWheel events
  const m0 = await metricsMap();
  await evalJs(`(() => {
    window.__frames = [];
    window.__scrollActive = true;
    let last = performance.now();
    const tick = (now) => {
      window.__frames.push(now - last);
      last = now;
      if (window.__scrollActive) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })()`);

  const scRect = await evalJs(`(() => { const r = document.querySelector('.nb-cells').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);

  for (let i = 0; i < 60; i++) {
    await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: scRect.x, y: scRect.y, deltaX: 0, deltaY: 550 });
    await new Promise((r) => setTimeout(r, 16));
  }
  for (let i = 0; i < 60; i++) {
    await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: scRect.x, y: scRect.y, deltaX: 0, deltaY: -550 });
    await new Promise((r) => setTimeout(r, 16));
  }
  await new Promise((r) => setTimeout(r, 150));

  const scrollRes = await evalJs(`(() => {
    window.__scrollActive = false;
    const fs = window.__frames.slice(2);
    fs.sort((a, b) => a - b);
    const pct = (p) => Math.round(fs[Math.min(fs.length - 1, Math.floor(fs.length * p))] * 10) / 10;
    const avg = Math.round((fs.reduce((a, b) => a + b, 0) / fs.length) * 10) / 10;
    const over25 = fs.filter(x => x > 25).length;
    const over50 = fs.filter(x => x > 50).length;
    const over100 = fs.filter(x => x > 100).length;
    const sc = document.querySelector('.nb-cells');
    return { frames: fs.length, avg, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1), over25, over50, over100, endScrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight };
  })()`);
  const m1 = await metricsMap();
  console.log("SCROLL:", scrollRes);
  console.log("SCROLL_METRICS:", {
    LayoutCount: m1.LayoutCount - m0.LayoutCount,
    LayoutDurationMs: Math.round((m1.LayoutDuration - m0.LayoutDuration) * 1000),
    RecalcStyleCount: m1.RecalcStyleCount - m0.RecalcStyleCount,
    RecalcStyleDurationMs: Math.round((m1.RecalcStyleDuration - m0.RecalcStyleDuration) * 1000),
    ScriptDurationMs: Math.round((m1.ScriptDuration - m0.ScriptDuration) * 1000),
    TaskDurationMs: Math.round((m1.TaskDuration - m0.TaskDuration) * 1000),
  });

  // Measure typing latency in the 100-line code cell
  const m2 = await metricsMap();
  const typeRes = await evalJs(`(async () => {
    const sc = document.querySelector('.nb-cells');
    sc.scrollTop = 0;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const cell = document.querySelectorAll('.nb-cell.code')[0];
    cell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const ta = cell.querySelector('textarea');
    ta.focus();
    const times = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      ta.value = ta.value + "x";
      ta.selectionStart = ta.selectionEnd = ta.value.length;
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }));
      await new Promise(r => requestAnimationFrame(r));
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const avg = Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 10) / 10;
    return { avg, p95: Math.round(times[Math.floor(times.length * 0.95)] * 10) / 10, max: Math.round(times[times.length - 1] * 10) / 10 };
  })()`);
  const m3 = await metricsMap();
  console.log("TYPE_100L:", typeRes, {
    ScriptMs: Math.round((m3.ScriptDuration - m2.ScriptDuration) * 1000),
    LayoutMs: Math.round((m3.LayoutDuration - m2.LayoutDuration) * 1000),
    StyleMs: Math.round((m3.RecalcStyleDuration - m2.RecalcStyleDuration) * 1000),
  });

  // Measure cell selection clicking across 15 cells
  const m4 = await metricsMap();
  const selRes = await evalJs(`(async () => {
    const cells = [...document.querySelectorAll('.nb-cell')].slice(0, 15);
    const times = [];
    for (const c of cells) {
      const t0 = performance.now();
      c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      await new Promise(r => requestAnimationFrame(r));
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const avg = Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 10) / 10;
    return { avg, max: Math.round(times[times.length - 1] * 10) / 10 };
  })()`);
  const m5 = await metricsMap();
  console.log("SELECT_15:", selRes, {
    ScriptMs: Math.round((m5.ScriptDuration - m4.ScriptDuration) * 1000),
    LayoutMs: Math.round((m5.LayoutDuration - m4.LayoutDuration) * 1000),
    StyleMs: Math.round((m5.RecalcStyleDuration - m4.RecalcStyleDuration) * 1000),
  });
} finally {
  ws.close();
  chrome.kill();
  server.close();
  fs.rmSync(userData, { recursive: true, force: true });
}
