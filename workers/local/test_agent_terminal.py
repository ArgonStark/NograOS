from contextlib import closing, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import agent_terminal as agent


ROOT = Path(__file__).resolve().parents[2]


class AgentTerminalTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        env = patch.dict(os.environ, {"XDG_STATE_HOME": str(self.root / "state")})
        env.start()
        self.addCleanup(env.stop)
        self.db = agent.open_history()
        self.addCleanup(self.db.close)
        self.reply = '{"tasks":["memory","disk"]}'
        self.finish_reason = "stop"
        self.requests = []
        self.model_list = b'{"data":[{"id":"test-model"}]}'
        self.model_list_status = 200
        test = self

        class Planner(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                test.requests.append((self.path, None))
                self.send_response(test.model_list_status)
                self.send_header("Content-Length", str(len(test.model_list)))
                self.end_headers()
                self.wfile.write(test.model_list)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.requests.append((self.path, body))
                response = json.dumps({"choices": [{"finish_reason": test.finish_reason,
                                                    "message": {"content": test.reply}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Planner)
        self.port = server.server_port
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .03})
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def invoke(self, request):
        with redirect_stdout(io.StringIO()):
            return agent.run(self.db, request, "test-model", self.port)

    def test_two_workers_and_persisted_history(self):
        with patch.object(agent, "host_memory", return_value=(2048, 1024)) as memory:
            self.assertEqual(self.invoke("How much memory and root disk space are available?"), 0)
        memory.assert_called_once_with(Path("/proc"))
        route, payload = self.requests[0]
        self.assertEqual(route, "/v1/chat/completions")
        self.assertEqual(payload["model"], "test-model")
        self.assertEqual(payload["chat_template_kwargs"], {"enable_thinking": False})
        self.assertEqual(payload["max_tokens"], 256)
        self.assertEqual(payload["response_format"]["type"], "json_schema")
        schema = payload["response_format"]["json_schema"]["schema"]
        self.assertEqual(schema["required"], ["tasks"])
        self.assertFalse(schema["additionalProperties"])
        self.assertEqual(schema["properties"]["tasks"], {"type": "array", "items": {"type": "string",
                         "enum": ["memory", "disk"]}, "minItems": 0, "maxItems": 2})
        self.assertEqual(payload["messages"][-1]["role"], "user")
        dbfile = self.root / "state/nograos/agent-terminal/missions.sqlite3"
        self.assertEqual(dbfile.stat().st_mode & 0o077, 0)
        self.assertEqual(dbfile.parent.stat().st_mode & 0o077, 0)
        with closing(sqlite3.connect(dbfile)) as reopened:
            rows = reopened.execute("SELECT tool,reading FROM subtasks ORDER BY position").fetchall()
            self.assertEqual([r[0] for r in rows], ["memory", "disk"])
            self.assertEqual(json.loads(rows[0][1]), {"available_bytes": 1024, "total_bytes": 2048})
            self.assertGreater(json.loads(rows[1][1])["total_bytes"], 0)

    def test_token_limit_never_executes_even_a_parseable_plan(self):
        self.finish_reason = "length"
        self.reply = '{"tasks":["disk"]}'
        with patch.object(agent, "measure") as measure:
            self.assertEqual(self.invoke("فضای دیسک چقدر است؟"), 1)
            measure.assert_not_called()
        self.assertEqual(self.db.execute("SELECT status,detail FROM missions").fetchone(),
                         ("failed", "Planner returned an incomplete response."))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM subtasks").fetchone()[0], 0)

    def test_invalid_plans_fail_before_either_tool_is_called(self):
        for bad in ('{"tasks":["disk","disk"]}', '{"tasks":["shell"]}', '{"tasks":["memory"],"host":"elsewhere"}',
                    '{"tasks":[{"disk":"/home"}]}', '{"tasks":["disk"],"tasks":[]}', 'not JSON'):
            self.reply = bad
            with self.subTest(bad=bad), patch.object(agent, "measure") as measure:
                self.assertEqual(self.invoke("check my computer"), 1)
                measure.assert_not_called()
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM subtasks").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT DISTINCT status FROM missions").fetchall(), [("failed",)])

    def test_unsupported_and_partial_have_separate_outcomes(self):
        self.reply = '{"tasks":[]}'
        self.assertEqual(self.invoke("change something"), 1)
        self.reply = '{"tasks":["memory","disk"]}'
        with patch.object(agent, "host_memory", side_effect=OSError):
            self.assertEqual(self.invoke("memory and disk"), 1)
        self.assertEqual(self.db.execute("SELECT status FROM missions ORDER BY id").fetchall(),
                         [("unsupported",), ("partial",)])
        self.assertEqual(self.db.execute("SELECT reading FROM subtasks WHERE tool='memory'").fetchone(), (None,))

    def test_packaged_launcher_single_tool_and_interactive_history(self):
        dist = self.root / "dist"
        (dist / "assets").mkdir(parents=True)
        (dist / "index.html").write_text("<html></html>")
        stage = self.root / "stage"
        subprocess.run([ROOT / "os/live/install-mission-control.sh", ROOT, stage, dist], check=True)
        launcher = (stage / "usr/share/applications/nogra-agent-terminal.desktop").read_text()
        self.assertIn("Terminal=false", launcher)
        self.assertIn('Exec=/usr/bin/gnome-terminal --title "Nogra Shell" --hide-menubar -- /usr/local/bin/nogra-agent', launcher)
        command = [stage / "usr/local/bin/nogra-agent", "--model", "cli-alias", "--model-port", str(self.port)]
        self.reply = '{"tasks":["disk"]}'
        result = subprocess.run(command + ["run", "فضای خالی دیسک من چقدر است؟"], capture_output=True,
                                text=True, check=True, timeout=7,
                                env=dict(os.environ, NOGRA_AGENT_MODEL="session-alias", NOGRA_AGENT_MODEL_PORT="invalid"))
        self.assertEqual(self.requests[0][1]["model"], "cli-alias")
        self.assertIn("Root disk (/)", result.stdout)
        self.assertNotIn("Linux memory", result.stdout)
        for args, stdin in [(["history"], ""), ([], "/history\n/quit\n"),
                            (["recall", "فضای", "خالی"], ""), ([], "/recall  دیسک\n/quit\n")]:
            result = subprocess.run(command + args, input=stdin, text=True, capture_output=True, check=True, timeout=7)
            self.assertIn("Mission 1 · completed", result.stdout)
            self.assertIn("Root disk (/)", result.stdout)
        self.assertEqual(len(self.requests), 1)

    def test_status_checks_only_exact_model_listing_and_never_opens_history(self):
        cases = [
            (200, self.model_list, 0, 'lists the configured model "test-model"'),
            (200, b'{"data":[{"id":"test-model-alt"}]}', 1, 'is missing'),
            (503, b'not ready', 1, 'HTTP 503'),
            (302, b'', 1, 'HTTP 302'),
            (200, b'{"data":[],"data":[{"id":"test-model"}]}', 1, 'Invalid model list'),
            (200, b'{"data":[{}]}', 1, 'Invalid model list'),
            (200, self.model_list + b' ' * 65536, 1, 'Invalid model list'),
        ]
        for status, reply, code, message in cases:
            with self.subTest(message=message), patch.object(agent, "open_history", side_effect=AssertionError):
                self.model_list_status, self.model_list = status, reply
                output = io.StringIO()
                with redirect_stdout(output):
                    self.assertEqual(agent.command("status", "", "test-model", self.port), code)
                self.assertIn(message, output.getvalue())
        self.assertEqual(self.requests, [("/v1/models", None)] * len(cases))

    def test_closed_planner_port_records_failure_without_running_a_tool(self):
        with socket.socket() as offline:
            offline.bind(("127.0.0.1", 0))
            self.port = offline.getsockname()[1]
            with patch.object(agent, "measure") as measure:
                self.assertEqual(self.invoke("How much memory is available?"), 1)
                measure.assert_not_called()
        status, detail = self.db.execute("SELECT status,detail FROM missions").fetchone()
        self.assertEqual(status, "failed")
        self.assertIn("Local planner unavailable", detail)

    def test_insecure_history_directory_is_refused(self):
        (self.root / "state/nograos/agent-terminal").chmod(0o755)
        with self.assertRaisesRegex(ValueError, "private"):
            agent.open_history()


class RecallTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / "حافظه #?"
        env = patch.dict(os.environ, {"XDG_STATE_HOME": str(self.state)})
        env.start()
        self.addCleanup(env.stop)

    def cli(self, *args, stdin="", check=True):
        return subprocess.run([sys.executable, "-B", str(ROOT / "workers/local/agent_terminal.py"), *args],
                              input=stdin, text=True, capture_output=True, check=check, timeout=7)

    def test_recall_works_when_the_session_planner_port_is_invalid(self):
        with patch.dict(os.environ, {"NOGRA_AGENT_MODEL_PORT": "unconfigured"}):
            self.assertIn("No missions recorded.", self.cli("recall", "disk").stdout)
            failure = self.cli("run", "How much disk space is available?", check=False)
            self.assertNotEqual(failure.returncode, 0)
            self.assertIn("NOGRA_AGENT_MODEL_PORT must be between", failure.stderr)
        self.assertFalse(self.state.exists())

    def test_missing_empty_and_invalid_queries_leave_no_history(self):
        self.assertIn("No missions recorded.", self.cli("recall", "دیسک").stdout)
        session = self.cli(stdin="/recall\n/recall دیسک\n/quit\n")
        self.assertIn("Enter recall search text", session.stderr)
        self.assertIn("No missions recorded.", session.stdout)
        self.assertFalse(self.state.exists())
        for query in ("   ", "آ" * 1025):
            self.assertNotEqual(self.cli("recall", query, check=False).returncode, 0)
        self.assertFalse(self.state.exists())
        with closing(agent.open_history()):
            pass
        self.assertIn("No missions recorded.", self.cli("recall", "disk").stdout)

    def test_literal_unicode_search_of_persisted_history_is_bounded_and_read_only(self):
        with closing(agent.open_history()) as db, db:
            db.executemany("INSERT INTO missions VALUES (?,?,?,?,?)",
                           [(i, 123, f"گزارش دیسک {i}", "completed", "") for i in range(1, 23)])
            db.execute("INSERT INTO missions VALUES (23,124,?,?,?)",
                       ("Résumé Straße 100%_done", "partial", "recorded detail"))
            db.execute("INSERT INTO subtasks VALUES (23,0,'disk',?)",
                       (json.dumps({"available_bytes": 1073741824, "total_bytes": 2147483648}),))
        path = self.state / "nograos/agent-terminal/missions.sqlite3"
        before = (path.read_bytes(), path.stat().st_mtime_ns)
        result = self.cli("recall", "گزارش دیسک")
        rows = [int(line.split()[1]) for line in result.stdout.splitlines() if line.startswith("Mission ")]
        self.assertEqual(rows, list(range(22, 2, -1)))
        for query in ("Résumé STRASSE", "%_", "disk", "recorded detail", "partial"):
            with self.subTest(query=query):
                found = self.cli("recall", query).stdout
                self.assertEqual(found.count("Mission "), 1)
                self.assertIn("Mission 23 · partial", found)
                self.assertIn("1.00 GiB available of 2.00 GiB", found)
        for query in ("100X_done", "' OR 1=1 --", "غیرموجود"):
            self.assertIn("No matching missions.", self.cli("recall", query).stdout)
        self.assertEqual((path.read_bytes(), path.stat().st_mtime_ns), before)
        with closing(agent.open_history(read_only=True)) as db:
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                db.execute("DELETE FROM missions")

    def test_refuses_insecure_or_linked_history_before_search(self):
        with closing(agent.open_history()):
            pass
        directory = self.state / "nograos/agent-terminal"
        database = directory / "missions.sqlite3"
        with patch.object(agent.os, "getuid", return_value=directory.stat().st_uid + 1):
            with self.assertRaisesRegex(ValueError, "private to your account"):
                agent.recall("x")
        directory.chmod(0o755)
        self.assertIn("private to your account", self.cli("recall", "x", check=False).stderr)
        directory.chmod(0o700)
        database.chmod(0o644)
        self.assertIn("private to your account", self.cli("recall", "x", check=False).stderr)
        other = self.state.parent / "other.sqlite3"
        database.rename(other)
        database.symlink_to(other)
        result = self.cli("recall", "x", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
