from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from local_tool import SCHEMA, TOOL, open_owner_database, run, stop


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

    def stop_order(self, order_id="job"):
        with closing(open_owner_database(self.path)) as db:
            return stop(db, order_id)

    def test_stop_overrides_completed_replay_and_preserves_audit_history(self):
        # A database written before the stop feature has only the original event table.
        when = int(time.time())
        with closing(open_owner_database(self.path)) as db, db:
            db.execute(SCHEMA)
            count = len(self.order["documents"][0]["text"].encode())
            db.execute("INSERT INTO local_tool_events VALUES (?,?,?,?,?,?,?,?,?,?)",
                       (1, "job", "mission-job", "notice", TOOL, os.geteuid(), when - 1, "completed",
                        "allowed_tool_for_order_document", count))
            completed = dict(db.execute("SELECT * FROM local_tool_events WHERE event_id=1").fetchone())
        with patch("local_tool.time.time", return_value=when):
            first = self.stop_order()
        with patch("local_tool.time.time", return_value=when + 1):
            second = self.stop_order()
        self.assertIsInstance(first, dict)
        self.assertEqual(first["order_id"], "job")
        self.assertEqual(first["mission_id"], "mission-job")
        self.assertEqual(first["stopped_unix_s"], when)
        self.assertEqual(second["stopped_unix_s"], first["stopped_unix_s"])
        with patch("local_tool.subprocess.run") as child:
            denied = self.invoke()
        child.assert_not_called()
        self.assertEqual((denied["status"], denied["reason"], denied["byte_count"]),
                         ("denied", "owner_stopped_tools", None))
        with closing(open_owner_database(self.path)) as db:
            saved = db.execute("SELECT * FROM local_tool_events WHERE event_id=?", (completed["event_id"],)).fetchone()
            self.assertEqual(dict(saved), completed)
            self.assertNotEqual(denied["event_id"], completed["event_id"])

    def test_stop_refuses_unknown_mismatched_and_rejected_admissions(self):
        with self.assertRaises(ValueError):
            self.stop_order("absent")
        cases = [
            (dict(self.order, order_id="other"), self.snapshot),
            (self.order, dict(self.snapshot, order_id="other")),
            (self.order, dict(self.snapshot, status="rejected", guard={"decision": "denied"})),
        ]
        for order, snapshot in cases:
            with self.subTest(order=order["order_id"], snapshot=snapshot["status"]):
                with closing(sqlite3.connect(self.path)) as db, db:
                    db.execute("UPDATE admissions SET request_json=?, snapshot_json=? WHERE order_id='job'",
                               (json.dumps(order), json.dumps(snapshot)))
                with self.assertRaises(ValueError):
                    self.stop_order()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE admissions SET request_json=?, snapshot_json=? WHERE order_id='job'",
                       (json.dumps(self.order), json.dumps(self.snapshot)))
        self.assertEqual(self.invoke()["status"], "completed")

    def test_stop_before_first_run_leaves_other_order_usable(self):
        with closing(open_owner_database(self.path)) as db, db:
            other_order = dict(self.order, order_id="other")
            other_snapshot = dict(self.snapshot, order_id="other", mission_id="mission-other")
            db.execute("INSERT INTO admissions VALUES (?,?,?)", ("other", json.dumps(other_order), json.dumps(other_snapshot)))
        self.stop_order()
        with patch("local_tool.subprocess.run") as child:
            self.assertEqual(self.invoke()["reason"], "owner_stopped_tools")
        child.assert_not_called()
        with closing(open_owner_database(self.path)) as db:
            other = run(db, "other", "notice", TOOL)
        self.assertEqual((other["status"], other["mission_id"], other["byte_count"]),
                         ("completed", "mission-other", len(self.order["documents"][0]["text"].encode())))

    def test_stop_waits_for_inflight_wc_to_commit(self):
        child_started, allow_stdin, stop_attempted = (threading.Event() for _ in range(3))

        def controlled_wc(argv, *, input, stdout, stderr, env, cwd, timeout, check):
            self.assertEqual(argv, ["/usr/bin/wc", "-c"])
            with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=stdout, stderr=stderr, env=env, cwd=cwd) as proc:
                try:
                    child_started.set()
                    self.assertTrue(allow_stdin.wait(timeout=3))
                    out, err = proc.communicate(input, timeout=timeout)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.communicate()
            result = subprocess.CompletedProcess(argv, proc.returncode, out, err)
            if check:
                result.check_returncode()
            return result

        def stop_and_inspect():
            with closing(open_owner_database(self.path)) as db:
                db.set_trace_callback(lambda sql: stop_attempted.set())
                stop(db, "job")
            with closing(open_owner_database(self.path)) as db:
                return db.execute("SELECT status FROM local_tool_events WHERE order_id='job'").fetchall()

        with ThreadPoolExecutor(max_workers=2) as pool, patch("local_tool.subprocess.run", side_effect=controlled_wc):
            running = pool.submit(self.invoke)
            try:
                self.assertTrue(child_started.wait(timeout=3))
                stopping = pool.submit(stop_and_inspect)
                self.assertTrue(stop_attempted.wait(timeout=3))
                with self.assertRaises(TimeoutError):
                    stopping.result(timeout=0.1)
            finally:
                allow_stdin.set()
            self.assertEqual(running.result(timeout=3)["status"], "completed")
            self.assertEqual([row["status"] for row in stopping.result(timeout=3)], ["completed"])
        with patch("local_tool.subprocess.run") as child:
            self.assertEqual(self.invoke()["reason"], "owner_stopped_tools")
        child.assert_not_called()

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
