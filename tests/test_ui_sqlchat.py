"""aihub-ui Data Studio chat (sqlstudio.chat_*), the open-tabs view sent to the model, and schema/MongoDB prompt wiring."""
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

UI = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import sqlstudio, store  # noqa: E402


class FakeBox:
    def __init__(self):
        self.data = {}

    def get_all(self):
        return dict(self.data)

    def put(self, k, v):
        self.data[k] = v

    def remove(self, k):
        self.data.pop(k, None)


def tabs_ctx(n, active="t0", conn_id="c1"):
    tabs = []
    for i in range(n):
        tabs.append({
            "id": "t%d" % i, "n": i + 1, "name": "Query %d" % (i + 1),
            "conn_id": conn_id, "conn_name": "Shop", "driver": "sqlite",
            "sql": ("SELECT id, total FROM orders WHERE id > %d;\n" % i) * 30,
            "params": {"min_id": str(i)} if i == 0 else {},
            "running": i == 1,
            "result": {"ok": True, "columns": ["id", "total"], "row_count": 2, "ms": 12,
                       "sample": [[1, 99.5], [2, 42.0]]} if i == 0 else None,
        })
    return {"active_tab": active, "active_conn": {"id": conn_id, "name": "Shop", "driver": "sqlite", "scope": {}}, "tabs": tabs}


class SqlChatBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_dir, self.old_ask = store.ui_dir, sqlstudio._ask_chat
        store.ui_dir = lambda *a: os.path.join(self.tmp, *a)
        sqlstudio._digests.clear()
        self.box = FakeBox()
        self.prompts = []

        def ask(box, system, prompt, model="", tokens=8000):
            self.prompts.append((system, prompt, model))
            return 'Here you go.\n```sql tab=current run\nSELECT 1 AS ok;\n```', "test-model", "api"
        sqlstudio._ask_chat = ask

        self.c1 = sqlstudio.save(self.box, {"name": "Shop", "driver": "sqlite", "database": ""})
        self.c2 = sqlstudio.save(self.box, {"name": "Events", "driver": "mongodb", "host": "localhost", "database": "ev"})
        self.p_digest = mock.patch.object(sqlstudio, "digest", side_effect=lambda box, cid, schema="", table="", fresh=False: {
            "ok": True, "schema": schema or "main", "schemas": ["main"], "total": 1,
            "tables": [{"name": "orders" if cid == self.c1["id"] else "clicks", "kind": "table",
                        "columns": [{"name": "id", "type": "INTEGER", "pk": True}, {"name": "total", "type": "REAL", "pk": False}], "fks": []}]
        })
        self.p_digest.start()

    def tearDown(self):
        self.p_digest.stop()
        store.ui_dir, sqlstudio._ask_chat = self.old_dir, self.old_ask
        sqlstudio._digests.clear()
        shutil.rmtree(self.tmp, ignore_errors=True)


