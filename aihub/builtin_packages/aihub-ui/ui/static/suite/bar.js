// AI Suite account menu: injected into the page only when the multi-user suite serves it (aihubui/suite.py). Classic script, no deps.
(function () {
  fetch("hub/api/me", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (me) {
    if (!me || !me.user) return;
    var d = document, wrap = d.createElement("div"), btn = d.createElement("button"), menu = d.createElement("div");
    var initials = (me.display || me.user).split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(function (x) { return x[0]; }).join("").toUpperCase() || "?";
    wrap.style.cssText = "position:fixed;left:10px;bottom:10px;z-index:2147483000;font:13px/1.4 system-ui,sans-serif";
    btn.type = "button"; btn.textContent = initials; btn.title = (me.title || "AI Suite") + ": " + (me.display || me.user);
    btn.setAttribute("aria-haspopup", "menu"); btn.setAttribute("aria-expanded", "false");
    btn.style.cssText = "width:30px;height:30px;border-radius:50%;border:0;cursor:pointer;background:#ff6a3d;color:#fff;font-weight:700;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.25);opacity:.85";
    menu.setAttribute("role", "menu"); menu.hidden = true;
    menu.style.cssText = "position:absolute;left:0;bottom:38px;min-width:200px;background:#262624;color:#ecebe6;border-radius:12px;padding:6px;box-shadow:0 8px 28px rgba(0,0,0,.35)";
    var head = d.createElement("div");
    head.style.cssText = "padding:6px 10px 8px;color:#a3a199;border-bottom:1px solid #3a3936;margin-bottom:4px";
    head.textContent = (me.display || me.user) + (me.admin ? " · admin" : "");
    menu.appendChild(head);
    function item(label, href, post) {
      var a = d.createElement(post ? "button" : "a");
      a.textContent = label; a.setAttribute("role", "menuitem");
      a.style.cssText = "display:block;width:100%;text-align:left;padding:7px 10px;border:0;border-radius:8px;background:none;color:inherit;text-decoration:none;cursor:pointer;font:inherit";
      a.onmouseenter = function () { a.style.background = "#3a3936"; }; a.onmouseleave = function () { a.style.background = "none"; };
      if (post) a.onclick = function () { var f = d.createElement("form"); f.method = "post"; f.action = href; d.body.appendChild(f); f.submit(); };
      else a.href = href;
      menu.appendChild(a);
    }
    item("Control panel", "hub/home");
    if (me.jupyter) item(me.lab ? "JupyterLab" : "Jupyter", me.lab ? "jupyter/lab" : "jupyter/api/status");
    if (me.admin) item("Admin", "hub/admin");
    item("Sign out", "hub/logout", true);
    function toggle(open) { menu.hidden = !open; btn.setAttribute("aria-expanded", open ? "true" : "false"); }
    btn.onclick = function (e) { e.stopPropagation(); toggle(menu.hidden); };
    d.addEventListener("click", function () { toggle(false); });
    d.addEventListener("keydown", function (e) { if (e.key === "Escape" && !menu.hidden) { toggle(false); btn.focus(); } });
    wrap.appendChild(menu); wrap.appendChild(btn); d.body.appendChild(wrap);
  }).catch(function () {});
})();
