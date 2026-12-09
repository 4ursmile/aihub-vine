"""aihub-ui: chat <-> Data Studio. Automatic data context (sqlstudio.auto_pick), dashboards (aihubui/dashboards.py: save, refresh from a real
SQLite file, data injection, signed /d/ files, publish, schedule -> a work with a Refresh dashboard node) and static files that only serve assets."""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import dashboards, sqlstudio, store, webconst, works  # noqa: E402
from tests.test_ui_sqlchat import FakeBox  # noqa: E402

PAGE = """<!doctype html><html><head><title>t</title><script>window.AIHUB_DATA = {"sample": 1}</script></head>
<body><script src="echarts.min.js"></script><script>document.body.dataset.n = AIHUB_DATA.monthly.rows.length</script></body></html>"""


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        old = store.ui_dir
        os.makedirs(os.path.join(self.tmp, "ui"))
        store.ui_dir = lambda *a: os.path.join(self.tmp, "ui", *a)
        self.addCleanup(setattr, store, "ui_dir", old)
        sqlstudio._digests.clear()
        self.box = FakeBox()
        self.db = os.path.join(self.tmp, "shop.db")
        con = sqlite3.connect(self.db)
        con.execute("create table orders (id integer primary key, month text, total real, note text)")
        con.executemany("insert into orders (month, total, note) values (?, ?, ?)",
                        [("2024-01", 10, "a"), ("2024-01", 5, "</script><script>alert(1)</script>"), ("2024-02", 7, "c")])
        con.commit()
        con.close()
        self.c = sqlstudio.save(self.box, {"name": "Shop", "driver": "sqlite", "database": self.db})


class AutoPick(Base):
    def test_a_named_connection_or_a_data_question_brings_its_source(self):
        self.assertEqual([c["id"] for c in sqlstudio.auto_pick("top products in Shop last month")], [self.c["id"]])
        self.assertEqual([c["id"] for c in sqlstudio.auto_pick("what was revenue by month?")], [self.c["id"]])     # the only connection
        self.assertEqual(sqlstudio.auto_pick("fix the CSS of the login button"), [])                              # not about data
        self.assertEqual(sqlstudio.auto_pick("what was revenue by month?", skip=[self.c["id"]]), [])               # briefed already
        self.assertEqual(sqlstudio.auto_pick("@data:shop revenue"), [])                                         # @data: decides itself

    def test_with_several_connections_known_tables_decide(self):
        other = sqlstudio.save(self.box, {"name": "Events", "driver": "sqlite", "database": self.db})
        self.assertEqual(sqlstudio.auto_pick("what was revenue by month?"), [])                                  # which one? ask nothing
        sqlstudio._digests[(other["id"], "", "")] = (9e12, {"ok": True, "tables": [{"name": "pageviews"}]})
        self.assertEqual([c["id"] for c in sqlstudio.auto_pick("chart the pageviews data per day")], [other["id"]])

    def test_a_stale_schema_is_used_at_once_and_refreshed_behind(self):
        calls = []
        with mock.patch.object(sqlstudio, "call", side_effect=lambda box, cid, req, t=120, rid=None: calls.append(cid) or {"ok": True, "tables": [{"name": "orders"}]}):
            sqlstudio._digests[(self.c["id"], "", "")] = (__import__("time").time() - sqlstudio.DIGEST_TTL - 5, {"ok": True, "tables": [{"name": "old"}]})
            r = sqlstudio.digest_fast(self.box, self.c["id"])
            self.assertEqual(r["tables"], [{"name": "old"}])                                    # no wait at send time
            for _ in range(100):
                if calls:
                    break
                __import__("time").sleep(0.02)
            self.assertEqual(calls, [self.c["id"]])                                             # refreshed in the background
            sqlstudio._digests.clear()
            calls.clear()
            sqlstudio.prefetch(self.box)
            for _ in range(100):
                if (self.c["id"], "", "") in sqlstudio._digests:
                    break
                __import__("time").sleep(0.02)
            self.assertIn("orders", sqlstudio._cached_tables(self.c["id"]))

    def test_the_brief_points_to_the_dashboard_guide(self):
        with mock.patch.object(sqlstudio, "smart_context", return_value="(schema)"), mock.patch.object(dashboards, "guide_path", return_value="/g/dashboards.md"):
            b = sqlstudio.chat_brief(self.box, "revenue", "claude", cons=[self.c])
        self.assertIn("read /g/dashboards.md", b)
        self.assertTrue(b.endswith("[End of data source Shop]"))


