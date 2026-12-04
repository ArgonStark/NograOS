from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from delivery import SCHEMA, dispatch, enqueue, worker_slot
from serve import add_delivery, read_delivery


ROOT = Path(__file__).resolve().parents[1]


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "orders.db"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY,request_json TEXT,snapshot_json TEXT)")
        self.db.executescript(SCHEMA)
        self.order = {"order_id":"job","documents":[{"id":"a","text":"first"},{"id":"b","text":"second"}],
                      "question":"which?"}
        self.snapshot = {"status":"quoted","guard":{"decision":"approved"},"order_id":"job","steps":[],
                         "quote":{"deadline_unix_s": int(time.time())+60}, "receipt":None}
        self.db.execute("INSERT INTO admissions VALUES (?,?,?)", ("job",json.dumps(self.order),json.dumps(self.snapshot)))
        self.db.commit()

    def test_text_inference_quote_stays_out_of_both_extraction_enqueue_paths(self):
        raw = (ROOT / "contracts/examples/text-inference-order.json").read_bytes()
        result = subprocess.run(
            ["cargo", "run", "--quiet", "--offline", "--locked", "-p", "nogra-intake",
             "--", "--stdin-text-inference", self.path],
            input=raw, capture_output=True, check=True, cwd=ROOT, timeout=30,
        )
        snapshot = json.loads(result.stdout)
        order_id = snapshot["order_id"]
        self.assertEqual((snapshot["status"], snapshot["service_id"]), ("quoted", "text-inference"))
        for recipient in (None, "0.0.999"):
            with self.subTest(recipient=recipient), self.assertRaisesRegex(ValueError, "unsupported by the extraction queue"):
                enqueue(self.db, order_id, recipient)
        self.assertIsNone(read_delivery(self.db, order_id))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM paid_deliveries").fetchone()[0], 0)
        with patch("delivery.infer") as model:
            self.assertEqual(dispatch(self.db, "local", "fixture", 0), {"status": "idle"})
            model.assert_not_called()
        self.assertEqual(enqueue(self.db, "job"), "queued")

    def test_disconnect_resume_and_replay(self):
        self.assertEqual(enqueue(self.db, "job"), "queued")
        first = {"answer":"first","evidence":"first"}
        with patch("delivery.infer", side_effect=[first,ConnectionError("offline")]), self.assertRaises(ConnectionError):
            dispatch(self.db, "node", "model", 8080)
        with closing(sqlite3.connect(self.path)) as restarted:
            unfinished = read_delivery(restarted, "job")
            self.assertEqual(unfinished[0], "running")
            self.assertIsNone(unfinished[5])
            self.assertEqual(enqueue(restarted, "job"), "running")
            with patch("delivery.infer", return_value={"answer":None,"evidence":None}) as model:
                dispatch(restarted, "node", "model", 8080)
                self.assertEqual(model.call_count, 1)
                self.assertEqual(model.call_args.args[1]["id"], "b")
                self.assertEqual(enqueue(restarted, "job"), "delivered")
                self.assertEqual(dispatch(restarted, "node", "model", 8080), {"status":"idle"})
            delivery = read_delivery(restarted, "job")
            self.assertEqual([r["id"] for r in json.loads(delivery[5])["rows"]], ["a","b"])
            view = add_delivery(self.snapshot, delivery)
            self.assertEqual([s["status"] for s in view["steps"]], ["queued","running","delivered"])
            self.assertIsNone(view["receipt"])

    def test_expired_job_is_never_delivered(self):
        enqueue(self.db, "job")
        with patch("delivery.time.time", return_value=self.snapshot["quote"]["deadline_unix_s"]), patch("delivery.infer") as model:
            self.assertEqual(dispatch(self.db, "node", "model", 8080), {"status":"idle"})
            model.assert_not_called()
        self.assertEqual(read_delivery(self.db, "job")[0], "expired")

    def test_unknown_and_declined_orders(self):
        with self.assertRaises(ValueError):
            enqueue(self.db, "absent")
        self.snapshot["guard"]["decision"] = "denied"
        self.db.execute("UPDATE admissions SET snapshot_json=?", (json.dumps(self.snapshot),))
        self.db.commit()
        with self.assertRaises(ValueError):
            enqueue(self.db, "job")

    def test_only_one_worker_slot(self):
        with worker_slot(self.path):
            with self.assertRaisesRegex(ValueError, "busy"), worker_slot(self.path):
                pass
        with worker_slot(self.path):
            pass
