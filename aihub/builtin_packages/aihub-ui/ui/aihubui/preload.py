"""AI Suite's preloaded spawner (a "zygote"): ONE process imports the whole UI once, then forks every person's server, works tick and trigger
listener from itself. The forked children share the imported code with it (copy-on-write) instead of each loading its own copy:
a person's server costs ~10 MB of its own memory instead of ~35 MB, and starts in milliseconds instead of a second.

  suite --(socketpair, one JSON line per message)--> zygote: {"id", "argv", "env", "cwd", "log", "uid", "gid", "groups", "listen"}
  zygote --> suite: {"ready"} once preloaded, {"id", "pid", "port"} | {"id", "error"} per spawn, {"exit": pid, "code"} when a child ended

The zygote stays single-threaded (fork and threads do not mix) and leaves, with its children, when the suite closes the socket.
The suite side is `Client` (stdlib only, no UI import): suite.py uses it, and falls back to a plain process start when the zygote is not there.
POSIX only (fork)."""
import json
import os
import selectors
import signal
import socket
import subprocess
import sys
import threading
import time


# ---------------------------------------------------------------- zygote side (runs inside server.py, after every import)

def serve(mod):
    """Run the zygote loop. MOD: the loaded server module (its main() is what a child runs)."""
    import gc
    fd = int(os.environ.pop("UI_PRELOAD_FD"))
    ctl = socket.socket(fileno=fd)
    ctl.setblocking(True)
    gc.collect()
    gc.freeze()                                    # the preloaded objects never move to a younger gc generation: fewer pages copied in children
    rd, wr = os.pipe()
    os.set_blocking(wr, False)
    signal.set_wakeup_fd(wr)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    kids = set()
    sel = selectors.DefaultSelector()
    sel.register(ctl, selectors.EVENT_READ)
    sel.register(rd, selectors.EVENT_READ)
    send = lambda d: ctl.sendall((json.dumps(d) + "\n").encode("utf-8"))
    send({"ready": True, "pid": os.getpid()})
    buf = b""
    try:
        while True:
            for key, _ in sel.select(5):
                if key.fileobj is rd:
                    try:
                        os.read(rd, 512)
                    except BlockingIOError:
                        pass
                    continue
                data = ctl.recv(1 << 20)
                if not data:
                    return
                buf += data
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    try:
                        req = json.loads(line)
                    except ValueError:
                        continue
                    try:
                        pid, port = _fork(mod, req, (ctl.fileno(), rd, wr))
                        kids.add(pid)
                        send({"id": req.get("id"), "pid": pid, "port": port})
                    except Exception as e:
                        send({"id": req.get("id"), "error": "%s: %s" % (type(e).__name__, e)})
            while kids:                                                    # reap
                try:
                    pid, st = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    break
                if not pid:
                    break
                kids.discard(pid)
                send({"exit": pid, "code": os.waitstatus_to_exitcode(st)})
    finally:
        for pid in kids:                          # the suite left: so do its people's processes
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                pass


