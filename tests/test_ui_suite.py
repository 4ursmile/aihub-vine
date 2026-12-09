"""AI Suite (aihub-ui UI_MODE=suite): AI Hub sign-in, one home + server per person behind one front door, isolation, CSRF checks, restart/stop,
idle stop. A fake hub answers /auth/login and /auth/me; everything lives in a temp folder (no real ~/.aihub, no real hub)."""
import asyncio
import base64
import hashlib
import http.cookiejar
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import suite  # noqa: E402

USERS = {"alice": ("pw-a", "admin"), "bob": ("pw-b", "user"), "carol": ("pw-c", "user"), "dave": ("pw-d", "user"), "erin": ("pw-e", "user"),
         "frank": ("pw-f", "user")}
GROUPS = {"erin": ["analysts", "eu"], "frank": ["contractors"]}


class FakeHub(BaseHTTPRequestHandler):
    tokens = {}

    def log_message(self, *a):
        pass

    def _j(self, code, o):
        b = json.dumps(o).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_POST(self):
        d = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        u = d.get("username", "").split("@")[0]
        if self.path != "/api/v1/auth/login" or u not in USERS or USERS[u][0] != d.get("password"):
            return self._j(401, {"detail": "bad credentials"})
        t = "tok-%s-%f" % (u, time.time())
        self.tokens[t] = u
        self._j(200, {"token": t, "username": u, "role": USERS[u][1]})

    def do_GET(self):
        u = self.tokens.get(self.headers.get("Authorization", "")[7:])
        if self.path != "/api/v1/auth/me" or not u:
            return self._j(401, {"detail": "authentication required"})
        self._j(200, {"username": u, "display_name": u.title(), "role": USERS[u][1], "groups": GROUPS.get(u, [])})


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


