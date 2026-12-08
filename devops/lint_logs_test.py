"""Run with: python3 -I devops/lint_logs_test.py"""
import importlib.util
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("lint_logs", os.path.join(HERE, "lint-logs.py"))
lint_logs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lint_logs)

BAD = {
    "svc/a.js": "console.log(state)\n",
    "svc/b.js": "console.error('x', req.body)\n",
    "svc/c.js": "console.log(`got ${newState}`)\n",
    "svc/d.js": "const s = util.inspect(x, null, 8)\n",
    "svc/e.js": "log.info(JSON.stringify(report))\n",
    "replybot/lib/f.js": "console.log('anything')\n",
    "svc/g.go": "dump, _ := httputil.DumpRequestOut(req, true)\n",
    "svc/h.go": "log.Printf(\"bad: %s\", string(m.Value))\n",
    "svc/i.go": "return fmt.Errorf(\"x: %+v\",\n\tevt)\n",
    "dinersclub/j.go": "fmt.Println(\"x\")\n",
    "hermes/src/k.rs": "println!(\"x\");\n",
    "hermes/src/l.rs": "warn!(\"dropped {:?}\", body);\n",
    "exporter/exporter/m.py": "print(row)\n",
    "exporter/exporter/n.py": "log.info('row %r', row)\n",
}

GOOD = {
    "svc/a.js": "console.log('unknown event kind', state.state, report.user)\n",
    "svc/b.js": "log.info(summarize(event, state, report))\n",
    "svc/c.js": "console.error(err)\n",
    "svc/d_test.go": "log.Printf(\"%+v\", x)\n",
    "svc/e.go": "slog.Info(\"sent\", \"user_id\", id, \"n\", len(items))\n",
    "hermes/src/f.rs": "warn!(event_value_type = ?value_type, \"rejected\");\n",
    "exporter/exporter/g.py": "log.info(f'export {export_id} rows={n}')\n",
    "svc/tests/h.js": "console.log(state)\n",
}


def run(files, allow=None):
    with tempfile.TemporaryDirectory() as root:
        for rel, text in files.items():
            path = os.path.join(root, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write(text)
        return lint_logs.lint(root, allow or [])


class LintLogs(unittest.TestCase):
    def test_flags_each_bad_pattern(self):
        for rel, text in BAD.items():
            with self.subTest(rel):
                self.assertTrue(run({rel: text}), f"{rel} should be flagged")

    def test_passes_good_patterns(self):
        for rel, text in GOOD.items():
            with self.subTest(rel):
                self.assertEqual([], run({rel: text}), f"{rel} should pass")

    def test_allow_list_requires_a_reason(self):
        with tempfile.NamedTemporaryFile("w", suffix=".allow", delete=False) as f:
            f.write("js-inspect svc/* \n")
        try:
            with self.assertRaises(SystemExit):
                lint_logs.load_allow(f.name)
        finally:
            os.unlink(f.name)

    def test_allow_list_suppresses_a_hit(self):
        allow = [{"rule": "js-inspect", "glob": "svc/*", "reason": "x", "used": False, "line": 1}]
        self.assertEqual([], run({"svc/d.js": BAD["svc/d.js"]}, allow))
        self.assertTrue(allow[0]["used"])


if __name__ == "__main__":
    unittest.main()
