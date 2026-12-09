"""aihub-ui question / form cards: model-written specs are normalized and never crash (static/askspec.js, run with node)."""
import json
import os
import shutil
import subprocess
import unittest

SPEC = os.path.join(os.path.dirname(__file__), "..", "aihub", "builtin_packages", "aihub-ui", "ui", "static", "askspec.js")

SCRIPT = r"""
import { looseJson, normAsk, normForm } from %s;
const cases = JSON.parse(process.argv[1]), out = {};
for (const [k, [fn, arg]] of Object.entries(cases)) {
  try { out[k] = fn === "json" ? looseJson(arg) : fn === "ask" ? normAsk(arg) : normForm(arg); } catch (e) { out[k] = "THREW " + e.message; }
}
console.log(JSON.stringify(out));
"""


@unittest.skipUnless(shutil.which("node"), "node not installed")
class AskSpecTest(unittest.TestCase):
    def run_js(self, cases):
        url = json.dumps("file://" + os.path.abspath(SPEC))
        p = subprocess.run(["node", "--input-type=module", "-e", SCRIPT % url, json.dumps(cases)], capture_output=True, text=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def test_bad_shapes_never_throw(self):
        bad = [None, 1, "x", [], {}, {"questions": None}, {"questions": "a,b"}, {"questions": [None, 3, {"question": {"x": 1}}]},
               {"questions": [{"question": "Q", "options": [None, {"label": None}, {"label": {"a": 1}}, 5, "A", "A"]}]},
               {"questions": [{"question": "Q", "options": "red, blue"}]}, {"questions": {"a": {"question": "Q"}}}]
        cases = {"a%d" % i: ["ask", b] for i, b in enumerate(bad)}
        cases.update({"f%d" % i: ["form", b] for i, b in enumerate(bad + [{"fields": [None, {"name": "a b!"}, {"label": "Your Name"}, {"name": "x", "type": "select", "options": "a|b"},
                                                                                            {"name": "x", "type": "weird"}, {"name": "c", "type": "boolean", "default": "true"}, {"name": "s", "type": "select"}]}])})
        out = self.run_js(cases)
        for k, v in out.items():
            self.assertNotIsInstance(v, str, k + ": " + str(v))
        q = out["a8"]["questions"][0]
        self.assertEqual([o["label"] for o in q["options"]], ["5", "A"])
        self.assertEqual([o["label"] for o in out["a9"]["questions"][0]["options"]], ["red", "blue"])
        self.assertEqual(out["a7"]["questions"], [{"question": "3", "header": "", "multiSelect": False, "options": []}])
        f = out["f%d" % len(bad)]["fields"]
        self.assertEqual([x["name"] for x in f], ["a_b", "your_name", "x", "x_2", "c", "s"])
        self.assertEqual(f[2]["options"], ["a", "b"])
        self.assertEqual(f[3]["type"], "text")
        self.assertIs(f[4]["default"], True)
        self.assertEqual(f[4]["type"], "checkbox")
        self.assertEqual(f[5]["type"], "text")  # a select with no options is a text box

    def test_loose_json(self):
        out = self.run_js({
            "ok": ["json", '{"a":1}'],
            "comma": ["json", '{"questions":[{"question":"Q","options":["a","b",],},],}'],
            "smart": ["json", "{“question”: “Q”}"],
            "fence": ["json", '```json\n{"a": 2}\n```'],
            "prose": ["json", 'Here you go: {"a": 3} thanks'],
            "junk": ["json", "not json at all"],
            "empty": ["json", ""],
        })
        self.assertEqual(out["ok"], {"a": 1})
        self.assertEqual(out["comma"]["questions"][0]["options"], ["a", "b"])
        self.assertEqual(out["smart"], {"question": "Q"})
        self.assertEqual(out["fence"], {"a": 2})
        self.assertEqual(out["prose"], {"a": 3})
        self.assertIsNone(out["junk"])
        self.assertIsNone(out["empty"])


if __name__ == "__main__":
    unittest.main()
