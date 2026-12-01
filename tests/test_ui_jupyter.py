"""aihub-ui Notebook: the WebSocket client, the Jupyter client (against a tiny fake server with a fake kernel), parameters, DataFrame code, saved servers."""
import base64
import hashlib
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UI = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "aihub", "builtin_packages", "aihub-ui", "ui")
sys.path.insert(0, UI)
from aihubui import jupyter, store  # noqa: E402
from aihubui.wsclient import WS  # noqa: E402

NB = {"nbformat": 4, "nbformat_minor": 5, "metadata": {"kernelspec": {"name": "python3"}}, "cells": [
    {"cell_type": "code", "metadata": {"tags": ["parameters"]}, "source": ["n = 1\n", "name = 'x'  # who"], "outputs": []},
    {"cell_type": "markdown", "metadata": {}, "source": ["# title"]},
    {"cell_type": "code", "metadata": {}, "source": ["print(n)"], "outputs": []},
    {"cell_type": "code", "metadata": {}, "source": ["boom"], "outputs": []},
    {"cell_type": "code", "metadata": {}, "source": ["never"], "outputs": []}]}
SAVED = {}
DELETED = []
RUNNING = {"sessions": [], "kernels": [], "terminals": []}


def frames(sock_file, write):
    """Server side of a websocket: read masked client frames, hand each text to write()."""
    while True:
        h = sock_file.read(2)
        if len(h) < 2:
            return
        op, n = h[0] & 15, h[1] & 127
        if n == 126:
            n = struct.unpack(">H", sock_file.read(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", sock_file.read(8))[0]
        mask = sock_file.read(4)
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(sock_file.read(n)))
        if op == 8:
            return
        if op == 1:
            write(data.decode())


def frame(text):
    b = text.encode()
    head = bytes([0x81]) + (bytes([len(b)]) if len(b) < 126 else bytes([126]) + struct.pack(">H", len(b)))
    return head + b


class Fake(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def reply(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.headers.get("Authorization") != "token sekret" and "token=sekret" not in self.path:
            return self.reply({"message": "no"}, 403)
        if "/channels" in self.path:
            return self.ws()
        if self.path.startswith("/api/kernelspecs"):
            return self.reply({"default": "python3", "kernelspecs": {"python3": {"spec": {"display_name": "Python 3", "language": "python"}}}})
        if self.path.startswith("/api/sessions"):
            return self.reply(RUNNING["sessions"])
        if self.path.startswith("/api/kernels"):
            return self.reply(RUNNING["kernels"])
        if self.path.startswith("/api/terminals"):
            return self.reply(RUNNING["terminals"]) if RUNNING["terminals"] is not None else self.reply({"message": "off"}, 404)
        if self.path.startswith("/api/contents/?"):
            return self.reply({"type": "directory", "path": "", "content": [{"name": "n.ipynb", "path": "n.ipynb", "type": "notebook"}]})
        if self.path.startswith("/api/contents/dir"):
            return self.reply({"type": "directory", "path": "dir", "content": [{"name": "b.txt", "path": "dir/b.txt", "type": "file"}, {"name": "a", "path": "dir/a", "type": "directory"}]})
        if self.path.startswith("/api/contents/"):
            return self.reply({"type": "notebook", "content": json.loads(json.dumps(NB)), "name": "n.ipynb"})
        if self.path.split("?")[0] == "/api/":                       # Jupyter Server 2.x: /api/ -> 301 /api
            self.send_response(301)
            self.send_header("Location", "/api")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        self.reply({"version": "2.0"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        if self.path.startswith("/api/sessions"):
            if "kernel" in json.loads(body or b"{}") and json.loads(body)["kernel"] is None:      # Jupyter Server 2.x crashes on "kernel": null
                return self.reply({"message": "Unhandled error"}, 500)
            return self.reply({"id": "s1", "kernel": {"id": "k1", "name": "python3"}}, 201)
        self.reply({"id": "k1", "name": "python3"}, 201)

    def do_DELETE(self):
        DELETED.append(self.path.split("?")[0])
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_PUT(self):
        n = int(self.headers.get("Content-Length") or 0)
        SAVED[self.path] = json.loads(self.rfile.read(n))
        self.reply({"path": "out.ipynb", "last_modified": "now"})

    def ws(self):
        key = self.headers["Sec-WebSocket-Key"]
        acc = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.wfile.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % acc).encode())
        self.wfile.flush()

        def out(mtype, parent, content):
            self.wfile.write(frame(json.dumps({"header": {"msg_type": mtype, "msg_id": "x"}, "parent_header": {"msg_id": parent}, "content": content})))
            self.wfile.flush()

        def on(text):
            m = json.loads(text)
            mid, code = m["header"]["msg_id"], m["content"]["code"]
            out("status", mid, {"execution_state": "busy"})
            expr = m["content"].get("user_expressions") or {}
            if code.strip() == "boom":
                out("error", mid, {"ename": "NameError", "evalue": "boom", "traceback": ["\x1b[31mNameError\x1b[0m: boom"]})
                out("execute_reply", mid, {"status": "error"})
            else:
                if code.startswith("print"):
                    out("stream", mid, {"name": "stdout", "text": "out:" + code + "\n"})
                if "n = 7" in code:
                    out("stream", mid, {"name": "stdout", "text": "PARAMS\n"})
                out("execute_reply", mid, {"status": "ok", "execution_count": 3, "user_expressions": {k: {"status": "ok", "data": {"text/plain": repr('{"total": 5}')}} for k in expr}})
            out("status", mid, {"execution_state": "idle"})
        frames(self.rfile, on)
        self.close_connection = True


class JupyterTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        cls.srv.daemon_threads = True
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d" % cls.srv.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old = store.ui_dir
        store.ui_dir = lambda *a: os.path.join(self.tmp, *a)

        class Box(dict):
            put = dict.__setitem__

            def remove(self, k):
                self.pop(k, None)

            def get_all(self):
                return dict(self)
        self.box = Box()
        self.rec = jupyter.save(self.box, {"name": "Lab", "kind": "server", "url": self.url, "token": "sekret"})

    def tearDown(self):
        store.ui_dir = self.old

    def test_secret_not_in_file_or_public(self):
        with open(jupyter._path()) as f:
            self.assertNotIn("sekret", f.read())
        self.assertNotIn("sekret", json.dumps(jupyter.servers()))
        self.assertTrue(self.rec["has_secret"])
        self.assertEqual(jupyter.get("lab")["id"], self.rec["id"])

    def test_bad_token_and_files(self):
        self.box.clear()
        with self.assertRaises(jupyter.JError):
            jupyter.about(jupyter.conn(self.box, "Lab"))

    def test_rest(self):
        c = jupyter.conn(self.box, "Lab")
        a = jupyter.about(c)
        self.assertEqual(a["default"], "python3")
        items = jupyter.ls(c, "dir")["items"]
        self.assertEqual([i["name"] for i in items], ["a", "b.txt"])        # folders first

    def test_session_without_a_kernel_name_uses_the_default(self):
        c = jupyter.conn(self.box, "Lab")
        self.assertEqual(jupyter.session(c, "n.ipynb")["kernel"]["id"], "k1")

    def test_running_lists_kernels_with_their_notebooks_and_terminals(self):
        c = jupyter.conn(self.box, "Lab")
        RUNNING.update(sessions=[{"id": "s1", "path": "a/n.ipynb", "name": "n.ipynb", "type": "notebook", "kernel": {"id": "k1", "name": "python3"}}],
                       kernels=[{"id": "k1", "name": "python3", "execution_state": "busy", "connections": 1, "last_activity": "t1"}, {"id": "k2", "name": "ir"}],
                       terminals=[{"name": "1", "last_activity": "t2"}])
        try:
            r = jupyter.running(c)
            self.assertEqual([k["id"] for k in r["kernels"]], ["k1", "k2"])
            self.assertEqual(r["kernels"][0]["state"], "busy")
            self.assertEqual([s["path"] for s in r["kernels"][0]["sessions"]], ["a/n.ipynb"])
            self.assertEqual(r["kernels"][1]["sessions"], [])
            self.assertEqual(r["terminals"], [{"name": "1", "activity": "t2"}])
            RUNNING["terminals"] = None                                    # terminals switched off: no error, just None
            self.assertIsNone(jupyter.running(c)["terminals"])
            del DELETED[:]
            jupyter.kernel_shutdown(c, "k1")                               # its session goes first, then the kernel
            self.assertEqual(DELETED, ["/api/sessions/s1", "/api/kernels/k1"])
        finally:
            RUNNING.update(sessions=[], kernels=[], terminals=[])

    def test_chunked_upload_sends_the_part_number(self):
        c = jupyter.conn(self.box, "Lab")
        jupyter.write_file(c, "big.bin", "file", "QUJD", "base64", chunk=-1)
        self.assertEqual(SAVED["/api/contents/big.bin"]["chunk"], -1)
        jupyter.write_file(c, "d", "directory", None, chunk=2)               # only files take parts
        self.assertNotIn("chunk", SAVED["/api/contents/d"])
        jupyter.write_file(c, "small.txt", "file", "x")
        self.assertNotIn("chunk", SAVED["/api/contents/small.txt"])

    def test_ws_roundtrip(self):
        c = jupyter.conn(self.box, "Lab")
        ws = WS(c.ws_url("api/kernels/k1/channels"), c.headers())
        ws.send(json.dumps({"header": {"msg_id": "m1"}, "content": {"code": "print(1)"}}))
        got = []
        while True:
            got.append(json.loads(ws.recv())["header"]["msg_type"])
            if got[-1] == "status" and len(got) > 1:
                break
        ws.close()
        self.assertEqual(got, ["status", "stream", "execute_reply", "status"])

    def test_poll_names_each_connection_uniquely(self):
        # the page restarts its event cursor when "ch" changes; id(ch) is reused by CPython after a reconnect, which made the page skip all new output
        c = jupyter.conn(self.box, "Lab")
        first = jupyter.poll(c, "k", "kpoll", 0, 0)["ch"]
        self.assertEqual(jupyter.poll(c, "k", "kpoll", 0, 0)["ch"], first)
        jupyter.drop_channel(c, "k", "kpoll")
        self.assertNotEqual(jupyter.poll(c, "k", "kpoll", 0, 0)["ch"], first)
        jupyter.drop_channel(c, "k", "kpoll")

    def test_mpoll_one_request_waits_on_many_channels(self):
        # one long poll for every kernel and terminal of the page: a long poll each used up the browser's 6 connections to the UI
        import time
        c = jupyter.conn(self.box, "Lab")
        a, b = jupyter.poll(c, "k", "kmA", 0, 0), jupyter.poll(c, "k", "kmB", 0, 0)
        t0 = time.time()
        quiet = jupyter.mpoll([(c, "k", "kmA", a["next"]), (c, "k", "kmB", b["next"])], 0.3)
        self.assertGreaterEqual(time.time() - t0, 0.25)                      # nothing new: it waited
        self.assertEqual([x["events"] for x in quiet], [[], []])
        got = {}
        th = threading.Thread(target=lambda: got.update(r=jupyter.mpoll([(c, "k", "kmA", a["next"]), (c, "k", "kmB", b["next"])], 10)))
        th.start()
        time.sleep(0.2)
        mid = jupyter.execute(c, "kmB", "print(1)")
        th.join(5)
        self.assertFalse(th.is_alive())                                      # woken by kmB's output, not by the 10 s timeout
        ra, rb = got["r"]
        self.assertEqual(ra["events"], [])
        self.assertTrue(rb["events"] and all(e["n"] > b["next"] for e in rb["events"]))
        self.assertIn(mid, [e.get("p") for e in rb["events"]])
        self.assertEqual(rb["ch"], jupyter.poll(c, "k", "kmB", 0, 0)["ch"])
        bad = jupyter.mpoll([("no such server", "k", "x", 0), (c, "k", "kmA", a["next"])], 10)    # an error answers at once, per channel
        self.assertEqual(bad[0], {"error": "no such server"})
        self.assertEqual(bad[1]["events"], [])
        for k in ("kmA", "kmB"):
            jupyter.drop_channel(c, "k", k)

    def test_run_notebook(self):
        r = jupyter.run_notebook(self.box, "Lab", "n.ipynb", params={"n": 7}, timeout=30, save_as="out.ipynb")
        self.assertFalse(r["ok"])
        self.assertEqual([x["ok"] for x in r["cells"]], [True, True, False])    # stops at the failing cell, "never" is not run
        self.assertIn("out:print(n)", r["text"])
        self.assertIn("NameError", r["text"])
        self.assertNotIn("\x1b", r["text"])
        self.assertIn("cell 4 failed", r["error"])
        self.assertEqual(r["saved"], "out.ipynb")
        self.assertEqual(SAVED["/api/contents/out.ipynb"]["content"]["cells"][2]["outputs"][0]["output_type"], "stream")

    def test_keep_going_and_result(self):
        r = jupyter.run_notebook(self.box, "Lab", "n.ipynb", keep_going=True, timeout=30, result_var="")
        self.assertEqual(len(r["cells"]), 4)
        self.assertFalse(r["ok"])

    def test_params_and_detect(self):
        self.assertEqual(jupyter.param_code({"n": 3, "s": "a'b", "ok": True}), "n = 3\ns = \"a'b\"\nok = True\n")
        with self.assertRaises(ValueError):
            jupyter.param_code({"bad name": 1})
        self.assertEqual([(p["name"], p["default"], p["type"]) for p in jupyter.detect_params(NB)], [("n", 1, "number"), ("name", "x", "text")])

    def test_frame_code(self):
        code = jupyter.frame_code("df", ["a", "b"], [[1, "x"], [2, None]])
        ns = {}
        try:
            import pandas  # noqa: F401
            exec(code, ns)
            self.assertEqual(list(ns["df"].columns), ["a", "b"])
            self.assertEqual(len(ns["df"]), 2)
        except ImportError:
            exec(code, ns)
            self.assertEqual(ns["df"][1], {"a": 2, "b": None})
        for bad in ("1x", "a b", "__x", ""):
            with self.assertRaises(ValueError):
                jupyter.frame_code(bad, ["a"], [])

    def test_fold(self):
        f = jupyter.Fold()
        f.add({"t": "stream", "c": {"name": "stdout", "text": "a"}})
        f.add({"t": "stream", "c": {"name": "stdout", "text": "b"}})
        f.add({"t": "display_data", "c": {"data": {"text/plain": "x"}, "transient": {"display_id": "d"}}})
        f.add({"t": "update_display_data", "c": {"data": {"text/plain": "y"}, "transient": {"display_id": "d"}}})
        self.assertEqual(len(f.outputs), 2)
        self.assertEqual(f.outputs[0]["text"], "ab")
        self.assertEqual(f.outputs[1]["data"]["text/plain"], "y")
        f.add({"t": "clear_output", "c": {}})
        self.assertEqual(f.outputs, [])

    def test_settings(self):
        s = jupyter.save_settings({"suggest": {"on": False, "model": "opus", "delay": 99999}, "fix": {"model": "bad model!"}})
        self.assertFalse(s["suggest"]["on"])
        self.assertEqual(s["suggest"]["delay"], 5000)
        self.assertEqual(s["fix"]["model"], "")


if __name__ == "__main__":
    unittest.main()


@unittest.skipIf(os.name == "nt", "pid files are POSIX only")
class StaleLocalServer(unittest.TestCase):
    """A local Jupyter server runs in its own session: one a killed or crashed UI left behind is stopped on the next start."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old = store.ui_dir
        store.ui_dir = lambda *a: os.path.join(self.tmp, *a)
        self.addCleanup(setattr, store, "ui_dir", self.old)

    def spawn(self, *argv):
        import subprocess
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"] + list(argv))
        self.addCleanup(lambda: (p.poll() is None and p.kill(), p.wait()))
        return p

    def test_reaps_only_a_process_that_still_holds_its_token(self):
        left = self.spawn("jupyter_server", "--ServerApp.token=tok-left")
        other = self.spawn("jupyter_server", "--ServerApp.token=someone-else")
        jupyter._pidfile_write("a", left.pid, "tok-left")
        jupyter._pidfile_write("b", other.pid, "tok-gone")         # pid reused by another program: left alone
        self.assertEqual(jupyter.reap_stale(), 1)
        self.assertEqual(left.wait(5), -15)
        self.assertIsNone(other.poll())
        self.assertFalse([f for f in os.listdir(self.tmp) if f.endswith(".pid")])

    def test_stop_drops_the_pid_file(self):
        p = self.spawn("jupyter_server")
        jupyter.LOCAL["x"] = {"p": p, "port": 1, "token": "t"}
        jupyter._pidfile_write("x", p.pid, "t")
        self.assertTrue(jupyter.local_stop("x"))
        self.assertFalse(os.path.exists(jupyter._pidfile("x")))
