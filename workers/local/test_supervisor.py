import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import supervisor
import mission_rpc


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        env = patch.dict(os.environ, {"XDG_STATE_HOME":state.name})
        env.start()
        self.addCleanup(env.stop)

    def send(self, method, **args):
        return supervisor.dispatch({"version":1,"method":method,**args})

    def test_workspace_inspection_reads_only_fixed_markers(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)
            (path / "Cargo.toml").write_text("[package]")
            (path / "README.md").write_text("Project")
            (path / ".git").mkdir()
            (path / ".env").write_text("fixture")
            (path / "package.json").symlink_to(path / ".env")
            (path / "AGENTS.md").mkdir()
            result = self.send("workspace.inspect", path=root)
        self.assertEqual(result, {"workspace": path.name, "markers": ["Cargo.toml", "README.md"],
                                  "ecosystems": ["rust"], "git_metadata_present": True})

    def test_workspace_inspection_requires_an_owner_selected_directory(self):
        with self.assertRaises(ValueError):
            self.send("workspace.inspect", path="relative/project")
        with tempfile.TemporaryDirectory() as root:
            symlink = Path(root) / "link"
            symlink.symlink_to(root)
            with self.assertRaises(OSError):
                self.send("workspace.inspect", path=str(symlink))

    def test_tool_discovery_does_not_read_mission_history(self):
        with patch.object(supervisor.terminal, "open_history", side_effect=AssertionError):
            tools = {item["id"]: item for item in self.send("tools.list")}
        self.assertEqual(set(tools), {"memory", "disk", "summary", "workspace.inspect", "workspace.test",
                                     "workspace.suggest", "service.discover", "research.wikipedia"})
        self.assertEqual(tools["summary"]["input"], "attached-document")
        self.assertEqual(tools["workspace.inspect"]["effect"], "read")

        test_tool = tools["workspace.test"]
        self.assertEqual((test_tool["scope"], test_tool["effect"]), ("owner", "execute"))

    def test_workspace_test_requires_an_explicit_typed_path(self):
        requests = [{}, {"path": None}, {"path": 3}, {"path": []}, {"path": "relative"}, {"path": "/tmp/x\0"},
                    {"path": "/tmp/project", "command": "custom"}]
        with patch.object(supervisor.workspace_unittest, "run") as run:
            for params in requests:
                with self.subTest(params=params), self.assertRaises(ValueError):
                    self.send("workspace.test", **params)
            run.assert_not_called()

    def test_workspace_test_preserves_runner_exit_and_unavailable_response(self):
        with patch.object(supervisor.workspace_unittest, "BWRAP", Path("/missing/bwrap")), \
                patch.object(mission_rpc, "call", side_effect=self.send), patch("sys.stdout", new_callable=io.StringIO) as out:
            self.assertEqual(mission_rpc.cli(["workspace-test", "/tmp/no-backend"]), 2)
            self.assertEqual(json.loads(out.getvalue()), {"outcome": "unavailable", "exit": 2, "output": ""})

    def test_model_cannot_delegate_workspace_execution(self):
        with patch.object(supervisor.workspace_unittest, "run") as run:
            mission = self.send("create", goal="test a project", document="test_project.py")
            with patch.object(supervisor, "structured_reply", return_value={"tasks": ["workspace.test"]}):
                state = self.send("resume", mission_id=mission["mission_id"])
            self.assertEqual(state["status"], "failed")
            run.assert_not_called()

    def test_resume_waits_for_resources_once_and_preserves_a_completed_child(self):
        mission = self.send("create", goal="Inspect disk and summarize the note.", document="A factual note.",
                            allow_tools=["disk", "summary"])["mission_id"]
        with patch.object(supervisor.mission_governor, "wait_reason",
                          side_effect=[None, "insufficient_cgroup_memory", None]), \
                patch.object(supervisor.mission_governor, "POLL_SECONDS", 0), \
                patch.object(supervisor, "structured_reply", side_effect=[
                    {"tasks": ["disk", "summary"]}, {"summary": "A short note.", "evidence": "A factual note."},
                ]):
            done = self.send("resume", mission_id=mission)
        self.assertEqual(done["status"], "completed")
        self.assertEqual([child["status"] for child in done["agents"]], ["completed", "completed"])
        events = self.send("timeline", mission_id=mission)["events"]
        self.assertEqual([event["type"] for event in events], [
            "created", "started", "planned", "child_started", "child_completed",
            "resource_deferred", "resources_available", "child_started", "child_completed", "completed",
        ])
        self.assertEqual(events[5]["reason"], "insufficient_cgroup_memory")

    def test_deferred_mission_can_be_revoked_without_running_the_planner(self):
        with patch.object(supervisor.mission_governor, "wait_reason", return_value="model_slot_busy"), \
                patch.object(supervisor.mission_governor, "WAIT_SECONDS", 0), \
                patch.object(supervisor, "structured_reply", side_effect=AssertionError):
            mission = self.send("create", goal="Measure available disk space.", allow_tools=["disk"])["mission_id"]
            deferred = self.send("resume", mission_id=mission)
            self.assertEqual(deferred["status"], "deferred")
            self.assertEqual(deferred["agents"], [])
            self.assertIn("Resume before the mission deadline", deferred["error"])
            revoked = self.send("cancel", mission_id=mission)
            self.assertEqual(revoked["status"], "cancelled")
            self.assertEqual(self.send("resume", mission_id=mission)["status"], "cancelled")
            events = self.send("timeline", mission_id=mission)["events"]
            self.assertEqual([(event["type"], event["reason"]) for event in events[-2:]],
                             [("resource_deferred", "model_slot_busy"), ("cancelled", "owner_revoked")])

    def test_create_rejects_malformed_or_unavailable_grants_without_creating_a_mission(self):
        for grants in (None, "disk", {}, 1, ["disk", "disk"], [["disk"]], [True], ["unknown"],
                       ["summary"], ["workspace.test"], ["service.discover"], ["research.wikipedia"]):
            with self.subTest(grants=grants), self.assertRaises(ValueError):
                self.send("create", goal="test grants", allow_tools=grants)
        self.assertEqual(self.send("list"), [])

    def test_explicit_empty_grants_and_legacy_defaults(self):
        default = self.send("create", goal="old client")
        self.assertEqual(default["capabilities"], ["memory", "disk"])
        attached = self.send("create", goal="old client with file", document="A note.")
        self.assertEqual(attached["capabilities"], ["memory", "disk", "summary"])
        denied = self.send("create", goal="no tools", document="Unused text.", allow_tools=[])
        self.assertEqual(denied["capabilities"], [])
        with patch.object(supervisor, "structured_reply", side_effect=AssertionError):
            resumed = self.send("resume", mission_id=denied["mission_id"])
        self.assertEqual((resumed["status"], resumed["agents"]), ("unsupported", []))

    def test_cli_run_persists_owner_grants_across_requests(self):
        grants = ["disk", "summary"]
        with tempfile.TemporaryDirectory() as work:
            note = Path(work) / "notes.txt"
            note.write_text("System ready.")
            with patch.object(mission_rpc, "call", side_effect=self.send), \
                    patch.object(supervisor, "structured_reply", side_effect=[
                        {"tasks": grants}, {"summary": "Ready.", "evidence": "System ready."}]) as planner, \
                    patch("sys.stdout", new_callable=io.StringIO) as out, patch("sys.stderr", new_callable=io.StringIO):
                code = mission_rpc.cli(["run", "Hardware acceptance", "--allow-tool", "disk",
                                        "--allow-tool", "summary", "--file", str(note)])
        self.assertEqual(code, 0)
        state = json.loads(out.getvalue())
        self.assertEqual(state["capabilities"], grants)
        self.assertEqual([a["capabilities"] for a in state["agents"]], [["disk"], ["summary"]])
        self.assertEqual(state, self.send("get", mission_id=state["mission_id"]))
        plan_schema = planner.call_args_list[0].args[2]
        self.assertEqual(plan_schema["properties"]["tasks"]["items"]["enum"], grants)

    def test_model_cannot_expand_persisted_grants_and_retry_keeps_restriction(self):
        created = self.send("create", goal="include RAM", document="Owner note.", allow_tools=["disk", "summary"])
        mid = created["mission_id"]
        with patch.object(supervisor, "structured_reply", return_value={"tasks": ["disk", "memory"]}), \
                patch.object(supervisor, "execute_tool", side_effect=AssertionError):
            for _ in range(2):
                result = self.send("resume", mission_id=mid)
                self.assertEqual((result["status"], result["agents"]), ("failed", []))
                self.assertEqual(result["capabilities"], ["disk", "summary"])
        with self.assertRaises(ValueError):
            self.send("resume", mission_id=mid, allow_tools=["memory"])

    def test_role_graph_and_recall_after_reopening(self):
        m = self.send("create", goal="disk report and summary", document="Workers reported ready.")
        evidence = {"summary":"Worker is ready.", "evidence":"reported ready"}
        with patch.object(supervisor, "structured_reply", side_effect=[{"tasks":["disk","summary"]}, evidence]):
            result = self.send("resume", mission_id=m["mission_id"])
        self.assertEqual(result["status"], "completed")
        disk, reader = result["agents"]
        self.assertEqual(disk["parent"], reader["parent"])
        self.assertGreater(disk["result"]["total_bytes"], 0)
        self.assertEqual(reader["result"], evidence)
        self.assertEqual(reader["capabilities"], ["summary"])
        self.assertFalse(result["external_data_allowed"])
        self.assertEqual(self.send("recall",query="disk report"), [result])
        self.assertEqual(self.send("resume",mission_id=m["mission_id"]), result)

    def test_ungranted_tool_and_out_of_contract_fields(self):
        m = self.send("create", goal="summarize everything")
        with patch.object(supervisor, "structured_reply", return_value={"tasks":["summary"]}):
            state = self.send("resume", mission_id=m["mission_id"])
        self.assertEqual(state["status"], "failed")
        self.assertEqual(state["agents"], [])
        with self.assertRaises(ValueError):
            self.send("resume", mission_id=m["mission_id"], file="/etc/passwd")

    def test_completed_child_not_replayed_when_retrying_failed_summary(self):
        m = self.send("create", goal="disk and summary", document="Source text.")
        with patch.object(supervisor,"structured_reply",side_effect=[{"tasks":["disk","summary"]},
                          {"summary":"x","evidence":"fabricated"}]):
            state = self.send("resume", mission_id=m["mission_id"])
        self.assertEqual([a["status"] for a in state["agents"]], ["completed","failed"])
        with patch.object(supervisor.terminal,"measure",side_effect=AssertionError), patch.object(
                supervisor, "structured_reply", return_value={"summary":"Source.", "evidence":"Source"}):
            self.assertEqual(self.send("resume",mission_id=m["mission_id"])["status"],"completed")

    def test_revocation_during_running_child_prevents_next_child_and_discards_late_result(self):
        m = self.send("create", goal="disk and summary", document="Note.", allow_tools=["disk", "summary"])
        mid = m["mission_id"]
        def cancel_on_measure(tool, document):
            self.send("cancel", mission_id=mid)
            return {"available_bytes":1, "total_bytes":2}
        with patch.object(supervisor,"plan",return_value=["disk","summary"]), patch.object(
                supervisor,"execute_tool",side_effect=cancel_on_measure) as tools:
            result = self.send("resume", mission_id=mid)
        self.assertEqual(tools.call_count, 1)
        self.assertEqual(result["status"], "cancelled")
        self.assertTrue(all(a["result"] is None for a in result["agents"]))
        self.assertEqual(self.send("resume", mission_id=mid),result)

    def test_supervisor_yields_to_shared_and_exclusive_model_reservations(self):
        for exclusive in (False, True):
            with self.subTest(exclusive=exclusive), patch.dict(os.environ, {"NOGRA_AGENT_MODEL_PORT":"42042"}):
                mid = self.send("create", goal="disk")["mission_id"]
                with supervisor.model_slot(42042, exclusive=exclusive), patch.object(
                        supervisor.terminal, "model_json", side_effect=AssertionError):
                    result = self.send("resume", mission_id=mid)
                self.assertEqual(result["status"], "failed")
                self.assertIn("busy", result["error"])

    def test_invalid_model_port_does_not_prevent_owner_control(self):
        with patch.dict(os.environ, {"NOGRA_AGENT_MODEL_PORT":"unconfigured"}):
            mid = self.send("create", goal="disk")["mission_id"]
            self.assertEqual(self.send("resume", mission_id=mid)["status"], "failed")
            self.assertEqual(self.send("list")[0]["mission_id"], mid)
            self.assertEqual(self.send("cancel", mission_id=mid)["status"], "cancelled")

    def test_deadline_and_file_boundary(self):
        with patch.object(supervisor.time,"time",return_value=100):
            mid = self.send("create",goal="disk",lifetime=1)["mission_id"]
        with patch.object(supervisor.time,"time",return_value=102), patch.object(
                supervisor,"plan",side_effect=AssertionError):
            self.assertEqual(self.send("resume",mission_id=mid)["status"],"cancelled")
        with tempfile.TemporaryDirectory() as root:
            link = Path(root) / "link"
            link.symlink_to("/etc/hosts")
            with self.assertRaises(OSError):
                mission_rpc.read_attachment(link)
            file = Path(root) / "large"
            file.write_bytes(b"a"*8193)
            with self.assertRaises(ValueError):
                mission_rpc.read_attachment(file)
