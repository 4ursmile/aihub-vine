"""aihub-ui mini apps (aihubui/miniapps.py + the apps/* routes): manifest rules, the starter, the bridge calls and their permissions,
.xlsx / .csv tables, works run with an app file, signed sandboxed /m/ files, publish staging (works packed, no secrets) and install / update."""
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import miniapps, store  # noqa: E402
from tests.test_ui_sqlchat import FakeBox  # noqa: E402


def xlsx(path, rows, sheet="Orders"):
    """A minimal real workbook: shared strings for text, numbers inline."""
    strings, cells = [], []
    for r, row in enumerate(rows, 1):
        cs = []
        for c, v in enumerate(row):
            ref = "%s%d" % (chr(65 + c), r)
            if isinstance(v, str):
                strings.append(v)
                cs.append('<c r="%s" t="s"><v>%d</v></c>' % (ref, len(strings) - 1))
            else:
                cs.append('<c r="%s"><v>%s</v></c>' % (ref, v))
        cells.append('<row r="%d">%s</row>' % (r, "".join(cs)))
    ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    rn = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("xl/workbook.xml", '<workbook %s %s><sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets></workbook>' % (ns, rn, sheet))
        z.writestr("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="x"/></Relationships>')
        z.writestr("xl/sharedStrings.xml", "<sst %s>%s</sst>" % (ns, "".join("<si><t>%s</t></si>" % s for s in strings)))
        z.writestr("xl/worksheets/sheet1.xml", "<worksheet %s><sheetData>%s</sheetData></worksheet>" % (ns, "".join(cells)))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        os.makedirs(os.path.join(self.tmp, "ui"))
        old = store.ui_dir

        def ui_dir(*a):
            d = os.path.join(self.tmp, "ui", *a)
            os.makedirs(os.path.dirname(d) if a and "." in os.path.basename(d) else d, exist_ok=True)
            return d
        store.ui_dir = ui_dir
        self.addCleanup(setattr, store, "ui_dir", old)
        env = mock.patch.dict(os.environ, {"AIHUB_HOME": self.tmp})
        env.start()
        self.addCleanup(env.stop)
        import server
        self.S = server
        old_box, old_engine = server.BOX, server.ENGINE
        server.BOX, server.ENGINE = FakeBox(), mock.Mock()
        server.BOX.remove_prefix = lambda prefix: None
        server._HUB_APPS.clear()
        self.addCleanup(lambda: (setattr(server, "BOX", old_box), setattr(server, "ENGINE", old_engine)))

    def call(self, app, op, **args):
        return self.S.apps_call(None, {}, {"id": app["id"], "op": op, "args": args})["result"]

    def starter(self, title="Orders importer"):
        return self.S.apps_starter(None, {}, {"title": title, "targets": ["order_id", "amount"]})


class Manifest(unittest.TestCase):
    def test_bad_values_are_dropped_never_raised(self):
        m = miniapps.clean_manifest({"title": "  My   app ", "icon": "rocket", "version": "v1", "tags": ["Excel", "miniapp", "bad tag!" * 9, 3],
                                     "permissions": ["files", "root", "ai"], "works": {"go": "a1b2c3d4", "bad key!": "a1b2c3d4", "x": "../../etc"}})
        self.assertEqual(m["title"], "My app")
        self.assertEqual(m["icon"], "grid")
        self.assertEqual(m["version"], "1.0.0")
        self.assertEqual(m["tags"], ["excel", "3"])
        self.assertEqual(m["works"], {"go": "a1b2c3d4"})
        self.assertEqual(m["permissions"], ["files", "ai", "works"])      # naming a work asks for works
        with self.assertRaises(ValueError):
            miniapps.clean_manifest({"description": "no title"})


class Bridge(Base):
    def test_starter_is_a_working_app_with_its_work(self):
        r = self.starter()
        a = r["app"]
        self.assertTrue(a["url"].startswith("m/%s/%s/index.html" % (a["id"], self.S.sig("m:" + a["id"]))))
        self.assertEqual(set(a["permissions"]), {"files", "works"})
        self.assertEqual(a["works"], {"import": r["work"]["id"]})
        w = store.get_work(r["work"]["id"])
        self.assertEqual([n["type"] for n in w["nodes"]], ["start.manual", "code.python"])
        with open(os.path.join(miniapps.bundle_dir(a["id"]), "index.html"), encoding="utf-8") as f:
            page = f.read()
        self.assertIn('<script src="aihub-app.js"></script>', page)
        self.assertIn('["order_id", "amount"]', page)
        self.assertEqual(self.S.apps_list(None, {}, {})["items"][0]["id"], a["id"])

    def test_storage_files_tables_and_permissions(self):
        a = self.starter()["app"]
        self.call(a, "storage.set", key="mapping", value={"amount": "Total"})
        self.assertEqual(self.call(a, "storage.get", key="mapping"), {"amount": "Total"})
        self.assertIsNone(self.call(a, "storage.get", key="nope"))
        import base64
        csv_ = "Order ID;Total;Note\n1;10,5;a\n\n2;7;b\n"
        self.call(a, "files.save", name="../../orders.csv", data=base64.b64encode(csv_.encode()).decode())     # the name is only a name
        self.assertEqual([f["name"] for f in self.call(a, "files.list")], ["orders.csv"])
        t = self.call(a, "files.table", name="orders.csv")
        self.assertEqual(t["columns"], ["Order ID", "Total", "Note"])
        self.assertEqual(t["rows"], [["1", "10,5", "a"], ["2", "7", "b"]])
        self.assertEqual(t["total"], 2)
        p = os.path.join(self.tmp, "o.xlsx")
        xlsx(p, [["order_id", "amount"], ["A-1", 12], ["A-2", 3.5]])
        with open(p, "rb") as f:
            self.call(a, "files.save", name="o.xlsx", data=base64.b64encode(f.read()).decode())
        t = self.call(a, "files.table", name="o.xlsx", limit=1)
        self.assertEqual((t["sheets"], t["sheet"], t["columns"]), (["Orders"], "Orders", ["order_id", "amount"]))
        self.assertEqual(t["rows"], [["A-1", 12]])
        self.assertTrue(t["truncated"])
        self.assertEqual(base64.b64decode(self.call(a, "files.bytes", name="orders.csv")["data"]).decode(), csv_)
        for op, args in (("data.query", {"conn": "x", "sql": "select 1"}), ("ai.ask", {"prompt": "hi"})):
            with self.assertRaises(self.S.Err) as e:                                               # not in its manifest
                self.S.apps_call(None, {}, {"id": a["id"], "op": op, "args": args})
            self.assertIn("permission", str(e.exception))
        with self.assertRaises(self.S.Err):
            self.call(a, "files.text", name="missing.txt")
        with self.assertRaises(self.S.Err):
            self.call(a, "works.run", key="someone-elses")                                     # only the app's own works

    def test_a_work_runs_with_the_path_of_an_app_file(self):
        a = self.starter()["app"]
        self.call(a, "files.save", name="in.csv", data="aWQK")
        self.S.ENGINE.fire.return_value = "20261210-abc123"
        r = self.call(a, "works.run", key="import", files={"file": "in.csv"}, inputs={"mapping": "{}", "sheet": ""})
        self.assertEqual(r, {"run": "20261210-abc123"})
        w, node, ev, via = self.S.ENGINE.fire.call_args[0]
        self.assertEqual(node["type"], "start.manual")
        self.assertEqual(ev["data"]["file"], os.path.join(miniapps.files_dir(a["id"]), "in.csv"))
        run = {"id": "20261210-abc123", "status": "running", "nodes": {"map": {"label": "Map columns", "status": "running", "started": 1, "logfile": True, "input": "secret path"}}}
        with mock.patch.object(self.S.W, "get_run", return_value=run), mock.patch.object(self.S.W, "run_files", return_value=[{"path": "mapped.csv", "size": 9}]):
            s = self.call(a, "works.status", key="import", run="20261210-abc123")
        self.assertEqual(s["status"], "running")
        self.assertEqual(s["nodes"][0]["label"], "Map columns")
        self.assertNotIn("input", s["nodes"][0])
        self.assertEqual(s["files"], [{"path": "mapped.csv", "size": 9}])

    def test_signed_sandboxed_files(self):
        a = self.starter()["app"]
        sent = []

        class Fake:
            def _send(self, code, body, ctype, extra=None):
                sent.append((code, None))

            def _send_file(self, p, ctype, extra):
                sent.append((200, p, extra))
        good = "/m/%s/%s/" % (a["id"], self.S.sig("m:" + a["id"]))
        self.S.H._appfile(Fake(), good + "index.html")
        self.assertTrue(sent[-1][1].endswith(os.path.join("app", "index.html")))
        self.assertIn("sandbox", sent[-1][2]["Content-Security-Policy"])
        self.assertNotIn("allow-same-origin", sent[-1][2]["Content-Security-Policy"])
        self.S.H._appfile(Fake(), good + "aihub-app.js")
        self.assertTrue(sent[-1][1].endswith("miniapp-sdk.js"))
        for bad in ("/m/%s/%s/index.html" % (a["id"], "0" * 20), good + "../meta.json", good + "../data/storage.json", good + "miniapp.py"):
            self.S.H._appfile(Fake(), bad)
            self.assertIn(sent[-1][0], (403, 404), bad)


class Sharing(Base):
    def test_publish_packs_works_and_install_imports_them(self):
        r = self.starter("Shared importer")
        a, wid = r["app"], r["work"]["id"]
        w = store.get_work(wid)
        w["nodes"][1]["config"]["code"] = "print(1)"
        store.save_work(w)
        self.call(a, "storage.set", key="k", value=1)
        tmp = tempfile.mkdtemp(dir=self.tmp)
        out = miniapps.stage(a["id"], tmp)
        with open(os.path.join(out, "miniapp.json"), encoding="utf-8") as f:
            man = json.load(f)
        self.assertEqual(man["works"], {"import": "works/import.work.json"})
        with open(os.path.join(out, "works", "import.work.json"), encoding="utf-8") as f:
            shared = json.load(f)
        self.assertNotIn("id", shared)
        self.assertFalse(shared["enabled"])
        self.assertTrue(os.path.isfile(os.path.join(out, "aihub-app.js")))
        self.assertFalse(os.path.exists(os.path.join(out, "data")))                             # the publisher's data never travels

        m = miniapps.install_from(out, "bob@shared-importer", 3, "bob")
        self.assertNotEqual(m["id"], a["id"])
        self.assertEqual(m["source"]["ref"], "bob@shared-importer")
        new_wid = m["works"]["import"]
        self.assertNotEqual(new_wid, wid)
        self.assertEqual(store.get_work(new_wid)["miniapp"], m["id"])
        miniapps.storage_set(m["id"], "mine", True)
        m2 = miniapps.install_from(out, "bob@shared-importer", 4, "bob")                           # an update: same app, same work, data kept
        self.assertEqual((m2["id"], m2["works"]["import"], m2["source"]["rev"]), (m["id"], new_wid, 4))
        self.assertEqual(miniapps.storage_all(m["id"]), {"mine": True})
        with mock.patch.object(self.S.W, "drop_work") as drop:
            self.S.apps_delete(None, {}, {"id": m["id"]})
            self.assertEqual([c[0][0] for c in drop.call_args_list], [new_wid])                   # only the copy it imported
            self.S.apps_delete(None, {}, {"id": a["id"]})
            self.assertEqual(len(drop.call_args_list), 1)                                        # a work linked by id stays
        self.assertEqual(miniapps.items(), [])

    def test_publish_sends_a_tagged_html_space(self):
        a = self.starter()["app"]
        seen = []

        def run(args, timeout=0):
            seen.append(args)
            folder = args[2]
            self.assertTrue(os.path.isfile(os.path.join(folder, "works", "import.work.json")))
            return {"data": {"space": {"ref": "me@orders-importer", "rev": 1}, "url": "https://hub/#/s/me@orders-importer"}}
        with mock.patch.object(self.S.A, "run", side_effect=run):
            r = self.S.apps_publish(None, {}, {"id": a["id"], "tags": "Finance"})
        args = seen[0]
        self.assertEqual(args[:2], ["space", "publish"])
        self.assertEqual(args[3], "orders-importer")
        self.assertEqual(args[args.index("--kind") + 1], "html")
        self.assertEqual(args[args.index("--tags") + 1], "miniapp,finance")
        self.assertIn("--private", args)
        self.assertEqual(r["app"]["published"]["ref"], "me@orders-importer")

    def test_hub_listing_marks_installed_and_updates(self):
        out = os.path.join(self.tmp, "src")
        miniapps.new_starter(out, "X")
        m = miniapps.install_from(out, "bob@x", 1, "bob")
        doc = {"data": {"items": [{"ref": "bob@x", "rev": 2, "tags": ["miniapp"]}, {"ref": "ann@y", "rev": 1, "tags": ["miniapp"]},
                                  {"ref": "ann@deck", "rev": 1, "tags": ["slides"]}]}}
        with mock.patch.object(self.S.A, "run", return_value=doc) as run:
            items = self.S.apps_hub(None, {"q": "x"}, {})["items"]
        self.assertIn("--tag", run.call_args[0][0])
        self.assertEqual([(i["ref"], i["installed"], i["update"]) for i in items], [("bob@x", m["id"], True), ("ann@y", "", False)])


if __name__ == "__main__":
    unittest.main()


class SpaceListCli(unittest.TestCase):
    """`aihub space search WORDS --tag miniapp`: the words reach the hub (they used to be dropped), --tag / --shared pass through."""
    def test_search_words_and_tag_reach_the_hub(self):
        import argparse
        import urllib.parse
        from aihub.cli import spaces
        got = []
        with mock.patch.object(spaces.api, "call", side_effect=lambda m, path, *a, **k: got.append(path) or {"items": [], "total": 0}), \
                mock.patch.object(spaces.ui, "result"), mock.patch.object(spaces.ui, "out"), mock.patch.object(spaces.ui, "info"):
            spaces.cli(argparse.Namespace(action="search", target="orders", extra="import", tag="miniapp", shared=True, mine=False, limit=30, since=None, kind=None))
        q = dict(urllib.parse.parse_qsl(got[0].split("?", 1)[1]))
        self.assertEqual((q["q"], q["tag"], q["shared"]), ("orders import", "miniapp", "true"))