class Dashboards(Base):
    QS = [{"name": "monthly", "conn": "Shop", "sql": "select month, sum(total) as total from orders group by month order by month"},
          {"name": "notes", "conn": "Shop", "sql": "select note from orders order by id"}]

    def test_save_runs_the_queries_and_injects_the_rows(self):
        m = dashboards.save(self.box, "Sales", PAGE, self.QS, chat="", description="by month")
        self.assertEqual(m["rows"], {"monthly": 2, "notes": 3})
        self.assertEqual(m["errors"], [])
        out = open(os.path.join(dashboards.folder(m["id"]), "index.html"), encoding="utf-8").read()
        self.assertNotIn('{"sample": 1}', out.split("</head>")[0].split("aihub-data")[0] + "")
        blob = out.split('<script id="aihub-data" type="application/json">', 1)[1].split("</script>", 1)[0]
        data = json.loads(blob.replace("<\\/", "</"))
        self.assertEqual(data["monthly"]["rows"], [["2024-01", 15.0], ["2024-02", 7.0]])
        self.assertNotIn("</script><script>alert", blob)                                     # a value cannot end the data tag
        self.assertTrue(os.path.isfile(os.path.join(dashboards.folder(m["id"]), "echarts.min.js")))
        self.assertEqual([x["id"] for x in dashboards.items()], [m["id"]])

    def test_queries_run_read_only_and_errors_are_reported(self):
        m = dashboards.save(self.box, "Bad", PAGE, [{"name": "monthly", "conn": "Shop", "sql": "delete from orders"}])
        self.assertTrue(m["errors"])
        n = sqlite3.connect(self.db).execute("select count(*) from orders").fetchone()[0]
        self.assertEqual(n, 3)

    def test_bad_specs_are_refused(self):
        for qs in ([], [{"name": "1x", "conn": "Shop", "sql": "select 1"}], [{"name": "a", "conn": "Nope", "sql": "select 1"}],
                   [{"name": "a", "conn": "Shop", "sql": "select 1"}, {"name": "a", "conn": "Shop", "sql": "select 2"}]):
            with self.assertRaises(ValueError):
                dashboards.save(self.box, "x", PAGE, qs)
        with self.assertRaises(ValueError):
            dashboards.save(self.box, "x", "no html", self.QS)

    def test_update_keeps_the_id(self):
        m = dashboards.save(self.box, "Sales", PAGE, self.QS)
        dashboards.set_fields(m["id"], space={"name": "sales"})
        m2 = dashboards.save(self.box, "Sales v2", PAGE, self.QS[:1], did=m["id"])
        self.assertEqual(m2["id"], m["id"])
        self.assertEqual(m2["space"], {"name": "sales"})
        self.assertEqual(m2["rows"], {"monthly": 2})

    def test_refresh_node_is_in_the_catalogue(self):
        spec = works.catalogue()["dash.refresh"]
        self.assertTrue(os.path.isfile(spec["run"][1].replace("{pkg}", UI)))
        self.assertEqual([f["name"] for f in spec["fields"]], ["dashboard", "publish"])


