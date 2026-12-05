import http.server
import http.client
import importlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "workers" / "local"))
import first_boot


class DesktopLauncherTests(unittest.TestCase):
    desktop_ids = ("nogra-shell.desktop", "nogra-agent-terminal.desktop")

    def test_missing_shell_falls_back_to_agent_terminal(self):
        terminal = object()
        create = Mock(side_effect=[TypeError("constructor returned NULL"), terminal])

        self.assertIs(first_boot.find_desktop_app(create, *self.desktop_ids), terminal)

        self.assertEqual(create.call_args_list, [call(desktop_id) for desktop_id in self.desktop_ids])

    def test_both_missing_launchers_leave_no_application(self):
        create = Mock(side_effect=TypeError("constructor returned NULL"))

        self.assertIsNone(first_boot.find_desktop_app(create, *self.desktop_ids))

        self.assertEqual(create.call_args_list, [call(desktop_id) for desktop_id in self.desktop_ids])


class FirstBootTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.model = {
            "/health": (200, {"status": "ok"}),
            "/v1/models": (200, {"data": [{"id": "test-alias"}]}),
        }
        replies, calls = self.model, self.calls

        class FakeModel(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                calls.append((self.command, self.path))
                status, data = replies.get(self.path, (404, {}))
                body = json.dumps(data).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
        worker = threading.Thread(target=server.serve_forever)
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        worker.start()
        self.env = {
            "XDG_RUNTIME_DIR": str(Path(tempfile.gettempdir()).resolve()),
            "NOGRA_AGENT_MODEL": "test-alias", "NOGRA_AGENT_MODEL_PORT": str(server.server_port),
        }

    def socket_fixture(self, missing=False, returncode=0):
        directory = Mock()
        directory.is_absolute.return_value = True
        directory.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1000)
        path = Mock()
        directory.__truediv__ = Mock(return_value=path)
        path.lstat.return_value = SimpleNamespace(st_mode=stat.S_IFSOCK | 0o600, st_uid=1000)
        if missing:
            path.lstat.side_effect = FileNotFoundError
        runner = Mock(return_value=SimpleNamespace(returncode=returncode))

        def check():
            native_path = Path
            with patch.object(first_boot.os, "getuid", return_value=1000, create=True), patch.object(
                    first_boot, "Path", side_effect=lambda value: directory
                    if value == self.env["XDG_RUNTIME_DIR"] else native_path(value)):
                return first_boot.check_supervisor(self.env, runner)

        return check, runner

    def report(self, supervisor):
        return first_boot.readiness(supervisor, lambda: first_boot.check_model(self.env))

    def test_ready_uses_just_a_local_tool_list_and_model_metadata(self):
        probe, runner = self.socket_fixture()
        report = self.report(probe)
        self.assertTrue(report["supervisor"].ready)
        self.assertTrue(report["model"].ready)
        self.assertEqual(self.calls, [("GET", "/health"), ("GET", "/v1/models")])
        command, = runner.call_args.args
        self.assertEqual(command[-1], "tools")
        self.assertEqual(Path(command[-2]).name, "mission_rpc.py")
        self.assertEqual(runner.call_args.kwargs["stdout"], subprocess.DEVNULL)
        self.assertEqual(runner.call_args.kwargs["stderr"], subprocess.DEVNULL)

    def test_missing_model_alias_does_not_hide_a_working_socket(self):
        self.model["/v1/models"] = (200, {"data": []})
        report = self.report(self.socket_fixture()[0])
        self.assertTrue(report["supervisor"].ready)
        self.assertFalse(report["model"].ready)
        self.assertIn("alias", report["model"].detail)

    def test_missing_socket_does_not_hide_a_ready_model_or_request_a_list(self):
        probe, runner = self.socket_fixture(missing=True)
        report = self.report(probe)
        self.assertTrue(report["model"].ready)
        self.assertFalse(report["supervisor"].ready)
        self.assertIn("systemctl --user start nogra-supervisor.socket", report["supervisor"].detail)
        runner.assert_not_called()

    def test_loading_model_and_failed_rpc_are_reported_independently(self):
        self.model["/health"] = (503, {"error": "loading"})
        report = self.report(self.socket_fixture(returncode=1)[0])
        self.assertFalse(report["model"].ready)
        self.assertFalse(report["supervisor"].ready)
        self.assertEqual(self.calls, [("GET", "/health")])

    def test_unreachable_model_reports_how_to_recover(self):
        with patch.object(first_boot.http.client, "HTTPConnection", side_effect=ConnectionRefusedError):
            check = first_boot.check_model(self.env)
        self.assertFalse(check.ready)
        self.assertIn("Start llama.cpp", check.detail)

    def test_private_status_and_history_are_outside_the_public_web_handler(self):
        private_goal = "private-first-boot-canary"
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            web = root / "dist"
            web.mkdir()
            (web / "index.html").write_text("<html>Public catalog</html>", encoding="utf-8")
            database = root / "mission-history.sqlite3"
            with sqlite3.connect(database) as db:
                db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, snapshot_json TEXT)")
                db.execute("INSERT INTO admissions VALUES ('public', ?)", ('{"order_id":"public"}',))
                db.execute("CREATE TABLE supervisor_goals(id INTEGER, goal TEXT)")
                db.execute("INSERT INTO supervisor_goals VALUES (1, ?)", (private_goal,))
            db.close()
            with patch.object(sys, "path", [str(ROOT / "runtime"), *sys.path]):
                web_runtime = importlib.import_module("serve")
            with web_runtime.ThreadingHTTPServer(
                    ("127.0.0.1", 0), web_runtime.handler_for(database, web)) as server:
                worker = threading.Thread(target=server.serve_forever)
                worker.start()
                try:
                    for route, status in (
                        ("/", 200), ("/api/orders/public/snapshot", 200), ("/first_boot.py", 404),
                        ("/api/first-boot", 404), ("/api/supervisor/missions/1", 404),
                        ("/api/research/wikipedia", 404), ("/wikipedia_search.py", 404),
                        ("/api/orders/1/snapshot", 404), ("/mission-history.sqlite3", 404),
                    ):
                        with self.subTest(route=route):
                            conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                            try:
                                conn.request("GET", route)
                                response = conn.getresponse()
                                self.assertEqual(response.status, status)
                                self.assertNotIn(private_goal.encode(), response.read())
                            finally:
                                conn.close()
                finally:
                    server.shutdown()
                    worker.join()

    @unittest.skipUnless(os.name == "posix" and hasattr(socket, "AF_UNIX"), "requires a Unix socket")
    def test_shell_tool_list_reply_runs_over_a_real_private_socket(self):
        with tempfile.TemporaryDirectory() as work, socket.socket(socket.AF_UNIX) as listener:
            path = Path(work) / "nogra-supervisor.sock"
            listener.bind(str(path))
            path.chmod(0o600)
            listener.listen(1)
            listener.settimeout(4)
            requests = []

            def reply():
                connection, _ = listener.accept()
                with connection, connection.makefile("rwb") as stream:
                    requests.append(json.loads(stream.readline()))
                    stream.write(b'{"result":[{"goal":"private-qa-canary","agents":[]}]}\n')
                    stream.flush()

            worker = threading.Thread(target=reply, daemon=True)
            worker.start()
            try:
                status = first_boot.check_supervisor(dict(os.environ, XDG_RUNTIME_DIR=work))
            finally:
                worker.join(5)
            self.assertTrue(status.ready, status.detail)
            self.assertNotIn("private-qa-canary", status.detail)
            self.assertEqual(requests, [{"version": 1, "method": "tools.list"}])
