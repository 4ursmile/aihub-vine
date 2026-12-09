"""aihub-ui Notebook chat (jupyterai.chat_*), the notebook view it sends to the model, the server-folder lookup and terminals started in a folder."""
import os
import shutil
import sys
import tempfile
import unittest

UI = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import jupyter, jupyterai, store  # noqa: E402


def cells(n, focus=None):
    return {"lang": "python", "kernel": {"name": "Python 3", "state": "idle"}, "focus": focus or "",
            "cells": [{"id": "c%03d" % i, "n": i + 1, "type": "code", "src": ("x%d = %d\n" % (i, i)) * 60, "out": "out %d" % i, "err": "", "ec": i, "run": ""} for i in range(n)]}


class ChatBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_dir, self.old_ask = store.ui_dir, jupyterai._ask
        store.ui_dir = lambda *a: os.path.join(self.tmp, *a)
        self.prompts = []

        def ask(box, system, prompt, key, tokens, quick=False):
            self.prompts.append((system, prompt, key))
            return "Done.\n```python cell=new run\nprint(1)\n```", "test-model", "api"
        jupyterai._ask = ask

    def tearDown(self):
        store.ui_dir, jupyterai._ask = self.old_dir, self.old_ask
        shutil.rmtree(self.tmp, ignore_errors=True)


class ChatTest(ChatBase):
    def test_send_keeps_a_session_with_history(self):
        r = jupyterai.chat_send(None, {"server": "s1", "path": "a/nb.ipynb", "text": "plot the data", "ctx": cells(3, "c001"), "focus": "c001"})
        s = r["session"]
        self.assertEqual([m["role"] for m in s["messages"]], ["user", "assistant"])
        self.assertEqual(s["title"], "plot the data")
        self.assertEqual(s["messages"][0]["focus"], "c001")
        self.assertEqual(self.prompts[0][2], "chat")                       # the chat's own model setting
        self.assertIn("<- FOCUSED", self.prompts[0][1])
        r2 = jupyterai.chat_send(None, {"id": s["id"], "server": "s1", "path": "a/nb.ipynb", "text": "cell c003 (#3) ran OK", "kind": "result", "ctx": cells(3)})
        self.assertEqual([m["role"] for m in r2["session"]["messages"]], ["user", "assistant", "result", "assistant"])
        self.assertIn("Notebook result: cell c003", self.prompts[1][1])
        self.assertIn("User: plot the data", self.prompts[1][1])           # the history goes with every turn
        rows = jupyterai.chat_op("list", {"server": "s1", "path": "a/nb.ipynb"})["sessions"]
        self.assertEqual([x["id"] for x in rows], [s["id"]])
        self.assertEqual(rows[0]["n"], 4)
        self.assertEqual(jupyterai.chat_op("list", {"server": "s1", "path": "other.ipynb"})["sessions"], [])
        self.assertEqual(len(jupyterai.chat_op("get", {"id": s["id"]})["session"]["messages"]), 4)

    def test_mark_delete_and_bad_ids(self):
        s = jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "hi", "ctx": cells(1)})["session"]
        jupyterai.chat_op("mark", {"id": s["id"], "i": 1, "a": 0, "state": "ran"})
        self.assertEqual(jupyterai.chat_op("get", {"id": s["id"]})["session"]["messages"][1]["acts"], {"0": "ran"})
        with self.assertRaises(ValueError):
            jupyterai.chat_op("mark", {"id": s["id"], "i": 9, "a": 0, "state": "ran"})
        for bad in ("../../etc/passwd", "x" * 20, ""):
            with self.assertRaises(ValueError):
                jupyterai.chat_op("get", {"id": bad})
        jupyterai.chat_op("delete", {"id": s["id"]})
        self.assertEqual(jupyterai.chat_op("list", {"server": "s", "path": "n.ipynb"})["sessions"], [])
        with self.assertRaises(ValueError):
            jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "  "})

    def test_failed_model_call_keeps_the_question_and_retry_asks_again(self):
        def boom(*a, **k):
            raise RuntimeError("model down")
        jupyterai._ask = boom
        r = jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "why?", "ctx": cells(2)})
        self.assertEqual(r["error"], "model down")
        self.assertEqual([m["role"] for m in r["session"]["messages"]], ["user"])
        jupyterai._ask = lambda *a, **k: ("because", "m", "api")
        r2 = jupyterai.chat_retry(None, {"id": r["session"]["id"], "server": "s", "path": "n.ipynb", "ctx": cells(2)})
        self.assertEqual([(m["role"], m["text"]) for m in r2["session"]["messages"]], [("user", "why?"), ("assistant", "because")])

    def test_results_sent_with_the_next_message(self):
        s = jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "go", "ctx": cells(1)})["session"]
        r = jupyterai.chat_send(None, {"id": s["id"], "server": "s", "path": "n.ipynb", "text": "and now?", "results": "cell c000 (#1) FAILED", "ctx": cells(1)})
        self.assertEqual([m["role"] for m in r["session"]["messages"]], ["user", "assistant", "result", "user", "assistant"])