class SqlChatTest(SqlChatBase):
    def test_send_keeps_a_session_with_history_and_schemas(self):
        r = sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "text": "top orders", "ctx": tabs_ctx(3, "t0", self.c1["id"]), "focus": "Query 1"})
        s = r["session"]
        self.assertEqual([m["role"] for m in s["messages"]], ["user", "assistant"])
        self.assertEqual(s["title"], "top orders")
        self.assertEqual(s["conn"], self.c1["id"])
        self.assertEqual(s["conn_name"], "Shop")
        self.assertEqual(s["messages"][0]["focus"], "Query 1")
        self.assertIn("<- ACTIVE", self.prompts[0][1])
        self.assertIn("orders", self.prompts[0][1])
        self.assertIn("id | total", self.prompts[0][1])
        self.assertNotIn("MongoDB", self.prompts[0][0])

        r2 = sqlstudio.chat_send(self.box, {"id": s["id"], "conn": self.c1["id"], "text": 'tab "Query 1" (Shop) ran OK (1 row, 4 ms)\nok\n1', "kind": "result", "ctx": tabs_ctx(3, "t0", self.c1["id"])})
        self.assertEqual([m["role"] for m in r2["session"]["messages"]], ["user", "assistant", "result", "assistant"])
        self.assertIn("Query result: tab \"Query 1\"", self.prompts[1][1])
        self.assertIn("User: top orders", self.prompts[1][1])

        rows = sqlstudio.chat_op("list", {"conn": self.c1["id"]})["sessions"]
        self.assertEqual([x["id"] for x in rows], [s["id"]])
        self.assertEqual(rows[0]["n"], 4)
        self.assertEqual(sqlstudio.chat_op("list", {"conn": self.c2["id"]})["sessions"], [])
        self.assertEqual(len(sqlstudio.chat_op("list", {"conn": self.c2["id"], "all": True})["sessions"]), 1)
        self.assertEqual(len(sqlstudio.chat_op("get", {"id": s["id"]})["session"]["messages"]), 4)

    def test_mongo_and_others_context(self):
        sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "others": [self.c2["id"]], "text": "compare clicks", "ctx": tabs_ctx(1, "t0", self.c1["id"])})
        self.assertIn("MongoDB", self.prompts[0][0])
        self.assertIn("orders", self.prompts[0][1])
        self.assertIn("clicks", self.prompts[0][1])

    def test_mark_rename_delete_and_bad_ids(self):
        s = sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "text": "hi", "ctx": tabs_ctx(1, "t0", self.c1["id"])})["session"]
        sqlstudio.chat_op("mark", {"id": s["id"], "i": 1, "a": 0, "state": "ran"})
        self.assertEqual(sqlstudio.chat_op("get", {"id": s["id"]})["session"]["messages"][1]["acts"], {"0": "ran"})
        renamed = sqlstudio.chat_op("rename", {"id": s["id"], "title": "Revenue exploration"})["session"]
        self.assertEqual(renamed["title"], "Revenue exploration")
        with self.assertRaises(ValueError):
            sqlstudio.chat_op("mark", {"id": s["id"], "i": 9, "a": 0, "state": "ran"})
        for bad in ("../../etc/passwd", "x" * 20, ""):
            with self.assertRaises(ValueError):
                sqlstudio.chat_op("get", {"id": bad})
        sqlstudio.chat_op("delete", {"id": s["id"]})
        self.assertEqual(sqlstudio.chat_op("list", {"all": True})["sessions"], [])
        with self.assertRaises(ValueError):
            sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "text": "  "})

    def test_failed_model_call_keeps_question_and_retry(self):
        def boom(*a, **k):
            raise RuntimeError("model down")
        sqlstudio._ask_chat = boom
        r = sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "text": "why?", "ctx": tabs_ctx(1, "t0", self.c1["id"])})
        self.assertEqual(r["error"], "model down")
        self.assertEqual([m["role"] for m in r["session"]["messages"]], ["user"])
        sqlstudio._ask_chat = lambda *a, **k: ("because", "m", "api")
        r2 = sqlstudio.chat_retry(self.box, {"id": r["session"]["id"], "conn": self.c1["id"], "ctx": tabs_ctx(1, "t0", self.c1["id"])})
        self.assertEqual([(m["role"], m["text"]) for m in r2["session"]["messages"]], [("user", "why?"), ("assistant", "because")])

    def test_results_sent_with_next_message(self):
        s = sqlstudio.chat_send(self.box, {"conn": self.c1["id"], "text": "go", "ctx": tabs_ctx(1, "t0", self.c1["id"])})["session"]
        r = sqlstudio.chat_send(self.box, {"id": s["id"], "conn": self.c1["id"], "text": "and now?", "results": 'tab "Query 1" FAILED', "ctx": tabs_ctx(1, "t0", self.c1["id"])})
        self.assertEqual([m["role"] for m in r["session"]["messages"]], ["user", "assistant", "result", "user", "assistant"])


