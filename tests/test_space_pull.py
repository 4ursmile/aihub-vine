"""`aihub space pull`: a packed site comes back as files, a single file is saved under its name, unsafe archives are refused.
The hub is faked (api.call / api._req), nothing goes over the network."""
import argparse
import io
import os
import shutil
import tarfile
import tempfile
import unittest
import zipfile
from unittest import mock

from aihub.cli import spaces


def _ns(target, dest=None, **kw):
    d = dict(action="pull", target=target, extra=dest, rev=None, force=False, output=None)
    d.update(kw)
    return argparse.Namespace(**d)


def _tar(members):
    """members: list of (TarInfo-setup fn or name, bytes)."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as t:
        for name, body, kind in members:
            ti = tarfile.TarInfo(name)
            if kind == "sym":
                ti.type, ti.linkname = tarfile.SYMTYPE, body
                t.addfile(ti)
            else:
                ti.size = len(body)
                t.addfile(ti, io.BytesIO(body))
    return buf.getvalue()


class FakeHub:
    def __init__(self, filename, data, versions=None):
        self.filename, self.data, self.versions, self.paths = filename, data, versions or {}, []

    def call(self, method, path, *a, **kw):
        if path.endswith("/versions"):
            return {"items": [{"rev": r, "filename": f} for r, (f, _) in self.versions.items()]}
        return {"filename": self.filename}

    def req(self, method, path, **kw):
        self.paths.append(path)
        if "?rev=" in path:
            return io.BytesIO(self.versions[int(path.split("?rev=")[1])][1])
        return io.BytesIO(self.data)


class Pull(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def run_pull(self, hub, ns):
        with mock.patch.object(spaces.api, "call", hub.call), mock.patch.object(spaces.api, "_req", hub.req), \
                mock.patch.object(spaces.ui, "result") as res, mock.patch.object(spaces.ui, "out"), \
                mock.patch.object(spaces.ui, "good"), mock.patch.object(spaces.ui, "info"):
            spaces.cli(ns)
        return res.call_args[0][0]

    def test_packed_site_is_extracted(self):
        site = os.path.join(self.tmp, "site")
        os.makedirs(os.path.join(site, "css"))
        for rel, body in (("index.html", b"<h1>hi</h1>"), ("css/a.css", b"h1{}")):
            with open(os.path.join(site, rel), "wb") as f:
                f.write(body)
        data, fname = spaces._pack(site)
        dest = os.path.join(self.tmp, "out")
        r = self.run_pull(FakeHub(fname, data), _ns("me@team-site", dest))
        self.assertTrue(r["extracted"])
        self.assertEqual(sorted(r["files"]), ["css/a.css", "index.html"])
        with open(os.path.join(dest, "css", "a.css"), "rb") as f:
            self.assertEqual(f.read(), b"h1{}")

    def test_zip_site_and_default_dest(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("site/index.html", "<p>x</p>")                   # one top folder: flattened
        old = os.getcwd()
        os.chdir(self.tmp)
        self.addCleanup(os.chdir, old)
        r = self.run_pull(FakeHub("site.zip", buf.getvalue()), _ns("me@zsite"))
        self.assertEqual(r["files"], ["index.html"])
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "zsite", "index.html")))

    def test_single_file_saved_under_its_name_and_rev(self):
        hub = FakeHub("report.html", b"<html>new</html>", versions={2: ("old.pdf", b"%PDF-old")})
        dest = os.path.join(self.tmp, "o")
        r = self.run_pull(hub, _ns("me@report", dest, rev=2))
        self.assertFalse(r["extracted"])
        self.assertEqual(r["files"], ["old.pdf"])
        self.assertIn("?rev=2", hub.paths[0])
        with open(os.path.join(dest, "old.pdf"), "rb") as f:
            self.assertEqual(f.read(), b"%PDF-old")

    def test_non_empty_dest_needs_force(self):
        dest = os.path.join(self.tmp, "full")
        os.makedirs(dest)
        with open(os.path.join(dest, "keep.txt"), "w") as f:
            f.write("x")
        hub = FakeHub("a.pdf", b"%PDF")
        with self.assertRaisesRegex(ValueError, "not empty"):
            self.run_pull(hub, _ns("me@a", dest))
        self.run_pull(hub, _ns("me@a", dest, force=True))
        self.assertEqual(sorted(os.listdir(dest)), ["a.pdf", "keep.txt"])

    def test_unsafe_archives_are_refused_and_nothing_written(self):
        bad = {
            "dotdot": _tar([("index.html", b"x", "f"), ("../evil.txt", b"pwn", "f")]),
            "nested": _tar([("a/../../evil.txt", b"pwn", "f")]),
            "absolute": _tar([("/tmp/aihub-evil.txt", b"pwn", "f")]),
            "symlink": _tar([("index.html", b"x", "f"), ("link", "/etc/passwd", "sym")]),
        }
        for label, data in bad.items():
            dest = os.path.join(self.tmp, "d-" + label)
            with self.subTest(label), self.assertRaisesRegex(ValueError, "unsafe path|link"):
                self.run_pull(FakeHub("s.tar.gz", data), _ns("me@s", dest))
            self.assertFalse(os.path.exists(dest) and os.listdir(dest), label)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "evil.txt")))
        zbuf = io.BytesIO()
        with zipfile.ZipFile(zbuf, "w") as z:
            z.writestr("../evil.txt", "pwn")
        with self.assertRaisesRegex(ValueError, "unsafe path"):
            self.run_pull(FakeHub("s.zip", zbuf.getvalue()), _ns("me@s", os.path.join(self.tmp, "z")))

    def test_size_cap(self):
        data = _tar([("index.html", b"x" * 100, "f")])
        with mock.patch.object(spaces.archive, "MAX_TOTAL", 10), self.assertRaisesRegex(ValueError, "too large"):
            self.run_pull(FakeHub("s.tar.gz", data), _ns("me@s", os.path.join(self.tmp, "cap")))


if __name__ == "__main__":
    unittest.main()
