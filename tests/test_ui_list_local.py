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
