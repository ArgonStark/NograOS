import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

import delivery
import order_status


class OrderStatusTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "orders.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE admissions(order_id TEXT PRIMARY KEY, request_json TEXT, snapshot_json TEXT)")
        self.deadline = int(time.time()) + 600
        snap = {"order_id": "o1", "status": "quoted", "guard": {"decision": "approved"},
                "quote": {"amount_atomic": "5400", "deadline_unix_s": self.deadline, "estimated_seconds": 4,
                          "estimated_cost_atomic": "4500", "network": "hedera:mainnet", "asset": "0.0.0"}}
        with self.db:
            self.db.execute("INSERT INTO admissions VALUES ('o1',?,?)",
                            (json.dumps({"order_id": "o1", "question": "SECRET QUESTION"}), json.dumps(snap)))

    def cli(self, order_id="o1"):
        proc = subprocess.run([sys.executable, "-B", str(Path(__file__).with_name("delivery.py")), str(self.path),
                               "status", order_id], capture_output=True, text=True, timeout=10)
        return proc.returncode, json.loads(proc.stdout)

    def test_legacy_quote_only_is_read_only_and_not_a_sale(self):
        before = self.path.read_bytes()
        code, view = self.cli()
        self.assertEqual((code, view["stage"]), (0, "quote_only"))
        self.assertEqual(view["decision_cost"]["estimated_cost_atomic"], "4500")
        self.assertFalse(view["economics"]["sale_recognized"])
        self.assertIsNone(view["economics"]["income_atomic"])
        self.assertNotIn("SECRET", json.dumps(view))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.cli("missing")[0], 2)

    def test_settled_delivery_reports_transaction_digest_and_recovery(self):
        self.db.executescript(delivery.SCHEMA + """
            CREATE TABLE payment_orders(order_id TEXT PRIMARY KEY, quote TEXT);
            CREATE TABLE payment_attempts(order_id TEXT PRIMARY KEY, fingerprint TEXT, transaction_id TEXT, status TEXT);
        """)
        tx = "0.0.1@1800000000.000000001"
        challenge = {"x402Version": 2, "accepts": [{"scheme": "exact", "network": "hedera:mainnet",
                     "asset": "0.0.0", "amount": "5400", "payTo": "0.0.10",
                     "extra": {"orderId": "o1", "feePayer": "0.0.1"}}]}
        with self.db:
            self.db.execute("INSERT INTO payment_orders VALUES ('o1',?)", (json.dumps(challenge),))
            self.db.execute("INSERT INTO payment_attempts VALUES ('o1','fixture',?,'pending_reconciliation')", (tx,))
        self.assertEqual(order_status.project(self.db, "o1")["stage"], "settlement_pending")
        with self.db:
            self.db.execute("UPDATE payment_attempts SET status='settled'")
        view = order_status.project(self.db, "o1")
        self.assertEqual((view["stage"], view["recovery"]), ("settled_awaiting_queue", "recover_settled"))
        result = json.dumps({"order_id": "o1", "rows": [{"answer": "SECRET ANSWER"}]})
        with self.db:
            self.db.execute("INSERT INTO deliveries VALUES ('o1','delivered',1,2,3,NULL,'w1',?)", (result,))
            snap = json.loads(self.db.execute("SELECT snapshot_json FROM admissions").fetchone()[0])
            receipt = delivery.settled_receipt(self.db, "o1", snap["quote"], "0.0.10")
            self.db.execute("INSERT INTO paid_deliveries VALUES ('o1',?,?)", (tx, json.dumps(receipt)))
            self.db.execute("INSERT INTO delivery_rows VALUES ('o1',0,'{}',1250)")
        view = order_status.project(self.db, "o1")
        self.assertEqual(view["stage"], "delivered")
        self.assertEqual(view["settlement"]["transaction_id"], tx)
        self.assertEqual(view["delivery"]["completed_inference_ms"], 1250)
        self.assertEqual(len(view["delivery"]["output_sha256"]), 64)
        self.assertEqual(view["economics"]["evidence"], "settled_receipt_unqualified")
        self.assertFalse(view["economics"]["sale_recognized"])
        self.assertNotIn("SECRET", json.dumps(view))
        expired = order_status.project(self.db, "o1", now=self.deadline + 1)
        self.assertEqual(expired["stage"], "delivered")
        with self.db:
            self.db.execute("UPDATE deliveries SET state='expired'")
        self.assertEqual(order_status.project(self.db, "o1")["economics"]["evidence"], "loss_review")

        with self.db:
            self.db.execute("UPDATE paid_deliveries SET receipt_json='{}'")
        conflict = order_status.project(self.db, "o1")
        self.assertEqual((conflict["stage"], conflict["recovery"]), ("evidence_conflict", "needs_review"))