class Server(Base):
    """The routes, called the way the page calls them."""
    def setUp(self):
        super().setUp()
        import server
        self.S = server
        self.old_box, self.old_engine = server.BOX, server.ENGINE
        server.BOX = self.box
        server.ENGINE = mock.Mock()
        self.addCleanup(lambda: (setattr(server, "BOX", self.old_box), setattr(server, "ENGINE", self.old_engine)))
        self.works = {}
        g = mock.patch.object(store, "get_work", side_effect=lambda wid: self.works.get(wid))
        g.start()
        self.addCleanup(g.stop)

        def save_work(w):
            w = store.clean_work(w)
            self.works[w["id"]] = w
            return w
        p = mock.patch.object(store, "save_work", side_effect=save_work)
        p.start()
        self.addCleanup(p.stop)

    def test_save_publish_and_schedule(self):
        S = self.S
        d = S.dash_save(None, {}, {"title": "Sales", "html": PAGE, "queries": Dashboards.QS})["dashboard"]
        self.assertTrue(d["url"].startswith("d/%s/%s/index.html" % (d["id"], S.sig("d:" + d["id"]))))
        self.assertEqual(S.dash_list(None, {}, {})["items"][0]["id"], d["id"])
        with self.assertRaises(S.Err):                                                     # publishing on each refresh needs a Space first
            S.dash_schedule(None, {}, {"id": d["id"], "schedule": "0 8 * * *", "publish": True})
        sent = []
        with mock.patch.object(S, "_space_send", side_effect=lambda full, root, tmp, b, rel: sent.append((full, b)) or {"url": "https://hub/#/s/me@sales", "space": {"ref": "me@sales"}}):
            r = S.dash_publish(None, {}, {"id": d["id"], "name": "sales"})
            self.assertEqual(sent[0][1]["kind"], "dashboard")
            self.assertTrue(sent[0][0].endswith("index.html"))
            self.assertEqual(r["dashboard"]["space"]["ref"], "me@sales")
            r = S.dash_schedule(None, {}, {"id": d["id"], "schedule": "0 8 * * *", "publish": True})
            w = self.works[r["work"]["id"]]
            self.assertTrue(w["enabled"])
            self.assertEqual([n["type"] for n in w["nodes"]], ["start.cron", "dash.refresh"])
            self.assertEqual(w["nodes"][1]["config"], {"dashboard": d["id"], "publish": True})
            r2 = S.dash_schedule(None, {}, {"id": d["id"], "schedule": "1h"})                 # the same work is updated
            self.assertEqual(r2["work"]["id"], w["id"])
            S.dash_refresh(None, {}, {"id": d["id"], "publish": True})
            self.assertEqual(len(sent), 2)                                                     # republished under its name
            self.assertEqual(sent[1][1]["name"], "sales")
        with self.assertRaises(S.Err):
            S.dash_schedule(None, {}, {"id": d["id"], "schedule": "every tuesday"})
        S.dash_schedule(None, {}, {"id": d["id"], "off": True})
        self.assertFalse(self.works[w["id"]]["enabled"])


class StaticAssets(unittest.TestCase):
    def test_only_web_assets_leave_a_static_folder(self):
        ok = webconst.asset_ok
        for rel in ("app.js", "index.html", "vendor/lazy/echarts.min.js", "style.css", "suite/bar.js", "img/logo.png"):
            self.assertTrue(ok(rel), rel)
        for rel in ("server.py", "../server.py", "aihubui/chat.py", ".env", "vendor/.git/config", "README.md", "x.js.map", "aihub.toml",
                    "a\\..\\b.py", "url.txt", "", "dir/"):
            self.assertFalse(ok(rel), rel)
        self.assertTrue(ok("resources/dia.txt", public=True))                                   # the draw.io viewer's own resources

    def test_hub_static_refuses_source_files(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from aihub.server.main import Assets
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        for n in ("app.js", "secret.py", ".env", "notes.md", "app.js.map"):
            open(os.path.join(d, n), "w").write("x")
        app = FastAPI()
        app.mount("/static", Assets(directory=d), name="static")
        c = TestClient(app)
        self.assertEqual(c.get("/static/app.js").status_code, 200)
        for n in ("secret.py", ".env", "notes.md", "app.js.map", "../main.py", "%2e%2e/main.py"):
            self.assertEqual(c.get("/static/" + n).status_code, 404, n)


if __name__ == "__main__":
    unittest.main()
