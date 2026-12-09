"""aihub-ui: warm claude processes (chat.warm / kept after an answer) so a message does not wait for `claude -p` to boot."""
import json
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_ui_hint import Base  # noqa: E402
from aihubui import chat, store  # noqa: E402

# Records every start (one line per process), echoes each stdin message and answers it, until stdin closes.
FAKE = r'''#!/usr/bin/env python3
import json, os, sys
with open(os.environ["FAKE_OUT"], "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")
def out(o): print(json.dumps(o), flush=True)
for ln in sys.stdin:
    said = json.loads(ln)["message"]["content"]
    out({"type": "user", "isReplay": True, "message": {"role": "user", "content": said}})
    out({"type": "assistant", "message": {"id": "m" + str(abs(hash(said))), "content": [{"type": "text", "text": "pid %d: %s" % (os.getpid(), said)}], "usage": {"input_tokens": 1}}})
    out({"type": "result", "is_error": False, "usage": {"output_tokens": 1}, "duration_ms": 1})
'''


class Warm(Base):
    def setUp(self):
        self.env = self.fake(FAKE)
        self.addCleanup(chat.shutdown)

    def starts(self):
        try:
            return open(self.env["FAKE_OUT"]).read().splitlines()
        except OSError:
            return []

    def say(self, s, text, model=""):
        chat.start(s, text, model, "", "auto")
        evs = list(chat.follow(s["id"]))
        return evs, next(b["text"] for e in evs if e["k"] == "msg" for b in e["blocks"])

    def wait_starts(self, n):
        for _ in range(100):
            if len(self.starts()) >= n:
                return
            time.sleep(0.05)

    def test_the_next_message_goes_to_the_same_process(self):
        s = store.create_session("t", "", "sys")
        evs, a = self.say(s, "one")
        self.assertEqual(evs[-1], {"k": "done"})
        self.assertIn(s["id"], chat.pool)                                       # kept for the next message
        _, b = self.say(store.get_session(s["id"]), "two")
        self.assertEqual(len(self.starts()), 1)
        self.assertEqual(a.split(":")[0], b.split(":")[0])                      # same pid answered both
        self.assertTrue(b.endswith("two"))
        self.assertIn("--session-id", self.starts()[0])

    def test_warm_starts_it_before_the_message(self):
        s = store.create_session("t", "", "sys")
        self.assertTrue(chat.warm(s))
        self.wait_starts(1)
        self.assertTrue(chat.warm(s))                                           # again: the same one is reused
        _, a = self.say(s, "hello")
        self.assertEqual(len(self.starts()), 1)
        self.assertTrue(a.endswith("hello"))

    def test_another_model_or_a_new_claude_session_gets_a_new_process(self):
        s = store.create_session("t", "", "sys")
        self.say(s, "one")
        old = chat.pool[s["id"]].p
        self.say(store.get_session(s["id"]), "two", model="opus")
        self.assertEqual(len(self.starts()), 2)
        self.assertIsNotNone(old.wait(timeout=5))                               # the unfitting one was ended
        s = store.update_session(s["id"], started=False, claude="11111111-2222-3333-4444-555555555555")
        self.say(s, "three", model="opus")
        self.assertEqual(len(self.starts()), 3)

    def test_release_and_works_runs(self):
        s = store.create_session("t", "", "sys")
        self.say(s, "one")
        p = chat.pool[s["id"]].p
        chat.release(s["id"])
        self.assertIsNotNone(p.wait(timeout=5))
        self.assertNotIn(s["id"], chat.pool)
        w = store.update_session(s["id"], work="w1")
        self.assertFalse(chat.warm(w))
        self.say(w, "run")
        self.assertNotIn(s["id"], chat.pool)                                    # a Works run is one message

    def test_pool_is_bounded(self):
        old = chat.WARM_MAX
        chat.WARM_MAX = 1
        self.addCleanup(setattr, chat, "WARM_MAX", old)
        a, b = store.create_session("a", "", "sys"), store.create_session("b", "", "sys")
        self.say(a, "x")
        pa = chat.pool[a["id"]].p
        self.say(b, "y")
        self.assertEqual(list(chat.pool), [b["id"]])
        self.assertIsNotNone(pa.wait(timeout=5))


if __name__ == "__main__":
    unittest.main()
