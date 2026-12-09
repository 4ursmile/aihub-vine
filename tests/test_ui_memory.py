"""aihub-ui: one Claude Code memory folder for every UI chat (chat.memory_dir / settings_args) and reading earlier chats (chatcli.py, chat/recall)."""
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

UI = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import chat, chatcli, store  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        env = {"AIHUB_HOME": os.path.join(self.tmp, "aihub"), "HOME": self.tmp, "CLAUDE_CODE_DISABLE_AUTO_MEMORY": None}
        old = {k: os.environ.get(k) for k in env}
        for k, v in env.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self.addCleanup(lambda: [os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v) for k, v in old.items()])
        os.makedirs(os.path.join(self.tmp, ".claude"))

    def claude_settings(self, d, name="settings.json"):
        with open(os.path.join(self.tmp, ".claude", name), "w") as f:
            json.dump(d, f)


class SharedMemory(Base):
    def test_every_chat_gets_the_same_memory_folder(self):
        d = chat.memory_dir()
        self.assertEqual(d, store.ui_dir("memory"))
        self.assertTrue(os.path.isdir(d))
        a = chat.settings_args()
        self.assertEqual(a[0], "--settings")
        self.assertEqual(json.loads(a[1]), {"autoMemoryDirectory": d})
        s1, s2 = store.create_session("a", "", "sys"), store.create_session("b", "", "sys")
        c1, c2 = chat._spec(s1)[0], chat._spec(s2)[0]
        self.assertNotEqual(store.session_dir(s1["id"]), store.session_dir(s2["id"]))
        self.assertEqual(c1[c1.index("--settings") + 1], c2[c2.index("--settings") + 1])

    def test_off_or_the_users_own_choice_wins(self):
        store.save_prefs({"shared_memory": False})
        self.assertIsNone(chat.memory_dir())
        self.assertEqual(chat.settings_args(), [])
        store.save_prefs({"shared_memory": True})
        self.claude_settings({"autoMemoryDirectory": "/somewhere"})
        self.assertIsNone(chat.memory_dir())
        self.claude_settings({"autoMemoryEnabled": False})
        self.assertIsNone(chat.memory_dir())
        self.claude_settings({})
        with mock.patch.dict(os.environ, {"CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}):
            self.assertIsNone(chat.memory_dir())
        self.assertTrue(chat.memory_dir())

    def test_a_chosen_settings_file_is_merged_not_replaced(self):
        mine = os.path.join(self.tmp, "mine.json")
        with open(mine, "w") as f:
            json.dump({"env": {"X": "1"}, "model": "sonnet"}, f)
        store.save_prefs({"claude_settings": mine})
        a = chat.settings_args()
        self.assertNotEqual(a[1], mine)                                          # claude keeps only the last --settings: one merged file
        with open(a[1]) as f:
            d = json.load(f)
        self.assertEqual(d, {"env": {"X": "1"}, "model": "sonnet", "autoMemoryDirectory": chat.memory_dir()})
        m = os.stat(a[1]).st_mtime_ns
        chat.settings_args()
        self.assertEqual(os.stat(a[1]).st_mtime_ns, m)                           # not rewritten when nothing changed
        store.save_prefs({"shared_memory": False})
        self.assertEqual(chat.settings_args(), ["--settings", mine])

    def test_the_prompt_names_the_recall_command_and_the_shared_memory(self):
        p = chat.build_system()
        self.assertIn("chatcli.py search", p)
        self.assertIn("memory folder is shared", p)
        self.assertNotIn("{CHAT_CLI}", p)
        self.assertNotIn("{MEM_LINE}", p)
        store.save_prefs({"shared_memory": False})
        self.assertNotIn("memory folder is shared", chat.build_system())


class Routes(Base):
    def setUp(self):
        super().setUp()
        import server
        self.S = server

    def test_memory_notes_list_and_forget(self):
        d = chat.memory_dir()
        with open(os.path.join(d, "MEMORY.md"), "w") as f:
            f.write("- [Tabs](tabs.md) - uses tabs\n- [Db](db.md) - prod db is read-only\n")
        for n, desc in (("tabs.md", "the user indents with tabs"), ("db.md", "prod db is read-only")):
            with open(os.path.join(d, n), "w") as f:
                f.write("---\nname: %s\ndescription: %s\n---\nbody\n" % (n[:-3], desc))
        r = self.S.memory_list(None, {}, {})
        self.assertTrue(r["enabled"])
        self.assertEqual({x["name"]: x["description"] for x in r["items"] if not x["index"]}, {"db.md": "prod db is read-only", "tabs.md": "the user indents with tabs"})
        r = self.S.memory_delete(None, {}, {"name": "tabs.md"})
        self.assertEqual([x["name"] for x in r["items"]], ["MEMORY.md", "db.md"])
        self.assertEqual(open(os.path.join(d, "MEMORY.md")).read(), "- [Db](db.md) - prod db is read-only\n")
        for bad in ("MEMORY.md", "../x.md", "a/b.md", "x.txt"):
            with self.assertRaises(self.S.Err):
                self.S.memory_delete(None, {}, {"name": bad})

    def test_recall_gives_the_tail_of_a_chat_as_text(self):
        s = store.create_session("Sales report", "", "sys")
        store.append(s["id"], {"k": "user", "text": "make the sales report"})
        store.append(s["id"], {"k": "msg", "blocks": [{"type": "tool", "name": "Write"}, {"type": "text", "text": "Done: report.html " + "x" * 2000}]})
        r = self.S.chat_recall(None, {"id": s["id"]}, {})
        self.assertEqual(r["title"], "Sales report")
        self.assertIn("User: make the sales report", r["text"])
        self.assertIn("[used tools: Write]", r["text"])
        self.assertFalse(r["cut"])
        r = self.S.chat_recall(None, {"id": s["id"], "chars": "500"}, {})
        self.assertTrue(r["cut"])
        self.assertEqual(len(r["text"]), 500)
        with self.assertRaises(self.S.Err):
            self.S.chat_recall(None, {"id": "nope"}, {})


class Cli(unittest.TestCase):
    def run_cli(self, *a):
        out = io.StringIO()
        with redirect_stdout(out):
            chatcli.main(list(a))
        return out.getvalue()

    def test_search_leaves_this_chat_out_and_show_prints_the_text(self):
        hits = {"results": [{"id": "me", "title": "this one", "updated": 0}, {"id": "abc", "title": "Sales", "updated": 0, "snippet": "the report"}]}
        with mock.patch.object(chatcli, "call", return_value=hits) as c, mock.patch.dict(os.environ, {"AIHUB_UI_SESSION": "me"}):
            out = self.run_cli("search", "sales", "report")
        self.assertIn("sessions/search?q=sales%20report", c.call_args[0][1])
        self.assertNotIn("this one", out)
        self.assertIn("abc", out)
        self.assertIn("the report", out)
        with mock.patch.object(chatcli, "call", return_value={"id": "abc", "title": "Sales", "text": "User: hi", "cut": True}) as c:
            out = self.run_cli("show", "abc", "--chars", "3000")
        self.assertIn("chars=3000", c.call_args[0][1])
        self.assertIn("earlier part left out", out)
        self.assertTrue(out.rstrip().endswith("User: hi"))


if __name__ == "__main__":
    unittest.main()