class StudioViewTest(unittest.TestCase):
    def test_active_tab_in_full_and_other_tabs_budgeted(self):
        v = sqlstudio._studio_view(tabs_ctx(40, "t0"), budget=6000)
        self.assertLessEqual(len(v), 9000)
        self.assertIn("[#1 id=t0] 'Query 1' (conn: Shop, sqlite)  <- ACTIVE", v)
        self.assertIn("# params: min_id='0'", v)
        self.assertIn("1 | 99.5", v)
        self.assertIn("(RUNNING)", v)
        self.assertEqual(sqlstudio._studio_view({}), "(no query tabs open)")

    def test_error_tab_formatted(self):
        ctx = tabs_ctx(1, "t0")
        ctx["tabs"][0]["result"] = {"ok": False, "error": "no such column: foo"}
        v = sqlstudio._studio_view(ctx)
        self.assertIn("# error:\nno such column: foo", v)


class AgenticTurnTest(SqlChatBase):
    """The chat looks things up itself in the same turn: ```query / ```schema blocks run on the server, results go back to the model."""

    def test_lookups_run_and_feed_back_until_the_answer(self):
        replies = iter(['Checking.\n```query conn="Shop" limit=5\nSELECT id FROM orders\n```',
                        'Top order is 1.\n```sql tab=new name="Top" run\nSELECT id FROM orders LIMIT 1\n```', "Again: order 1."])
        sqlstudio._ask_chat = lambda box, system, prompt, model="", tokens=8000: (self.prompts.append(prompt) or next(replies), "m", "api")
        ran = []
        with mock.patch.object(sqlstudio, "ai_query", side_effect=lambda box, cid, sql, limit=30: ran.append((cid, sql, limit)) or
                               {"ok": True, "rows": [[1]], "text": "id\n1\n(1 row)"}):
            s = sqlstudio.chat_send(self.box, {"id": "abcdef0123456789abcd", "text": "which order is biggest?", "ctx": {}})["session"]
        self.assertEqual(s["id"], "abcdef0123456789abcd")                     # the page chose the id: it watched this session from the start
        self.assertEqual(ran, [(self.c1["id"], "SELECT id FROM orders", 5)])
        self.assertEqual([m["role"] for m in s["messages"]], ["user", "look", "assistant"])
        self.assertEqual(s["messages"][1]["steps"][0]["title"], "Queried Shop: 1 row")
        self.assertIn("Lookup results", self.prompts[1])                         # the second call saw the rows
        self.assertIn("id\n1", self.prompts[1])
        self.assertIn("- Shop (sqlite)", self.prompts[0])                           # every connection is listed, none was selected
        self.assertIn("- Events (mongodb)", self.prompts[0])
        self.assertNotIn("no connection selected", self.prompts[0])
        on_disk = sqlstudio._chat_load(s["id"])
        self.assertEqual(len(on_disk["messages"]), 3)
        r = sqlstudio.chat_retry(self.box, {"id": s["id"], "ctx": {}})          # retry drops the look rounds with the answer
        self.assertEqual(r["session"]["messages"][0]["role"], "user")

    def test_lookups_stop_after_the_round_limit(self):
        sqlstudio._ask_chat = lambda box, system, prompt, model="", tokens=8000: (self.prompts.append(prompt) or '```schema conn="Shop"\n```', "m", "api")
        s = sqlstudio.chat_send(self.box, {"text": "loop forever", "ctx": {}})["session"]
        from aihubui import chatlook
        self.assertEqual(len(self.prompts), chatlook.ROUNDS + 1)
        self.assertIn("answer now", self.prompts[-1])
        self.assertEqual(s["messages"][-1]["role"], "assistant")

    def test_lookup_errors_reach_the_model(self):
        replies = iter(['```query conn="Nope"\nSELECT 1\n```', "Sorry, that connection does not exist."])
        sqlstudio._ask_chat = lambda box, system, prompt, model="", tokens=8000: (self.prompts.append(prompt) or next(replies), "m", "api")
        s = sqlstudio.chat_send(self.box, {"text": "x", "ctx": {}})["session"]
        st = s["messages"][1]["steps"][0]
        self.assertFalse(st["ok"])
        self.assertIn("FAILED", self.prompts[1])


if __name__ == "__main__":
    unittest.main()
