import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

import mission_rpc
import supervisor
from mission_view_client import decode_timeline
from test_tool_registry import owner_socket


class IdleSentinelTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory(dir="/tmp"))
        self.root = Path(root)
        self.enterContext(patch.dict(os.environ, {"XDG_STATE_HOME": root, "XDG_RUNTIME_DIR": root,
                                                  "NOGRA_AGENT_GGUF": ""}))
        self.enterContext(patch.object(supervisor.mission_governor, "linux_available", return_value=True))

    def create(self, **params):
        return mission_rpc.call("create", goal="Measure available disk space.", allow_tools=["disk"],
                                **params)["mission_id"]

    def test_owner_socket_waits_for_real_slot_then_runs_saved_mission_once(self):
        call = mission_rpc.call
        # A unique, unadvertised port identifies this test's kernel lock. It does not host a model.
        with socket.socket() as reservation, patch.object(supervisor, "structured_reply",
                                                          return_value={"tasks": ["disk"]}) as planner:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
            with patch.dict(os.environ, {"NOGRA_AGENT_MODEL_PORT": str(port)}):
                with owner_socket(self.root) as path:
                    mission = self.create()
                    with supervisor.mission_governor.extract.model_slot(port, exclusive=True):
                        with patch.object(supervisor.mission_governor, "WAIT_SECONDS", 0):
                            self.assertEqual(call("resume", mission_id=mission)["status"], "deferred")
                        armed = call("sentinel.arm", mission_id=mission)
                        self.assertEqual((armed["state"], armed["source"]), ("armed", "local_model_slot"))
                        self.assertEqual(call("sentinel.arm", mission_id=mission), armed)
                        with self.assertRaisesRegex(ValueError, "Another mission is already armed"):
                            call("sentinel.arm", mission_id=self.create())
                        for _ in range(2):
                            waiting = call("sentinel.tick")
                            self.assertEqual((waiting["state"], waiting["reason"]), ("armed", "model_slot_busy"))
                        planner.assert_not_called()
                path.unlink()
                with owner_socket(self.root):
                    self.assertEqual(call("sentinel.tick")["state"], "fired")
                    self.assertIsNone(call("sentinel.tick")["mission_id"])
                    self.assertEqual(call("sentinel.status", mission_id=mission)["reason"], "model_idle")
                    done = call("get", mission_id=mission)
                    self.assertEqual(done["status"], "completed")
                    self.assertGreater(done["agents"][0]["result"]["total_bytes"], 0)
                    timeline = call("timeline", mission_id=mission)
                    decoded = decode_timeline(timeline, mission, 0)
                    self.assertEqual([event["type"] for event in decoded["events"]], [
                        "created", "started", "resource_deferred", "sentinel_armed", "sentinel_waiting",
                        "sentinel_triggered", "resources_available", "planned", "child_started",
                        "child_completed", "completed",
                    ])
            planner.assert_called_once()

    def test_cancel_and_deadline_stop_armed_missions_without_running(self):
        call = mission_rpc.call
        with owner_socket(self.root), patch.object(supervisor, "structured_reply", side_effect=AssertionError):
            first = self.create()
            call("sentinel.arm", mission_id=first)
            call("cancel", mission_id=first)
            self.assertIsNone(call("sentinel.tick")["mission_id"])
            self.assertEqual(call("sentinel.status", mission_id=first)["reason"], "owner_revoked")
            second = self.create(lifetime=20)
            call("sentinel.arm", mission_id=second)
            deadline = call("get", mission_id=second)["deadline"]
            with patch.object(supervisor.time, "time", return_value=deadline):
                self.assertEqual(call("sentinel.tick")["reason"], "deadline_expired")
            events = call("timeline", mission_id=second)["events"]
            self.assertEqual((events[-1]["type"], events[-1]["reason"]), ("sentinel_stopped", "deadline_expired"))

    def test_manual_resume_consumes_trigger_and_empty_poll_leaves_no_state(self):
        call = mission_rpc.call
        with owner_socket(self.root):
            self.assertIsNone(call("sentinel.tick")["mission_id"])
            self.assertFalse((self.root / "nograos").exists())
            mission = self.create()
            with self.assertRaisesRegex(ValueError, "Unknown method or argument"):
                call("sentinel.tick", mission_id=mission)
            call("sentinel.arm", mission_id=mission)
            with patch.object(supervisor, "structured_reply", return_value={"tasks": ["disk"]}) as planner:
                self.assertEqual(call("resume", mission_id=mission)["status"], "completed")
                self.assertIsNone(call("sentinel.tick")["mission_id"])
            planner.assert_called_once()
            self.assertEqual(call("sentinel.status", mission_id=mission)["reason"], "manual_resume")


if __name__ == "__main__":
    unittest.main()
