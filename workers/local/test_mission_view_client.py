import copy
from contextlib import nullcontext
import importlib
from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import http.client
import json
import os
from pathlib import Path
import socket
import sqlite3
import sys
import tempfile
import threading
from types import ModuleType
import unittest
from unittest.mock import Mock, patch

from mission_view_client import (MissionController, MissionReader, OwnerInformation, SupervisorRejected,
                                 SupervisorUnavailable, TimelineUnavailable, exchange, socket_request)

ROOT = Path(__file__).resolve().parents[2]
view_spec = spec_from_file_location("mission_view", ROOT / "os/live/mission_view.py")
view = module_from_spec(view_spec)
view_spec.loader.exec_module(view)
owner_view_spec = spec_from_file_location("model_memory_view", ROOT / "os/live/model_memory_view.py")
owner_view = module_from_spec(owner_view_spec)
owner_view_spec.loader.exec_module(owner_view)

if os.name == "nt":
    # Read the production dispatcher on Windows without using its Linux locks.
    with patch.dict(sys.modules, {"fcntl": ModuleType("fcntl")}):
        mission_rpc = importlib.import_module("mission_rpc")
        supervisor = mission_rpc.supervisor
else:
    import mission_rpc
    supervisor = mission_rpc.supervisor


class FixtureStream:
    """Run the actual PR96 framing and dispatcher against a temporary database."""

    def __init__(self, requests):
        self.requests = requests
        self.request = BytesIO()
        self.response = BytesIO()

    def write(self, data):
        return self.request.write(data)

    def flush(self):
        self.request.seek(0)
        self.requests.append(json.loads(self.request.getvalue()))
        mission_rpc.serve(self.request, self.response)
        self.response.seek(0)

    def readline(self, limit):
        return self.response.readline(limit)


class MissionViewClientTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        history = self.root / "fixture.sqlite3"
        def open_history(read_only=False):
            if not read_only:
                return sqlite3.connect(history)
            if not history.is_file():
                raise FileNotFoundError(history)
            return sqlite3.connect(history.as_uri() + "?mode=ro", uri=True)

        self.enterContext(patch.object(supervisor.terminal, "open_history", side_effect=open_history))
        if os.name == "nt":
            self.enterContext(patch.dict(sys.modules, {"supervisor": supervisor}))
            self.enterContext(patch.object(supervisor, "execution_lock", return_value=nullcontext()))
        self.requests = []
        self.client = MissionReader(self.read_fixture)

    def read_fixture(self, method, **params):
        return exchange(FixtureStream(self.requests), method, **params)

    def create(self, **args):
        return supervisor.dispatch({"version": 1, "method": "create", **args})["mission_id"]

    def test_owner_information_reads_actual_dispatcher_without_writing_history(self):
        mission = self.create(goal="Review the maintenance log.", allow_tools=[])
        history = self.root / "fixture.sqlite3"
        before = history.read_bytes(), history.stat().st_mtime_ns
        owner = OwnerInformation(self.read_fixture)
        with patch.dict(os.environ, {"NOGRA_AGENT_GGUF": ""}):
            model = owner.model_status()
        self.assertIn("Model unavailable\nWeights not configured", owner_view.model_text(model))
        matches = owner.memory_search("  maintenance  ")
        self.assertIn(f"Supervisor #{mission}", owner_view.matches_text(matches))
        self.assertIn("Review the maintenance log.", owner_view.matches_text(matches))
        self.assertIn("Saved memory scope  Private", owner_view.matches_text(matches))
        self.assertEqual(owner_view.matches_text(owner.memory_search("absent")), "No saved missions match this search.")
        self.assertEqual(before, (history.read_bytes(), history.stat().st_mtime_ns))
        self.assertEqual(self.requests, [
            {"version": 1, "method": "model.status"},
            {"version": 1, "method": "memory.search", "query": "maintenance"},
            {"version": 1, "method": "memory.search", "query": "absent"},
        ])

    def test_owner_search_preserves_scoped_persian_checkpoint_text(self):
        goal = "بررسي نگهداري سخت‌افزار"
        mission = self.create(goal=goal, memory_scope="task", allow_tools=[])
        owner = OwnerInformation(self.read_fixture)
        match, = owner.memory_search("بررسی نگهداری سخت افزار")
        self.assertEqual((match["mission_id"], match["goal"], match["memory_scope"], match["match_reason"]),
                         (mission, goal, "task", "normalized_literal"))
        self.assertIn("Saved memory scope  Task-scoped", owner_view.matches_text([match]))
        self.assertEqual(self.requests, [
            {"version": 1, "method": "memory.search", "query": "بررسی نگهداری سخت افزار"},
        ])

    def test_ready_model_shows_observed_context_and_rejects_malformed_budget(self):
        status = {"status": "ready", "model_id": "local-profile", "context_tokens": 4096,
                  "reserved_output_tokens": 256, "max_prompt_tokens": 3840, "ready_slots": 1}
        request = Mock(return_value=status)
        owner = OwnerInformation(request)
        text = owner_view.model_text(owner.model_status())
        self.assertIn("Model ready · local-profile", text)
        self.assertIn("Prompt ceiling  3,840 tokens", text)
        request.assert_called_once_with("model.status")
        status["max_prompt_tokens"] += 1
        with self.assertRaisesRegex(ValueError, "Invalid model readiness"):
            owner.model_status()

    def test_selected_mission_displays_persisted_model_counts_over_owner_rpc(self):
        mission = self.create(goal="Inspect disk space.", allow_tools=["disk"])
        self.assertIn("No token measurements", view.budget_text(self.client.budget(mission)))

        def planner(_instructions, _text, _schema, stage, *, record):
            record(stage, {"decision": "fits", "reason": "usage_verified", "context_tokens": 4096,
                           "prompt_tokens": 137, "reserved_output_tokens": 256, "completion_tokens": 7})
            return {"tasks": ["disk"]}

        with patch.object(supervisor, "structured_reply", side_effect=planner):
            completed = supervisor.dispatch({"version": 1, "method": "resume", "mission_id": mission})
        self.assertEqual(completed["status"], "completed")
        report = view.budget_text(self.client.budget(mission))
        for expected in ("Planning · Within context", "Usage verified", "Input  137 tokens",
                         "Reserved output  256 tokens", "Actual output  7 tokens", "Context window  4,096 tokens"):
            self.assertIn(expected, report)
        self.assertEqual(self.requests, [{"version": 1, "method": "mission.budget", "mission_id": mission}] * 2)

    def test_budget_refusal_has_no_output_and_cannot_leak_across_missions(self):
        refused = {"stage": "summary", "decision": "exceeds", "reason": "prompt_plus_reserve_exceeds_context",
                   "context_tokens": 4096, "prompt_tokens": 3841, "reserved_output_tokens": 256,
                   "completion_tokens": None, "attachment": "private canary"}
        request = Mock(return_value={"mission_id": 1, "stages": [refused]})
        reader = MissionReader(request)
        report = view.budget_text(reader.budget(1))
        self.assertIn("Summary · Over context limit", report)
        self.assertIn("3,841 tokens", report)
        self.assertNotIn("Actual output", report)
        self.assertNotIn("private canary", report)
        with self.assertRaisesRegex(ValueError, "Invalid mission budget ID"):
            reader.budget(2)
        refused["decision"] = "fits"
        with self.assertRaisesRegex(ValueError, "Inconsistent mission token limit"):
            reader.budget(1)

    def test_memory_titles_preserve_source_and_reject_invalid_queries_or_responses(self):
        match = {"source": "supervisor", "mission_id": 1, "goal": "<private>", "status": "completed", "created_at": 123,
                 "checkpoint": {"last_event_seq": 9, "children": [{"tool": "disk", "state": "completed"}]}}
        legacy = {**match, "source": "agent_terminal",
                  "checkpoint": {"last_event_seq": None, "children": [{"tool": "disk", "state": None}]}}
        request = Mock(return_value={"matches": [match, legacy]})
        owner = OwnerInformation(request)
        text = owner_view.matches_text(owner.memory_search("private"))
        for expected in ("Supervisor #1", "Agent Terminal #1", "<private>", "Last recorded event  9", "state unavailable"):
            self.assertIn(expected, text)
        request.reset_mock()
        for invalid in ("  ", "ی" * 257, "private\x00query"):
            with self.assertRaisesRegex(ValueError, "512 UTF-8 bytes"):
                owner.memory_search(invalid)
        request.assert_not_called()
        request.return_value = {"matches": [dict(match, checkpoint=None)]}
        with self.assertRaisesRegex(ValueError, "Invalid memory checkpoint"):
            owner.memory_search("private")

    def test_disk_and_summary_from_real_list_and_get_responses(self):
        mission_id = self.create(goal="Report free disk space and summarize my notes.", document="Library opens at nine.")
        grounded = {"summary": "The library opens at nine.", "evidence": "opens at nine"}
        with patch.object(supervisor, "structured_reply", side_effect=[{"tasks": ["disk", "summary"]}, grounded]):
            completed = supervisor.dispatch({"version": 1, "method": "resume", "mission_id": mission_id})
        self.assertEqual(completed["status"], "completed")
        self.assertEqual(self.client.list(), [completed])
        selected = self.client.get(mission_id)
        self.assertEqual(selected, completed)
        self.assertEqual(view.mission_summary(selected, selected["deadline"] + 1), ("Completed", ""))
        disk, summary = selected["agents"]
        self.assertEqual([disk["parent"], summary["parent"]], [str(mission_id)] * 2)
        self.assertEqual([disk["capabilities"], summary["capabilities"]], [["disk"], ["summary"]])
        self.assertGreater(disk["result"]["total_bytes"], 0)
        self.assertEqual(summary["result"], grounded)
        self.assertIn(f"{disk['result']['total_bytes']:,} bytes", view.result_text(disk))
        self.assertEqual(view.result_text(summary), "The library opens at nine.\n\nEvidence\nopens at nine")
        self.assertFalse(selected["external_data_allowed"])
        self.assertEqual(selected["external_budget_tinybar"], "0")
        self.assertNotIn("document", selected)
        self.assertEqual(self.requests, [
            {"version": 1, "method": "list"}, {"version": 1, "method": "get", "mission_id": mission_id},
        ])

    def test_empty_list_cancelled_mission_and_empty_children(self):
        self.assertEqual(self.client.list(), [])
        first = self.create(goal="Report disk space.")
        second = self.create(goal="Report memory.")
        supervisor.dispatch({"version": 1, "method": "cancel", "mission_id": first})
        cancelled = self.client.get(first)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(cancelled["agents"], [])
        self.assertEqual(cancelled["error"], "Owner revoked this mission.")
        state, note = view.mission_summary(cancelled, cancelled["deadline"] + 1)
        self.assertEqual(state, "Cancelled")
        self.assertIn("Owner revoked this mission.", note)
        empty = self.client.get(second)
        self.assertEqual(empty["status"], "new")
        self.assertEqual(empty["agents"], [])
        self.assertEqual(view.mission_summary(empty, empty["created_at"]),
                         ("New", "No child agents recorded."))

    def test_deadline_observation_and_recorded_expiry_are_distinct(self):
        with patch.object(supervisor.time, "time", return_value=100):
            mission_id = self.create(goal="Read free disk space.", lifetime=2)
        with patch.object(supervisor.time, "time", return_value=102):
            saved = self.client.get(mission_id)
            self.assertEqual(view.mission_summary(saved, 101), ("New", "No child agents recorded."))
            self.assertEqual(saved, self.client.list()[0])
            self.assertEqual(saved["status"], "new")
            self.assertEqual(saved["error"], "")
            passed, note = view.mission_summary(saved, 102)
            self.assertEqual(passed, "Deadline passed")
            self.assertIn("Last recorded state: new.", note)
            self.assertIn("No child agents recorded.", note)
            with patch.object(supervisor, "plan", side_effect=AssertionError):
                supervisor.dispatch({"version": 1, "method": "resume", "mission_id": mission_id})
            expired = self.client.get(mission_id)
        self.assertEqual(expired["status"], "cancelled")
        self.assertEqual(expired["error"], "Mission deadline expired.")
        state, note = view.mission_summary(expired, 102)
        self.assertEqual(state, "Deadline expired")
        self.assertIn(expired["error"], note)
        self.assertIn("No child agents recorded.", note)
        self.assertEqual(expired["agents"], [])
        self.assertEqual([frame["method"] for frame in self.requests], ["get", "list", "get"])

    def test_cancelled_mission_keeps_its_child_grants_and_no_late_result(self):
        mission_id = self.create(goal="Read disk and memory.")

        def revoke_during_tool(*_args):
            supervisor.dispatch({"version": 1, "method": "cancel", "mission_id": mission_id})
            return {"available_bytes": 1, "total_bytes": 2}

        with patch.object(supervisor, "plan", return_value=["disk", "memory"]), patch.object(
                supervisor, "execute_tool", side_effect=revoke_during_tool) as tool:
            supervisor.dispatch({"version": 1, "method": "resume", "mission_id": mission_id})
        tool.assert_called_once()
        mission = self.client.get(mission_id)
        self.assertEqual(mission["status"], "cancelled")
        for child, grant in zip(mission["agents"], ("disk", "memory"), strict=True):
            self.assertEqual((child["status"], child["capabilities"], child["result"]), ("cancelled", [grant], None))

    def test_rejects_children_with_wrong_parent_or_ungranted_capability(self):
        raw = self.client.get(self.create(goal="Disk only."))
        raw["agents"] = [{
            "id": f"{raw['mission_id']}.1", "parent": "999", "role": "storage-inspector",
            "capabilities": ["disk"], "status": "pending", "result": None,
        }]
        with self.assertRaisesRegex(ValueError, "child or capability"):
            MissionReader(lambda *_args, **_params: raw).get(raw["mission_id"])
        wrong_scope = copy.deepcopy(raw)
        wrong_scope["agents"][0].update(parent=str(raw["mission_id"]), capabilities=["summary"])
        with self.assertRaisesRegex(ValueError, "child or capability"):
            MissionReader(lambda *_args, **_params: wrong_scope).get(raw["mission_id"])
        with self.assertRaisesRegex(ValueError, "different mission"):
            MissionReader(lambda *_args, **_params: dict(raw, agents=[])).get(raw["mission_id"] + 1)

    def test_missing_session_never_uses_another_transport(self):
        with patch.dict(os.environ, {"XDG_RUNTIME_DIR": ""}), patch.object(socket, "socket") as connect:
            with self.assertRaises(SupervisorUnavailable):
                MissionReader().list()
            connect.assert_not_called()
        with self.assertRaises(ValueError):
            socket_request("service.discover", query="private mission")

    def test_wire_error_is_not_a_mission(self):
        with self.assertRaisesRegex(ValueError, "Unknown mission"):
            self.client.get(123)
        with self.assertRaisesRegex(ValueError, "Invalid RPC frame length"):
            mission_rpc.read_message(BytesIO(b'{"result":[]}'), mission_rpc.RESPONSE_LIMIT)

    def test_owner_actions_use_explicit_capabilities_and_the_returned_id(self):
        client = MissionController(self.read_fixture)
        saved = client.create("Read disk.", ["disk"])
        key = saved["mission_id"]
        self.assertEqual(saved["capabilities"], ["disk"])
        self.assertEqual(client.get(key)["mission_id"], key)
        with patch.object(supervisor, "plan", return_value=["disk"]):
            self.assertEqual(client.resume(key)["status"], "completed")
        another = client.create("Cancel this mission.", [])
        self.assertEqual(client.cancel(another["mission_id"])["status"], "cancelled")
        self.assertEqual(self.requests[0], {"version": 1, "method": "create", "goal": "Read disk.",
                                           "allow_tools": ["disk"], "document": None})
        self.assertEqual(self.requests[2], {"version": 1, "method": "resume", "mission_id": key})

    def test_timeline_pages_use_the_last_event_cursor_and_recorded_time(self):
        def event(seq, kind, child=None, tool=None, reason=None):
            return {"seq": seq, "at_unix_s": 123 + seq, "type": kind, "child_id": child,
                    "tool": tool, "reason": reason}

        first = {"mission_id": 7, "events": [event(1, "created"), event(2, "child_completed", "7.1", "disk")],
                 "next_after": 2, "has_more": True}
        last = {"mission_id": 7, "events": [event(3, "cancelled", reason="owner_revoked")],
                "next_after": 3, "has_more": False}
        transport = Mock(side_effect=[first, last])
        reader = MissionReader(transport)
        page = reader.timeline(7)
        following = reader.timeline(7, page["next_after"])
        self.assertEqual([call.kwargs["after"] for call in transport.call_args_list], [0, 2])
        text = view.timeline_text(page["events"] + following["events"])
        self.assertIn("1970-01-01 00:02:04 UTC  Created", text)
        self.assertIn("Child completed · 7.1 · disk", text)
        self.assertTrue(text.endswith("Cancelled · owner revoked"))

    def test_empty_legacy_timeline_and_runtime_without_timeline_are_distinct(self):
        empty = {"mission_id": 7, "events": [], "next_after": 0, "has_more": False}
        self.assertEqual(MissionReader(lambda *args, **params: empty).timeline(7), empty)
        self.assertIn("No timeline events recorded", view.timeline_text([]))
        old = Mock(side_effect=SupervisorRejected("Unknown method or argument."))
        with self.assertRaises(TimelineUnavailable):
            MissionReader(old).timeline(7)

    def test_rejects_bad_timeline_cursors_and_cross_mission_events(self):
        event = {"seq": 1, "at_unix_s": 123, "type": "child_started", "child_id": "8.1", "tool": "disk",
                 "reason": None}
        bad = {"mission_id": 7, "events": [event], "next_after": 1, "has_more": False}
        with self.assertRaisesRegex(ValueError, "timeline child"):
            MissionReader(lambda *args, **params: bad).timeline(7)
        event["child_id"] = "7.1"
        with self.assertRaisesRegex(ValueError, "timeline event"):
            MissionReader(lambda *args, **params: bad).timeline(7, 1)
        bad["next_after"] = 6
        with self.assertRaisesRegex(ValueError, "timeline cursor"):
            MissionReader(lambda *args, **params: bad).timeline(7)

    def test_public_web_handler_has_no_mission_graph_or_private_goal(self):
        private_goal = "private-supervisor-goal-canary"
        mission_id = self.create(goal=private_goal)
        self.assertEqual(self.client.get(mission_id)["goal"], private_goal)

        with patch.object(sys, "path", [str(ROOT / "runtime"), *sys.path]):
            public_http = importlib.import_module("serve")
        web = self.root / "dist"
        web.mkdir()
        (web / "index.html").write_text("<html>Public Mission Control</html>", encoding="utf-8")
        catalog = web / "contracts" / "services.json"
        catalog.parent.mkdir()
        catalog.write_bytes((ROOT / "contracts" / "services.json").read_bytes())
        database = self.root / "fixture.sqlite3"
        with sqlite3.connect(database) as db:
            db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, snapshot_json TEXT)")
            db.execute("INSERT INTO admissions VALUES (?, ?)", ("public", '{"order_id":"public"}'))
        db.close()
        with public_http.ThreadingHTTPServer(
                ("127.0.0.1", 0), public_http.handler_for(database, web)) as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                # Deliberately point the public handler at the fixture database with the private mission.
                for path, status in (
                    ("/", 200), ("/contracts/services.json", 200), ("/api/orders/public/snapshot", 200),
                    (f"/api/orders/{mission_id}/snapshot", 404), ("/api/missions", 404),
                    (f"/api/supervisor/missions/{mission_id}", 404), ("/mission_view.py", 404),
                    ("/fixture.sqlite3", 404), ("/nogra-supervisor.sock", 404),
                    ("/model_memory_view.py", 404), ("/api/model/status", 404), ("/api/memory/search", 404),
                    (f"/api/supervisor/missions/{mission_id}/budget", 404),
                ):
                    with self.subTest(path=path):
                        connection = http.client.HTTPConnection(*server.server_address, timeout=3)
                        try:
                            connection.request("GET", path)
                            response = connection.getresponse()
                            self.assertEqual(response.status, status)
                            self.assertNotIn(private_goal.encode(), response.read())
                        finally:
                            connection.close()
            finally:
                server.shutdown()
                worker.join()

    @unittest.skipUnless(os.name == "posix" and hasattr(socket, "AF_UNIX"), "requires a Unix socket")
    def test_owner_socket_and_missing_socket(self):
        mission_id = self.create(goal="Read free disk space.")
        path = self.root / "nogra-supervisor.sock"
        with patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(self.root)}):
            with self.assertRaisesRegex(SupervisorUnavailable, "socket is unavailable"):
                MissionReader().list()
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(path))
                path.chmod(0o660)
                with self.assertRaisesRegex(SupervisorUnavailable, "must be private"):
                    MissionReader().list()
                path.chmod(0o600)
                listener.listen(1)
                listener.settimeout(4)

                def serve_one():
                    connection, _ = listener.accept()
                    with connection, connection.makefile("rwb") as stream:
                        mission_rpc.serve(stream, stream)

                worker = threading.Thread(target=serve_one, daemon=True)
                worker.start()
                try:
                    self.assertEqual(MissionReader().get(mission_id)["mission_id"], mission_id)
                finally:
                    worker.join(5)
                self.assertFalse(worker.is_alive())