class ViewTest(unittest.TestCase):
    def test_focus_in_full_far_cells_shortened_to_the_budget(self):
        v = jupyterai._nb_view(cells(80, "c040"), budget=12000)
        self.assertLessEqual(len(v), 14000)
        self.assertIn("[#41 id=c040] code (ran [40])  <- FOCUSED", v)
        near = v.split("[#41 id=c040]")[1].split("[#42")[0]
        self.assertGreater(near.count("x40 = 40"), 50)                       # the focused cell is whole
        self.assertIn("[#1 id=c000] code (ran [0]): x0 = 0", v)               # the far ones are one line
        self.assertIn("[#80 id=c079]", v)
        self.assertEqual(jupyterai._nb_view({}), "(the notebook is empty)")

    def test_errors_and_running_cells_are_marked(self):
        c = cells(2)
        c["cells"][1].update(err="\x1b[31mNameError\x1b[0m: name 'y' is not defined", run="run")
        v = jupyterai._nb_view(c)
        self.assertIn("(RUNNING)", v)
        self.assertIn("# error:\nNameError: name 'y' is not defined", v)


class FakeConn:
    def __init__(self, rec):
        self.id, self.rec = rec["id"], rec


class RootAndTermTest(unittest.TestCase):
    def setUp(self):
        self.old_http, self.calls = jupyter.http, []

        def http(c, method, path, body=None, **k):
            self.calls.append((method, path, body))
            return {"name": "7"} if path == "terminals" else []
        jupyter.http = http

    def tearDown(self):
        jupyter.http = self.old_http

    def test_terminal_in_a_folder(self):
        c = FakeConn({"id": "x", "kind": "server"})
        jupyter.term_new(c, "data/raw/")
        jupyter.term_new(c)
        self.assertEqual(self.calls, [("POST", "terminals", {"cwd": "data/raw"}), ("POST", "terminals", {})])
        with self.assertRaises(ValueError):
            jupyter.term_new(c, "../secret")

    def test_local_root_and_no_kernel(self):
        tmp = tempfile.mkdtemp()
        try:
            self.assertEqual(jupyter.root_dir(FakeConn({"id": "l", "kind": "local", "root": tmp})), os.path.abspath(tmp))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.assertEqual(jupyter.root_dir(FakeConn({"id": "r", "kind": "server"})), "")    # no session: unknown, not a guess

    def test_root_from_a_kernels_working_folder(self):
        cwd = {"k1": "'/home/u/proj/a/b'", "k2": "'C:\\\\Users\\\\u\\\\nb'"}

        class Ch:
            def __init__(self, kid):
                self.kid = kid

            def read(self, after, wait):
                if after == 1 << 60:
                    return [], 5, False
                return [(6, {"t": "execute_reply", "p": "m-" + self.kid, "c": {"user_expressions": {"cwd": {"status": "ok", "data": {"text/plain": cwd[self.kid]}}}}})], 6, False
        sessions = [{"path": "a/b/x.ipynb", "kernel": {"id": "k1", "execution_state": "idle"}}]
        old = jupyter.channel, jupyter.execute
        jupyter.http = lambda c, m, p, *a, **k: sessions
        jupyter.channel = lambda c, kind, kid: Ch(kid)
        jupyter.execute = lambda c, kid, code, **k: "m-" + kid
        try:
            self.assertEqual(jupyter.root_dir(FakeConn({"id": "srv1", "kind": "server"})), "/home/u/proj")
            sessions[:] = [{"path": "nb/y.ipynb", "kernel": {"id": "k2"}}]
            self.assertEqual(jupyter.root_dir(FakeConn({"id": "srv2", "kind": "hub"})), "C:\\Users\\u")
            sessions[:] = [{"path": "zz/y.ipynb", "kernel": {"id": "k1"}}]                  # the kernel moved away (os.chdir): no answer
            self.assertEqual(jupyter.root_dir(FakeConn({"id": "srv3", "kind": "server"})), "")
        finally:
            jupyter.channel, jupyter.execute = old
            jupyter._root_cache.clear()


class AgenticNotebookTest(ChatBase):
    def test_peek_only_in_agent_mode_and_connections_listed(self):
        replies = iter(["```peek\ndf.shape\n```", "It has 3 rows.\n```python cell=new run\ndf.head()\n```"])
        jupyterai._ask = lambda box, system, prompt, key, tokens, quick=False: (self.prompts.append((system, prompt)) or next(replies), "m", "api")
        seen = []
        peek = lambda code: (seen.append(code) or "(3, 2)", True)
        s = jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "how big is df?", "ctx": cells(1), "mode": "auto"}, "", peek)["session"]
        self.assertEqual(seen, ["df.shape"])
        self.assertEqual([m["role"] for m in s["messages"]], ["user", "look", "assistant"])
        self.assertIn("(3, 2)", self.prompts[1][1])
        self.assertIn("```peek", self.prompts[0][0])
        self.assertIn("# Data connections", self.prompts[0][1])
        self.assertIn('```sql cell=new conn="<connection>" var=df run', self.prompts[0][0])
        self.prompts.clear()
        jupyterai._ask = lambda box, system, prompt, key, tokens, quick=False: (self.prompts.append((system, prompt)) or "```peek\nx\n```", "m", "api")
        s = jupyterai.chat_send(None, {"server": "s", "path": "n.ipynb", "text": "ask mode", "ctx": cells(1), "mode": "ask"}, "", peek)["session"]
        self.assertNotIn("```peek", self.prompts[0][0])                             # Ask mode: no kernel peeks offered or run
        self.assertEqual(len(self.prompts), 1)
        self.assertEqual(seen, ["df.shape"])
        self.assertEqual(s["messages"][-1]["role"], "assistant")


if __name__ == "__main__":
    unittest.main()
