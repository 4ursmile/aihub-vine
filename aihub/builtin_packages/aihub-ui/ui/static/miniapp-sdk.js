/* aihub-app.js: the bridge between a mini app (a sandboxed frame) and AI Suite. window.aihub; every call is a Promise.
   Messages: app -> host {__aihub: 1, id, op, args}; host -> app {__aihub: 1, id, ok, result | error} and {__aihub: 1, hello | theme}.
   The host checks each call against the app's permissions; this file only packs and unpacks. Outside AI Suite aihub.hosted is false. */
(function () {
  "use strict";
  if (window.aihub && window.aihub.__v) return;
  var seq = 0, waiting = {}, host = window.parent !== window ? window.parent : null, readyOk, readyErr;
  var api = { __v: 1, hosted: false, app: null, user: null };
  api.ready = new Promise(function (ok, err) { readyOk = ok; readyErr = err; });
  api.ready.catch(function () {});

  function theme(t) {
    if (!t || typeof t !== "object") return;
    var s = document.documentElement.style;
    Object.keys(t.vars || {}).forEach(function (k) { if (/^--[a-z0-9-]+$/.test(k)) s.setProperty(k, String(t.vars[k])); });
    document.documentElement.setAttribute("data-theme", t.dark ? "dark" : "light");
    s.colorScheme = t.dark ? "dark" : "light";
  }
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!host || e.source !== host || !d || d.__aihub !== 1) return;
    if (d.hello) { api.hosted = true; api.app = d.hello.app; api.user = d.hello.user; theme(d.hello.theme); readyOk(d.hello); return; }
    if (d.theme) { theme(d.theme); return; }
    var w = waiting[d.id];
    if (!w) return;
    delete waiting[d.id];
    if (d.ok) w.ok(d.result); else w.err(new Error(d.error || "failed"));
  });
  function send(op, args, transfer) {
    return new Promise(function (ok, err) {
      if (!host) return err(new Error("Open this app in AI Suite to use it."));
      var id = ++seq;
      waiting[id] = { ok: ok, err: err };
      host.postMessage({ __aihub: 1, id: id, op: op, args: args || {} }, "*", transfer || []);
    });
  }
  function call(op, args, transfer) {
    return api.ready.then(function () { return send(op, args, transfer); });
  }
  if (host) {
    var tries = 0, t = setInterval(function () {                     // the host may load after us: ask until it answers
      if (api.hosted) return clearInterval(t);
      if (++tries > 20) { clearInterval(t); readyErr(new Error("Open this app in AI Suite to use it.")); return; }
      host.postMessage({ __aihub: 1, op: "hello" }, "*");
    }, 150);
    host.postMessage({ __aihub: 1, op: "hello" }, "*");
  } else {
    setTimeout(function () { readyErr(new Error("Open this app in AI Suite to use it.")); }, 0);
  }

  function toBuffer(data) {
    if (data instanceof ArrayBuffer) return Promise.resolve(data);
    if (ArrayBuffer.isView(data)) return Promise.resolve(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    if (typeof Blob !== "undefined" && data instanceof Blob) return data.arrayBuffer();
    return Promise.resolve(new TextEncoder().encode(String(data == null ? "" : data)).buffer);
  }
  function mime(name) {
    var e = String(name).split(".").pop().toLowerCase();
    return { csv: "text/csv", json: "application/json", txt: "text/plain", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pdf: "application/pdf", png: "image/png", html: "text/html" }[e] || "application/octet-stream";
  }

  api.storage = {
    get: function (k) { return call("storage.get", { key: k }); },
    set: function (k, v) { return call("storage.set", { key: k, value: v }); },
    remove: function (k) { return call("storage.remove", { key: k }); },
    all: function () { return call("storage.all"); }
  };
  api.files = {
    save: function (name, data) { return toBuffer(data).then(function (b) { return call("files.save", { name: name, data: b }, [b]); }); },
    pick: function (o) {
      o = o || {};
      return api.ready.then(function () {
        return new Promise(function (ok, err) {
          var inp = document.createElement("input");
          inp.type = "file"; inp.style.display = "none";
          if (o.accept) inp.accept = o.accept;
          if (o.multiple) inp.multiple = true;
          inp.onchange = function () {
            var fs = Array.prototype.slice.call(inp.files || []);
            inp.remove();
            Promise.all(fs.map(function (f) { return api.files.save(f.name, f); })).then(ok, err);
          };
          document.body.appendChild(inp);
          inp.click();
        });
      });
    },
    list: function () { return call("files.list"); },
    remove: function (n) { return call("files.remove", { name: n }); },
    text: function (n) { return call("files.text", { name: n }).then(function (r) { return r.text; }); },
    bytes: function (n) { return call("files.bytes", { name: n }).then(function (r) { return new Uint8Array(r.data); }); },
    table: function (n, o) { o = o || {}; return call("files.table", { name: n, sheet: o.sheet || "", limit: o.limit || 1000 }); },
    download: function (n) {
      return api.files.bytes(n).then(function (b) {
        var u = URL.createObjectURL(new Blob([b], { type: mime(n) })), a = document.createElement("a");
        a.href = u; a.download = n; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(u); }, 30000);
        return { name: n };
      });
    }
  };
  var DONE = { done: 1, failed: 1, stopped: 1 };
  api.works = {
    list: function () { return call("works.list"); },
    run: function (key, o) { o = o || {}; return call("works.run", { key: key, inputs: o.inputs || {}, files: o.files || {}, text: o.text || "" }); },
    status: function (key, run) { return call("works.status", { key: key, run: run }); },
    stop: function (key, run) { return call("works.stop", { key: key, run: run }); },
    wait: function (key, run, onUpdate, every) {
      return new Promise(function (ok, err) {
        var tick = function () {
          api.works.status(key, run).then(function (s) {
            if (onUpdate) { try { onUpdate(s); } catch (e) { /* the app's own error */ } }
            if (DONE[s.status]) ok(s); else setTimeout(tick, every || 1200);
          }, err);
        };
        tick();
      });
    }
  };
  api.data = {
    connections: function () { return call("data.connections"); },
    query: function (conn, sql, o) { return call("data.query", { conn: conn, sql: sql, limit: (o && o.limit) || 1000 }); }
  };
  api.ai = { ask: function (prompt, o) { return call("ai.ask", { prompt: prompt, system: (o && o.system) || "" }); } };
  api.ui = {
    toast: function (t) { return call("ui.toast", { text: String(t) }); },
    open: function (route) { return call("ui.open", { route: String(route) }); }
  };
  window.aihub = api;
})();