@unittest.skipIf(os.name == "nt", "the suite hands the socket over with pass_fds (POSIX)")
class SuiteLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="aisuite-")
        cls.hub = ThreadingHTTPServer(("127.0.0.1", 0), FakeHub)
        threading.Thread(target=cls.hub.serve_forever, daemon=True).start()
        cls.port = free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ, UI_MODE="suite", SUITE_HOST="127.0.0.1", SUITE_PORT=str(cls.port), SUITE_HUB="http://127.0.0.1:%d" % cls.hub.server_address[1],
                   SUITE_STATE=os.path.join(cls.tmp, "state"), SUITE_ROOT=os.path.join(cls.tmp, "home"), AIHUB_HOME=os.path.join(cls.tmp, "svc"),
                   SUITE_JUPYTER="off", SUITE_IDLE_MINUTES="0.05", SUITE_SYSTEM_USERS="off", SECRET_THING="do-not-pass")
        cls.log = open(os.path.join(cls.tmp, "suite.log"), "wb")
        cls.proc = subprocess.Popen([sys.executable, os.path.join(UI, "server.py")], env=env, stdout=cls.log, stderr=subprocess.STDOUT)
        end = time.time() + 20
        while time.time() < end:
            try:
                urllib.request.urlopen(cls.base + "/hub/health", timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)
        cls.ops = {u: cls.login(u) for u in ("alice", "bob")}

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(20)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        cls.hub.shutdown()
        cls.log.close()

    @classmethod
    def login(cls, user, pw=None):
        jar = http.cookiejar.CookieJar()
        op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect)
        data = urllib.parse.urlencode({"username": user, "password": pw or USERS[user][0]}).encode()
        try:
            op.open(urllib.request.Request(cls.base + "/hub/login?next=%2F", data=data, headers={"Origin": cls.base}), timeout=20)
        except urllib.error.HTTPError as e:
            if e.code != 303:
                raise
        return op

    def req(self, op, path, body=None, origin=None, method=None, headers=None):
        h = {"X-AIHub-UI": "1", "Content-Type": "application/json", "Accept": "application/json"}
        h.update(headers or {})
        if origin:
            h["Origin"] = origin
        data = (body if isinstance(body, bytes) else json.dumps(body).encode()) if body is not None else None
        r = urllib.request.Request(self.base + path, data=data, headers=h, method=method)
        try:
            with (op or urllib.request.build_opener(NoRedirect)).open(r, timeout=60) as x:
                return x.status, x.read(), dict(x.headers)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), dict(e.headers)

    def test_wrong_password_and_unknown_user_are_refused(self):
        for u, pw in (("alice", "nope"), ("mallory", "x")):
            st, body, _ = self.req(None, "/hub/login", urllib.parse.urlencode({"username": u, "password": pw}).encode(), origin=self.base,
                                   headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "text/html"})
            self.assertEqual(st, 401)
            self.assertIn(b"Wrong user name or password", body)

    def test_cross_site_sign_in_and_api_calls_are_refused(self):
        st, _, _ = self.req(None, "/hub/login", b"username=alice&password=pw-a", origin="http://evil.example",
                            headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(st, 403)
        st, _, _ = self.req(self.ops["alice"], "/api/suite/busy", {}, origin="http://evil.example", method="POST")
        self.assertEqual(st, 403)
        st, _, _ = self.req(self.ops["alice"], "/api/suite/busy", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(st, 403)

    def test_signed_out_gets_the_sign_in_page_or_a_401_with_its_address(self):
        st, _, h = self.req(None, "/", headers={"Accept": "text/html"})
        self.assertEqual((st, h.get("Location")), (303, "/hub/login?next=%2F"))
        st, body, _ = self.req(None, "/api/boot")
        self.assertEqual(st, 401)
        self.assertEqual(json.loads(body)["login"], "/hub/login")

    def test_page_comes_from_the_suite_with_the_account_menu(self):
        st, body, h = self.req(self.ops["alice"], "/", headers={"Accept": "text/html"})
        self.assertEqual(st, 200)
        self.assertIn(b"hub/static/bar.js", body)
        self.assertIn("script-src 'self'", h.get("Content-Security-Policy", ""))
        st, _, h2 = self.req(self.ops["alice"], "/", headers={"If-None-Match": h["ETag"]})
        self.assertEqual(st, 304)
        st, body, _ = self.req(self.ops["alice"], "/hub/api/me")
        me = json.loads(body)
        self.assertEqual((me["user"], me["admin"]), ("alice", True))

    def test_page_assets_are_versioned_and_cached_for_good(self):
        st, body, h = self.req(self.ops["alice"], "/", headers={"Accept": "text/html"})
        m = re.search(rb'<script type="importmap">(.*?)</script>', body)
        imap = json.loads(m.group(1))["imports"]
        sha = base64.b64encode(hashlib.sha256(m.group(1)).digest()).decode()
        self.assertIn("'sha256-%s'" % sha, h["Content-Security-Policy"])        # the import map may run, nothing else inline
        self.assertTrue(imap["./ui.js"].startswith("./ui.js?v="))
        v = re.search(rb'src="app\.js\?v=([0-9a-f]+)"', body).group(1).decode()
        st, _, h = self.req(self.ops["alice"], "/app.js?v=" + v)
        self.assertEqual((st, h.get("Cache-Control")), (200, "public, max-age=31536000, immutable"))
        st, _, h = self.req(self.ops["alice"], "/app.js?v=00000000")                # not its version: revalidate as before
        self.assertEqual((st, h.get("Cache-Control")), (200, "no-cache"))
        st, _, h = self.req(self.ops["alice"], "/app.js")
        self.assertEqual(h.get("Cache-Control"), "no-cache")

    def test_each_person_has_their_own_server_and_home(self):
        for u in ("alice", "bob"):
            st, body, _ = self.req(self.ops[u], "/api/suite/busy")
            self.assertEqual(st, 200, body)
            self.assertEqual(json.loads(body), {"busy": ""})
        homes = os.path.join(self.tmp, "home")
        self.assertEqual(sorted(os.listdir(homes)), ["alice", "bob"])
        with open(os.path.join(homes, "alice", ".aihub", "credentials.json")) as f:
            cred = json.load(f)
        self.assertEqual(cred["username"], "alice")                      # the person's CLI is signed in as them
        self.assertTrue(cred["token"].startswith("tok-alice"))
        self.assertTrue(os.path.isdir(os.path.join(homes, "bob", ".aihub", "ui")))
        self.assertFalse(os.path.exists(os.path.join(homes, "alice", ".aihub", "ui", "url.txt")))      # no key file: the suite holds the key

    def test_secrets_of_the_service_do_not_reach_a_person(self):
        s = suite.Suite.__new__(suite.Suite)
        s.cfg = suite.Cfg()
        os.environ["SOME_API_KEY"] = "x"
        try:
            env = s.child_env(suite.Account("/tmp/h"), "alice")
        finally:
            del os.environ["SOME_API_KEY"]
        self.assertNotIn("SOME_API_KEY", env)
        self.assertEqual(env["HOME"], "/tmp/h")
        self.assertTrue(env["PATH"].startswith("/tmp/h/.aihub/bin"))

    def test_only_admins_act_on_other_people(self):
        st, _, _ = self.req(self.ops["bob"], "/hub/admin", headers={"Accept": "text/html"})
        self.assertEqual(st, 403)
        st, _, _ = self.req(self.ops["bob"], "/hub/action", b"action=stop&user=alice", origin=self.base, headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(st, 403)
        st, body, _ = self.req(self.ops["alice"], "/hub/admin", headers={"Accept": "text/html"})
        self.assertEqual(st, 200)
        self.assertIn(b"servers running", body)

    def test_restart_gives_a_fresh_server_and_the_next_call_works(self):
        op = self.login("carol")
        self.assertEqual(self.req(op, "/api/suite/busy")[0], 200)
        st, _, h = self.req(op, "/hub/action", b"action=restart", origin=self.base, headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual((st, h.get("Location")), (303, "/hub/home"))
        self.assertEqual(self.req(op, "/api/suite/busy")[0], 200)
        st, _, h = self.req(op, "/hub/logout", b"", origin=self.base, method="POST")
        self.assertEqual(st, 303)
        self.assertEqual(self.req(op, "/api/suite/busy")[0], 401)

    def test_webhooks_reach_the_person_without_a_sign_in(self):
        st, _, _ = self.req(None, "/u/nobody/hook/w/n/t", b"{}", method="POST")
        self.assertEqual(st, 404)
        st, _, _ = self.req(None, "/u/alice/hook/w/n/badtoken", b"{}", method="POST")
        self.assertEqual(st, 403)                                         # alice's own server checked the hook token

    def test_servers_are_forked_from_the_preloaded_copy(self):
        self.assertEqual(self.req(self.ops["alice"], "/api/suite/busy")[0], 200)
        with open(os.path.join(self.tmp, "suite.log"), encoding="utf-8") as f:
            self.assertIn("started aihub-ui for alice (pid", f.read())
        self.assertIn("preloaded", self.wait_log("started aihub-ui for alice"))

    def wait_log(self, text, timeout=60):
        end = time.time() + timeout
        while time.time() < end:
            with open(os.path.join(self.tmp, "suite.log"), encoding="utf-8") as f:
                for ln in f:
                    if text in ln:
                        return ln
            time.sleep(0.5)
        self.fail("no %r in the suite log" % text)

    def test_zy_scheduled_works_run_in_the_pool_while_the_server_is_stopped(self):
        op = self.login("dave")
        work = {"title": "every 10 s", "enabled": True, "edges": [{"from": "c", "to": "t"}],
                "nodes": [{"id": "c", "type": "start.cron", "config": {"schedule": "10s"}}, {"id": "t", "type": "flow.template", "config": {"template": "pooled"}}]}
        st, body, _ = self.req(op, "/api/works/save", {"work": work}, origin=self.base)
        self.assertEqual(st, 200, body)
        wid = json.loads(body)["work"]["id"]
        sched = os.path.join(self.tmp, "home", "dave", ".aihub", "ui", "schedule.json")
        with open(sched, encoding="utf-8") as f:
            self.assertGreater(json.load(f)["due"], time.time())               # the page server said when it is due
        st, _, _ = self.req(op, "/hub/action", b"action=stop", origin=self.base, headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(st, 303)
        self.wait_log("works pool: ran due works for dave", 40)
        runs = os.path.join(self.tmp, "home", "dave", ".aihub", "ui", "runs", wid)
        end, done = time.time() + 30, []
        while time.time() < end and not done:
            for fn in [x for x in os.listdir(runs) if x.endswith(".json")] if os.path.isdir(runs) else ():
                with open(os.path.join(runs, fn), encoding="utf-8") as f:
                    r = json.load(f)
                if r.get("status") == "done" and r.get("via") == "schedule":
                    done.append(r)
            time.sleep(0.5)
        self.assertTrue(done, "no scheduled run finished while the server was stopped")
        self.assertEqual(done[0]["nodes"]["t"]["output"], "pooled")
        with open(sched, encoding="utf-8") as f:
            d = json.load(f)
        self.assertEqual(d["who"], "pool")
        self.assertGreater(d["due"], done[0]["started"])                       # and moved the next due time on

    def form(self, op, path, **fields):
        data = urllib.parse.urlencode(dict(fields, op=op), doseq=True).encode()
        return self.req(self.ops["alice"], path, data, origin=self.base, headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "text/html"})

    def done(self, r):
        st, body, h = r
        self.assertEqual(st, 303, body[:300])
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(h["Location"]).query)
        self.assertNotIn("err", q, q.get("msg"))
        return q

    def test_zx_access_profiles_and_shared_data_layers(self):
        import sqlite3
        db = os.path.join(self.tmp, "sales.db")
        with sqlite3.connect(db) as c:
            c.executescript("create table customers(id integer primary key, name text, ssn text, region text);"
                            "insert into customers values (1, 'Ann', '111-22-3333', 'EU'), (2, 'Bob', '444-55-6666', 'US');"
                            "create table secrets(k text, v text); insert into secrets values ('key', 'top');")
        D = "/hub/admin/data"
        cid = self.done(self.form("conn_save", D, name="Sales", driver="sqlite", database=db))["id"][0]
        self.done(self.form("layer_new", D, cid=cid, layer="analyst", default="allow"))
        self.done(self.form("rule_add", D, cid=cid, layer="analyst", table="secrets", access="deny"))
        self.done(self.form("rule_add", D, cid=cid, layer="analyst", table="customers", column="ssn", access="mask", mask="last4"))
        self.done(self.form("rule_add", D, cid=cid, layer="analyst", table="customers", access="allow", where="region = 'EU'"))
        A = "/hub/admin/access"
        self.done(self.form("profile_new", A, name="analysts"))
        self.done(self.form("profile_save", A, name="analysts", title="Analysts", signin="1", svc=["chat", "data"], **{"data:" + cid: "analyst"}))
        self.done(self.form("profile_new", A, name="blocked"))
        self.done(self.form("profile_save", A, name="blocked", title="Blocked"))
        self.done(self.form("rule_add", A, kind="group", who="analysts", profile="analysts"))
        self.done(self.form("rule_add", A, kind="user", who="frank", profile="blocked", pos="top"))
        st, body, _ = self.req(self.ops["alice"], A, headers={"Accept": "text/html"})
        self.assertEqual(st, 200)
        self.assertIn(b"Profile analysts", body)

        st, body, _ = self.req(None, "/hub/login", b"username=frank&password=pw-f", origin=self.base,
                               headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "text/html"})
        self.assertEqual(st, 401)                                                         # a profile without sign-in
        self.assertIn(b"no access", body)

        erin = self.login("erin")
        me = json.loads(self.req(erin, "/hub/api/me")[1])
        self.assertEqual(me["profile"], "Analysts")
        self.assertIn("works", me["off"])
        st, body, _ = self.req(erin, "/api/works")
        self.assertEqual(st, 403, body)                                                   # Works is off for her
        st, body, _ = self.req(erin, "/api/sql/connections")
        self.assertEqual(st, 200, body)
        shared = [c for c in json.loads(body)["connections"] if c.get("shared")]
        self.assertEqual([(c["id"], c["name"], c["layer"]) for c in shared], [("sh-" + cid, "Sales", "analyst")])
        run = lambda sql: json.loads(self.req(erin, "/api/sql/run", {"id": "sh-" + cid, "sql": sql}, origin=self.base)[1])
        r = run("select * from customers")
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["rows"], [[1, "Ann", "****3333", "EU"]])                       # masked and filtered to her rows
        self.assertTrue(run("select * from customers").get("cached"))                    # the second time from the shared cache
        r = run("select * from secrets")
        self.assertFalse(r["ok"])
        self.assertIn("no access", r["error"])
        self.assertFalse(run("delete from customers")["ok"])
        r = json.loads(self.req(erin, "/api/sql/tables", {"id": "sh-" + cid}, origin=self.base)[1])
        self.assertEqual([t["name"] for t in r["tables"]], ["customers"])
        st, body, _ = self.req(erin, "/api/sql/save", {"connection": {"id": "sh-" + cid, "name": "x", "driver": "sqlite"}}, origin=self.base)
        self.assertEqual(st, 400, body)

        st, sheet, h = self.req(self.ops["alice"], D + "/export?id=" + cid, headers={"Accept": "text/csv"})
        self.assertEqual(st, 200)
        text = sheet.decode("utf-8-sig")
        self.assertIn(",main,customers,ssn,TEXT,\n", text)                              # every column has a row ...
        self.assertIn("*,*,customers,ssn,(pattern),mask:last4", text)                     # ... rules for any schema come first, as patterns
        text = text.replace(",main,customers,ssn,TEXT,\n", ",main,customers,ssn,TEXT,deny\n")
        bnd = "----aisuite-test"
        body = ("--%s\r\nContent-Disposition: form-data; name=\"op\"\r\n\r\nimport_csv\r\n--%s\r\nContent-Disposition: form-data; name=\"cid\"\r\n\r\n%s\r\n"
                "--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"sheet.csv\"\r\nContent-Type: text/csv\r\n\r\n%s\r\n--%s--\r\n"
                % (bnd, bnd, cid, bnd, text, bnd)).encode()
        self.done(self.req(self.ops["alice"], D, body, origin=self.base, headers={"Content-Type": "multipart/form-data; boundary=" + bnd, "Accept": "text/html"}))
        r = run("select * from customers")
        self.assertEqual((r["columns"], r.get("cached")), (["id", "name", "region"], None))      # the sheet applies at once, no stale cache

        st, body, _ = self.form("check", D, person="erin", cid=cid, sql="select * from customers")
        self.assertEqual(st, 200)
        self.assertIn(b"What the database ran", body)
        self.assertIn(b"layer <b>analyst</b>", body)
        with open(os.path.join(self.tmp, "state", "logs", "data-audit.jsonl"), encoding="utf-8") as f:
            audit = [json.loads(x) for x in f]
        self.assertTrue(any(a["user"] == "erin" and not a["ok"] and "no access" in a.get("error", "") for a in audit))

    def test_zz_idle_servers_stop_by_themselves(self):
        self.req(self.ops["bob"], "/api/suite/busy")
        time.sleep(12)                                                    # SUITE_IDLE_MINUTES=0.05 (3 s), checked every 5 s
        with open(os.path.join(self.tmp, "suite.log"), encoding="utf-8") as f:
            self.assertIn("stopped aihub-ui for bob", f.read())
        self.assertEqual(self.req(self.ops["bob"], "/api/suite/busy")[0], 200)     # and start again on the next call


class Schedule(unittest.TestCase):
    def test_next_cron_minute(self):
        import datetime
        from aihubui import works as W
        _, s = W.parse_schedule("30 9 * * mon")
        t = W.cron_next(s, datetime.datetime(2026, 11, 27, 10, 0))               # a Friday
        self.assertEqual(t, datetime.datetime(2026, 11, 30, 9, 30))
        _, s = W.parse_schedule("*/15 * * * *")
        self.assertEqual(W.cron_next(s, datetime.datetime(2026, 11, 27, 10, 0, 5)), datetime.datetime(2026, 11, 27, 10, 15))
        _, s = W.parse_schedule("0 0 1 1 *")                                     # more than 8 days away: asked again later
        self.assertIsNone(W.cron_next(s, datetime.datetime(2026, 3, 1)))


class Parsing(unittest.TestCase):
    def parse(self, raw):
        async def go():
            r = asyncio.StreamReader()
            r.feed_data(raw)
            r.feed_eof()
            return await suite.read_req(r, "1.2.3.4")
        return asyncio.run(go())

    def test_request_smuggling_shapes_are_refused(self):
        for raw in (b"POST / HTTP/1.1\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n",
                    b"POST / HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n",
                    b"GET / HTTP/1.1\r\n Host: x\r\n\r\n",
                    b"GET http://x/ HTTP/1.1\r\n\r\n"):
            with self.assertRaises(suite.BadRequest):
                self.parse(raw)

    def test_cookies_are_joined(self):
        r = self.parse(b"GET /api/x?y=1 HTTP/1.1\r\nCookie: a=1\r\nCookie: aisuite=2\r\n\r\n")
        self.assertEqual((r.path, r.query, r.h["cookie"]), ("/api/x", "y=1", "a=1; aisuite=2"))

    def test_system_accounts_are_never_used(self):
        s = suite.Suite.__new__(suite.Suite)
        s.cfg, s.root_ok = suite.Cfg(), True
        s.cfg.system, s.cfg.min_uid = "auto", 1000
        if os.name == "nt":
            self.skipTest("no pwd")
        with self.assertRaises(PermissionError):
            s.account("root")


if __name__ == "__main__":
    unittest.main()
