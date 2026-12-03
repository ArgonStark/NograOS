from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from local_tool import TOOL, open_owner_database, run


class LocalToolTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.path = Path(work.name) / "orders.db"
        self.order = {"order_id": "job", "documents": [{"id": "notice", "text": "ساعت ۹\n--help"}]}
        self.snapshot = {"order_id": "job", "mission_id": "mission-job", "status": "quoted",
                         "guard": {"decision": "approved"},
                         "quote": {"deadline_unix_s": int(time.time()) + 60}}
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT)")
            db.execute("INSERT INTO admissions VALUES (?,?,?)",
                       ("job", json.dumps(self.order), json.dumps(self.snapshot)))

    def invoke(self, tool=TOOL, doc="notice"):
        with closing(open_owner_database(self.path)) as db:
            return run(db, "job", doc, tool)

    def test_real_wc_replays_one_committed_event_across_connections(self):
        with ThreadPoolExecutor(max_workers=2) as callers:
            first, replay = list(callers.map(lambda _: self.invoke(), range(2)))
        self.assertEqual(first, replay)
        self.assertEqual(first["byte_count"], len(self.order["documents"][0]["text"].encode()))
        self.assertEqual(first["mission_id"], "mission-job")
        self.assertEqual(first["status"], "completed")
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM local_tool_events").fetchone()[0], 1)

    def test_denials_are_recorded_without_executing_a_process(self):
        with patch("local_tool.subprocess.run") as child:
            events = [self.invoke(tool="read-file"), self.invoke(doc="other")]
            self.snapshot["quote"]["deadline_unix_s"] = 0
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
            events.append(self.invoke())
            self.snapshot["guard"]["decision"] = "denied"
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
            events.append(self.invoke())
        child.assert_not_called()
        reasons = ["tool_not_allowed", "document_out_of_scope", "deadline_elapsed", "admission_not_approved"]
        self.assertEqual([e["reason"] for e in events], reasons)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT reason, status, byte_count FROM local_tool_events ORDER BY event_id")
                             .fetchall(), [(reason, "denied", None) for reason in reasons])

    def test_wrong_output_does_not_cache_success_and_can_be_retried(self):
        with patch("local_tool.subprocess.run") as child:
            child.return_value.stdout = b"not a count"
            event = self.invoke()
        self.assertEqual((event["status"], event["reason"], event["byte_count"]),
                         ("failed", "invalid_tool_output", None))
        self.assertEqual(self.invoke()["status"], "completed")

    def test_timeout_is_recorded_with_no_output(self):
        with patch("local_tool.subprocess.run", side_effect=subprocess.TimeoutExpired("wc", 2)):
            event = self.invoke()
        self.assertEqual((event["status"], event["reason"], event["byte_count"]),
                         ("failed", "tool_timed_out", None))

    def test_symlink_and_shared_writer_database_are_refused(self):
        link = self.path.with_name("alias.db")
        link.symlink_to(self.path)
        with self.assertRaises(ValueError):
            open_owner_database(link)
        self.path.chmod(0o666)
        with self.assertRaises(ValueError):
            open_owner_database(self.path)
        self.path.chmod(0o600)
        self.path.parent.chmod(0o770)
        with self.assertRaises(ValueError):
            open_owner_database(self.path)


if __name__ == "__main__":
    unittest.main()
