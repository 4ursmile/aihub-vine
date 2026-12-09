"""aihub-ui: index.html names every module and stylesheet NAME?v=VERSION (import map + rewritten tags), so a reload takes them from the
browser cache instead of revalidating ~20 files; a changed file gets a new version."""
import base64
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "aihub", "builtin_packages", "aihub-ui", "ui"))
from aihubui import webconst as W  # noqa: E402

PAGE = b'''<!doctype html><html><head><title>t</title>
<link rel="stylesheet" href="style.css">
<link rel="modulepreload" href="lib/a.js">
<link rel="modulepreload" href="https://elsewhere.example/x.js">
</head><body><script src="boot.js"></script><script type="module" src="app.js"></script><script src="missing.js"></script></body></html>'''


class Versioned(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ui-static-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for rel in ("style.css", "lib/a.js", "boot.js", "app.js", "vendor/lazy/big.mjs", ".hidden.js", "suite/bar.js", "notes.md"):
            os.makedirs(os.path.dirname(os.path.join(self.d, rel)), exist_ok=True)
            with open(os.path.join(self.d, rel), "w") as f:
                f.write("x")
        W._INDEX.update(at=0.0, key=None, out=None)

    def page(self):
        W._INDEX.update(at=0.0, key=None, out=None)
        html, csp = W.index_page(PAGE, self.d)
        return html.decode(), csp

    def test_tags_and_import_map_carry_versions_and_csp_allows_only_that_map(self):
        html, csp = self.page()
        m = re.search(r'<script type="importmap">(.*?)</script>', html)
        imap = json.loads(m.group(1))["imports"]
        self.assertEqual(sorted(imap), ["./app.js", "./boot.js", "./lib/a.js", "./vendor/lazy/big.mjs"])   # no dotfile, suite/, css or .md
        v = W.version_of(os.stat(os.path.join(self.d, "app.js")))
        self.assertEqual(imap["./app.js"], "./app.js?v=" + v)
        self.assertIn('src="app.js?v=%s"' % v, html)
        self.assertIn('href="style.css?v=', html)
        self.assertIn('href="https://elsewhere.example/x.js"', html)
        self.assertIn('src="missing.js"', html)
        self.assertLess(html.index("importmap"), html.index("<link"))                 # before any module or preload
        sha = base64.b64encode(hashlib.sha256(m.group(1).encode()).digest()).decode()
        self.assertIn("script-src 'self' 'sha256-%s'" % sha, csp)

    def test_a_changed_file_gets_a_new_version(self):
        before, _ = self.page()
        p = os.path.join(self.d, "lib", "a.js")
        st = os.stat(p)
        with open(p, "w") as f:
            f.write("changed")
        os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns + 1000))
        after, _ = self.page()
        self.assertNotEqual(re.search(r'lib/a\.js\?v=(\w+)', before).group(1), re.search(r'lib/a\.js\?v=(\w+)', after).group(1))
        self.assertEqual(re.search(r'app\.js\?v=(\w+)', before).group(1), re.search(r'app\.js\?v=(\w+)', after).group(1))

    def test_only_the_current_version_is_cached_for_good(self):
        st = os.stat(os.path.join(self.d, "app.js"))
        self.assertEqual(W.cache_control("v=" + W.version_of(st), st), W.IMMUTABLE)
        self.assertEqual(W.cache_control("x=1&v=" + W.version_of(st), st), W.IMMUTABLE)
        for q in ("", "v=", "v=deadbeef", "t=1"):
            self.assertEqual(W.cache_control(q, st), "no-cache")


if __name__ == "__main__":
    unittest.main()