def _fork(mod, req, close):
    lsock = None
    if req.get("listen"):                          # bound here, before the fork: the suite learns the port at once, requests queue meanwhile
        lsock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        lsock.bind(("127.0.0.1", 0))
        lsock.listen(128)
    port = lsock.getsockname()[1] if lsock else 0
    try:
        logfd = os.open(req["log"], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)  # opened while still the suite's account (root: its 0700 logs)
    except OSError:
        if lsock:
            lsock.close()
        raise
    try:
        pid = os.fork()
    except OSError:
        os.close(logfd)
        if lsock:
            lsock.close()
        raise
    if pid:
        os.close(logfd)
        if lsock:
            lsock.close()
        return pid, port
    code = 1
    try:                                                                    # ---- the child
        for f in close:
            try:
                os.close(f)
            except OSError:
                pass
        signal.set_wakeup_fd(-1)
        for s in (signal.SIGCHLD, signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(s, signal.SIG_DFL)
        os.setsid()
        null = os.open(os.devnull, os.O_RDONLY)
        os.dup2(null, 0)
        os.dup2(logfd, 1)
        os.dup2(logfd, 2)
        os.close(null)
        os.close(logfd)
        if req.get("uid") is not None:                                     # root: become the person's OS account (groups, then group, then user)
            os.setgroups([int(g) for g in req.get("groups") or [req["gid"]]])
            os.setgid(int(req["gid"]))
            os.setuid(int(req["uid"]))
        os.chdir(req.get("cwd") or "/")
        os.environ.clear()
        os.environ.update({str(k): str(v) for k, v in (req.get("env") or {}).items()})
        if lsock:
            os.environ["UI_LISTEN_FD"] = str(lsock.fileno())
        os.umask(0o077)
        import secrets
        mod.TOKEN, mod.SIGN_KEY = secrets.token_urlsafe(32), secrets.token_bytes(32)      # never the zygote's (every child would share them)
        sys.argv = [mod.__file__] + [str(x) for x in req.get("argv") or ()]
        _watch_parent()
        try:
            mod.main()
            code = 0
        except SystemExit as e:
            code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        try:
            import atexit
            atexit._run_exitfuncs()
        except Exception:
            pass
    except BaseException:
        import traceback
        traceback.print_exc()
    finally:
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(code)


def _watch_parent():
    parent = os.getppid()

    def loop():
        while True:
            time.sleep(5)
            if os.getppid() != parent:
                os._exit(0)
    threading.Thread(target=loop, daemon=True, name="zygote-watch").start()


# ---------------------------------------------------------------- suite side

class Proc:
    """A child of the zygote, with the bits of subprocess.Popen the suite uses (pid, poll, wait, returncode)."""

    def __init__(self, pid):
        self.pid, self.returncode, self._done = pid, None, threading.Event()

    def _ended(self, code):
        self.returncode = code
        self._done.set()

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        if not self._done.wait(timeout):
            raise subprocess.TimeoutExpired("zygote child %d" % self.pid, timeout)
        return self.returncode


class Client:
    """The suite's handle on the zygote. spawn() blocks (call it in a thread); a dead zygote is started again on the next spawn()."""

    def __init__(self, argv, env, log_path, cwd):
        self.argv, self.env, self.log_path, self.cwd = argv, env, log_path, cwd
        self.lock = threading.Lock()
        self.proc = self.sock = None
        self.ready = threading.Event()
        self.waits, self.kids, self.seq = {}, {}, 0
        self.failed_at = 0.0

    def start(self):
        with self.lock:
            self._start()

    def _start(self):
        if self.proc is not None and self.proc.poll() is None:
            return
        a, b = socket.socketpair()
        env = dict(self.env, UI_PRELOAD_FD=str(b.fileno()))
        logf = open(self.log_path, "ab")
        try:
            self.proc = subprocess.Popen(self.argv, env=env, cwd=self.cwd, stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT,
                                         pass_fds=(b.fileno(),), start_new_session=True)
        finally:
            logf.close()
            b.close()
        self.sock, self.ready = a, threading.Event()
        threading.Thread(target=self._read, args=(a, self.ready), daemon=True, name="zygote-read").start()

    def _read(self, sock, ready):
        buf = b""
        while True:
            try:
                data = sock.recv(65536)
            except OSError:
                data = b""
            if not data:
                break
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                if d.get("ready"):
                    ready.set()
                elif "exit" in d:
                    p = self.kids.pop(d["exit"], None)
                    if p:
                        p._ended(d.get("code"))
                elif d.get("id") in self.waits:
                    w = self.waits[d["id"]]
                    if d.get("pid"):                          # registered before the next message, which may already be its exit
                        self.kids[int(d["pid"])] = w["p"] = Proc(int(d["pid"]))
                    w["r"] = d
                    w["e"].set()
        for p in list(self.kids.values()):            # the zygote is gone: its children leave within seconds (they watch it)
            p._ended(-1)
        self.kids.clear()
        for w in list(self.waits.values()):
            w["r"] = {"error": "the preloaded spawner exited"}
            w["e"].set()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None and self.ready.is_set()

    def spawn(self, argv, env, cwd, log, uid=None, gid=None, groups=None, listen=False, timeout=30.0):
        """-> (Proc, port). Raises RuntimeError when the zygote cannot do it (the caller starts a plain process instead)."""
        with self.lock:
            if time.time() - self.failed_at < 60 and not self.alive():
                raise RuntimeError("the preloaded spawner failed a moment ago")
            self._start()
            sock, ready = self.sock, self.ready
            self.seq += 1
            rid = self.seq
        if not ready.wait(timeout):
            self.failed_at = time.time()
            raise RuntimeError("the preloaded spawner did not start within %d s (see %s)" % (timeout, self.log_path))
        w = self.waits[rid] = {"e": threading.Event(), "r": None}
        msg = {"id": rid, "argv": argv, "env": env, "cwd": cwd, "log": log, "uid": uid, "gid": gid, "groups": groups, "listen": listen}
        try:
            with self.lock:
                sock.sendall((json.dumps(msg) + "\n").encode("utf-8"))
            if not w["e"].wait(timeout):
                raise RuntimeError("the preloaded spawner did not answer")
        except OSError as e:
            raise RuntimeError("the preloaded spawner is gone: %s" % e)
        finally:
            self.waits.pop(rid, None)
        r = w["r"] or {}
        if r.get("error") or not w.get("p"):
            raise RuntimeError(r.get("error") or "no child")
        return w["p"], int(r.get("port") or 0)

    def close(self):
        with self.lock:
            if self.sock is not None:
                try:
                    self.sock.close()
                except OSError:
                    pass
            p = self.proc
        if p is not None:
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()
