from contextlib import closing, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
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
        test = self

        class Planner(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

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
        self.assertIn("Terminal=true", launcher)
        self.assertIn("Exec=/usr/local/bin/nogra-agent", launcher)
        command = [stage / "usr/local/bin/nogra-agent", "--model", "cli-alias", "--model-port", str(self.port)]
        self.reply = '{"tasks":["disk"]}'
        result = subprocess.run(command + ["run", "فضای خالی دیسک من چقدر است؟"], capture_output=True,
                                text=True, check=True, timeout=7,
                                env=dict(os.environ, NOGRA_AGENT_MODEL="session-alias", NOGRA_AGENT_MODEL_PORT="invalid"))
        self.assertEqual(self.requests[0][1]["model"], "cli-alias")
        self.assertIn("Root disk (/)", result.stdout)
        self.assertNotIn("Linux memory", result.stdout)
        for args, stdin in [(["history"], ""), ([], "/history\n/quit\n")]:
            result = subprocess.run(command + args, input=stdin, text=True, capture_output=True, check=True, timeout=7)
            self.assertIn("Mission 1 · completed", result.stdout)
            self.assertIn("Root disk (/)", result.stdout)
        self.assertEqual(len(self.requests), 1)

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


if __name__ == "__main__":
    unittest.main()
