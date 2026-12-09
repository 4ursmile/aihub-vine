"""Tests for aihub-ui built-in Finder endpoints (fs/list, fs/mkdir, fs/rename, fs/find) and terminal history/shell picking."""
import io
import os
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui")
if UI not in sys.path:
    sys.path.insert(0, UI)

import server as S  # noqa: E402
from aihubui import term  # noqa: E402


class TermHistoryAndShellTest(unittest.TestCase):
    def _pipe_term(self):
        t = term.Term.__new__(term.Term)
        t.pipe = True
        t.line = bytearray()
        t.history, t.hpos, t.hsaved = [], -1, ""
        t.buf = bytearray()
        t.base = 0
        t.code = None
        t.cv = threading.Condition()
        stdin = io.BytesIO()
        t.p = mock.Mock(stdin=stdin)
        t.kill = mock.Mock()
        return t, stdin

    def test_pipe_up_down_arrow_history_and_draft_restore(self):
        t, stdin = self._pipe_term()
        t._write_pipe(b"echo one\r")
        t._write_pipe(b"ls -la\r")
        self.assertEqual(t.history, ["echo one", "ls -la"])
        self.assertEqual(stdin.getvalue(), b"echo one\nls -la\n")

        # Type a partial draft, press Up twice, then Down twice -> restores draft
        t._write_pipe(b"git ")
        self.assertEqual(bytes(t.line), b"git ")
        t._write_pipe(b"\x1b[A")
        self.assertEqual(bytes(t.line), b"ls -la")
        t._write_pipe(b"\x1bOA")
        self.assertEqual(bytes(t.line), b"echo one")
        t._write_pipe(b"\x1b[B")
        self.assertEqual(bytes(t.line), b"ls -la")
        t._write_pipe(b"\x1bOB")
        self.assertEqual(bytes(t.line), b"git ")

        # Recall with Up and run it
        t._write_pipe(b"\x1b[A\r")
        self.assertEqual(stdin.getvalue(), b"echo one\nls -la\nls -la\n")
        self.assertEqual(t.history, ["echo one", "ls -la"])           # consecutive duplicate not duplicated

    def test_pick_shell_avoids_dash_and_nologin(self):
        with mock.patch.dict(os.environ, {"SHELL": "/bin/sh"}):
            sh = term.pick_shell()
            if os.path.isfile("/bin/bash") or os.path.isfile("/bin/zsh"):
                self.assertNotIn(os.path.basename(sh), ("sh", "dash", "nologin", "false"))
        with mock.patch.dict(os.environ, {"SHELL": "/usr/sbin/nologin"}):
            sh = term.pick_shell()
            self.assertNotEqual(os.path.basename(sh), "nologin")
        with mock.patch.dict(os.environ, {"SHELL": ""}, clear=False):
            sh = term.pick_shell()
            self.assertTrue(os.path.isfile(sh))


class FinderEndpointsTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self.td.name)
        os.makedirs(os.path.join(self.root, "alpha", "nested"))
        os.makedirs(os.path.join(self.root, "beta"))
        os.makedirs(os.path.join(self.root, ".secret"))
        os.makedirs(os.path.join(self.root, "node_modules", "pkg"))
        with open(os.path.join(self.root, "readme.md"), "w") as f:
            f.write("hello")
        with open(os.path.join(self.root, "config.json"), "w") as f:
            f.write("{}")
        with open(os.path.join(self.root, ".env"), "w") as f:
            f.write("X=1")
        with open(os.path.join(self.root, "alpha", "nested", "notes.json"), "w") as f:
            f.write("{}")

    def tearDown(self):
        self.td.cleanup()

    def test_fs_list_dirs_ext_and_hidden(self):
        r = S.fs_list(None, {"path": self.root, "dirs": "1"}, {})
        names = [i["name"] for i in r["items"]]
        self.assertIn("alpha", names)
        self.assertIn("beta", names)
        self.assertNotIn(".secret", names)
        self.assertNotIn("readme.md", names)
        self.assertTrue(r["places"])
        self.assertTrue(r["locations"])

        r_hid = S.fs_list(None, {"path": self.root, "dirs": "1", "hidden": "1"}, {})
        self.assertIn(".secret", [i["name"] for i in r_hid["items"]])

        r_json = S.fs_list(None, {"path": self.root, "ext": ".json"}, {})
        jnames = [i["name"] for i in r_json["items"]]
        self.assertIn("config.json", jnames)
        self.assertNotIn("readme.md", jnames)

        r_all = S.fs_list(None, {"path": self.root, "ext": ""}, {})
        anames = [i["name"] for i in r_all["items"]]
        self.assertIn("readme.md", anames)
        self.assertIn("config.json", anames)

    def test_fs_mkdir_and_validation(self):
        r = S.fs_mkdir(None, {}, {"path": self.root, "name": "new-dir"})
        self.assertTrue(r["ok"])
        self.assertTrue(os.path.isdir(os.path.join(self.root, "new-dir")))

        r2 = S.fs_mkdir(None, {}, {"path": self.root, "name": "deep/sub"})
        self.assertEqual(r2["name"], "deep")
        self.assertTrue(os.path.isdir(os.path.join(self.root, "deep", "sub")))

        for bad in ("", "../escape", "/abs/path", ".", "new-dir"):
            with self.assertRaises(S.Err):
                S.fs_mkdir(None, {}, {"path": self.root, "name": bad})

    def test_fs_rename_and_validation(self):
        r = S.fs_rename(None, {}, {"path": self.root, "old": "beta", "name": "gamma"})
        self.assertTrue(r["ok"])
        self.assertFalse(os.path.exists(os.path.join(self.root, "beta")))
        self.assertTrue(os.path.isdir(os.path.join(self.root, "gamma")))

        for bad in ("", "..", "a/b", "alpha"):
            with self.assertRaises(S.Err):
                S.fs_rename(None, {}, {"path": self.root, "old": "gamma", "name": bad})

    def test_fs_find_here_and_skip_noise(self):
        r = S.fs_find(None, {"path": self.root, "q": "nest", "dirs": "1", "scope": "here"}, {})
        self.assertEqual([i["name"] for i in r["items"]], ["nested"])

        # Skips node_modules by default
        r_nm = S.fs_find(None, {"path": self.root, "q": "pkg", "dirs": "1", "scope": "here"}, {})
        self.assertEqual(r_nm["items"], [])

        # Extension filtering in file search
        r_f = S.fs_find(None, {"path": self.root, "q": "notes", "ext": ".json", "scope": "here"}, {})
        self.assertEqual([i["name"] for i in r_f["items"]], ["notes.json"])
        r_f2 = S.fs_find(None, {"path": self.root, "q": "readme", "ext": ".json", "scope": "here"}, {})
        self.assertEqual(r_f2["items"], [])


if __name__ == "__main__":
    unittest.main()
