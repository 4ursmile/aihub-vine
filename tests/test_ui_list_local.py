"""aihub-ui: `aihub --json list` answered from its own files (aihubui/aihub.py list_local) must be the CLI's answer, and a page
load must not wait for a CLI process."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui"))
from aihubui import aihub as A  # noqa: E402

REAL_RUN, REAL_RUN_CLI = A.run, A._run          # other test modules leave A.run / A._run patched

STATE = {"packages": {
    "zeta-bot": {"version": "1.2.0", "type": "bot", "components": ["bot"], "path": "/p/zeta", "bot_home": "/h/zeta", "venv": "/v", "enabled": False,
                 "deps": ["x>=1"], "api_key": "sk-1", "tools": {"token": "abc", "n": 1}, "installed": "2026-01-01"},
    "alpha": {"version": "0.1.0", "type": "skill", "components": ["skill"], "path": "/p/alpha", "source": "hub", "shims": ["a"], "rev": "abc",
              "repo": "r", "extra": "dropped"},
}}


class ListLocal(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aihub-list-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, ".aihub")
        os.makedirs(self.home)
        env = {"HOME": self.tmp, "AIHUB_HOME": self.home}
        p = mock.patch.dict(os.environ, env)
        p.start()
        self.addCleanup(p.stop)
        os.environ.pop("AIHUB_URL", None)
        A._real.update(ok=None, at=0.0, busy=False, version=None)
        for name, real in (("run", REAL_RUN), ("_run", REAL_RUN_CLI)):
            self.addCleanup(setattr, A, name, getattr(A, name))
            setattr(A, name, real)

    def write(self, name, doc):
        with open(os.path.join(self.home, name), "w") as f:
            json.dump(doc, f)

    def real(self):
        env = dict(os.environ, PYTHONPATH=ROOT, AIHUB_NO_UPDATE="1", AIHUB_JSON="1")
        out = subprocess.run([sys.executable, "-m", "aihub.cli", "--json", "list"], capture_output=True, text=True, env=env, cwd=self.tmp, timeout=120)
        return json.loads(out.stdout)

    def same(self):
        before = A.list_local()
        real = self.real()                                            # a first CLI run writes config.json client_id
        loc = A.list_local()
        self.assertEqual(dict(before["context"], client_id=None), dict(loc["context"], client_id=None))
        loc["context"]["cli_version"] = real["context"]["cli_version"]
        self.assertEqual(loc, real)

    def test_matches_the_cli_with_packages_and_a_signed_in_hub(self):
        self.write("state.json", STATE)
        self.write("config.json", {"hub": "https://hub.example", "client_id": "cid"})
        self.write("credentials.json", {"token": "t", "username": "ann"})
        self.same()

    def test_matches_the_cli_on_an_empty_home(self):
        self.same()

    def test_matches_the_cli_with_aihub_url(self):
        with mock.patch.dict(os.environ, {"AIHUB_URL": "https://env.example"}):
            self.same()

    def test_unreadable_state_leaves_it_to_the_cli(self):
        with open(os.path.join(self.home, "state.json"), "w") as f:
            f.write("{broken")
        self.assertIsNone(A.list_local())

    def test_run_list_answers_without_waiting_for_the_cli_and_checks_it_behind(self):
        self.write("state.json", STATE)
        started = threading.Event()

        def slow(args, stdin=None, timeout=600):
            started.set()
            time.sleep(0.5)
            return A.list_local()
        with mock.patch.object(A, "_run", side_effect=slow) as cli, mock.patch.object(A, "REAL_DELAY", 0), mock.patch.object(A, "command", return_value=[sys.executable]):
            A.invalidate()
            t = time.time()
            doc = A.run(["list"])
            self.assertLess(time.time() - t, 0.3)
            self.assertEqual([p["name"] for p in doc["data"]], ["alpha", "zeta-bot"])
            self.assertTrue(started.wait(5))
            A.run(["list"])
            A.run(["list"])
            time.sleep(0.8)
            self.assertEqual(cli.call_count, 1)                       # one real run behind, not one per call

    def test_after_a_failed_real_run_callers_get_the_cli_error(self):
        def bad(args, stdin=None, timeout=600):
            raise A.CliError("broken CLI")
        with mock.patch.object(A, "_run", side_effect=bad), mock.patch.object(A, "command", return_value=[sys.executable]):
            A.invalidate()
            with self.assertRaises(A.CliError):
                A.run(["list"], _local=False)
            with self.assertRaises(A.CliError):
                A.run(["list"])


if __name__ == "__main__":
    unittest.main()


class RunsLocal(unittest.TestCase):
    """`aihub --json run list` between real runs comes from runs/*.json (the Services page polls it every 5 s)."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aihub-runs-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, ".aihub")
        os.makedirs(os.path.join(self.home, "runs"))
        p = mock.patch.dict(os.environ, {"HOME": self.tmp, "AIHUB_HOME": self.home})
        p.start()
        self.addCleanup(p.stop)
        os.environ.pop("AIHUB_URL", None)
        for name, real in (("run", REAL_RUN), ("_run", REAL_RUN_CLI)):
            self.addCleanup(setattr, A, name, getattr(A, name))
            setattr(A, name, real)
        A.invalidate()
        self.addCleanup(A.invalidate)
        now = time.time()
        for r in ({"id": "up", "bot": "zeta-bot", "status": "running", "sup_pid": 1, "beat": now, "pid": 2},
                  {"id": "gone", "bot": "zeta-bot", "status": "running", "sup_pid": 1, "beat": now - 1000},
                  {"id": "bad", "bot": "zeta-bot", "status": "failed", "last_exit": 3}):
            self.write_run(r)
        with open(os.path.join(self.home, "runs", "wrong.json"), "w") as f:
            json.dump({"id": "other"}, f)                          # id must match the file name (the CLI skips it too)

    def write_run(self, r):
        with open(os.path.join(self.home, "runs", r["id"] + ".json"), "w") as f:
            json.dump(r, f)

    def cli(self):
        env = dict(os.environ, PYTHONPATH=ROOT, AIHUB_NO_UPDATE="1", AIHUB_JSON="1")
        return json.loads(subprocess.run([sys.executable, "-m", "aihub.cli", "--json", "run", "list"], capture_output=True, text=True,
                                         env=env, cwd=self.tmp, timeout=120).stdout)

    def test_rows_match_the_cli(self):
        real = self.cli()
        A._runs_real.update(at=time.time(), doc=real, stamp=A._runs_stamp())
        self.assertEqual(A.runs_local()["data"], real["data"])
        self.assertEqual([r["state"] for r in real["data"]], ["failed", "dead", "running"])

    def test_polls_reuse_one_cli_run_until_something_changes(self):
        calls = []
        doc = {"ok": True, "data": [{"id": "up", "bot": "zeta-bot", "python": {"how": "aihub"}}]}
        A._run = lambda args, stdin=None, timeout=600: calls.append(args) or json.loads(json.dumps(doc))
        for _ in range(4):
            got = A.run(["run", "list"])
        self.assertEqual(len(calls), 1)
        self.assertEqual({r["id"]: r["state"] for r in got["data"]}, {"bad": "failed", "gone": "dead", "up": "running"})
        self.assertEqual(got["data"][0]["python"], {"how": "aihub"})
        self.write_run({"id": "new", "bot": "other-bot", "status": "running"})   # a bot the last answer did not know
        A._cache.clear()                                             # the 2 s answer cache has run out (a poll is 5 s apart)
        A.run(["run", "list"])
        self.assertEqual(len(calls), 2)
        os.remove(os.path.join(self.home, "runs", "new.json"))
        A.run(["run", "list"])
        self.assertEqual(len(calls), 2)
        with open(os.path.join(self.home, "state.json"), "w") as f:  # install / uninstall: python may differ
            f.write("{}")
        A._cache.clear()
        A.run(["run", "list"])
        self.assertEqual(len(calls), 3)
        A.invalidate()                                               # start / stop from the page
        A.run(["run", "list"])
        self.assertEqual(len(calls), 4)
        A._runs_real["at"] -= A.RUNS_REAL + 1
        A._cache.clear()
        A.run(["run", "list"])
        self.assertEqual(len(calls), 5)
