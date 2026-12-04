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
        self.assertEqual(set(tools), {"memory", "disk", "summary", "workspace.inspect", "workspace.test", "workspace.suggest", "service.discover"})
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
        m = self.send("create", goal="disk and memory")
        mid = m["mission_id"]
        def cancel_on_measure(tool, document):
            self.send("cancel", mission_id=mid)
            return {"available_bytes":1, "total_bytes":2}
        with patch.object(supervisor,"plan",return_value=["disk","memory"]), patch.object(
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
